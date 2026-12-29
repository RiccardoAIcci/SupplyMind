"""Idempotent seeder for the 260k+ row `enterprise_erp` PostgreSQL database."""

from __future__ import annotations

import logging
import os

import psycopg

logger = logging.getLogger(__name__)

ENTERPRISE_ERP_TABLES = [
    "factories",
    "suppliers",
    "materials",
    "customers",
    "purchase_orders",
    "production_work_orders",
    "quality_inspections",
    "inventory_ledger",
    "sales_orders",
]

DEFAULT_ADMIN_DSN = os.getenv(
    "ENTERPRISE_ERP_ADMIN_URL",
    "postgresql://supplymind_ro:supplymind-demo-ro@demo-postgres:5432/postgres",
)
DEFAULT_ERP_DSN = os.getenv(
    "ENTERPRISE_ERP_DATABASE_URL",
    "postgresql://supplymind_ro:supplymind-demo-ro@demo-postgres:5432/enterprise_erp",
)

ENTERPRISE_ERP_DDL_AND_SEED = """
CREATE TABLE IF NOT EXISTS factories (
  factory_id BIGSERIAL PRIMARY KEY,
  factory_code VARCHAR(24) UNIQUE NOT NULL,
  factory_name VARCHAR(80) NOT NULL,
  region VARCHAR(40) NOT NULL,
  daily_capacity NUMERIC(14,2) NOT NULL
);

CREATE TABLE IF NOT EXISTS suppliers (
  supplier_id BIGSERIAL PRIMARY KEY,
  supplier_code VARCHAR(32) UNIQUE NOT NULL,
  supplier_name VARCHAR(120) NOT NULL,
  region VARCHAR(40) NOT NULL,
  tier VARCHAR(16) NOT NULL,
  lead_time_days INT NOT NULL,
  credit_score NUMERIC(5,2) NOT NULL
);

CREATE TABLE IF NOT EXISTS materials (
  material_id BIGSERIAL PRIMARY KEY,
  material_code VARCHAR(32) UNIQUE NOT NULL,
  material_name VARCHAR(120) NOT NULL,
  category VARCHAR(40) NOT NULL,
  product_line VARCHAR(64) NOT NULL,
  unit_cost NUMERIC(12,2) NOT NULL,
  safety_stock NUMERIC(14,2) NOT NULL
);

CREATE TABLE IF NOT EXISTS customers (
  customer_id BIGSERIAL PRIMARY KEY,
  customer_code VARCHAR(32) UNIQUE NOT NULL,
  customer_name VARCHAR(120) NOT NULL,
  country VARCHAR(64) NOT NULL,
  industry VARCHAR(64) NOT NULL,
  tier VARCHAR(16) NOT NULL
);

CREATE TABLE IF NOT EXISTS purchase_orders (
  purchase_order_id BIGSERIAL PRIMARY KEY,
  po_number VARCHAR(40) UNIQUE NOT NULL,
  supplier_id BIGINT NOT NULL REFERENCES suppliers(supplier_id),
  factory_id BIGINT NOT NULL REFERENCES factories(factory_id),
  material_id BIGINT NOT NULL REFERENCES materials(material_id),
  quantity NUMERIC(14,2) NOT NULL,
  total_amount NUMERIC(14,2) NOT NULL,
  planned_date DATE NOT NULL,
  delivered_date DATE,
  status VARCHAR(24) NOT NULL
);

CREATE TABLE IF NOT EXISTS production_work_orders (
  work_order_id BIGSERIAL PRIMARY KEY,
  order_number VARCHAR(40) UNIQUE NOT NULL,
  factory_id BIGINT NOT NULL REFERENCES factories(factory_id),
  material_id BIGINT NOT NULL REFERENCES materials(material_id),
  product_line VARCHAR(64) NOT NULL,
  planned_quantity NUMERIC(14,2) NOT NULL,
  completed_quantity NUMERIC(14,2) NOT NULL,
  scrap_quantity NUMERIC(14,2) NOT NULL DEFAULT 0,
  planned_date DATE NOT NULL,
  status VARCHAR(24) NOT NULL
);

CREATE TABLE IF NOT EXISTS quality_inspections (
  inspection_id BIGSERIAL PRIMARY KEY,
  inspection_code VARCHAR(40) UNIQUE NOT NULL,
  work_order_id BIGINT NOT NULL REFERENCES production_work_orders(work_order_id),
  inspected_quantity NUMERIC(14,2) NOT NULL,
  passed_quantity NUMERIC(14,2) NOT NULL,
  defect_code VARCHAR(32),
  inspected_at DATE NOT NULL
);

CREATE TABLE IF NOT EXISTS inventory_ledger (
  ledger_id BIGSERIAL PRIMARY KEY,
  ledger_no VARCHAR(40) UNIQUE NOT NULL,
  material_id BIGINT NOT NULL REFERENCES materials(material_id),
  factory_id BIGINT NOT NULL REFERENCES factories(factory_id),
  warehouse_zone VARCHAR(32) NOT NULL,
  available_qty NUMERIC(14,2) NOT NULL,
  reserved_qty NUMERIC(14,2) NOT NULL DEFAULT 0,
  version INT NOT NULL DEFAULT 1,
  snapshot_date DATE NOT NULL
);

CREATE TABLE IF NOT EXISTS sales_orders (
  sales_order_id BIGSERIAL PRIMARY KEY,
  order_number VARCHAR(40) UNIQUE NOT NULL,
  customer_id BIGINT NOT NULL REFERENCES customers(customer_id),
  factory_id BIGINT NOT NULL REFERENCES factories(factory_id),
  material_id BIGINT NOT NULL REFERENCES materials(material_id),
  country VARCHAR(64) NOT NULL,
  product_line VARCHAR(64) NOT NULL,
  quantity NUMERIC(14,2) NOT NULL,
  unit_price NUMERIC(12,2) NOT NULL,
  total_amount NUMERIC(14,2) NOT NULL,
  order_date DATE NOT NULL,
  promised_date DATE NOT NULL,
  delivered_date DATE,
  status VARCHAR(24) NOT NULL
);

INSERT INTO factories (factory_id, factory_code, factory_name, region, daily_capacity) VALUES
  (1, 'FAC-SH', '上海智能基地', '华东', 18000),
  (2, 'FAC-CD', '成都西南基地', '西南', 14500),
  (3, 'FAC-SZ', '苏州精密基地', '华东', 16500),
  (4, 'FAC-GD', '深圳创新基地', '华南', 17000),
  (5, 'FAC-WH', '武汉中部基地', '华中', 13000),
  (6, 'FAC-XA', '西安航空基地', '西北', 11000),
  (7, 'FAC-CQ', '重庆制造基地', '西南', 14000),
  (8, 'FAC-NB', '宁波港机基地', '华东', 15000)
ON CONFLICT (factory_code) DO NOTHING;

INSERT INTO suppliers (supplier_id, supplier_code, supplier_name, region, tier, lead_time_days, credit_score)
SELECT
  g,
  'SUP-' || LPAD(g::text, 4, '0'),
  (ARRAY['华东精密', '西南新材', '江南电控', '北方重工', '粤海传感', '中原合金', '海安电子', '长风模具'])[1 + (g % 8)]
    || LPAD(g::text, 3, '0') || '有限公司',
  (ARRAY['华东', '华南', '西南', '华北', '华中', '西北'])[1 + (g % 6)],
  (ARRAY['Tier-1', 'Tier-1', 'Tier-2', 'Tier-3'])[1 + (g % 4)],
  3 + (g % 19),
  ROUND((78 + (g % 22) + (g % 7) * 0.15)::numeric, 2)
FROM generate_series(1, 200) AS g
ON CONFLICT (supplier_code) DO NOTHING;

INSERT INTO materials (material_id, material_code, material_name, category, product_line, unit_cost, safety_stock)
SELECT
  g,
  'MAT-' || LPAD(g::text, 4, '0'),
  (ARRAY['伺服控制器', '高压电池包', '精密轴承', '热管理系统', 'IGBT功率模块', '工业传感器', '铝合金壳体', '高速连接器'])[1 + (g % 8)]
    || '-' || LPAD(g::text, 3, '0'),
  (ARRAY['核心电控', '动力总成', '精密结构', '传感检测'])[1 + (g % 4)],
  (ARRAY['新能源', '智能控制', '工业自动化', '储能系统'])[1 + (g % 4)],
  ROUND((45 + (g % 350) * 3.25)::numeric, 2),
  ROUND((80 + (g % 18) * 35)::numeric, 2)
FROM generate_series(1, 500) AS g
ON CONFLICT (material_code) DO NOTHING;

INSERT INTO customers (customer_id, customer_code, customer_name, country, industry, tier)
SELECT
  g,
  'CUST-' || LPAD(g::text, 4, '0'),
  'Global Enterprise #' || LPAD(g::text, 4, '0'),
  (ARRAY['China', 'Germany', 'United States', 'Japan', 'United Kingdom', 'France', 'Singapore', 'South Korea'])[1 + (g % 8)],
  (ARRAY['新能源汽车', '智能装备', '工业物联网', '电力储能', '精密制造'])[1 + (g % 5)],
  (ARRAY['VIP', 'Key', 'Standard'])[1 + (g % 3)]
FROM generate_series(1, 1000) AS g
ON CONFLICT (customer_code) DO NOTHING;

INSERT INTO purchase_orders (
  po_number, supplier_id, factory_id, material_id, quantity, total_amount, planned_date, delivered_date, status
)
SELECT
  'EPO-' || LPAD(g::text, 7, '0'),
  1 + (g % 200),
  1 + (g % 8),
  1 + (g % 500),
  (50 + (g % 450))::numeric(14,2),
  ROUND(((50 + (g % 450)) * (60 + (g % 240) * 1.5))::numeric, 2),
  DATE '2026-11-15' - ((g % 180) * INTERVAL '1 day'),
  CASE
    WHEN g % 14 = 0 THEN NULL
    WHEN g % 6 = 0 THEN DATE '2026-11-15' - ((g % 180) * INTERVAL '1 day') + ((1 + g % 5) * INTERVAL '1 day')
    ELSE DATE '2026-11-15' - ((g % 180) * INTERVAL '1 day') - ((g % 2) * INTERVAL '1 day')
  END,
  CASE
    WHEN g % 14 = 0 THEN 'open'
    WHEN g % 6 = 0 THEN 'late'
    ELSE 'delivered'
  END
FROM generate_series(1, 40000) AS g
WHERE NOT EXISTS (SELECT 1 FROM purchase_orders LIMIT 1);

INSERT INTO production_work_orders (
  order_number, factory_id, material_id, product_line, planned_quantity, completed_quantity, scrap_quantity, planned_date, status
)
SELECT
  'EWO-' || LPAD(g::text, 7, '0'),
  1 + (g % 8),
  1 + (g % 500),
  (ARRAY['新能源', '智能控制', '工业自动化', '储能系统'])[1 + (g % 4)],
  (400 + (g % 1200))::numeric(14,2),
  ROUND(((400 + (g % 1200)) * (CASE WHEN g % 8 IN (1, 2) THEN 0.87 ELSE 0.94 END))::numeric, 2),
  ROUND(((400 + (g % 1200)) * (0.005 + (g % 5) * 0.004))::numeric, 2),
  DATE '2026-11-15' - ((g % 180) * INTERVAL '1 day'),
  CASE WHEN g % 25 = 0 THEN 'delayed' ELSE 'completed' END
FROM generate_series(1, 50000) AS g
WHERE NOT EXISTS (SELECT 1 FROM production_work_orders LIMIT 1);

INSERT INTO quality_inspections (
  inspection_code, work_order_id, inspected_quantity, passed_quantity, defect_code, inspected_at
)
SELECT
  'EQI-' || LPAD(g::text, 7, '0'),
  1 + ((g - 1) % 50000),
  (100 + (g % 300))::numeric(14,2),
  ROUND(((100 + (g % 300)) * (0.91 + (g % 9) * 0.01))::numeric, 2),
  CASE WHEN g % 7 = 0 THEN 'DEF-' || LPAD((1 + g % 12)::text, 2, '0') ELSE NULL END,
  DATE '2026-11-15' - ((g % 180) * INTERVAL '1 day')
FROM generate_series(1, 50000) AS g
WHERE NOT EXISTS (SELECT 1 FROM quality_inspections LIMIT 1);

INSERT INTO inventory_ledger (
  ledger_no, material_id, factory_id, warehouse_zone, available_qty, reserved_qty, version, snapshot_date
)
SELECT
  'EINV-' || LPAD(g::text, 7, '0'),
  1 + (g % 500),
  1 + (g % 8),
  'Z-' || CHR(65 + (g % 6)) || '-' || LPAD((1 + g % 20)::text, 2, '0'),
  ROUND((20 + (g % 600) * 1.25)::numeric, 2),
  ROUND(((g % 80) * 1.1)::numeric, 2),
  1 + (g % 10),
  DATE '2026-11-15' - ((g % 90) * INTERVAL '1 day')
FROM generate_series(1, 60000) AS g
WHERE NOT EXISTS (SELECT 1 FROM inventory_ledger LIMIT 1);

INSERT INTO sales_orders (
  order_number, customer_id, factory_id, material_id, country, product_line,
  quantity, unit_price, total_amount, order_date, promised_date, delivered_date, status
)
SELECT
  'ESO-' || LPAD(g::text, 7, '0'),
  1 + (g % 1000),
  1 + (g % 8),
  1 + (g % 500),
  (ARRAY['China', 'Germany', 'United States', 'Japan', 'United Kingdom', 'France', 'Singapore', 'South Korea'])[1 + (g % 8)],
  (ARRAY['新能源', '智能控制', '工业自动化', '储能系统'])[1 + (g % 4)],
  (10 + (g % 180))::numeric(14,2),
  ROUND((120 + (g % 450) * 2.4)::numeric, 2),
  ROUND(((10 + (g % 180)) * (120 + (g % 450) * 2.4))::numeric, 2),
  DATE '2026-11-15' - ((g % 180) * INTERVAL '1 day'),
  DATE '2026-11-15' - ((g % 180) * INTERVAL '1 day') + INTERVAL '7 day',
  CASE
    WHEN g % 18 = 0 THEN NULL
    WHEN g % 7 = 0 THEN DATE '2026-11-15' - ((g % 180) * INTERVAL '1 day') + INTERVAL '9 day'
    ELSE DATE '2026-11-15' - ((g % 180) * INTERVAL '1 day') + INTERVAL '6 day'
  END,
  CASE
    WHEN g % 18 = 0 THEN 'pending'
    WHEN g % 7 = 0 THEN 'delayed'
    ELSE 'fulfilled'
  END
FROM generate_series(1, 60000) AS g
WHERE NOT EXISTS (SELECT 1 FROM sales_orders LIMIT 1);

CREATE INDEX IF NOT EXISTS idx_erp_po_supplier_planned ON purchase_orders (supplier_id, planned_date);
CREATE INDEX IF NOT EXISTS idx_erp_po_factory_status ON purchase_orders (factory_id, status, planned_date);
CREATE INDEX IF NOT EXISTS idx_erp_wo_factory_date ON production_work_orders (factory_id, planned_date);
CREATE INDEX IF NOT EXISTS idx_erp_wo_line_date ON production_work_orders (product_line, planned_date);
CREATE INDEX IF NOT EXISTS idx_erp_qi_wo_date ON quality_inspections (work_order_id, inspected_at);
CREATE INDEX IF NOT EXISTS idx_erp_inv_mat_fac_date ON inventory_ledger (material_id, factory_id, snapshot_date DESC);
CREATE INDEX IF NOT EXISTS idx_erp_so_country_date ON sales_orders (country, order_date);
CREATE INDEX IF NOT EXISTS idx_erp_so_factory_date ON sales_orders (factory_id, order_date);

SELECT setval(pg_get_serial_sequence('factories', 'factory_id'), GREATEST((SELECT MAX(factory_id) FROM factories), 1));
SELECT setval(pg_get_serial_sequence('suppliers', 'supplier_id'), GREATEST((SELECT MAX(supplier_id) FROM suppliers), 1));
SELECT setval(pg_get_serial_sequence('materials', 'material_id'), GREATEST((SELECT MAX(material_id) FROM materials), 1));
SELECT setval(pg_get_serial_sequence('customers', 'customer_id'), GREATEST((SELECT MAX(customer_id) FROM customers), 1));

ANALYZE factories;
ANALYZE suppliers;
ANALYZE materials;
ANALYZE customers;
ANALYZE purchase_orders;
ANALYZE production_work_orders;
ANALYZE quality_inspections;
ANALYZE inventory_ledger;
ANALYZE sales_orders;
"""


