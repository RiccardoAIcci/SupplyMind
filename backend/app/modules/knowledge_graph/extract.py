import re
from dataclasses import dataclass
from datetime import date, datetime
from decimal import Decimal
from uuid import UUID


@dataclass(frozen=True)
class MappingSnapshot:
    version: int
    tables: dict


class SourceRows(dict[str, list[dict]]):
    """Keep physical source mappings alongside the normalized graph rows."""

    def __init__(self, tables: dict):
        super().__init__()
        self.tables = tables
        self.purchase_order_lines: list[dict] = []


@dataclass(frozen=True)
class Table:
    key: str
    kind: str
    domain: str
    code: str | None = None
    name: str | None = None
    fields: tuple[str, ...] = ()


TABLES = {
    "factories": Table(
        "factory_id", "factory", "production", "factory_code", "factory_name", ("region",)
    ),
    "customers": Table(
        "customer_id", "customer", "sales", "customer_code", "customer_name", ("country",)
    ),
    "suppliers": Table(
        "supplier_id", "supplier", "procurement", "supplier_code", "supplier_name", ("region",)
    ),
    "purchase_orders": Table(
        "purchase_order_id",
        "purchase_order",
        "procurement",
        "po_number",
        fields=("supplier_id", "factory_id", "material_id", "planned_date", "delivered_date", "status"),
    ),
    "materials": Table(
        "material_id",
        "material",
        "inventory",
        "material_code",
        "material_name",
        ("product_line", "safety_stock"),
    ),
    "inventory_balances": Table(
        "inventory_id",
        "inventory_balance",
        "inventory",
        fields=("material_id", "factory", "factory_id", "quantity", "snapshot_date"),
    ),
    "production_work_orders": Table(
        "work_order_id",
        "work_order",
        "production",
        "order_number",
        fields=(
            "factory",
            "factory_id",
            "product_line",
            "planned_quantity",
            "completed_quantity",
            "planned_date",
        ),
    ),
    "quality_inspections": Table(
        "inspection_id",
        "inspection",
        "quality",
        fields=("work_order_id", "inspected_quantity", "passed_quantity", "inspected_at"),
    ),
    "sales_orders": Table(
        "sales_order_id",
        "sales_order",
        "sales",
        "order_number",
        fields=(
            "factory",
            "factory_id",
            "customer_id",
            "product_line",
            "ordered_quantity",
            "delivered_quantity",
            "promised_date",
            "delivered_date",
        ),
    ),
    "delivery_plans": Table(
        "delivery_plan_id",
        "delivery_plan",
        "delivery",
        fields=("sales_order_id", "planned_date", "actual_date"),
    ),
}

TYPE_LABELS = {
    "supplier": "供应商",
    "purchase_order": "采购订单",
    "material": "物料",
    "inventory_balance": "库存快照",
    "work_order": "生产工单",
    "inspection": "质检记录",
    "sales_order": "销售订单",
    "delivery_plan": "交付计划",
    "factory": "工厂",
    "customer": "客户",
    "product_line": "产品线",
    "region": "地区",
    "metric": "指标",
}
RELATION_LABELS = {
    "ordered_from": "采购自",
    "stock_of": "对应物料",
    "inspection_of": "检验工单",
    "delivery_for": "交付销售订单",
    "at_factory": "所属工厂",
    "sold_to": "销售给客户",
    "ordered_material": "采购物料",
    "in_product_line": "归属产品线",
    "in_region": "所在地区",
    "metric_applies_to": "指标适用范围",
}
FK_RELATIONS = {
    ("purchase_orders", "supplier_id", "suppliers", "supplier_id"): "ordered_from",
    ("purchase_orders", "factory_id", "factories", "factory_id"): "at_factory",
    ("purchase_orders", "material_id", "materials", "material_id"): "ordered_material",
    ("inventory_balances", "material_id", "materials", "material_id"): "stock_of",
    ("inventory_balances", "factory_id", "factories", "factory_id"): "at_factory",
    ("production_work_orders", "factory_id", "factories", "factory_id"): "at_factory",
    (
        "quality_inspections",
        "work_order_id",
        "production_work_orders",
        "work_order_id",
    ): "inspection_of",
    ("sales_orders", "factory_id", "factories", "factory_id"): "at_factory",
    ("sales_orders", "customer_id", "customers", "customer_id"): "sold_to",
    ("delivery_plans", "sales_order_id", "sales_orders", "sales_order_id"): "delivery_for",
}
DIMENSION_RELATIONS = {
    "factory": "at_factory",
    "product_line": "in_product_line",
    "region": "in_region",
}
DOMAINS = ("procurement", "inventory", "production", "quality", "delivery", "sales")
CODED_NODE_TYPES = frozenset(spec.kind for spec in TABLES.values() if spec.code)
BUSINESS_CODE = re.compile(r"[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)+")
FK = tuple[str, str, str, str]
PURCHASE_ORDER_LINES = "purchase_order_lines"


