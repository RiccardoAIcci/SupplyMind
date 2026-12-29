import { useCallback, useEffect, useId, useState } from "react";
import { Braces, Copy, GitBranch, Network, Play, ScanSearch, ShieldCheck, Sparkles } from "lucide-react";
import type { Source } from "../../app/domain-types";
import { Badge, Button, Select, Textarea } from "../../design-system/primitives";
import { ApiError } from "../../services/api";

type OntologyApi = <T>(path: string, init?: RequestInit) => Promise<T>;

type RawClass = { id: string; label?: string; label_zh?: string; uri?: string; description?: string; properties?: string[]; table?: string };
type RawProperty = { id: string; type?: string; label?: string; domain?: string; range?: string; datatype?: string };
type RawShape = { id: string; target_class?: string; severity?: string; rule_summary?: string; message?: string; sparql_hint?: string; tables?: string[] };
type RawMapping = { source_table?: string; ontology_class?: string; key_column?: string; source?: string; tables?: Record<string, string> };
type RawAction = { id: string; label?: string; description?: string; risk_level?: string; shape?: string };
type RawOverview = {
  domain?: string;
  classes?: RawClass[];
  properties?: RawProperty[];
  object_properties?: RawProperty[];
  data_properties?: RawProperty[];
  shacl_shapes?: RawShape[];
  source_mappings?: RawMapping[];
  actions?: RawAction[];
  turtle?: string;
};

type OntologyClass = { id: string; label: string; enLabel: string; uri: string; description: string; properties: string[] };
type OntologyProperty = { id: string; label: string; domain: string; target: string };
type OntologyShape = { id: string; target_class: string; severity: string; rule_summary: string; sparql_hint: string };
type OntologyMapping = { source_table: string; ontology_class: string; key_column: string };
type OntologyAction = { id: string; label: string; description: string; risk_level: string };

type RawSparql = { columns?: string[]; variables?: string[]; rows?: Record<string, string>[]; count?: number; source?: string };
type SparqlResult = { columns: string[]; rows: Record<string, string>[]; count: number; source: string };
type RawShapeResult = { shape_id?: string; shape?: string; target_class?: string; severity?: string; conforms: boolean; violation_count: number; message: string };
type RawValidation = { conforms: boolean; source_name?: string; checked_shapes?: number; violation_count?: number; results?: RawShapeResult[] };
type ShapeResult = { shape_id: string; target_class: string; severity: string; conforms: boolean; violation_count: number; message: string };
type ValidationResult = { conforms: boolean; source_name: string; checked_shapes: number; violation_count: number; results: ShapeResult[] };
type ActionExecution = { status: string; summary: string; result: Record<string, unknown>; audit_event_id?: string };
type ActionAvailability = Record<string, { available: boolean; reason: string | null }>;

// Presets stay inside the read-only grammar accepted by the ontology engine (no OPTIONAL / UNION).
const presets = [
  { label: "类清单", query: "SELECT ?class WHERE {\n  ?class a owl:Class .\n} LIMIT 50" },
  { label: "对象属性", query: "SELECT ?property ?domain ?range WHERE {\n  ?property a owl:ObjectProperty .\n  ?property rdfs:domain ?domain .\n  ?property rdfs:range ?range .\n} LIMIT 50" },
  { label: "供应商与订单", query: "SELECT ?supplier ?order WHERE {\n  ?supplier sm:suppliesOrder ?order .\n} LIMIT 50" },
  { label: "数据集映射", query: "SELECT ?class ?dataset WHERE {\n  ?class sm:mapsToDataset ?dataset .\n} LIMIT 50" },
];

const severityTone = (severity: string) => /fatal|violation|error/i.test(severity) ? "danger" : /warn/i.test(severity) ? "warning" : "neutral";
const riskTone = (risk: string) => /high|critical|danger/i.test(risk) ? "danger" : /medium|warn/i.test(risk) ? "warning" : "success";

const localName = (id: string) => (id.includes(":") ? id.slice(id.indexOf(":") + 1) : id) || id;

