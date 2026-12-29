import asyncio
from contextlib import asynccontextmanager

from sqlalchemy import bindparam, inspect, text

from app.core.config import get_settings
from app.core.sql_guard import validate_read_only_sql
from app.models import DataSource
from app.modules.knowledge_graph.extract import (
    FK,
    FK_RELATIONS,
    PURCHASE_ORDER_LINES,
    TABLES,
    MappingSnapshot,
    SourceRows,
)
from app.services.datasource import DataSourceError, source_engine


def eligible_source(source: DataSource) -> bool:
    allowed = set(source.allowed_tables or [])
    return (
        source.status == "active"
        and source.engine == "postgresql"
        and bool((TABLES.keys() | {"inventory_ledger"}) & allowed)
    )


def _is_enterprise_erp_source(source: DataSource, allowed: set[str]) -> bool:
    return source.database_name == "enterprise_erp" or (
        "factories" in allowed and "inventory_ledger" in allowed and "inventory_balances" not in allowed
    )


def _enterprise_erp_tables(allowed: set[str]) -> dict:
    specs = {
        "factories": (
            "factories",
            {"factory_id": "factory_id", "factory_code": "factory_code", "factory_name": "factory_name", "region": "region"},
        ),
        "customers": (
            "customers",
            {"customer_id": "customer_id", "customer_code": "customer_code", "customer_name": "customer_name", "country": "country"},
        ),
        "suppliers": (
            "suppliers",
            {"supplier_id": "supplier_id", "supplier_code": "supplier_code", "supplier_name": "supplier_name", "region": "region"},
        ),
        "materials": (
            "materials",
            {"material_id": "material_id", "material_code": "material_code", "material_name": "material_name", "product_line": "product_line", "safety_stock": "safety_stock"},
        ),
        "purchase_orders": (
            "purchase_orders",
            {"purchase_order_id": "purchase_order_id", "po_number": "po_number", "supplier_id": "supplier_id", "factory_id": "factory_id", "material_id": "material_id", "planned_date": "planned_date", "delivered_date": "delivered_date", "status": "status"},
        ),
        "inventory_balances": (
            "inventory_ledger",
            {"inventory_id": "ledger_id", "material_id": "material_id", "factory_id": "factory_id", "quantity": "available_qty", "snapshot_date": "snapshot_date"},
        ),
        "production_work_orders": (
            "production_work_orders",
            {"work_order_id": "work_order_id", "order_number": "order_number", "factory_id": "factory_id", "product_line": "product_line", "planned_quantity": "planned_quantity", "completed_quantity": "completed_quantity", "planned_date": "planned_date"},
        ),
        "quality_inspections": (
            "quality_inspections",
            {"inspection_id": "inspection_id", "work_order_id": "work_order_id", "inspected_quantity": "inspected_quantity", "passed_quantity": "passed_quantity", "inspected_at": "inspected_at"},
        ),
        "sales_orders": (
            "sales_orders",
            {"sales_order_id": "sales_order_id", "order_number": "order_number", "customer_id": "customer_id", "factory_id": "factory_id", "product_line": "product_line", "ordered_quantity": "quantity", "promised_date": "promised_date", "delivered_date": "delivered_date"},
        ),
    }
    return {
        logical: {"table": physical, "columns": columns}
        for logical, (physical, columns) in specs.items()
        if physical in allowed
    }


@asynccontextmanager
async def source_transaction(source: DataSource):
    settings = get_settings()
    engine = source_engine(source)
    try:
        async with asyncio.timeout(settings.sql_timeout_seconds):
            async with engine.connect() as connection:
                await connection.execute(
                    text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
                )
                await connection.execute(
                    text("SELECT set_config('statement_timeout', :timeout, true)"),
                    {"timeout": str(settings.sql_timeout_seconds * 1000)},
                )
                yield connection
    finally:
        await engine.dispose()


def _foreign_keys(inspector, table: str) -> set[FK]:
    keys = set()
    for fk in inspector.get_foreign_keys(table):
        source_cols, target_cols = fk["constrained_columns"], fk["referred_columns"]
        if len(source_cols) == len(target_cols) == 1 and fk["referred_schema"] in {
            None,
            inspector.default_schema_name,
        }:
            keys.add((table, source_cols[0], fk["referred_table"], target_cols[0]))
    return keys


