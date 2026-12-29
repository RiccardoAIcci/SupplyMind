type Row = Record<string, unknown>;

const columnLabels: Record<string, string> = {
  factory: "工厂", supplier: "供应商", supplier_id: "供应商 ID", supplier_name: "供应商名称", supplier_code: "供应商编码",
  material_name: "物料名称", material_code: "物料编码", quantity: "库存数量", safety_stock: "安全库存",
  snapshot_date: "快照日期", attainment_pct: "生产达成率（%）", achievement_rate: "生产达成率",
  low_stock_materials: "低于安全库存的物料数", at_risk_materials: "风险物料数",
  on_time_rate: "准时交付率", on_time_delivery_rate: "准时交付率", on_time_pct: "准时交付率（%）",
  on_time_delivery_pct: "准时交付率（%）", on_time_count: "准时交付数", delivered_count: "已交付数",
  undelivered_count: "未交付数", order_count: "订单数", total_orders: "订单总数",
  delivered_orders: "已交付订单数", on_time_orders: "准时交付订单数", undelivered_orders: "未交付订单数",
  planned_quantity: "计划数量", completed_quantity: "完成数量", product_line: "产线",
  // 交付模拟（延期推演）结果字段
  delay_days: "延期天数", start_date: "起始日期", end_date: "结束日期",
  baseline_on_time_rate: "基线准时率（%）", simulated_on_time_rate: "推演后准时率（%）",
  newly_late_count: "延期新增逾期", adjusted_order_count: "已调整交付日期订单",
  baseline_on_time_count: "基线准时订单数", simulated_on_time_count: "推演后准时订单数",
  delta_percentage_points: "变化（百分点）", affected_delivered_count: "受影响已交付订单数",
  unfulfilled_count: "未交付数",
  // 订单与采购通用字段
  order_no: "订单编号", order_id: "订单 ID", purchase_order_no: "采购订单编号", work_order_no: "生产工单编号",
  order_date: "下单日期", delivery_date: "交付日期", delivered_date: "实际交付日期", planned_date: "计划日期",
  completed_date: "完工日期", plan_date: "计划日期", actual_date: "实际日期",
  total_purchase_orders: "采购订单总数", total_sales_orders: "销售订单总数", total_work_orders: "生产工单总数",
  purchase_order_count: "采购订单数", purchase_orders_count: "采购订单数", sales_order_count: "销售订单数",
  total_inventory: "库存总量", total_deliveries: "交付总次数", late_orders: "逾期订单数",
  open_orders: "未完结订单数", avg_delay_days: "平均延期天数", shortage_count: "缺口数量",
  stock_gap: "库存缺口", min_quantity: "最低库存", max_quantity: "最高库存", unit: "单位", uom: "计量单位",
  status: "状态", region: "地区", city: "城市",
  // UCI Online Retail 零售交易字段
  source_row_id: "源行号", invoice_no: "发票编号", stock_code: "商品编码", description: "商品名称",
  unit_price: "单价", invoice_at: "开票时间", customer_id: "客户编号", country: "国家/地区",
  quantity_sold: "销售数量", line_total: "行金额",
  // SECOM 半导体过程检测字段
  secom_id: "SECOM 记录 ID", sample_id: "样本编号", equipment_id: "设备编号",
  process_step: "工序步骤", sensor_count: "传感器数量", inspection_at: "检测时间",
  pass_fail: "判定结果", fault_label: "故障标签", quality_status: "质量状态",
  defect_count: "缺陷数", defect_rate: "缺陷率",
  // Steel Plates 钢板缺陷字段
  steel_id: "钢板编号", coil_id: "钢卷编号", batch_id: "批次编号", steel_grade: "钢种",
  casting_speed: "连铸速度", temperature: "温度", thickness: "厚度", width: "宽度",
  defect_type: "缺陷类型", inspection_result: "判定结果", production_at: "生产时间",
  // 查询结果的内部技术字段（默认隐藏，字段代码模式下可见）
  data_source_name: "数据源", data_source_id: "数据源 ID", metric_version: "指标版本", snapshot_id: "快照标识",
};