const classLabelZh: Record<string, string> = {
  Supplier: "供应商", PurchaseOrder: "采购订单", Material: "物料", InventoryBalance: "库存快照",
  InventorySnapshot: "库存快照", WorkOrder: "生产工单", Inspection: "质检记录", SalesOrder: "销售订单",
  DeliveryPlan: "交付计划", Factory: "工厂", ProductLine: "产品线", Region: "地区", Metric: "指标",
  QualityRecord: "质检记录", PurchaseDelivery: "采购交付", ProductionWorkOrder: "生产工单",
  QualityInspection: "质检记录", RetailTransaction: "零售交易", Resource: "资源", Dataset: "数据集",
  Product: "产品", Order: "订单",
};

const actionLabels: Record<string, string> = {
  replenish_stock: "补货建议", review_supplier: "供应商复盘", flag_late_orders: "标记逾期订单",
  check_delivery_plan: "核对交付计划", rebalance_inventory: "库存调拨建议",
  audit_safety_stock_risks: "库存安全风险稽核", validate_delivery_integrity: "交付完整性校验",
  inspect_retail_transactions: "零售交易稽核",
};

const severityLabels: Record<string, string> = { violation: "违规", fatal: "严重", error: "错误", warning: "警告", warn: "警告", info: "提示", conforms: "通过" };
const riskLabels: Record<string, string> = { high: "高", critical: "严重", medium: "中", low: "低", warn: "中" };

const severityLabel = (severity: string) => severityLabels[severity.toLowerCase()] ?? severity;
const riskLabel = (risk: string) => riskLabels[risk.toLowerCase()] ?? risk;
const actionTitle = (action: OntologyAction) => actionLabels[action.id] ?? (/[A-Za-z]/.test(action.label) ? action.label.replace(/[_-]+/g, " ") : action.label);
/** Render a short CURIE badge instead of the raw https://supplymind.local/ontology#... URI. */
const curie = (value: string) => {
  const hash = value.lastIndexOf("#");
  if (hash >= 0) return `sm:${value.slice(hash + 1)}`;
  if (/^[a-z][\w-]*:[^/]/i.test(value)) return value;
  return `sm:${localName(value)}`;
};
const classLabelFromRef = (ref?: string) => {
  if (!ref) return "—";
  const local = localName(ref);
  return classLabelZh[local] ?? local;
};

