"""The procurement delivery KPI, computed on the caller's visible schema."""
import re
from datetime import date, timedelta


def asks_supplier_delivery_ranking(question: str) -> bool:
    return bool(re.fullmatch(
        r"哪[些个家]供应商(?:的)?(?:准时交付率|交付准时率|准时到货率)最低[？?。]?",
        question.strip(),
    ))


def supplier_delivery_plan(schema: list, as_of: str) -> dict:
    required = {
        "purchase_orders": {"supplier_id", "planned_date", "delivered_date"},
        "suppliers": {"supplier_id", "supplier_name"},
    }
    columns = {
        item["name"]: {c["name"] for c in item.get("columns", []) if isinstance(c, dict) and "name" in c}
        for item in schema if isinstance(item, dict) and "name" in item
    }
    if not all(fields <= columns.get(table, set()) for table, fields in required.items()):
        raise ValueError("所选数据源缺少计算供应商准时交付率所需的采购订单、供应商或交期字段。请选择包含这些数据的授权数据源。")
    end = date.fromisoformat(as_of)
    start = end - timedelta(days=29)
    return {
        "sql": f"""WITH delivery AS (
            SELECT s.supplier_id, s.supplier_name,
                   COUNT(CASE WHEN p.delivered_date <= '{end}' THEN 1 END) AS delivered_orders,
                   COUNT(CASE WHEN p.delivered_date <= p.planned_date THEN 1 END) AS on_time_orders,
                   COUNT(*) - COUNT(CASE WHEN p.delivered_date <= '{end}' THEN 1 END) AS undelivered_orders
            FROM purchase_orders p JOIN suppliers s ON s.supplier_id = p.supplier_id
            WHERE p.planned_date BETWEEN '{start}' AND '{end}'
            GROUP BY s.supplier_id, s.supplier_name
        ) SELECT supplier_id, supplier_name, delivered_orders, on_time_orders, undelivered_orders,
                 ROUND(100.0 * on_time_orders / NULLIF(delivered_orders, 0), 2) AS on_time_pct
          FROM delivery
          ORDER BY CASE WHEN delivered_orders = 0 THEN 1 ELSE 0 END,
                   100.0 * on_time_orders / NULLIF(delivered_orders, 0), supplier_id""",
        "insight": f"计划交付日期从 {start} 至 {end}，共 30 天。准时率为按期或提前交付数除以已交付数。未交付订单单列，无已交付订单时准时率为空。",
    }


def describe_supplier_ranking(rows: list[dict]) -> str:
    if not rows:
        return "近 30 天内没有已到计划交期的采购订单。"
    ranked = [row for row in rows if int(row["delivered_orders"]) > 0]
    if not ranked:
        return "这些供应商均无已交付订单，暂无可比较的准时交付率。"
    first = ranked[0]
    tied = [row for row in ranked if int(row["on_time_orders"]) * int(first["delivered_orders"])
            == int(first["on_time_orders"]) * int(row["delivered_orders"])]
    leaders = "、".join(row["supplier_name"] for row in tied)
    return (f"按近 30 天计划交期统计，{leaders}的准时交付率{'并列' if len(tied) > 1 else ''}最低，为 {first['on_time_pct']}%。"
            "未交付订单单列，不计入准时率。")
