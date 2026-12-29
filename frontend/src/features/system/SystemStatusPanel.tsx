import { useState } from "react";
import { Link } from "react-router-dom";
import { Clock3, Copy, Gauge, Play, ShieldAlert, Terminal } from "lucide-react";
import { Badge, Button, Input } from "../../design-system/primitives";

type Dependency = { status: string; error?: string; node_count?: string; active_tasks?: string; failed_tasks?: string; dead_letter_tasks?: string; recent_errors?: { action: string; resource_type: string }[]; timeout_seconds?: string; degradation_policy?: string };
export type SystemStatusData = { status?: "ready" | "degraded"; dependencies: Record<string, Dependency>; data_sources: { id: string; name: string; host: string; status: string; last_tested_at?: string }[] };

export type PerformanceSnapshot = {
  total_runs?: number;
  completed_runs?: number;
  failed_runs?: number;
  failure_rate?: number;
  avg_duration_ms?: number;
  p50_duration_ms?: number;
  p95_duration_ms?: number;
  avg_first_step_ms?: number;
  slowest_nodes?: { name: string; count: number; avg_ms: number; p95_ms: number }[];
  token_usage?: { total_tokens?: number; estimated_cost_usd?: number };
  langfuse?: { enabled?: boolean; host?: string; status?: string };
};

export type LoadBenchmarkSample = { endpoint: string; status: number; elapsed_ms: number };
export type LoadBenchmark = {
  locust_command?: string;
  script_path?: string;
  latest_run?: {
    ran_at?: string;
    concurrency?: number;
    iterations?: number;
    total_requests?: number;
    qps?: number;
    avg_ms?: number;
    p50_ms?: number;
    p95_ms?: number;
    p99_ms?: number;
    error_rate?: number;
    concurrency_probe?: {
      contenders?: number;
      exclusive_violations?: number;
      fencing_monotonic?: boolean;
      lock_p50_ms?: number;
      lock_p95_ms?: number;
      cas_conflicts?: number;
      cas_succeeded?: number;
      cas_expected?: number;
      cas_consistent?: boolean;
    };
    samples?: LoadBenchmarkSample[];
  } | null;
};

const duration = (value?: number) => value == null ? "—" : value >= 1000 ? `${(value / 1000).toFixed(2)} s` : `${Math.round(value)} ms`;
const count = (value?: number) => value == null ? "—" : value.toLocaleString("zh-CN");
const percent = (value?: number) => value == null ? "—" : `${Math.round(value * 1000) / 10}%`;


const depNames: Record<string, string> = {
  postgres: "业务数据库", redis: "缓存与消息队列", worker: "异步分析 Worker",
  chat_model: "对话大模型", embedding_model: "向量模型", object_storage: "对象存储", mcp: "MCP 工具网关", api: "主 API 服务",
};
const statusLabels: Record<string, string> = {
  ok: "正常", configured: "已接入", active: "正常", failed: "异常", degraded: "降级", unavailable: "不可用",
};
const statusText = (raw: string) => statusLabels[raw.toLowerCase()] ?? raw;

export function SystemStatusPanel({ details }: { details: SystemStatusData | null }) {
  const tone = (status: string) => ["ok", "configured", "active"].includes(status) ? "allowed" : status === "degraded" ? "degraded" : "blocked";
  const healthy = (item: Dependency) => tone(item.status) === "allowed";
  const dependencies = Object.entries(details?.dependencies || {}).sort(([, a], [, b]) => Number(healthy(a)) - Number(healthy(b)));
  return <section className="system-status-card" aria-label="服务与数据源状态">
    <div className="system-status-section">
      <h2>核心服务依赖</h2>
      <div className="system-dep-grid">
        {dependencies.map(([name, item]) => <div className="system-dep-chip" key={name} title={item.error || undefined}>
          <span><b className={`access-dot ${tone(item.status)}`} />{depNames[name] || name}</span>
          <span className="system-dep-meta">
            <small>{statusText(item.status)}{item.node_count ? ` · ${item.node_count} 节点` : ""}</small>
            {(name === "chat_model" || name === "embedding_model") && (
              <Link className="system-dep-link" to="/models">切换模型</Link>
            )}
          </span>
        </div>)}
      </div>
    </div>
    <div className="system-status-section">
      <h2>当前组织数据源</h2>
      <div className="system-dep-grid">
        {(details?.data_sources || []).map((source) => <div className="system-dep-chip" key={source.id}
          title={source.last_tested_at ? `最近测试：${new Date(source.last_tested_at).toLocaleString("zh-CN")}` : "尚未测试"}>
          <span><b className={`access-dot ${tone(source.status)}`} />{source.name}</span>
          <small>{statusText(source.status)}</small>
        </div>)}
        {details && !details.data_sources.length && <span className="detail-hint">暂无组织数据源</span>}
      </div>
    </div>
  </section>;
}

