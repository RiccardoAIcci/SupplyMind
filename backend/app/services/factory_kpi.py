"""Known manufacturing KPI query for compatible, allowlisted schemas."""
import re

_REQUIRED = {
    "production_work_orders": {"factory", "planned_date", "completed_quantity", "planned_quantity"},
    "inventory_balances": {"factory", "material_id", "snapshot_date", "inventory_id", "quantity"},
    "materials": {"material_id", "safety_stock"},
}


def factory_kpi_days(question: str) -> int | None:
    match = re.fullmatch(r"近\s*(\d{1,3})\s*天各工厂生产达成率[与和及]缺料风险[？?。]?", question.strip())
    if not match or not 1 <= (days := int(match[1])) <= 366:
        return None
    return days


def factory_kpi_plan(question: str, schema: list) -> dict | None:
    days = factory_kpi_days(question)
    if days is None:
        return None
    columns = {
        table.get("name"): {column.get("name") for column in table.get("columns", [])}
        for table in schema if isinstance(table, dict)
    }
    if not all(fields <= columns.get(name, set()) for name, fields in _REQUIRED.items()):
        return None
    sql = f"""WITH production AS (
        SELECT factory, SUM(completed_quantity) * 100.0 / NULLIF(SUM(planned_quantity), 0) AS attainment_pct
        FROM production_work_orders
        WHERE planned_date BETWEEN CURRENT_DATE - INTERVAL '{days - 1}' DAY AND CURRENT_DATE
        GROUP BY factory
    ), snapshots AS (
        SELECT factory, material_id, quantity,
               ROW_NUMBER() OVER (PARTITION BY factory, material_id ORDER BY snapshot_date DESC, inventory_id DESC) AS rn
        FROM inventory_balances WHERE snapshot_date <= CURRENT_DATE
    ), risk AS (
        SELECT s.factory, COUNT(CASE WHEN s.quantity < m.safety_stock THEN 1 END) AS low_stock_materials
        FROM snapshots s JOIN materials m ON m.material_id = s.material_id
        WHERE s.rn = 1 GROUP BY s.factory
    )
    SELECT p.factory, ROUND(p.attainment_pct, 2) AS attainment_pct, r.low_stock_materials
    FROM production p LEFT JOIN risk r ON r.factory = p.factory ORDER BY p.factory"""
    return {"sql": sql, "insight": "达成率为期间完成量除以计划量（%）。缺料风险是最新库存低于安全库存的物料数，空值表示缺少数据。"}

def describe_factory_rows(rows: list[dict]) -> str:
    statements = []
    for row in rows:
        rate = row["attainment_pct"]
        count = row["low_stock_materials"]
        production = f"达成率 {rate}%" if rate is not None else "无可计算的达成率"
        stock = f"{count} 种物料低于安全库存" if count is not None else "缺少库存快照"
        statements.append(f"{row['factory']}：{production}，{stock}。")
    return "\n".join(statements)

def shortage_factory(question, last):
    """Recognize a material drill-down only when the preceding KPI exposed that factory."""
    if not last or not factory_kpi_days(last.question) or not re.search(r"哪.*物料|物料.*明细|缺料.*清单", question):
        return None
    if re.search(r"上月|去年|上周|近\d|过去|按产品|供应商|原因", question):
        return None
    matches = {row.get("factory") for row in (last.result or {}).get("rows", [])
               if isinstance(row.get("factory"), str) and row["factory"] in question and "low_stock_materials" in row}
    if len(matches) == 1:
        factory = matches.pop()
        if re.fullmatch(r"[\w -]{1,80}", factory):
            return factory
    return None


def asks_current_stock_risk(question: str) -> bool:
    return question.strip().rstrip("？?。") == "哪些物料当前存在缺货风险"


def shortage_plan(factory, schema, as_of):
    columns = {t["name"]: {c["name"] for c in t.get("columns", [])} for t in schema if isinstance(t, dict)}
    if not (_REQUIRED["inventory_balances"] <= columns.get("inventory_balances", set())
            and {"material_code", "material_name", "safety_stock", "material_id"} <= columns.get("materials", set())):
        return None
    if (factory is not None and not re.fullmatch(r"[\w -]{1,80}", factory)) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", as_of):
        return None
    factory_clause = f"factory = '{factory}' AND " if factory is not None else ""
    return {"sql": f"""WITH snapshots AS (
        SELECT factory, material_id, quantity, snapshot_date, ROW_NUMBER() OVER (
            PARTITION BY factory, material_id ORDER BY snapshot_date DESC, inventory_id DESC) AS rn
        FROM inventory_balances WHERE {factory_clause}snapshot_date <= '{as_of}'
    ) SELECT s.factory, m.material_code, m.material_name, s.quantity, m.safety_stock, s.snapshot_date
    FROM snapshots s JOIN materials m ON m.material_id = s.material_id
    WHERE s.rn = 1 AND s.quantity < m.safety_stock ORDER BY s.factory, m.material_code""",
            "insight": "按工厂和物料取最新库存快照，与物料安全库存比较。"}
