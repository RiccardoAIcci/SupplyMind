import asyncio
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from typing import Any

from sqlalchemy import select
from sqlalchemy.exc import OperationalError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.distributed_lock import acquire_distributed_lock, get_redis_client
from app.models import Dashboard, DataSource
from app.modules.dashboards.repository import get_dashboard, save_dashboard
from app.services.datasource import (
    DataSourceError,
    execute_guarded_queries_batch,
    execute_guarded_query,
)


def repair_legacy_text(value: Any) -> Any:
    if not isinstance(value, str) or not any(
        marker in value for marker in ("Ã", "Â", "ä¸", "å·", "æ", "éƒ", "è‹")
    ):
        return value
    try:
        raw = bytearray()
        for ch in value:
            code = ord(ch)
            if code <= 0xFF:
                raw.append(code)
            else:
                raw.extend(ch.encode("cp1252"))
        return bytes(raw).decode("utf-8")
    except (UnicodeEncodeError, UnicodeDecodeError):
        return value


def _is_enterprise_erp(source: DataSource) -> bool:
    allowed = set(source.allowed_tables or [])
    return source.database_name == "enterprise_erp" or (
        "factories" in allowed and "inventory_ledger" in allowed and "inventory_balances" not in allowed
    )


def _is_retail_source(source: DataSource) -> bool:
    allowed = set(source.allowed_tables or [])
    return source.database_name == "online_retail" or (
        "retail_transactions" in allowed and "production_work_orders" not in allowed
    )


def is_dashboard_compatible_source(source: DataSource) -> bool:
    if source.status != "active":
        return False
    allowed = set(source.allowed_tables or [])
    if _is_retail_source(source):
        return "retail_transactions" in allowed
    if _is_enterprise_erp(source):
        return {
            "factories",
            "production_work_orders",
            "inventory_ledger",
            "materials",
            "quality_inspections",
            "sales_orders",
            "purchase_orders",
            "suppliers",
        }.issubset(allowed)
    return {
        "production_work_orders",
        "inventory_balances",
        "materials",
        "quality_inspections",
        "sales_orders",
        "purchase_orders",
    }.issubset(allowed)


async def select_dashboard_source(
    session: AsyncSession, tenant_id: str, data_source_id: str | None = None
) -> tuple[DataSource, list[DataSource]]:
    sources = list(
        await session.scalars(
            select(DataSource)
            .where(DataSource.tenant_id == tenant_id, DataSource.status == "active")
            .order_by(DataSource.created_at, DataSource.id)
        )
    )
    compatible = [s for s in sources if is_dashboard_compatible_source(s)]
    if data_source_id:
        chosen = next((s for s in sources if s.id == data_source_id), None)
        if not chosen or not is_dashboard_compatible_source(chosen):
            raise DataSourceError("所选数据源不支持运营大屏展示或不可用")
        return chosen, compatible
    if not compatible:
        if sources:
            raise DataSourceError("数据源白名单缺少大屏所需业务表")
        raise DataSourceError("没有可用的真实数据源，无法生成大屏")
    preferred = sorted(
        compatible,
        key=lambda s: (
            0 if s.host == "demo-postgres" and s.database_name == "supplychain"
            else 1 if s.database_name == "supplychain"
            else 2 if _is_enterprise_erp(s)
            else 3
        ),
    )
    return preferred[0], compatible


def _coerce_date(value: Any) -> date | None:
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    if isinstance(value, str):
        try:
            return date.fromisoformat(value[:10])
        except ValueError:
            return None
    return None


async def _latest_anchor_date(
    source: DataSource, sql: str, fallback: date
) -> date:
    """Anchor rolling dashboard windows to the latest available historical date."""
    try:
        _, rows = await execute_guarded_query(source, sql)
    except Exception:
        return fallback
    max_date = _coerce_date(rows[0].get("max_date")) if rows else None
    return min(fallback, max_date) if max_date else fallback