export function PerformanceConsole({ performance, error }: { performance?: PerformanceSnapshot; error?: string }) {
  const langfuse = performance?.langfuse;
  return <section className="agent-panel" aria-label="链路性能观测">
    <div className="panel-heading">
      <div><strong><Gauge size={16} aria-hidden="true" />链路性能观测</strong><p>TTFT 首步耗时、P50/P95 延迟、失败率、慢节点与 Langfuse 接入状态。</p></div>
      <span title={langfuse?.host || "未配置"}>
        <Badge tone={langfuse?.enabled ? "success" : "neutral"}>
          {langfuse?.enabled ? "Langfuse · 已连接" : "Langfuse 未接入"}
        </Badge>
      </span>
    </div>
    {error && <p className="agent-empty" role="status">{error}</p>}
    {!performance && !error && <p className="agent-empty" role="status">正在读取链路性能指标…</p>}
    {performance && <>
      <div className="hermes-signal-grid system-metric-grid">
        <div className="hermes-signal"><span>TTFT 首步</span><strong>{duration(performance.avg_first_step_ms)}</strong><small>平均首步耗时</small></div>
        <div className="hermes-signal"><span>P50</span><strong>{duration(performance.p50_duration_ms)}</strong><small>中位延迟</small></div>
        <div className="hermes-signal"><span>P95</span><strong>{duration(performance.p95_duration_ms)}</strong><small>尾部延迟</small></div>
        <div className="hermes-signal"><span>平均耗时</span><strong>{duration(performance.avg_duration_ms)}</strong><small>{count(performance.completed_runs)} 次完成</small></div>
        <div className={performance.failure_rate != null && performance.failure_rate > 0.05 ? "hermes-signal blocked" : "hermes-signal"}>
          <span>失败率</span><strong>{percent(performance.failure_rate)}</strong><small>{count(performance.failed_runs)} / {count(performance.total_runs)} 次运行</small>
        </div>
      </div>
      <div className="hermes-metrics-scroll">
        <table aria-label="慢节点排行">
          <thead><tr><th scope="col">慢节点</th><th scope="col">次数</th><th scope="col">平均耗时</th><th scope="col">P95</th></tr></thead>
          <tbody>{(performance.slowest_nodes || []).map((node) => <tr key={node.name}>
            <th scope="row">{node.name}</th><td>{count(node.count)}</td><td>{duration(node.avg_ms)}</td><td>{duration(node.p95_ms)}</td>
          </tr>)}{!(performance.slowest_nodes || []).length && <tr><td colSpan={4}>暂无慢节点记录。</td></tr>}</tbody>
        </table>
      </div>
      <p className="system-status-row">
        <span>令牌用量 {count(performance.token_usage?.total_tokens)}</span>
        <span>预估成本 ${(performance.token_usage?.estimated_cost_usd ?? 0).toFixed(4)}</span>
        <span>Langfuse {langfuse?.host || "未配置"}</span>
      </p>
    </>}
  </section>;
}

