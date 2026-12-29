import asyncio
import hashlib
import json
from datetime import date, timedelta
from decimal import Decimal, InvalidOperation

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.exc import DBAPIError, SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.sql_guard import SQLGuardError
from app.models import DataSource
from app.modules.simulations.access import (
    SIMULATION_TABLES,
    simulation_source_permissions,
    source_supports_simulations,
)
from app.modules.simulations.models import SimulationRun
from app.modules.simulations.schemas import (
    InventoryOptions,
    InventoryRequest,
    SimulationMetrics,
    SimulationOptions,
    SimulationRequest,
)
from app.services.datasource import DataSourceError, execute_guarded_query

METRIC_VERSION = "purchase_order_on_time_v1"
FIXTURE_WINDOW_SQL = """
SELECT MIN(planned_date) AS start_date, MAX(planned_date) AS end_date
FROM purchase_orders
WHERE po_number IN ('PO-20260801', 'PO-20260802', 'PO-20260803',
                    'PO-20260804', 'PO-20260805', 'PO-20260806')
"""
BUSINESS_WINDOW_SQL = "SELECT MAX(planned_date) AS end_date FROM purchase_orders"
ORDER_FIELDS_SQL = """
SELECT p.po_number, s.supplier_code, p.planned_date, p.delivered_date
FROM purchase_orders p LEFT JOIN suppliers s ON s.supplier_id = p.supplier_id
"""
ORDERS_SQL = f"""{ORDER_FIELDS_SQL}
WHERE p.planned_date BETWEEN :start_date AND :end_date
ORDER BY p.po_number, s.supplier_code
"""


def is_demo_source(source: DataSource) -> bool:
    return (
        source.host == "demo-postgres"
        and source.port == 5432
        and source.database_name == "supplychain"
        and source.username == "supplymind_ro"
    )


async def list_sources(session: AsyncSession, tenant_id: str, required=SIMULATION_TABLES) -> list[DataSource]:
    sources = await session.scalars(
        select(DataSource)
        .where(
            DataSource.tenant_id == tenant_id,
            simulation_source_permissions(session, required),
        )
        .order_by(DataSource.created_at, DataSource.id)
    )
    return sorted(sources, key=lambda source: not is_demo_source(source))


async def select_source(
    session: AsyncSession, tenant_id: str, source_id: str | None, required=SIMULATION_TABLES
) -> DataSource:
    if source_id is not None:
        source = await session.scalar(
            select(DataSource).where(DataSource.id == source_id, DataSource.tenant_id == tenant_id)
        )
        if source is None:
            raise HTTPException(404, "数据源不存在")
        if source.engine != "postgresql":
            raise HTTPException(422, "情景推演使用兼容的 PostgreSQL 数据源")
        if not source_supports_simulations(source, required):
            raise HTTPException(403, "数据源已停用或未授权访问所需业务表")
        return source
    sources = await list_sources(session, tenant_id, required)
    if not sources:
        raise HTTPException(503, "当前组织没有已授权的 PostgreSQL 供应链数据源")
    if len(sources) == 1 or is_demo_source(sources[0]):
        return sources[0]
    raise HTTPException(422, "请选择数据源")


async def confirm_source(session: AsyncSession, source: DataSource, required=SIMULATION_TABLES) -> None:
    # Lock this permission check until the caller commits the new snapshot.
    current = await session.scalar(
        select(DataSource)
        .where(DataSource.id == source.id, DataSource.tenant_id == source.tenant_id)
        .execution_options(populate_existing=True)
        .with_for_update(read=True)
    )
    if current is None or not source_supports_simulations(current, required):
        raise HTTPException(403, "读取期间数据源权限发生变化，请重新选择")


async def read_source(
    source: DataSource, sql: str, params: dict[str, object] | None = None, *,
    include_overflow_row: bool = False,
) -> list[dict]:
    try:
        async with asyncio.timeout(get_settings().sql_timeout_seconds):
            _, rows = await execute_guarded_query(
                source, sql, params,
                postgres_read_only=True,
                include_overflow_row=include_overflow_row,
            )
    except (DataSourceError, SQLAlchemyError, SQLGuardError, TimeoutError, OSError) as exc:
        code = getattr(exc.orig, "sqlstate", None) if isinstance(exc, DBAPIError) else None
        if code in {"42P01", "42703", "42804", "42883"}:
            raise HTTPException(422, "业务表缺少必需字段，或字段类型不兼容") from exc
        if code == "42501":
            raise HTTPException(403, "数据库账号没有读取所需业务表的权限") from exc
        raise HTTPException(503, "无法读取 PostgreSQL 数据源，请检查连接后重试") from exc
    return rows


def normalize_date(value: object) -> date | None:
    if value is None or type(value) is date:
        return value
    if isinstance(value, str):
        try:
            return date.fromisoformat(value)
        except ValueError:
            pass
    raise HTTPException(422, "采购订单计划和实际交付日期必须是日期字段")