async def _live_payload(
    session: AsyncSession, tenant_id: str, filters: dict[str, str | None]
) -> dict[str, Any]:
    source, _ = await select_dashboard_source(session, tenant_id, filters.get("data_source_id"))
    erp_mode = _is_enterprise_erp(source)
    retail_mode = _is_retail_source(source)
    factory = filters.get("factory")
    product_line = filters.get("product_line")
    period_days = {"7d": 7, "30d": 30, "90d": 90}.get(filters.get("period") or "30d", 30)
    today = datetime.now(UTC).date()

    def clean_row(row: dict[str, Any]) -> dict[str, Any]:
        return {
            key: (
                float(value)
                if isinstance(value, Decimal)
                else value.isoformat()
                if isinstance(value, datetime)
                else repair_legacy_text(value)
            )
            for key, value in row.items()
        }

    if retail_mode:
        try:
            max_rows = await execute_guarded_query(
                source, "SELECT MAX(invoice_at) AS max_date FROM retail_transactions"
            )
        except (OSError, OperationalError) as exc:
            raise DataSourceError("大屏数据源暂不可用") from exc
        end_dt = _coerce_date(max_rows[1][0].get("max_date")) if max_rows[1] else today
        end_dt = min(today, end_dt) if end_dt else today
        start_dt = end_dt - timedelta(days=period_days)
        where_parts = ["CAST(invoice_at AS DATE) BETWEEN :start_dt AND :end_dt"]
        params: dict[str, object] = {"start_dt": start_dt, "end_dt": end_dt}
        if factory:
            where_parts.append("country = :country")
            params["country"] = factory
        where_sql = " WHERE " + " AND ".join(where_parts)
        batch = await execute_guarded_queries_batch(
            source,
            [
                (
                    f"SELECT COUNT(*) AS tx_count, COUNT(DISTINCT invoice_no) AS order_count, "
                    f"COUNT(DISTINCT stock_code) AS sku_count, COUNT(DISTINCT country) AS country_count, "
                    f"COALESCE(SUM(quantity * unit_price), 0) AS revenue FROM retail_transactions{where_sql}",
                    params,
                ),
                (
                    f"SELECT TO_CHAR(CAST(invoice_at AS DATE), 'YYYY-MM-DD') AS day, "
                    f"ROUND(COALESCE(SUM(quantity * unit_price), 0), 2) AS rate "
                    f"FROM retail_transactions{where_sql} GROUP BY CAST(invoice_at AS DATE) ORDER BY day",
                    params,
                ),
                (
                    f"SELECT country AS factory, ROUND(COALESCE(SUM(quantity * unit_price), 0), 2) AS rate "
                    f"FROM retail_transactions{where_sql} GROUP BY country ORDER BY rate DESC LIMIT 10",
                    params,
                ),
                (
                    f"SELECT country, COUNT(*) AS transaction_rows, COALESCE(SUM(quantity * unit_price), 0) AS net_transaction_value "
                    f"FROM retail_transactions{where_sql} GROUP BY country ORDER BY net_transaction_value DESC LIMIT 5",
                    params,
                ),
            ],
        )
        summary = batch[0][1][0] if batch[0][1] else {}
        trend_rows = [clean_row(r) for r in batch[1][1]]
        market_rank = [clean_row(r) for r in batch[2][1]]
        top_markets = [clean_row(r) for r in batch[3][1]]
        return {
            "delivery_metric_version": "delivered-orders-v1",
            "cards": [
                {"label": "交易流水数", "value": f"{int(summary.get('tx_count') or 0):,}", "change": "实时"},
                {"label": "订单数", "value": f"{int(summary.get('order_count') or 0):,}", "change": "实时"},
                {"label": "在售 SKU", "value": f"{int(summary.get('sku_count') or 0):,}", "change": "实时"},
                {"label": "覆盖国家", "value": str(int(summary.get("country_count") or 0)), "change": "实时"},
                {"label": "净销售额", "value": f"{float(summary.get('revenue') or 0):,.2f}", "change": "实时"},
            ],
            "trend": [{"month": r.get("day"), "rate": float(r.get("rate") or 0)} for r in trend_rows],
            "rankings": {"factories": market_rank, "product_lines": [], "suppliers": []},
            "anomalies": [],
            "retail": {
                "source": "UCI Online Retail II",
                "transaction_rows": int(summary.get("tx_count") or 0),
                "order_count": int(summary.get("order_count") or 0),
                "sku_count": int(summary.get("sku_count") or 0),
                "country_count": int(summary.get("country_count") or 0),
                "net_transaction_value": float(summary.get("revenue") or 0),
                "top_markets": top_markets,
            },
        }

    try:
        anchor_results = await execute_guarded_queries_batch(
            source,
            [
                ("SELECT MAX(planned_date) AS max_date FROM production_work_orders WHERE planned_date <= CURRENT_DATE", None),
                ("SELECT MAX(planned_date) AS max_date FROM purchase_orders WHERE planned_date <= CURRENT_DATE", None),
            ],
        )
    except (OSError, OperationalError) as exc:
        raise DataSourceError("大屏数据源暂不可用") from exc
    prod_max = _coerce_date(anchor_results[0][1][0].get("max_date")) if anchor_results[0][1] else None
    po_max = _coerce_date(anchor_results[1][1][0].get("max_date")) if anchor_results[1][1] else None
    prod_end = min(today, prod_max) if prod_max else today
    prod_start = prod_end - timedelta(days=period_days)
    po_end = min(today, po_max) if po_max else today
    po_start = po_end - timedelta(days=period_days)

    def clause(alias: str, fields: list[str]) -> tuple[str, dict[str, object]]:
        parts, params = [], {}
        if factory:
            if erp_mode:
                parts.append("f.factory_name = :factory")
            else:
                parts.append(f"{alias}.factory = :factory")
            params["factory"] = factory
        if product_line and "product_line" in fields:
            parts.append(f"{alias}.product_line = :product_line")
            params["product_line"] = product_line
        return (" WHERE " + " AND ".join(parts)) if parts else "", params

    prod_where, prod_params = clause("p", ["product_line"])
    prod_params = {**prod_params, "prod_start": prod_start, "prod_end": prod_end}
    date_predicate = "p.planned_date BETWEEN :prod_start AND :prod_end"
    prod_where = f" WHERE {date_predicate}" + (
        " AND " + prod_where.removeprefix(" WHERE ") if prod_where else ""
    )
    delivery_rate = (
        "COALESCE(SUM(CASE WHEN po.delivered_date <= po.planned_date THEN 1 ELSE 0 END), 0) "
        "* 100.0 / NULLIF(COUNT(po.delivered_date), 0)"
    )
    delivery_params: dict[str, object] = {"po_start": po_start, "po_end": po_end}
    delivery_window = " WHERE po.planned_date BETWEEN :po_start AND :po_end"
    factory_join = " JOIN factories f ON f.factory_id = p.factory_id" if erp_mode else ""
    factory_col = "f.factory_name" if erp_mode else "p.factory"
    inventory_sql = (
        "SELECT COUNT(*) AS risk_count FROM ("
        "SELECT DISTINCT ON (material_id, factory_id) material_id, available_qty "
        "FROM inventory_ledger ORDER BY material_id, factory_id, snapshot_date DESC"
        ") i JOIN materials m ON m.material_id = i.material_id WHERE i.available_qty < m.safety_stock"
        if erp_mode
        else "SELECT COUNT(*) AS risk_count FROM inventory_balances i JOIN materials m ON m.material_id = i.material_id WHERE i.quantity < m.safety_stock"
    )
    fulfillment_sql = (
        "SELECT COALESCE(SUM(CASE WHEN delivered_date IS NOT NULL THEN quantity ELSE 0 END), 0) * 100.0 / NULLIF(SUM(quantity), 0) AS rate FROM sales_orders"
        if erp_mode
        else "SELECT COALESCE(SUM(delivered_quantity), 0) * 100.0 / NULLIF(SUM(ordered_quantity), 0) AS rate FROM sales_orders"
    )
    queries = {
        "production": f"SELECT COALESCE(SUM(p.completed_quantity), 0) * 100.0 / NULLIF(SUM(p.planned_quantity), 0) AS rate FROM production_work_orders p{factory_join}{prod_where}",
        "inventory": inventory_sql,
        "quality": "SELECT COALESCE(SUM(q.passed_quantity), 0) * 100.0 / NULLIF(SUM(q.inspected_quantity), 0) AS rate FROM quality_inspections q",
        "delivery": (
            f"SELECT {delivery_rate} AS rate, COUNT(po.delivered_date) AS delivered_count, "
            "COUNT(*) - COUNT(po.delivered_date) AS undelivered_count FROM purchase_orders po"
            + delivery_window
        ),
        "fulfillment": fulfillment_sql,
    }
    date_label = (
        "TO_CHAR(p.planned_date, 'YYYY-MM-DD')"
        if source.engine == "postgresql"
        else "DATE_FORMAT(p.planned_date, '%Y-%m-%d')"
    )
    trend_sql = f"SELECT {date_label} AS day, COALESCE(SUM(p.completed_quantity), 0) * 100.0 / NULLIF(SUM(p.planned_quantity), 0) AS rate FROM production_work_orders p{factory_join}{prod_where} GROUP BY p.planned_date ORDER BY p.planned_date"
    factory_sql = f"SELECT {factory_col} AS factory, COALESCE(SUM(p.completed_quantity), 0) * 100.0 / NULLIF(SUM(p.planned_quantity), 0) AS rate FROM production_work_orders p{factory_join}{prod_where} GROUP BY {factory_col} ORDER BY rate DESC"
    product_sql = f"SELECT p.product_line, COALESCE(SUM(p.completed_quantity), 0) * 100.0 / NULLIF(SUM(p.planned_quantity), 0) AS rate FROM production_work_orders p{factory_join}{prod_where} GROUP BY p.product_line ORDER BY rate DESC"
    supplier_limit = " LIMIT 12" if erp_mode else ""
    supplier_sql = (
        "SELECT s.supplier_name, COUNT(*) AS order_count, COUNT(po.delivered_date) AS delivered_count, "
        "COUNT(*) - COUNT(po.delivered_date) AS undelivered_count, "
        f"{delivery_rate} AS rate FROM purchase_orders po JOIN suppliers s ON s.supplier_id = po.supplier_id"
        + delivery_window
        + " GROUP BY s.supplier_name ORDER BY CASE WHEN COUNT(po.delivered_date) = 0 THEN 1 ELSE 0 END, rate DESC"
        + supplier_limit
    )
    batch_specs = [
        (queries["production"], prod_params),
        (queries["inventory"], None),
        (queries["quality"], None),
        (queries["delivery"], delivery_params),
        (queries["fulfillment"], None),
        (trend_sql, prod_params),
        (factory_sql, prod_params),
        (product_sql, prod_params),
        (supplier_sql, delivery_params),
    ]
    retail_source = await session.scalar(
        select(DataSource).where(
            DataSource.tenant_id == tenant_id,
            DataSource.host == "retail-postgres",
            DataSource.status == "active",
        )
    )
    retail_cache_key = f"supplymind:dashboard:{tenant_id}:retail"

    async def load_retail() -> dict[str, Any] | None:
        if not retail_source or "retail_transactions" not in set(retail_source.allowed_tables or []):
            return None
        cached_retail = await _redis_payload(retail_cache_key)
        if cached_retail and "retail" in cached_retail:
            return cached_retail["retail"]
        retail_summary_sql = """
            SELECT COUNT(*) AS transaction_rows, COUNT(DISTINCT invoice_no) AS order_count,
              COUNT(DISTINCT stock_code) AS sku_count, COUNT(DISTINCT country) AS country_count,
              MIN(invoice_at) AS first_transaction_at, MAX(invoice_at) AS last_transaction_at,
              COALESCE(SUM(quantity * unit_price), 0) AS net_transaction_value
            FROM retail_transactions
        """
        retail_recent_sql = """
            WITH latest AS (SELECT MAX(invoice_at) AS end_at FROM retail_transactions)
            SELECT COUNT(*) AS transaction_rows,
              COALESCE(SUM(quantity * unit_price), 0) AS net_transaction_value,
              MIN(invoice_at) AS start_at, MAX(invoice_at) AS end_at
            FROM retail_transactions, latest
            WHERE invoice_at >= latest.end_at - INTERVAL '30 days'
        """
        retail_markets_sql = """
            WITH latest AS (SELECT MAX(invoice_at) AS end_at FROM retail_transactions)
            SELECT country, COUNT(*) AS transaction_rows,
              COALESCE(SUM(quantity * unit_price), 0) AS net_transaction_value
            FROM retail_transactions, latest
            WHERE invoice_at >= latest.end_at - INTERVAL '30 days'
            GROUP BY country
            ORDER BY net_transaction_value DESC
            LIMIT 3
        """
        try:
            retail_batch = await execute_guarded_queries_batch(
                retail_source,
                [
                    (retail_summary_sql, None),
                    (retail_recent_sql, None),
                    (retail_markets_sql, None),
                ],
            )
            retail_rows, recent_rows, market_rows = (
                retail_batch[0][1],
                retail_batch[1][1],
                retail_batch[2][1],
            )
        except Exception:
            retail_rows, recent_rows, market_rows = [], [], []
        summary = retail_rows[0] if retail_rows else {}
        recent = recent_rows[0] if recent_rows else {}
        result = {
            "source": "UCI Online Retail II",
            "transaction_rows": int(summary.get("transaction_rows") or 0),
            "order_count": int(summary.get("order_count") or 0),
            "sku_count": int(summary.get("sku_count") or 0),
            "country_count": int(summary.get("country_count") or 0),
            "net_transaction_value": float(summary.get("net_transaction_value") or 0),
            "first_transaction_at": (
                summary["first_transaction_at"].isoformat()
                if summary.get("first_transaction_at")
                else None
            ),
            "last_transaction_at": (
                summary["last_transaction_at"].isoformat()
                if summary.get("last_transaction_at")
                else None
            ),
            "latest_30_days": clean_row(recent),
            "top_markets": [clean_row(row) for row in market_rows],
        }
        await _cache_payload(retail_cache_key, {"retail": result}, 3600)
        return result

    try:
        primary_batch, retail = await asyncio.gather(
            execute_guarded_queries_batch(source, batch_specs),
            load_retail(),
        )
    except Exception as exc:
        raise DataSourceError("大屏真实聚合失败") from exc

    values = {
        "production": primary_batch[0][1],
        "inventory": primary_batch[1][1],
        "quality": primary_batch[2][1],
        "delivery": primary_batch[3][1],
        "fulfillment": primary_batch[4][1],
    }
    trend_rows = primary_batch[5][1]
    factory_rows = primary_batch[6][1]
    product_rows = primary_batch[7][1]
    supplier_rows = primary_batch[8][1]

    def number(key: str, field: str, default: float = 0.0) -> float:
        value = values[key][0].get(field) if values[key] else default
        return float(value or default)

    production = number("production", "rate")
    quality = number("quality", "rate")
    delivery = values["delivery"][0] if values["delivery"] else {}
    delivery_value = delivery.get("rate")
    fulfillment = number("fulfillment", "rate")
    risk_count = int(number("inventory", "risk_count"))
    anomalies = [
        {
            "type": "production",
            "factory": clean_factory,
            "rate": float(row.get("rate") or 0),
            "analysis_question": f"分析{clean_factory or '各工厂'}生产达成率偏低原因",
            "analysis_template": "生产达成率",
        }
        for row in factory_rows
        if float(row.get("rate") or 0) < 90
        for clean_factory in [repair_legacy_text(row.get("factory"))]
    ]
    factory_rows = [clean_row(row) for row in factory_rows]
    product_rows = [clean_row(row) for row in product_rows]
    supplier_rows = [clean_row(row) for row in supplier_rows]
    return {
        "delivery_metric_version": "delivered-orders-v1",
        "cards": [
            {
                "label": "采购交付",
                "value": f"{delivery_value:.1f}%" if delivery_value is not None else "不可计算",
                "change": "实时",
                "delivered_count": int(delivery.get("delivered_count") or 0),
                "undelivered_count": int(delivery.get("undelivered_count") or 0),
            },
            {"label": "生产达成率", "value": f"{production:.1f}%", "change": "实时"},
            {"label": "库存风险物料", "value": str(risk_count), "change": "实时"},
            {"label": "质量合格率", "value": f"{quality:.1f}%", "change": "实时"},
            {"label": "订单履约", "value": f"{fulfillment:.1f}%", "change": "实时"},
        ],
        "trend": [
            {"month": row.get("day"), "rate": float(row.get("rate") or 0)} for row in trend_rows
        ],
        "rankings": {
            "factories": factory_rows,
            "product_lines": product_rows,
            "suppliers": supplier_rows,
        },
        "anomalies": anomalies,
        "retail": retail,
    }


