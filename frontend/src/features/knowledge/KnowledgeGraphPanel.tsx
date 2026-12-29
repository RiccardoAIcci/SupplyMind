import { useEffect, useState, type FormEvent } from "react";
import { useSearchParams } from "react-router-dom";
import { GitBranch, List, Search } from "lucide-react";
import type { Citation } from "../../app/domain-types";
import { ApiError } from "../../services/api";
import { DocumentPreview } from "./DocumentPreview";
import { EvidencePane } from "./EvidencePane";
import { KnowledgeGraphCanvas } from "./KnowledgeGraphCanvas";
import { describeSourceLocation } from "./source-location";
import "./knowledge-graph.css";

type GraphApi = <T>(path: string, init?: RequestInit) => Promise<T>;
type GraphBuild = {
  id: string;
  status: "queued" | "completed" | "failed";
  error_message: string | null;
};
export type GraphNode = {
  id: string;
  code: string;
  label: string;
  type: string;
  depth?: number;
  provenance?: GraphEvidence[];
};
type GraphEvidence = {
  kind?: "document";
  table?: string;
  row_key?: Record<string, string | number>;
  column: string;
  value: unknown;
  document_id?: string;
  document_version?: number;
  chunk_id?: string;
  document_name?: string;
  location?: Citation["location"];
  text?: string;
  node_id?: string;
};
export type GraphEdge = {
  id: string;
  from_id: string;
  to_id: string;
  label: string;
  provenance: GraphEvidence;
};
type GraphView = {
  sources: { id: string; name: string }[];
  source_id: string | null;
  build: GraphBuild | null;
  published_build_id: string | null;
  nodes: GraphNode[];
  edges: GraphEdge[];
  evidence: GraphEvidence[];
};

const domains = [
  ["procurement", "采购"], ["inventory", "库存"], ["production", "生产"],
  ["quality", "质量"], ["delivery", "交付"], ["sales", "销售"],
] as const;
const types: Record<string, string> = {
  supplier: "供应商", purchase_order: "采购订单", material: "物料", inventory_balance: "库存快照",
  work_order: "工单", inspection: "质检记录", sales_order: "销售订单", delivery_plan: "交付计划",
  factory: "工厂", customer: "客户", product_line: "产品线", region: "地区", metric: "指标",
};
const legendTypes: [string, string][] = [
  ["supplier", "供应商"], ["purchase_order", "采购订单"], ["material", "物料"], ["inventory_balance", "库存快照"],
  ["work_order", "生产工单"], ["inspection", "质检记录"], ["sales_order", "销售订单"], ["delivery_plan", "交付计划"],
  ["factory", "工厂"], ["product_line", "产品线"], ["customer", "客户"], ["region", "地区"], ["metric", "指标"],
];