async def get_options(source: DataSource) -> SimulationOptions:
    await read_source(source, f"{ORDER_FIELDS_SQL} LIMIT 0")
    limit = get_settings().sql_max_rows
    suppliers = await read_source(
        source,
        f"SELECT supplier_code, supplier_name FROM suppliers ORDER BY supplier_code LIMIT {limit + 1}",
        include_overflow_row=True,
    )
    if len(suppliers) > limit:
        raise HTTPException(422, "供应商数量超出读取上限，请使用范围更小的数据源")
    if any(not isinstance(row[key], str) or not row[key].strip()
           for row in suppliers for key in ("supplier_code", "supplier_name")):
        raise HTTPException(422, "供应商编码和名称必须是非空文本字段")
    if len({row["supplier_code"] for row in suppliers}) != len(suppliers):
        raise HTTPException(422, "数据源的供应商编码存在重复")
    demo = is_demo_source(source)
    window = (await read_source(source, FIXTURE_WINDOW_SQL if demo else BUSINESS_WINDOW_SQL))[0]
    end_date = normalize_date(window["end_date"])
    window_days = 1 if source.database_name == "enterprise_erp" else 29
    start_date = normalize_date(window["start_date"]) if demo else (
        date.fromordinal(max(1, end_date.toordinal() - window_days))
        if end_date else None
    )
    return SimulationOptions(
        data_source_id=source.id,
        data_source_name=source.name,
        suppliers=suppliers,
        default_start_date=start_date,
        default_end_date=end_date,
    )


def calculate_metrics(orders: list[dict], request: SimulationRequest) -> SimulationMetrics:
    delivered = baseline = simulated = affected = 0
    for order in orders:
        if order["delivered_date"] is None:
            continue
        delivered += 1
        slack_days = (
            date.fromisoformat(order["planned_date"]) - date.fromisoformat(order["delivered_date"])
        ).days
        delay = request.delay_days if order["supplier_code"] == request.supplier_code else 0
        affected += delay > 0
        baseline += slack_days >= 0
        simulated += slack_days >= delay

    def rate(count: int) -> float | None:
        return round(count * 100 / delivered, 2) if delivered else None

    return SimulationMetrics(
        order_count=len(orders),
        delivered_count=delivered,
        unfulfilled_count=len(orders) - delivered,
        baseline_on_time_count=baseline,
        simulated_on_time_count=simulated,
        baseline_on_time_rate=rate(baseline),
        simulated_on_time_rate=rate(simulated),
        delta_percentage_points=rate(simulated - baseline),
        affected_delivered_count=affected,
        newly_late_count=baseline - simulated,
    )


async def build_simulation(
    source: DataSource, request: SimulationRequest, user_id: str
) -> SimulationRun:
    suppliers = await read_source(
        source,
        "SELECT supplier_name FROM suppliers WHERE supplier_code = :supplier_code LIMIT 2",
        {"supplier_code": request.supplier_code},
        include_overflow_row=True,
    )
    if not suppliers:
        raise HTTPException(422, "供应商不存在于当前 PostgreSQL 数据源")
    if len(suppliers) != 1 or not isinstance(suppliers[0]["supplier_name"], str):
        raise HTTPException(422, "供应商编码重复或名称字段不兼容")
    row_limit = min(get_settings().sql_max_rows, 500)
    rows = await read_source(
        source,
        f"{ORDERS_SQL} LIMIT {row_limit + 1}",
        {"start_date": request.start_date, "end_date": request.end_date},
        include_overflow_row=True,
    )
    if len(rows) > row_limit:
        raise HTTPException(422, "时间范围内采购订单过多，请缩小日期范围")
    if any(not isinstance(row[key], str) or not row[key].strip()
           for row in rows for key in ("po_number", "supplier_code")):
        raise HTTPException(422, "采购订单编号或供应商关联不完整")
    if len({row["po_number"] for row in rows}) != len(rows):
        raise HTTPException(422, "数据源的采购订单编号存在重复")
    orders = []
    for row in rows:
        planned = normalize_date(row["planned_date"])
        delivered = normalize_date(row["delivered_date"])
        if planned is None:
            raise HTTPException(422, "采购订单缺少计划交付日期")
        orders.append({
            **row, "planned_date": planned.isoformat(),
            "delivered_date": delivered.isoformat() if delivered else None,
        })
    snapshot = json.dumps([source.id, orders], sort_keys=True, separators=(",", ":"))
    return SimulationRun(
        tenant_id=source.tenant_id,
        created_by=user_id,
        data_source_id=source.id,
        data_source_name=source.name,
        metric_version=METRIC_VERSION,
        snapshot_id=hashlib.sha256(snapshot.encode()).hexdigest(),
        snapshot_orders=orders,
        parameters={
            **request.model_dump(mode="json", exclude={"data_source_id"}),
            "supplier_name": suppliers[0]["supplier_name"],
        },
        result=calculate_metrics(orders, request).model_dump(),
    )