def json_value(value):
    if isinstance(value, (date, datetime)):
        return value.isoformat()
    if isinstance(value, (Decimal, UUID)):
        return str(value)
    return value


def edge(id_from: str, id_to: str, relation: str, provenance: dict) -> dict:
    return {
        "id": f"{id_from}|{relation}|{id_to}",
        "from_id": id_from,
        "to_id": id_to,
        "relation": relation,
        "label": RELATION_LABELS[relation],
        "provenance": provenance,
    }


def extract_graph(
    rows: dict[str, list[dict]], foreign_keys: set[FK], *, snapshot: MappingSnapshot | None = None
) -> tuple[list[dict], list[dict]]:
    tables = rows.tables if isinstance(rows, SourceRows) else {}

    def proof(table: str, row_key: dict, column: str, value) -> dict:
        record = {
            "table": table,
            "row_key": {key: json_value(val) for key, val in row_key.items()},
            "column": column,
            "value": json_value(value),
        }
        mapping = snapshot.tables[table] if snapshot is not None else tables.get(table)
        if mapping is not None:
            columns = mapping["columns"]
            record.update(
                table=mapping["table"],
                row_key={columns[key]: json_value(val) for key, val in row_key.items()},
                column=columns[column],
            )
        if snapshot is not None:
            record["mapping_version"] = snapshot.version
        return record

    def _safe_prop(value):
        cleaned = json_value(value)
        if isinstance(cleaned, str):
            from app.services.redaction import redact_text, resolve_redaction_policy

            policy = resolve_redaction_policy()
            if policy["enabled"] and policy["mask_sql_results"]:
                cleaned, _ = redact_text(cleaned, policy=policy)
        return cleaned

    nodes: dict[str, dict] = {}
    edges: list[dict] = []
    for table, records in rows.items():
        spec = TABLES[table]
        for row in records:
            identifier = f"{spec.kind}:{row[spec.key]}"
            code = (
                str(row[spec.code]) if spec.code else f"{TYPE_LABELS[spec.kind]} #{row[spec.key]}"
            )
            row_key = {spec.key: row[spec.key]}
            raw_label = str(row[spec.name] or code) if spec.name else code
            nodes[identifier] = {
                "id": identifier,
                "type": spec.kind,
                "code": code,
                "label": _safe_prop(raw_label),
                "domains": [spec.domain],
                "properties": {
                    field: _safe_prop(row[field]) for field in spec.fields if field in row
                },
                "provenance": [
                    {
                        **proof(table, row_key, spec.code or spec.key, _safe_prop(row[spec.code or spec.key])),
                        "domain": spec.domain,
                    }
                ],
            }
            for column, relation in DIMENSION_RELATIONS.items():
                value = row.get(column)
                if not isinstance(value, str) or not value.strip():
                    continue
                dimension_id = f"{column}:{value}"
                provenance = proof(table, row_key, column, value)
                dimension = nodes.get(dimension_id)
                if dimension is None:
                    dimension = nodes[dimension_id] = {
                        "id": dimension_id,
                        "type": column,
                        "code": value,
                        "label": value,
                        "domains": [],
                        "properties": {},
                        "provenance": [],
                    }
                if spec.domain not in dimension["domains"]:
                    dimension["domains"].append(spec.domain)
                dimension["provenance"].append({**provenance, "domain": spec.domain})
                edges.append(edge(identifier, dimension_id, relation, provenance))
    for fk, relation in FK_RELATIONS.items():
        if fk not in foreign_keys:
            continue
        table, column, target, _ = fk
        spec = TABLES[table]
        for row in rows.get(table, []):
            value = row.get(column)
            if value is None:
                continue
            id_from = f"{spec.kind}:{row[spec.key]}"
            id_to = f"{TABLES[target].kind}:{value}"
            if id_to in nodes:
                edges.append(
                    edge(
                        id_from,
                        id_to,
                        relation,
                        proof(table, {spec.key: row[spec.key]}, column, value),
                    )
                )
    if snapshot is None and isinstance(rows, SourceRows) and rows.purchase_order_lines:
        existing = {item["id"] for item in edges}
        for line in rows.purchase_order_lines:
            id_from = f"purchase_order:{line['purchase_order_id']}"
            id_to = f"material:{line['material_id']}"
            if id_from in nodes and id_to in nodes:
                relation = edge(
                    id_from, id_to, "ordered_material",
                    proof(PURCHASE_ORDER_LINES, line["row_key"], "material_id", line["material_id"]),
                )
                if relation["id"] not in existing:
                    edges.append(relation)
                    existing.add(relation["id"])
    return list(nodes.values()), edges