def _inspect_mapping(connection, tables: dict, strict: bool) -> set[FK]:
    inspector = inspect(connection)
    available = set(inspector.get_table_names())
    constraints = set()
    for logical, mapping in tables.items():
        name, columns = mapping["table"], mapping["columns"]
        if name not in available:
            raise DataSourceError(f"Graph source table {name} does not exist")
        spec = TABLES[logical]
        actual = {col["name"] for col in inspector.get_columns(name)}
        # Built-in sources can store materials on purchase lines or omit that
        # relationship entirely. Explicit mappings must match every declared field.
        if not strict and logical == "purchase_orders" and "material_id" not in actual:
            columns.pop("material_id", None)
        if missing := set(columns.values()) - actual:
            raise DataSourceError(f"Missing columns on {name}: {', '.join(sorted(missing))}")
        if inspector.get_pk_constraint(name).get("constrained_columns") != [columns.get(spec.key)]:
            raise DataSourceError(f"Missing graph primary key on {name}")
        constraints.update(_foreign_keys(inspector, name))

    keys = set()
    for relation in FK_RELATIONS:
        src, column, target, key = relation
        if src not in tables or target not in tables or column not in tables[src]["columns"]:
            continue
        left, right = tables[src], tables[target]
        physical = (left["table"], left["columns"][column], right["table"], right["columns"][key])
        if physical in constraints:
            keys.add(relation)
        elif strict:
            raise DataSourceError(f"Missing graph foreign key {physical}")
    return keys


def _inspect_purchase_line_key(connection) -> list[str]:
    inspector = inspect(connection)
    table = PURCHASE_ORDER_LINES
    if table not in inspector.get_table_names():
        raise DataSourceError(f"Graph source table {table} does not exist")
    required = {
        (table, "purchase_order_id", "purchase_orders", "purchase_order_id"),
        (table, "material_id", "materials", "material_id"),
    }
    if not required <= _foreign_keys(inspector, table):
        return []
    if not (key := inspector.get_pk_constraint(table).get("constrained_columns")):
        raise DataSourceError(f"Missing graph primary key on {table}")
    return key


async def _read_purchase_lines(connection, rows: SourceRows, allowed: set[str], row_limit: int) -> None:
    key = await connection.run_sync(_inspect_purchase_line_key)
    if not key:
        return

    quote = connection.dialect.identifier_preparer.quote_identifier
    key_aliases = [f"graph_key_{index}" for index in range(len(key))]
    keys = ", ".join(
        f"{quote(column)} AS {alias}" for column, alias in zip(key, key_aliases, strict=True)
    )
    order_by = ", ".join(quote(column) for column in key)
    limit = row_limit + 1
    # Pick one actual line per displayed order/material pair before applying the limit.
    sql = f"""
        SELECT purchase_order_id, material_id, {', '.join(key_aliases)}
        FROM (
            SELECT purchase_order_id, material_id, {keys},
                   ROW_NUMBER() OVER (PARTITION BY purchase_order_id, material_id ORDER BY {order_by})
                       AS graph_rank
            FROM {quote(PURCHASE_ORDER_LINES)}
            WHERE purchase_order_id IN :order_ids AND material_id IN :material_ids
        ) AS ranked_lines
        WHERE graph_rank = 1
        ORDER BY purchase_order_id, material_id
        LIMIT {limit}
    """
    guarded = validate_read_only_sql(sql, allowed, limit)
    statement = text(guarded.sql).bindparams(
        bindparam("order_ids", expanding=True),
        bindparam("material_ids", expanding=True),
    )
    result = await connection.execute(
        statement,
        {
            "order_ids": [row["purchase_order_id"] for row in rows["purchase_orders"]],
            "material_ids": [row["material_id"] for row in rows["materials"]],
        },
    )
    lines = result.mappings().all()
    if len(lines) > row_limit:
        raise DataSourceError(
            f"Graph source purchase order/material pairs exceed the {row_limit}-row limit"
        )
    rows.purchase_order_lines = [
        {
            "purchase_order_id": line["purchase_order_id"],
            "material_id": line["material_id"],
            "row_key": {column: line[alias] for column, alias in zip(key, key_aliases, strict=True)},
        }
        for line in lines
    ]