const tokenDictionary: Record<string, string> = {
  purchase: "采购", sales: "销售", work: "生产", production: "生产", quality: "质量",
  inventory: "库存", stock: "库存", safety: "安全", material: "物料", materials: "物料",
  supplier: "供应商", suppliers: "供应商", factory: "工厂", factories: "工厂",
  order: "订单", orders: "订单", delivery: "交付", deliveries: "交付",
  delivered: "已交付", undelivered: "未交付", late: "逾期", delayed: "延期", delay: "延期",
  on: "准时", time: "交付", rate: "率", pct: "占比", ratio: "比率",
  total: "总", avg: "平均", average: "平均", min: "最低", max: "最高", sum: "合计",
  count: "数量", qty: "数量", quantity: "数量", amount: "金额", value: "金额",
  date: "日期", planned: "计划", completed: "完工", actual: "实际", created: "创建",
  code: "编码", name: "名称", status: "状态", id: "ID", days: "天数",
  defect: "缺陷", defects: "缺陷", inspected: "检验", passed: "合格", risk: "风险",
};

function inferColumnLabel(key: string) {
  const normalized = key.trim().toLowerCase();
  if (!normalized || /[^\x00-\x7f]/.test(normalized)) return key;
  const parts = normalized.split(/[_\s-]+/).filter(Boolean);
  if (!parts.length) return key;
  const translated = parts.map((part) => tokenDictionary[part]);
  if (translated.some(Boolean)) {
    // Place aggregation qualifiers naturally for Chinese business column titles.
    const prefix = parts[0] === "total" ? "总" : parts[0] === "avg" || parts[0] === "average" ? "平均" : parts[0] === "min" ? "最低" : parts[0] === "max" ? "最高" : "";
    const bodyParts = prefix ? parts.slice(1) : parts;
    const body = bodyParts.map((part) => tokenDictionary[part] || part).join("");
    if (prefix === "总" && body && !body.endsWith("数") && !body.endsWith("量") && !body.endsWith("额")) {
      return `${body}总数`;
    }
    return prefix ? `${prefix}${body}` : body;
  }
  return key;
}

export function analysisColumnLabel(key: string) {
  if (Object.hasOwn(columnLabels, key)) return columnLabels[key];
  const lower = key.trim().toLowerCase();
  if (Object.hasOwn(columnLabels, lower)) return columnLabels[lower];
  return inferColumnLabel(key);
}

type Cell = { value: number; text: string };
type Point = { label: string; values: (Cell | null)[] };
export type AnalysisPlot = {
  title: string;
  kind: "bar" | "line";
  unit: string;
  names: string[];
  points: Point[];
  total: number;
};

const limit = 12;
const numericPattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

function cell(value: unknown, percent = false): Cell | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  const raw = String(value).trim();
  const text = percent ? raw.replace(/[%％]$/, "").trim() : raw;
  if (!numericPattern.test(text) || !Number.isFinite(Number(text))) return null;
  return { value: Number(text), text };
}

function label(row: Row, field: string) {
  const value = row[field];
  return typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
}

function field(rows: Row[], keys: string[]) {
  return keys.find(key => rows.some(row => Object.hasOwn(row, key)));
}

function plot(rows: Row[], labels: string[], keys: string[], config: Omit<AnalysisPlot, "points" | "total">, rank = false): AnalysisPlot[] {
  if (labels.some(item => !item) || new Set(labels).size !== labels.length) return [];
  const points = rows.map((row, index) => ({
    label: labels[index], values: keys.map(key => cell(row[key], config.unit === "%")),
  }));
  if (rank) points.sort((a, b) => (a.values[0]?.value ?? Infinity) - (b.values[0]?.value ?? Infinity));
  const visible = points.slice(0, limit);
  if (!visible.some(point => point.values.some(value => value !== null))) return [];
  return [{ ...config, points: visible, total: points.length }];
}

// Rate aliases generated by SQL models can represent either a fraction or percentage.
// Only label them as percentages when the result, field or SQL expression identifies the scale.
function percentageScale(rows: Row[], key: string, sql: string) {
  if (/(?:pct|percent|百分|[%％])/.test(key)) return true;
  const present = rows.map(row => row[key]).filter(value => value != null && value !== "");
  if (present.length && present.every(value => typeof value === "string" && /[%％]\s*$/.test(value))) return true;
  // Historical report rows used achievement_rate in percentage points as part of their API contract.
  if (key === "achievement_rate" && !sql) return true;
  // Legacy SQL may explicitly project a ratio column multiplied by 100. Only
  // recognize this whole projection; more complicated expressions stay in the table.
  const product = String.raw`(?:[\w.]+\s*\*\s*100(?:\.0+)?|100(?:\.0+)?\s*\*\s*[\w.]+)`;
  const projection = String.raw`(?:round\(\s*${product}\s*,\s*\d+\s*\)|${product})`;
  const expression = new RegExp(String.raw`(?:\bselect|,)\s*${projection}\s+as\s+"?${key}"?(?=\s|,|;|$)`, "i");
  return expression.test(sql);
}