export function LoadBenchmarkConsole({ benchmark, canRun, busy, error, onRun }: {
  benchmark?: LoadBenchmark;
  canRun: boolean;
  busy?: boolean;
  error?: string;
  onRun?: (concurrency: number, iterations: number) => void;
}) {
  const [concurrency, setConcurrency] = useState(2);
  const [iterations, setIterations] = useState(5);
  const [copyStatus, setCopyStatus] = useState("");
  const latest = benchmark?.latest_run;
  const command = benchmark?.locust_command || "locust -f backend/loadtest/locustfile.py";
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopyStatus("已复制压测命令");
    } catch {
      setCopyStatus("复制失败，请手动选择命令");
    }
  };
  return <section className="agent-panel" aria-label="Locust 压测与有界并发探针">
    <div className="panel-heading">
      <div><strong><Terminal size={16} aria-hidden="true" />Locust 压测与有界并发探针</strong><p>并发上限 5、迭代上限 20，避免压测影响演示环境。</p></div>
      <Badge tone={latest ? "success" : "neutral"}>{latest ? "已有压测记录" : "尚未压测"}</Badge>
    </div>
    <div className="benchmark-controls">
      <label>并发（1–5）
        <Input type="number" min={1} max={5} value={concurrency} disabled={!canRun || busy}
          aria-label="压测并发数"
          onChange={(event) => setConcurrency(Math.min(5, Math.max(1, Number(event.target.value) || 1)))} />
      </label>
      <label>迭代（1–20）
        <Input type="number" min={1} max={20} value={iterations} disabled={!canRun || busy}
          aria-label="压测迭代次数"
          onChange={(event) => setIterations(Math.min(20, Math.max(1, Number(event.target.value) || 1)))} />
      </label>
      <Button type="button" onClick={() => onRun?.(concurrency, iterations)}
        loading={busy} disabled={!canRun || busy || !onRun}>
        <Play size={14} aria-hidden="true" />运行有界压测
      </Button>
      {!canRun && <span className="agent-empty">仅组织管理员可发起压测。</span>}
    </div>
    {error && <p className="agent-empty" role="status">{error}</p>}
    <details className="system-cli-disclosure">
      <summary>查看 Locust 压测脚本命令</summary>
      <div className="system-cli-box">
        <code className="system-cli-command">{command}</code>
        <Button type="button" tone="secondary" onClick={() => void copy()}><Copy size={14} aria-hidden="true" />复制压测命令</Button>
        <span className="detail-hint" role="status">{copyStatus}</span>
      </div>
    </details>
    {latest ? <>
      <div className="hermes-signal-grid system-metric-grid">
        <div className="hermes-signal"><span>QPS</span><strong>{latest.qps == null ? "—" : latest.qps.toFixed(2)}</strong><small>每秒请求</small></div>
        <div className="hermes-signal"><span>P50</span><strong>{duration(latest.p50_ms)}</strong><small>中位延迟</small></div>
        <div className="hermes-signal"><span>P95</span><strong>{duration(latest.p95_ms)}</strong><small>尾部延迟</small></div>
        {latest.p99_ms != null && <div className="hermes-signal"><span>P99</span><strong>{duration(latest.p99_ms)}</strong><small>极值延迟</small></div>}
        <div className={latest.error_rate != null && latest.error_rate > 0.01 ? "hermes-signal blocked" : "hermes-signal"}>
          <span>错误率</span><strong>{percent(latest.error_rate)}</strong><small>{count(latest.total_requests)} 次请求</small>
        </div>
        {latest.concurrency_probe && <>
          <div className={latest.concurrency_probe.exclusive_violations ? "hermes-signal blocked" : "hermes-signal"}>
            <span>分布式互斥锁</span>
            <strong>{latest.concurrency_probe.exclusive_violations ? `${latest.concurrency_probe.exclusive_violations} 违规` : "0 违规"}</strong>
            <small>{count(latest.concurrency_probe.contenders)} 并发 · 锁 P95 {duration(latest.concurrency_probe.lock_p95_ms)}</small>
          </div>
          <div className={latest.concurrency_probe.cas_consistent === false ? "hermes-signal blocked" : "hermes-signal"}>
            <span>高冲突 CAS</span>
            <strong>{latest.concurrency_probe.cas_consistent ? "100% 收敛" : "存在冲突丢失"}</strong>
            <small>{count(latest.concurrency_probe.cas_conflicts)} 次冲突重试 · {count(latest.concurrency_probe.cas_succeeded)}/{count(latest.concurrency_probe.cas_expected)}</small>
          </div>
        </>}
      </div>
      <p className="system-status-row">
        <Clock3 size={13} aria-hidden="true" />
        {latest.ran_at ? new Date(latest.ran_at).toLocaleString("zh-CN") : "时间未记录"} · 并发 {latest.concurrency ?? "—"} · 迭代 {latest.iterations ?? "—"}
      </p>
      {(latest.samples || []).length > 0 && <div className="hermes-metrics-scroll">
        <table aria-label="压测采样">
          <thead><tr><th scope="col">接口</th><th scope="col">状态</th><th scope="col">耗时</th></tr></thead>
          <tbody>{(latest.samples || []).slice(0, 20).map((sample, index) => <tr key={`${sample.endpoint}-${index}`}>
            <th scope="row">{sample.endpoint}</th>
            <td><Badge tone={sample.status >= 200 && sample.status < 400 ? "success" : "danger"}>{sample.status}</Badge></td>
            <td>{duration(sample.elapsed_ms)}</td>
          </tr>)}</tbody>
        </table>
      </div>}
    </> : !error && <p className="agent-empty"><ShieldAlert size={13} aria-hidden="true" /> 尚未运行压测。选择并发与迭代后可执行一次有界探针。</p>}
  </section>;
}