function normalizeOverview(raw: RawOverview) {
  const classes: OntologyClass[] = (raw.classes || []).map((item) => {
    const english = localName(item.id);
    return {
      id: item.id,
      label: item.label_zh || classLabelZh[english] || item.label || english,
      enLabel: english === (item.label_zh || "") ? "" : english,
      uri: item.uri || item.id,
      description: item.description || (item.table ? `映射来源表 ${item.table}` : ""),
      properties: item.properties || [],
    };
  });
  // Prefer the explicit object/data split; only fall back to the combined list, then dedupe by id.
  const declared = (raw.object_properties?.length || raw.data_properties?.length)
    ? [...(raw.object_properties || []), ...(raw.data_properties || [])]
    : (raw.properties || []);
  const seen = new Set<string>();
  const properties = declared.filter((item) => {
    if (!item?.id || seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
  const objectProperties: OntologyProperty[] = properties
    .filter((item) => /object/i.test(item.type || (raw.object_properties?.some((entry) => entry.id === item.id) ? "object" : "")))
    .map((item) => ({ id: item.id, label: item.label || localName(item.id), domain: item.domain || "—", target: item.range || "—" }));
  const dataProperties: OntologyProperty[] = properties
    .filter((item) => /datatype|little|data/i.test(item.type || (raw.data_properties?.some((entry) => entry.id === item.id) ? "datatype" : "")))
    .map((item) => ({ id: item.id, label: item.label || localName(item.id), domain: item.domain || "—", target: item.datatype || item.range || "—" }));
  const shapes: OntologyShape[] = (raw.shacl_shapes || []).map((item) => ({
    id: item.id,
    target_class: item.target_class || (item.tables || []).join(" / ") || "—",
    severity: item.severity || "violation",
    rule_summary: item.rule_summary || item.message || item.id,
    sparql_hint: item.sparql_hint || "",
  }));
  const mappings: OntologyMapping[] = (raw.source_mappings || []).flatMap((item) => item.tables
    ? Object.entries(item.tables).map(([table, ontologyClass]) => ({
      source_table: item.source ? `${item.source}.${table}` : table, ontology_class: ontologyClass, key_column: "—",
    }))
    : [{ source_table: item.source_table || "—", ontology_class: item.ontology_class || "—", key_column: item.key_column || "—" }]);
  const actions: OntologyAction[] = (raw.actions || []).map((item) => ({
    id: item.id,
    label: item.label || item.id,
    description: item.description || (item.shape ? `关联 SHACL 形状 ${item.shape}` : ""),
    risk_level: item.risk_level || "medium",
  }));
  return { domain: raw.domain, classes, objectProperties, dataProperties, shapes, mappings, actions, turtle: raw.turtle || "" };
}

function normalizeSparql(raw: RawSparql): SparqlResult {
  const rows = Array.isArray(raw.rows) ? raw.rows : [];
  return {
    columns: raw.columns || raw.variables || Object.keys(rows[0] || {}),
    rows,
    count: raw.count ?? rows.length,
    source: raw.source || "",
  };
}

function normalizeValidation(raw: RawValidation): ValidationResult {
  const results = (raw.results || []).map<ShapeResult>((item) => ({
    shape_id: item.shape_id || item.shape || "—",
    target_class: item.target_class || "—",
    severity: item.severity || (item.conforms ? "info" : "violation"),
    conforms: item.conforms,
    violation_count: item.violation_count ?? 0,
    message: item.message || "",
  }));
  return {
    conforms: raw.conforms,
    source_name: raw.source_name || "当前数据源",
    checked_shapes: raw.checked_shapes ?? results.length,
    violation_count: raw.violation_count ?? results.reduce((sum, item) => sum + item.violation_count, 0),
    results,
  };
}

const classGrid = { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 235px), 1fr))", gap: 10 } as const;
const cardBody = { display: "grid", gap: 6, padding: "12px 14px", border: "1px solid #e2ebe6", borderRadius: 8, background: "#fbfdfc" } as const;
const muted = { color: "#6a7f75", fontSize: 11 } as const;
const mono = { font: '11px/1.6 ui-monospace, "Cascadia Code", Consolas, monospace', overflowWrap: "anywhere" } as const;
const chipRow = { display: "flex", flexWrap: "wrap", gap: 5 } as const;
const splitGrid = { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))", gap: 12 } as const;
const sparqlToolbar = { display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" } as const;
const sourceBar = { display: "flex", flexWrap: "wrap", gap: 10, alignItems: "end" } as const;
const shapeList = { display: "grid", gap: 6, margin: 0, padding: 0, listStyle: "none" } as const;

function OntologyActions({ api, actions, sourceId }: { api: OntologyApi; actions: OntologyAction[]; sourceId: string }) {
  const reasonId = useId();
  const [availability, setAvailability] = useState<ActionAvailability>();
  const [availabilityError, setAvailabilityError] = useState("");
  const [checkVersion, setCheckVersion] = useState(0);
  const [actionResult, setActionResult] = useState<ActionExecution>();
  const [actionBusy, setActionBusy] = useState("");
  const [actionError, setActionError] = useState("");

  useEffect(() => {
    if (!sourceId) return;
    const controller = new AbortController();
    setAvailability(undefined);
    setAvailabilityError("");
    void api<{ actions: ActionAvailability }>(
      `/ontology/actions/availability?source_id=${encodeURIComponent(sourceId)}`,
      { signal: controller.signal },
    ).then(({ actions: availableActions }) => {
      if (!controller.signal.aborted) setAvailability(availableActions);
    }).catch((cause) => {
      if (!controller.signal.aborted) {
        setAvailabilityError(cause instanceof Error ? cause.message : "无法检查动作可用性，请重试。");
      }
    });
    return () => controller.abort();
  }, [api, checkVersion, sourceId]);

  const execute = async (action: OntologyAction) => {
    if (!availability?.[action.id]?.available || actionBusy) return;
    setActionBusy(action.id);
    setActionError("");
    setActionResult(undefined);
    try {
      setActionResult(await api<ActionExecution>(`/ontology/actions/${encodeURIComponent(action.id)}/execute`, {
        method: "POST", body: JSON.stringify({ source_id: sourceId }),
      }));
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "本体动作执行失败。");
      if (cause instanceof ApiError && (cause.status === 404 || cause.status === 422)) {
        setCheckVersion((version) => version + 1);
      }
    } finally {
      setActionBusy("");
    }
  };

  return <section className="knowledge-section" aria-label="本体 Action 执行">
    <h3><Sparkles size={16} aria-hidden="true" />本体 Action 执行</h3>
    {!sourceId && <p className="detail-hint" role="status">请选择数据源后执行。</p>}
    {sourceId && !availability && !availabilityError && <p className="detail-hint" role="status">正在检查当前数据源支持的动作…</p>}
    {availabilityError && <div className="knowledge-document-header">
      <p className="form-error" role="alert">{availabilityError}</p>
      <Button type="button" tone="secondary" onClick={() => setCheckVersion((version) => version + 1)}>重新检查</Button>
    </div>}
    <div style={classGrid}>{actions.map((action) => {
      const title = actionTitle(action);
      const state = availability?.[action.id];
      const id = `${reasonId}-${action.id}`;
      return <div style={{ ...cardBody, display: "flex", flexDirection: "column", gap: 8 }} key={action.id}>
        <strong title={action.id}>{title}</strong>
        <small style={muted}>风险等级 <Badge tone={riskTone(action.risk_level)}>{riskLabel(action.risk_level)}</Badge></small>
        {action.description && <p style={{ margin: 0, color: "#4d6257", fontSize: 12, lineHeight: 1.6 }}>{action.description}</p>}
        {state?.reason && <p id={id} className="detail-hint" style={{ margin: 0 }}>{state.reason}</p>}
        <Button type="button" tone="secondary" onClick={() => void execute(action)}
          aria-label={`执行${title}`} aria-describedby={state?.reason ? id : undefined}
          loading={actionBusy === action.id} disabled={!state?.available || Boolean(actionBusy)}
          style={{ marginTop: "auto" }}>执行</Button>
      </div>;
    })}</div>
    {actionError && <p className="form-error" role="alert">{actionError}</p>}
    {actionResult && <div style={{ ...cardBody, gap: 6 }}>
      <strong role="status">{actionResult.summary}</strong>
      <small style={muted}>状态 {actionResult.status}{actionResult.audit_event_id ? ` · 审计事件 ${actionResult.audit_event_id}` : ""}</small>
      <pre style={{ ...mono, margin: 0, maxHeight: "16em", overflow: "auto" }}>{JSON.stringify(actionResult.result, null, 2)}</pre>
    </div>}
  </section>;
}