export function buildAnalysisPlots(rows: Row[], spec?: Record<string, unknown>, sql = ""): AnalysisPlot[] {
  if (!rows.length) return [];
  const material = field(rows, ["material_name", "物料名称", "material_code", "物料编码"]);
  const inventory = field(rows, ["quantity", "latest_stock", "current_stock", "on_hand_quantity", "最新库存", "当前库存", "库存数量"]);
  const safety = field(rows, ["safety_stock", "安全库存"]);
  if (material && inventory && safety) {
    const code = field(rows, ["material_code", "物料编码"]);
    const factory = field(rows, ["factory", "工厂"]);
    const multipleFactories = factory && new Set(rows.map(row => row[factory])).size > 1;
    const units = new Set(rows.map(row => String(row.unit ?? row.uom ?? "").trim()));
    if (units.size > 1) return [];
    const labels = rows.map(row => {
      const name = label(row, material);
      if (!name) return "";
      const details = [multipleFactories && label(row, factory), code && code !== material && label(row, code)].filter(Boolean);
      return details.length ? `${name}\n${details.join(" · ")}` : name;
    });
    return plot(rows, labels, [inventory, safety], {
      title: "库存与安全库存对比", names: ["最新库存", "安全库存"], unit: [...units][0] || "数量", kind: "bar",
    });
  }

  const factory = field(rows, ["factory", "factory_name", "工厂", "工厂名称"]);
  const attainment = field(rows, ["attainment_pct", "achievement_rate", "生产达成率", "生产达成率（%）"]);
  const shortage = field(rows, ["low_stock_materials", "at_risk_materials", "低于安全库存的物料数", "风险物料数"]);
  if (factory && (attainment || shortage)) {
    const labels = rows.map(row => label(row, factory));
    const rate = attainment && percentageScale(rows, attainment, sql)
      ? plot(rows, labels, [attainment], { title: "各工厂生产达成率", names: ["生产达成率"], unit: "%", kind: "bar" }) : [];
    const risk = shortage
      ? plot(rows, labels, [shortage], { title: "各工厂缺料风险", names: ["风险物料数"], unit: "种", kind: "bar" }) : [];
    return [...rate, ...risk];
  }

  const supplier = field(rows, ["supplier_name", "supplier", "供应商名称", "供应商", "supplier_code", "供应商编码"]);
  const delivery = field(rows, ["on_time_delivery_pct", "on_time_pct", "on_time_delivery_rate", "on_time_rate",
    "ontime_rate", "准时交付率", "准时率", "准时交付率（%）"]);
  if (supplier && delivery && percentageScale(rows, delivery, sql)) {
    if (rows.some(row => {
      const value = cell(row[delivery], true)?.value;
      return value != null && (value < 0 || value > 100);
    })) return [];
    return plot(rows, rows.map(row => label(row, supplier)), [delivery], {
      title: "供应商准时交付率（从低到高）", names: ["准时交付率"], unit: "%", kind: "bar",
    }, true);
  }

  const x = spec?.x, y = spec?.y;
  if (typeof x !== "string" || typeof y !== "string" || x === y || !["bar", "line"].includes(String(spec?.type))) return [];
  // The existing backend often recommends the first numeric field, including primary keys.
  // Accept only recognizable count/quantity measures and category labels in this generic path.
  if (!/(?:_count|_qty|_quantity|^total_orders|数量|笔数|订单数)$/.test(y) || !rows.every(row => typeof row[x] === "string")) return [];
  const labels = rows.map(row => label(row, x));
  const kind = spec?.type === "line" ? "line" : "bar";
  if (kind === "line" && !labels.every((value, index) => /^\d{4}-\d{2}(?:-\d{2})?$/.test(value) && (!index || value > labels[index - 1]))) return [];
  return plot(rows, labels, [y], {
    title: `按${analysisColumnLabel(x)}查看${analysisColumnLabel(y)}`, names: [analysisColumnLabel(y)], unit: "数量", kind,
  });
}