def ensure_enterprise_erp_seeded() -> bool:
    """Create `enterprise_erp` on demo-postgres and populate 261,708 rows if absent."""
    try:
        with psycopg.connect(DEFAULT_ADMIN_DSN, autocommit=True, connect_timeout=2) as conn:
            exists = conn.execute(
                "SELECT 1 FROM pg_database WHERE datname = 'enterprise_erp'"
            ).fetchone()
            if not exists:
                conn.execute("CREATE DATABASE enterprise_erp")
    except Exception as exc:
        logger.debug("Enterprise ERP database not reachable during startup check: %s", exc)
        return False

    try:
        with psycopg.connect(DEFAULT_ERP_DSN, autocommit=True, connect_timeout=3) as conn:
            has_sales = conn.execute(
                "SELECT to_regclass('public.sales_orders') IS NOT NULL"
            ).fetchone()
            if has_sales and has_sales[0]:
                count = conn.execute("SELECT count(*) FROM sales_orders").fetchone()
                if count and int(count[0]) >= 60_000:
                    return True
            conn.execute(ENTERPRISE_ERP_DDL_AND_SEED)
            return True
    except Exception as exc:
        logger.warning("Failed to seed enterprise_erp database: %s", exc)
        return False


if __name__ == "__main__":
    seeded = ensure_enterprise_erp_seeded()
    print("enterprise_erp_seeded=" + str(seeded))