export function KnowledgeGraphPanel({ api, knowledgeBaseId, canRebuild }: {
  api: GraphApi;
  knowledgeBaseId: string;
  canRebuild: boolean;
}) {
  const endpoint = `/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}/graph`;
  const [params, setParams] = useSearchParams();
  const source = params.get("source") || "";
  const domain = params.get("domain") || "";
  const query = params.get("q") || "";
  const nodeId = params.get("node") || "";
  const edgeId = params.get("edge") || "";
  const citedBuild = params.get("build") || "";
  const hops = params.get("hops") === "1" ? "1" : "2";
  const [input, setInput] = useState(query);
  const [load, setLoad] = useState<{ key: string; data?: GraphView; error?: string }>();
  const [actionError, setActionError] = useState("");
  const [building, setBuilding] = useState(false);
  const [revision, setRevision] = useState(0);
  const [mode, setMode] = useState<"canvas" | "list">("canvas");
  const [nodeLimit, setNodeLimit] = useState(12);

  const request = new URLSearchParams({ hops, limit: "40" });
  if (source) request.set("source_id", source);
  if (domains.some(([id]) => id === domain)) request.set("domain", domain);
  if (query) request.set("q", query);
  if (nodeId) request.set("node_id", nodeId);
  const requestPath = `${endpoint}?${request}`;
  const view = load?.key === requestPath ? load.data : undefined;
  const error = load?.key === requestPath ? load.error : undefined;
  const busy = !view && !error;
  const polling = view?.build?.status === "queued";
  useEffect(() => setInput(query), [query]);
  useEffect(() => setNodeLimit(12), [requestPath]);

  const change = (next: Record<string, string>) => {
    const updated = new URLSearchParams(params);
    updated.set("kb", knowledgeBaseId);
    updated.set("tab", "graph");
    for (const [key, value] of Object.entries(next)) {
      if (value) updated.set(key, value);
      else updated.delete(key);
    }
    setActionError("");
    setParams(updated);
  };

  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    const refresh = async () => {
      try {
        const data = await api<GraphView>(requestPath, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setLoad({ key: requestPath, data });
        if (data.build?.status === "queued") timer = window.setTimeout(() => void refresh(), 2000);
      } catch (cause) {
        if (controller.signal.aborted) return;
        const unavailable = cause instanceof ApiError && [403, 404].includes(cause.status);
        setLoad({ key: requestPath, error: unavailable
          ? "所选图谱或数据源已失效，或你没有访问权限。"
          : cause instanceof Error ? cause.message : "图谱加载失败" });
      }
    };
    void refresh();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [api, requestPath, revision]);

  const rebuild = async () => {
    const id = view?.source_id;
    if (!id) return;
    setBuilding(true);
    setActionError("");
    try {
      await api(`${endpoint}/rebuild`, { method: "POST", body: JSON.stringify({ source_id: id }) });
      setRevision((value) => value + 1);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "无法提交图谱重建");
    } finally {
      setBuilding(false);
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    change({ source: view?.source_id || source, q: input.trim(), node: "", edge: "", build: "" });
  };
  const explore = (id: string) => {
    change({ source: view?.source_id || source, q: "", domain: "", node: id, edge: "", build: "" });
  };
  const inspect = (id: string) => {
    change({ edge: id, build: "" });
  };
  const lookup = new Map(view?.nodes.map((node) => [node.id, node]));
  const selectedEdge = view?.edges.find((item) => item.id === edgeId);
  const focusedNode = lookup.get(nodeId) ?? view?.nodes.find((node) => node.depth === 0);
  const focusedCode = nodeId ? focusedNode?.code : undefined;
  useEffect(() => {
    if (focusedCode) setInput(focusedCode);
  }, [focusedCode]);
  const evidence = view?.evidence.filter((item) => !nodeId || item.node_id === nodeId) ?? [];
  const staleVersion = Boolean(citedBuild && view?.published_build_id && citedBuild !== view.published_build_id);
  const label = (id: string) => lookup.get(id)?.label || id;
  const measurement = `${view?.nodes.length || 0} 个实体 / ${view?.edges.length || 0} 条关系`;

  return (
    <section className="knowledge-graph" aria-busy={busy || building}>
      <form className="knowledge-graph__filters" onSubmit={submit}>
        <label>图谱数据源
          <select value={source || view?.source_id || ""} disabled={building} onChange={(event) => {
            change({ source: event.target.value, node: "", edge: "", build: "" });
          }}>
            {(!view?.sources.length || (source && !view.sources.some(({ id }) => id === source))) &&
              <option value={source}>{source ? "所选数据源" : "无可用数据源"}</option>}
            {view?.sources.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>
        <label>业务范围
          <select value={domain} onChange={(event) => {
            change({ domain: event.target.value, node: "", edge: "", build: "" });
          }}>
            <option value="">全部业务</option>
            {domains.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
        <label>实体名称或编号
          <input value={input} maxLength={240} onChange={(event) => setInput(event.target.value)} placeholder="例如 PO-20260801" />
        </label>
        <button className="primary-button" type="submit"><Search size={15} aria-hidden="true" />搜索图谱</button>
      </form>
      <div className="knowledge-graph__status">
        <p role="status">{busy ? "正在加载图谱…" : error ? "图谱不可用" : building || polling ? "正在重建图谱…" :
          view?.build?.status === "failed" ? (view.published_build_id ? "重建失败，显示上次发布版本。" : "图谱构建失败。") :
          view?.published_build_id ? measurement : "此数据源尚未发布图谱。"}</p>
        {canRebuild && <button type="button" className="secondary-button" onClick={() => void rebuild()}
          disabled={building || polling || !view?.source_id}>重建图谱</button>}
      </div>
      {(error || actionError || view?.build?.error_message) && <p className="form-notice" role="alert">
        {error || actionError || view?.build?.error_message}
      </p>}
      <section className="knowledge-graph__guide" aria-label="图谱使用指南">
        <div className="knowledge-graph__guide-copy">
          <h3>图谱使用指南</h3>
          <p>系统从已接入的数据源中抽取业务实体与关系。点击任意实体即可聚焦其邻域，并在「来源证据」中核对来源表、主键与原文档；图谱结论可直接联动 AI 分析与本体语义类。</p>
        </div>
        <ul className="knowledge-graph__legend" aria-label="实体类型图例">
          {legendTypes.map(([type, name]) => <li key={type}>
            <span className="knowledge-graph__legend-dot" data-type={type} aria-hidden="true" />{name}
          </li>)}
        </ul>
      </section>
      {error && <div className="row-actions">
        <button className="secondary-button" type="button" onClick={() => setRevision((value) => value + 1)}>重试加载</button>
        {source && <button className="text-button" type="button"
          onClick={() => change({ source: "", node: "", edge: "", build: "" })}>查看当前可用数据源</button>}
      </div>}
      {view?.published_build_id && !view.nodes.length && <p className="detail-hint" role="status">
        {nodeId ? "当前图谱无法打开该实体。可重新搜索。" : "未找到符合条件的实体。"}
      </p>}
      {(view?.nodes.length || edgeId) && !error && view ? <div className="knowledge-graph__content">
        <div className="knowledge-graph__map">
          <div className="knowledge-graph__toolbar">
            <div role="group" aria-label="图谱显示方式">
              <button type="button" aria-pressed={mode === "canvas"} onClick={() => setMode("canvas")}><GitBranch size={15} aria-hidden="true" />图谱</button>
              <button type="button" aria-pressed={mode === "list"} onClick={() => setMode("list")}><List size={15} aria-hidden="true" />关系列表</button>
            </div>
            <label>展开范围 <select aria-label="展开范围" value={hops} onChange={(event) => change({ hops: event.target.value })}>
              <option value="1">一跳</option><option value="2">两跳</option>
            </select></label>
            {nodeId && <button type="button" className="text-button"
              onClick={() => change({ node: "", edge: "", build: "" })}>返回全部实体</button>}
          </div>
          {view.nodes.length > 0 && <div className="knowledge-graph__index" aria-label="实体索引">
            <div className="knowledge-graph__index-head">
              <h4>实体索引</h4>
              <span>{view.nodes.length} 个实体 · 点击聚焦</span>
            </div>
            <div className="knowledge-graph__index-scroll">
              {view.nodes.slice(0, nodeLimit).map((node) => (
                <button key={node.id} type="button" className="knowledge-graph__index-item"
                  aria-pressed={node.id === nodeId}
                  title={`${types[node.type] || node.type} · ${node.label}${node.code !== node.label ? `（${node.code}）` : ""}`}
                  onClick={() => explore(node.id)}>
                  <span className="knowledge-graph__legend-dot" data-type={node.type} aria-hidden="true" />
                  <strong>{node.label}</strong>
                  {node.code !== node.label && <small>{node.code}</small>}
                  {!node.label.startsWith(types[node.type] || "\u0000") && <em>{types[node.type] || node.type}</em>}
                </button>
              ))}
              {view.nodes.length > nodeLimit && <button className="text-button" type="button"
                onClick={() => setNodeLimit((value) => value + 12)}>更多实体</button>}
            </div>
          </div>}
          {mode === "canvas" && view.nodes.length > 0 && <KnowledgeGraphCanvas nodes={view.nodes} edges={view.edges} onNode={explore} onEdge={inspect} selectedEdgeId={selectedEdge?.id} />}
          {mode === "list" && <ul className="knowledge-graph__relations" aria-label="当前图谱关系">
            {view.edges.map((edge) => <li key={edge.id}>
              <button type="button" className="knowledge-graph__edge" aria-pressed={edge.id === selectedEdge?.id}
                aria-label={`查看关系证据：${label(edge.from_id)} ${edge.label} ${label(edge.to_id)}`} onClick={() => inspect(edge.id)}>
                <span>{label(edge.from_id)}</span><span>{edge.label} →</span><span>{label(edge.to_id)}</span>
              </button>
            </li>)}
            {!view.edges.length && <li className="detail-hint">当前范围没有可见关系。</li>}
          </ul>}
        </div>
        <EvidencePane title="来源证据">
          {edgeId && !selectedEdge && <p className="detail-hint" role="status">该引用关系已经失效、移出当前范围或不可访问。</p>}
          {staleVersion && selectedEdge && <p className="detail-hint" role="status">引用来自较早的图谱版本。此处显示当前发布版本的关系。</p>}
          {selectedEdge
            ? <EvidenceCard knowledgeBaseId={knowledgeBaseId} item={selectedEdge.provenance}
                heading={`${label(selectedEdge.from_id)} · ${selectedEdge.label} · ${label(selectedEdge.to_id)}`} />
            : !edgeId && <>
              <p className="detail-hint">点选关系以查看上游记录。</p>
              {(focusedNode?.provenance ?? []).filter((item) => item.kind !== "document").slice(0, 2).map((item, index) => (
                <EvidenceCard key={index} item={item} heading={focusedNode!.label} knowledgeBaseId={knowledgeBaseId} />
              ))}
            </>}
          {evidence.slice(0, 8).map((item) => <EvidenceCard
            key={`${item.node_id}-${item.chunk_id}-${item.column}-${String(item.value)}`}
            item={item} heading={item.document_name ?? "文档证据"} knowledgeBaseId={knowledgeBaseId} />)}
        </EvidencePane>
      </div> : null}
    </section>
  );
}

function EvidenceCard({ item, heading, knowledgeBaseId }: { item: GraphEvidence; heading: string; knowledgeBaseId: string }) {
  const position = describeSourceLocation(item.location);
  const row = Object.entries(item.row_key ?? {}).map(([column, value]) => `${column}=${value}`).join(" / ");
  const value = typeof item.value === "string" ? item.value : JSON.stringify(item.value);
  return <article className="knowledge-graph__proof">
    <strong>{heading}</strong>
    <dl>
      {item.table && <div><dt>来源表</dt><dd><code>{item.table}</code></dd></div>}
      {row && <div><dt>记录主键</dt><dd><code>{row}</code></dd></div>}
      <div><dt>字段值</dt><dd><code>{item.column} = {value}</code></dd></div>
      {position && <div><dt>引用位置</dt><dd>{position}</dd></div>}
    </dl>
    {item.text && <p>{item.text}</p>}
    {item.document_id && item.document_version && <DocumentPreview filename={item.document_name || heading}
      documentId={item.document_id} version={item.document_version} location={item.location}
      knowledgeBaseId={knowledgeBaseId} chunkId={item.chunk_id} />}
  </article>;
}