async def inventory_options(source: DataSource, factory: str | None) -> InventoryOptions:
    limit = get_settings().sql_max_rows
    factories = await read_source(
        source,
        f"SELECT DISTINCT factory FROM inventory_balances ORDER BY factory LIMIT {limit + 1}",
        include_overflow_row=True,
    )
    selected = factory or (factories[0]["factory"] if factories else None)
    materials = await read_source(
        source,
        f"""
        SELECT m.material_code, m.material_name, MAX(b.snapshot_date) AS latest_snapshot_date
        FROM inventory_balances b JOIN materials m ON m.material_id = b.material_id
        WHERE b.factory = :factory GROUP BY m.material_code, m.material_name
        ORDER BY m.material_code LIMIT {limit + 1}
        """,
        {"factory": selected},
        include_overflow_row=True,
    )
    if max(len(factories), len(materials)) > limit:
        raise HTTPException(422, "可选工厂或物料超出读取上限")
    return InventoryOptions(
        data_source_id=source.id,
        factories=[row["factory"] for row in factories],
        materials=materials,
    )


def quantity(value: object) -> Decimal:
    try:
        number = Decimal(str(value))
    except InvalidOperation as exc:
        raise HTTPException(422, "库存和需求数量必须是非负数值") from exc
    if not number.is_finite() or number < 0:
        raise HTTPException(422, "库存和需求数量必须是非负数值")
    return number


def decimal_text(value: Decimal) -> str:
    whole, _, fraction = format(value, "f").partition(".")
    fraction = fraction.rstrip("0")
    return f"{whole}.{fraction}" if fraction else whole


async def build_inventory(
    source: DataSource, request: InventoryRequest, user_id: str
) -> SimulationRun:
    limit = get_settings().sql_max_rows
    try:
        end = request.as_of_date + timedelta(days=request.forecast_days)
    except OverflowError as exc:
        raise HTTPException(422, "预测窗口超出有效日期范围") from exc
    # One statement pins stock, material and confirmed demand to one database snapshot.
    rows = await read_source(
        source,
        f"""
        WITH opening AS (
            SELECT b.inventory_id, b.quantity AS opening_quantity, b.snapshot_date, b.factory,
                   m.material_id, m.material_name, m.material_code, m.safety_stock
            FROM inventory_balances b JOIN materials m ON m.material_id = b.material_id
            WHERE m.material_code = :material AND b.factory = :factory AND b.snapshot_date = :as_of
            ORDER BY b.inventory_id DESC LIMIT 1
        )
        SELECT o.*, d.demand_plan_id, d.demand_date, d.quantity AS planned_quantity
        FROM opening o LEFT JOIN material_demand_plans d
          ON d.material_id = o.material_id AND d.factory = o.factory AND d.status = 'confirmed'
         AND d.demand_date > :as_of AND d.demand_date <= :end_date
        ORDER BY d.demand_date, d.demand_plan_id LIMIT {limit + 1}
        """,
        {
            "material": request.material_code,
            "factory": request.factory,
            "as_of": request.as_of_date,
            "end_date": end,
        },
        include_overflow_row=True,
    )
    if not rows:
        raise HTTPException(422, "所选日期没有匹配的工厂物料库存快照")
    if len(rows) > limit:
        raise HTTPException(422, "需求记录过多，请缩小预测日期范围")
    first = rows[0]
    opening, safety = quantity(first["opening_quantity"]), quantity(first["safety_stock"])
    records = [
        {
            "demand_plan_id": str(row["demand_plan_id"]),
            "demand_date": str(row["demand_date"]),
            "quantity": decimal_text(quantity(row["planned_quantity"])),
            "status": "confirmed",
        }
        for row in rows
        if row["demand_plan_id"] is not None
    ]
    demand = sum((Decimal(item["quantity"]) for item in records), Decimal(0))

    def scenario(amount: Decimal) -> dict:
        available = max(Decimal(0), opening - amount)
        return {
            "demand": decimal_text(amount),
            "available": decimal_text(available),
            "unfilled": decimal_text(max(Decimal(0), amount - opening)),
            "safety_gap": decimal_text(max(Decimal(0), safety - available)),
        }

    snapshot = {
        "material": {
            "material_id": str(first["material_id"]),
            "material_code": first["material_code"],
            "material_name": first["material_name"],
            "safety_stock": decimal_text(safety),
        },
        "stock": {
            "inventory_id": str(first["inventory_id"]),
            "factory": first["factory"],
            "snapshot_date": str(first["snapshot_date"]),
            "quantity": decimal_text(opening),
        },
        "demand_records": records,
        "forecast_end_date": end.isoformat(),
    }
    encoded = json.dumps([source.id, snapshot], sort_keys=True, separators=(",", ":")).encode()
    return SimulationRun(
        kind="inventory",
        tenant_id=source.tenant_id,
        created_by=user_id,
        data_source_id=source.id,
        data_source_name=source.name,
        metric_version="inventory_demand_v1",
        snapshot_id=hashlib.sha256(encoded).hexdigest(),
        inventory_snapshot=snapshot,
        snapshot_orders=[],
        parameters=request.model_dump(mode="json", exclude={"data_source_id"}),
        result={
            "opening_quantity": decimal_text(opening),
            "safety_stock": decimal_text(safety),
            "demand_record_count": len(records),
            "baseline": scenario(demand),
            "simulated": scenario(demand * (1 + request.demand_change_percent / 100)),
        },
    )