async def read_source(
    source: DataSource, snapshot: MappingSnapshot | None = None
) -> tuple[dict[str, list[dict]], set[FK]]:
    allowed = set(source.allowed_tables or [])
    if source.status != "active" or source.engine != "postgresql":
        raise DataSourceError("Graph source is unavailable")
    enterprise_mode = False
    if snapshot is None:
        if not eligible_source(source):
            raise DataSourceError("Graph source is unavailable")
        enterprise_mode = _is_enterprise_erp_source(source, allowed)
        if enterprise_mode:
            tables = _enterprise_erp_tables(allowed)
        else:
            tables = {
                name: {
                    "table": name,
                    "columns": {
                        c: c
                        for c in (s.key, s.code, s.name, *s.fields)
                        if c and (c == s.key or c not in {"factory_id", "customer_id"})
                    },
                }
                for name, s in TABLES.items()
                if name in allowed
            }
    else:
        tables = snapshot.tables
        if not isinstance(tables, dict) or not tables:
            raise DataSourceError("Graph mapping must contain at least one table")
        for logical, mapping in tables.items():
            if logical not in TABLES:
                raise DataSourceError(f"Unknown logical table {logical}")
            if (
                not isinstance(mapping, dict)
                or not isinstance(mapping.get("table"), str)
                or not isinstance(mapping.get("columns"), dict)
            ):
                raise DataSourceError(f"Invalid graph source mapping on {logical}")
            if mapping["table"] not in allowed:
                raise DataSourceError(f"Graph source table {mapping['table']} is not approved")
            spec = TABLES[logical]
            if spec.key not in mapping["columns"]:
                raise DataSourceError(f"Missing graph primary key mapping on {logical}")
            required = {c for c in (spec.code, spec.name) if c}
            if not mapping["columns"].keys() <= {spec.key, *required, *spec.fields} or not all(
                isinstance(name, str) and name for name in mapping["columns"].values()
            ):
                raise DataSourceError(f"Invalid graph column mapping on {logical}")
            if missing := required - mapping["columns"].keys():
                raise DataSourceError(
                    f"Missing graph column mapping on {logical}: {sorted(missing)}"
                )

    page_size = get_settings().sql_max_rows
    if page_size < 1:
        raise DataSourceError("Graph page size must be positive")
    async with source_transaction(source) as connection:
        keys = await connection.run_sync(_inspect_mapping, tables, snapshot is not None)
        quote = connection.dialect.identifier_preparer.quote_identifier
        rows = SourceRows(tables)
        for logical, mapping in tables.items():
            columns = mapping["columns"]
            key = TABLES[logical].key
            pk, table = quote(columns[key]), quote(mapping["table"])
            projection = ", ".join(
                f"{quote(value)} AS {quote(col)}" for col, value in columns.items()
            )
            result_rows = rows[logical] = []
            last_pk = None
            sample_cap = 220 if logical in {"suppliers", "materials", "customers"} else 120
            if enterprise_mode:
                limit = min(sample_cap, page_size)
            else:
                limit = page_size if snapshot is not None else page_size + 1
            while True:
                where = "" if last_pk is None else f" WHERE {pk} > :last_pk"
                sql = f"SELECT {projection} FROM {table}{where} ORDER BY {pk} LIMIT {limit}"
                guarded = validate_read_only_sql(sql, allowed, limit)
                result = await connection.execute(text(guarded.sql), {"last_pk": last_pk})
                page = [dict(row) for row in result.mappings()]
                result_rows.extend(page)
                if enterprise_mode or len(page) < limit:
                    break
                if snapshot is None:
                    raise DataSourceError(
                        f"Graph source table {logical} exceeds the {page_size}-row limit"
                    )
                last_pk = page[-1][key]
        if (
            snapshot is None
            and PURCHASE_ORDER_LINES in allowed
            and rows.get("purchase_orders")
            and rows.get("materials")
        ):
            await _read_purchase_lines(connection, rows, allowed, page_size)
        return rows, keys