async def _redis_payload(key: str) -> dict[str, Any] | None:
    try:
        import json

        client = await get_redis_client()
        value = await client.get(key)
        if value:
            return json.loads(value)
    except Exception:
        return None
    return None


async def _cache_payload(key: str, payload: dict[str, Any], ttl: int) -> None:
    try:
        import json

        client = await get_redis_client()
        await client.set(key, json.dumps(payload), ex=ttl)
    except Exception:
        return


async def get_supply_chain_dashboard(
    session: AsyncSession,
    tenant_id: str,
    filters: dict[str, str | None] | None = None,
) -> dict[str, Any]:
    filters = {key: value for key, value in (filters or {}).items() if value}
    dashboard = await get_dashboard(session, tenant_id, "supply-chain")
    now = datetime.now(UTC)
    if not dashboard:
        dashboard = await save_dashboard(
            session,
            Dashboard(
                tenant_id=tenant_id,
                name="供应链运营大屏",
                slug="supply-chain",
                refresh_interval_seconds=300,
                cached_payload={},
                cached_at=now,
            ),
        )
        await session.commit()
    cached_at = dashboard.cached_at
    if cached_at is not None and cached_at.tzinfo is None:
        cached_at = cached_at.replace(tzinfo=UTC)
    age = now - cached_at if cached_at else timedelta.max
    filter_suffix = ":".join(f"{key}={filters[key]}" for key in sorted(filters)) or "all"
    cache_key = f"supplymind:dashboard:{tenant_id}:{dashboard.slug}:{filter_suffix}"
    cached = await _redis_payload(cache_key)
    if cached and cached.get("delivery_metric_version") == "delivered-orders-v1":
        payload = cached
        cache_status = "redis"
    elif (
        dashboard.cached_payload
        and dashboard.cached_payload.get("delivery_metric_version") == "delivered-orders-v1"
        and dashboard.cached_payload.get("cached_filter_key") == filter_suffix
        and len(dashboard.cached_payload.get("cards", [])) == 5
        and age.total_seconds() <= dashboard.refresh_interval_seconds
    ):
        payload = dashboard.cached_payload
        cache_status = "database"
    else:
        async with acquire_distributed_lock(
            f"dash:{tenant_id}:{dashboard.slug}:{filter_suffix}",
            ttl_ms=10_000,
            wait_timeout=8.0,
        ):
            cached = await _redis_payload(cache_key)
            if cached and cached.get("delivery_metric_version") == "delivered-orders-v1":
                payload = cached
                cache_status = "redis"
            else:
                payload = {
                    **(await _live_payload(session, tenant_id, filters)),
                    "cached_filter_key": filter_suffix,
                }
                dashboard.cached_payload = payload
                dashboard.cached_at = now
                await session.commit()
                await _cache_payload(cache_key, payload, dashboard.refresh_interval_seconds)
                cache_status = "refreshed"
    return {
        "tenant_id": tenant_id,
        "dashboard_id": dashboard.id,
        "name": dashboard.name,
        "refreshed_at": dashboard.cached_at,
        "cache_status": cache_status,
        "refresh_interval_seconds": dashboard.refresh_interval_seconds,
        "filters": {
            "data_source_id": filters.get("data_source_id"),
            "factory": filters.get("factory"),
            "product_line": filters.get("product_line"),
            "period": filters.get("period"),
        },
        **payload,
    }


async def refresh_supply_chain_dashboard(
    session: AsyncSession,
    tenant_id: str,
    filters: dict[str, str | None] | None = None,
) -> Dashboard:
    dashboard = await get_dashboard(session, tenant_id, "supply-chain")
    now = datetime.now(UTC)
    if not dashboard:
        dashboard = await save_dashboard(
            session,
            Dashboard(
                tenant_id=tenant_id,
                name="供应链运营大屏",
                slug="supply-chain",
                refresh_interval_seconds=300,
                cached_payload={},
            ),
        )
    filter_suffix = (
        ":".join(f"{key}={value}" for key, value in sorted((filters or {}).items()) if value)
        or "all"
    )
    dashboard.cached_payload = {
        **(await _live_payload(session, tenant_id, filters or {})),
        "cached_filter_key": filter_suffix,
    }
    dashboard.cached_at = now
    await session.commit()
    await _cache_payload(
        f"supplymind:dashboard:{tenant_id}:{dashboard.slug}:{filter_suffix}",
        dashboard.cached_payload,
        dashboard.refresh_interval_seconds,
    )
    return dashboard