export function OntologyPanel({ api, knowledgeBaseId }: { api: OntologyApi; knowledgeBaseId?: string }) {
  const [overview, setOverview] = useState<RawOverview>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [sources, setSources] = useState<Source[]>([]);
  const [sourceError, setSourceError] = useState("");
  const [sourceId, setSourceId] = useState("");
  const [copyStatus, setCopyStatus] = useState("");
  const [query, setQuery] = useState(presets[0].query);
  const [result, setResult] = useState<SparqlResult>();
  const [queryError, setQueryError] = useState("");
  const [queryBusy, setQueryBusy] = useState(false);
  const [validation, setValidation] = useState<ValidationResult>();
  const [validateError, setValidateError] = useState("");
  const [validateBusy, setValidateBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      setOverview(await api<RawOverview>("/ontology/overview"));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "本体语义引擎读取失败");
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    let active = true;
    setSourceError("");
    void api<Source[]>("/data-sources").then((items) => {
      if (!active || !Array.isArray(items)) return;
      const usable = items.filter((item) => item.status === "active");
      setSources(usable);
      setSourceId((current) => usable.some((item) => item.id === current) ? current : usable[0]?.id || "");
    }).catch((cause) => {
      if (!active) return;
      setSourceError(cause instanceof Error ? cause.message : "无法读取数据源。");
    });
    return () => { active = false; };
  }, [api]);

  const data = overview ? normalizeOverview(overview) : undefined;

  const copyTurtle = async () => {
    if (!data?.turtle) return;
    try {
      await navigator.clipboard.writeText(data.turtle);
      setCopyStatus("已复制 Turtle");
    } catch {
      setCopyStatus("复制失败，请手动选择文本");
    }
  };

  const runSparql = async () => {
    if (!query.trim()) { setQueryError("请输入 SPARQL 查询。"); return; }
    setQueryBusy(true);
    setQueryError("");
    try {
      const raw = await api<RawSparql>("/ontology/sparql", {
        method: "POST",
        body: JSON.stringify({ query, ...(knowledgeBaseId ? { knowledge_base_id: knowledgeBaseId } : {}), ...(sourceId ? { source_id: sourceId } : {}) }),
      });
      setResult(normalizeSparql(raw || {}));
    } catch (cause) {
      setResult(undefined);
      setQueryError(cause instanceof Error ? cause.message : "SPARQL 查询失败");
    } finally {
      setQueryBusy(false);
    }
  };

  const validate = async () => {
    if (!sourceId) { setValidateError("请先选择用于校验的数据源。"); return; }
    setValidateBusy(true);
    setValidateError("");
    try {
      setValidation(normalizeValidation(await api<RawValidation>("/ontology/validate", { method: "POST", body: JSON.stringify({ source_id: sourceId }) })));
    } catch (cause) {
      setValidation(undefined);
      setValidateError(cause instanceof Error ? cause.message : "SHACL 校验失败");
    } finally {
      setValidateBusy(false);
    }
  };

  return <>
    <section className="knowledge-section">
      <div className="knowledge-document-header">
        <div>
          <h3><Network size={16} aria-hidden="true" />本体语义引擎</h3>
          <p className="detail-hint">{data?.domain ? `业务域：${data.domain}` : "统一类、属性、SHACL 规则与异构数据源映射。"}</p>
        </div>
        <Badge tone={data ? "success" : "neutral"}>{data ? `${data.classes.length} 类` : "未加载"}</Badge>
      </div>
      {error && <p className="form-error" role="alert">{error}　<Button type="button" tone="secondary" onClick={() => void load()}>重试加载</Button></p>}
      {!overview && !error && <p className="detail-hint" role="status">{loading ? "正在读取本体定义…" : "暂无本体定义。"}</p>}
      {sourceError && <p className="form-error" role="alert">{sourceError}</p>}
      {data && <div style={sourceBar}>
        <label style={{ display: "grid", gap: 4, color: "#6a7f75", fontSize: 11 }}>校验与执行数据源
          <Select value={sourceId} onChange={(event) => setSourceId(event.target.value)} aria-label="本体数据源" style={{ minWidth: 220 }}>
            <option value="">选择数据源</option>
            {sources.map((source) => <option key={source.id} value={source.id}>{source.name}</option>)}
          </Select>
        </label>
      </div>}
    </section>

    {data && data.classes.length > 0 && <section className="knowledge-section" aria-label="本体类与属性">
      <h3>领域类与属性</h3>
      <div style={classGrid}>{data.classes.map((item) => <div style={cardBody} key={item.id}>
        <div className="ontology-class-head">
          <strong>{item.label}</strong>
          <code className="ontology-curie" title={item.uri}>{curie(item.uri || item.id)}</code>
        </div>
        {item.enLabel && item.enLabel !== item.label && <small className="ontology-en">{item.enLabel}</small>}
        {item.description && <p style={{ margin: 0, color: "#4d6257", fontSize: 12, lineHeight: 1.5 }}>{item.description}</p>}
        {item.properties.length > 0 && <div style={chipRow}>{item.properties.map((property) => <Badge tone="neutral" key={property}>{property}</Badge>)}</div>}
      </div>)}</div>
    </section>}

    {data && (data.objectProperties.length > 0 || data.dataProperties.length > 0) && <section className="knowledge-section">
      <h3><GitBranch size={16} aria-hidden="true" />属性与关系</h3>
      <div className="ontology-chains" aria-label="核心业务关系链条">
        <span className="ontology-chains-title">核心业务关系链条</span>
        <ul>
          <li><b>供应商</b><em>—[供应订单]→</em><b>采购订单</b></li>
          <li><b>物料</b><em>—[持有库存]→</em><b>库存快照</b></li>
          <li><b>质检记录</b><em>—[检验批次]→</em><b>生产工单</b></li>
          <li><b>交付计划</b><em>—[履约订单]→</em><b>销售订单</b></li>
        </ul>
      </div>
      <div style={splitGrid}>
        {data.objectProperties.length > 0 && <div className="hermes-metrics-scroll">
          <table aria-label="对象属性">
            <thead><tr><th scope="col">对象属性</th><th scope="col">定义域</th><th scope="col">值域</th></tr></thead>
            <tbody>{data.objectProperties.map((item) => <tr key={item.id}>
              <th scope="row" title={item.id}>{item.label}</th><td>{classLabelFromRef(item.domain)}</td><td>{classLabelFromRef(item.target)}</td>
            </tr>)}</tbody>
          </table>
        </div>}
        {data.dataProperties.length > 0 && <div className="hermes-metrics-scroll">
          <table aria-label="数据属性">
            <thead><tr><th scope="col">数据属性</th><th scope="col">定义域</th><th scope="col">数据类型</th></tr></thead>
            <tbody>{data.dataProperties.map((item) => <tr key={item.id}>
              <th scope="row" title={item.id}>{item.label}</th><td>{classLabelFromRef(item.domain)}</td><td>{item.target}</td>
            </tr>)}</tbody>
          </table>
        </div>}
      </div>
    </section>}

    {data && data.mappings.length > 0 && <section className="knowledge-section">
      <h3><Braces size={16} aria-hidden="true" />异构表映射</h3>
      <div className="hermes-metrics-scroll">
        <table aria-label="异构表映射">
          <thead><tr><th scope="col">来源表</th><th scope="col">本体类</th><th scope="col">主键列</th></tr></thead>
          <tbody>{data.mappings.map((item) => <tr key={`${item.source_table}-${item.ontology_class}`}>
            <th scope="row"><code>{item.source_table}</code></th><td>{item.ontology_class}</td><td>{item.key_column}</td>
          </tr>)}</tbody>
        </table>
      </div>
    </section>}

    <section className="knowledge-section" aria-label="RDF Turtle">
      <details className="ontology-turtle">
        <summary><Braces size={16} aria-hidden="true" />查看 RDF / Turtle 源码</summary>
        <div className="ontology-turtle-body">
          <div className="knowledge-document-header">
            <span className="detail-hint">{copyStatus || "只读序列化内容，可用于外部校验。"}</span>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Button type="button" tone="secondary" onClick={() => void copyTurtle()} disabled={!data?.turtle}>
                <Copy size={14} aria-hidden="true" />复制 Turtle
              </Button>
            </div>
          </div>
          {data?.turtle ? <pre className="schema-preview" style={{ maxHeight: "24em", overflow: "auto", font: mono.font }} tabIndex={0}>{data.turtle}</pre>
            : <p className="detail-hint">尚无 Turtle 序列化内容。</p>}
        </div>
      </details>
    </section>

    <section className="knowledge-section" aria-label="SPARQL 语义查询台">
      <div className="knowledge-document-header">
        <h3><ScanSearch size={16} aria-hidden="true" />SPARQL 语义查询台</h3>
        <Badge tone="neutral">只读</Badge>
      </div>
      <div style={sparqlToolbar}>{presets.map((preset) => <Button key={preset.label} type="button" tone="secondary"
        onClick={() => { setQuery(preset.query); setQueryError(""); }}>{preset.label}</Button>)}</div>
      <label style={{ display: "grid", gap: 6, color: "#6a7f75", fontSize: 11 }}>SPARQL 查询
        <Textarea value={query} onChange={(event) => setQuery(event.target.value)} rows={7} spellCheck={false}
          aria-label="SPARQL 查询" style={{ font: mono.font }} />
      </label>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
        <Button type="button" onClick={() => void runSparql()} loading={queryBusy} disabled={queryBusy}>
          <Play size={14} aria-hidden="true" />执行 SPARQL
        </Button>
        {result && <span className="detail-hint" role="status">返回 {result.count} 行{result.source ? ` · 来源 ${result.source}` : ""}</span>}
      </div>
      {queryError && <p className="form-error" role="alert">{queryError}</p>}
      {result && (result.rows.length > 0 ? <div className="hermes-metrics-scroll">
        <table aria-label="SPARQL 查询结果">
          <thead><tr>{result.columns.map((column) => <th scope="col" key={column}>{column}</th>)}</tr></thead>
          <tbody>{result.rows.map((row, index) => <tr key={index}>
            {result.columns.map((column) => <td key={column}>{row[column] ?? "—"}</td>)}
          </tr>)}</tbody>
        </table>
      </div> : <p className="detail-hint" role="status">查询已执行，但没有匹配的三元组。</p>)}
    </section>

    <section className="knowledge-section" aria-label="SHACL 业务规则校验">
      <div className="knowledge-document-header">
        <h3><ShieldCheck size={16} aria-hidden="true" />SHACL 业务规则校验</h3>
        <Button type="button" tone="secondary" onClick={() => void validate()} loading={validateBusy} disabled={validateBusy || !sourceId}>
          校验当前数据源
        </Button>
      </div>
      {data && data.shapes.length > 0 ? <ul style={shapeList}>
        {data.shapes.map((shape) => <li key={shape.id} style={{ ...cardBody, gridTemplateColumns: "minmax(0,1fr) auto", alignItems: "start", gap: 10 }}>
          <div>
            <strong>{shape.rule_summary}</strong>
            <small style={{ ...muted, display: "block", marginTop: 4 }}>{classLabelFromRef(shape.target_class)} · <span title={shape.id}>{curie(shape.id)}</span></small>
            {shape.sparql_hint && <code style={{ ...mono, display: "block", marginTop: 6, color: "#4a6055" }}>{shape.sparql_hint}</code>}
          </div>
          <Badge tone={severityTone(shape.severity)}>{severityLabel(shape.severity)}</Badge>
        </li>)}
      </ul> : <p className="detail-hint">尚未注册 SHACL 形状。</p>}
      {validateError && <p className="form-error" role="alert">{validateError}</p>}
      {validation && (validation.checked_shapes === 0
        ? <p className="detail-hint" role="status">数据源 {validation.source_name} 暂无可校验的规则，请核对表授权和字段。</p>
        : <>
        <p role="status" style={{ margin: 0, color: validation.conforms ? "#2f6f57" : "#97493c", fontSize: 12 }}>
          <Badge tone={validation.conforms ? "success" : "danger"}>{validation.conforms ? "校验通过" : `${validation.violation_count} 项违规`}</Badge>
          <span>　数据源 {validation.source_name} · 检查 {validation.checked_shapes} 个形状</span>
        </p>
        {validation.results.length > 0 && <div className="hermes-metrics-scroll">
          <table aria-label="SHACL 校验结果">
            <thead><tr><th scope="col">形状</th><th scope="col">目标类</th><th scope="col">级别</th><th scope="col">违规数</th><th scope="col">说明</th></tr></thead>
            <tbody>{validation.results.map((item) => <tr key={item.shape_id}>
              <th scope="row" title={item.shape_id}>{curie(item.shape_id)}</th><td>{classLabelFromRef(item.target_class)}</td>
              <td><Badge tone={item.conforms ? "success" : severityTone(item.severity)}>{item.conforms ? "通过" : severityLabel(item.severity)}</Badge></td>
              <td>{item.violation_count}</td><td>{item.message}</td>
            </tr>)}</tbody>
          </table>
        </div>}
      </>)}
    </section>

    {data && data.actions.length > 0 && <OntologyActions key={sourceId} api={api} actions={data.actions} sourceId={sourceId} />}
  </>;
}
