import { useCallback, useEffect, useId, useState, type ReactNode } from "react";
import { Activity, ArrowRight, BrainCircuit, Cpu, Gauge, Layers, RefreshCw, ShieldAlert, Sparkles, type LucideIcon } from "lucide-react";
import { Badge, Button, Card } from "../../design-system/primitives";

export type HarnessTab = "runs" | "memory" | "mcp" | "evolution";
export type HarnessNavigateOptions = { runStatus?: "failed"; targetStepName?: string };
type HarnessApi = <T>(path: string, init?: RequestInit) => Promise<T>;

type MemoryTier = { key?: string; id?: string; title?: string; scope?: string; persistence?: string; storage?: string; retention?: string; description?: string };
type Skill = { id: string; name: string; version: string; status: string; allowed_roles: string[]; required_tools: string[]; fallback_policy: string };
type HarnessOverview = {
  deepagents?: { framework?: string; version?: string; langgraph_checkpointer?: string; runtime_mode?: string };
  runtime?: Record<string, string>;
  memory_tiers?: MemoryTier[];
  skills?: Skill[];
  context_engineering?: { default_budget_chars?: number; max_chars?: number; compaction_strategy?: string; history_order?: string; priority?: string[] };
  fault_tolerance?: { sql_max_retries?: number; verify_max_retries?: number; supports_prompt_rollback?: boolean };
  policies?: { sql_max_attempts?: number; verification_max_attempts?: number; rollback?: string; export?: string };
};
type SlowNode = { name: string; count: number; avg_ms: number; p95_ms: number };
type Performance = {
  total_runs?: number;
  completed_runs?: number;
  failed_runs?: number;
  failure_rate?: number;
  avg_duration_ms?: number;
  p50_duration_ms?: number;
  p95_duration_ms?: number;
  avg_first_step_ms?: number;
  slowest_nodes?: SlowNode[];
  token_usage?: { total_tokens?: number; estimated_cost_usd?: number };
  langfuse?: { enabled?: boolean; configured?: boolean; sdk_installed?: boolean; host?: string; status?: string };
};

const tone = (status: string) => status === "active" || status === "ready" ? "success"
  : status === "blocked" || status === "disabled" || status === "deprecated" ? "danger" : "warning";

const duration = (value?: number) => value == null ? "—" : value >= 1000 ? `${(value / 1000).toFixed(2)} s` : `${Math.round(value)} ms`;
const count = (value?: number) => value == null ? "—" : value.toLocaleString("zh-CN");
const percent = (value?: number) => value == null ? "—" : `${Math.round(value * 1000) / 10}%`;
const tierName = (tier: MemoryTier) => tier.title || tier.key || tier.id || "记忆层";

type Navigate = (tab: HarnessTab, opts?: HarnessNavigateOptions) => void;

function NavButton({ label, onClick, className = "harness-nav-button" }: { label: string; onClick: () => void; className?: string }) {
  return <button type="button" className={className} onClick={onClick}>
    {label}<ArrowRight size={13} aria-hidden="true" />
  </button>;
}

function HarnessSpecCard({ title, stage, icon: Icon, description, children, action }: {
  title: string;
  stage: string;
  icon: LucideIcon;
  description: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  const titleId = useId();
  return <article className="harness-spec-cell" aria-labelledby={titleId}>
    <header className="harness-spec-head">
      <div className="harness-spec-heading">
        <span className="harness-spec-icon"><Icon size={15} aria-hidden="true" /></span>
        <h2 id={titleId} className="harness-spec-title">{title}</h2>
      </div>
      <span className="harness-spec-stage">{stage}</span>
    </header>
    <p>{description}</p>
    <footer className="harness-spec-footer">
      <div className="harness-spec-pills">{children}</div>
      {action}
    </footer>
  </article>;
}

export function HarnessPanel({ api, onNavigateTab }: { api: HarnessApi; onNavigateTab?: Navigate }) {
  const [overview, setOverview] = useState<HarnessOverview>();
  const [performance, setPerformance] = useState<Performance>();
  const [error, setError] = useState("");
  const [performanceNotice, setPerformanceNotice] = useState("");
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    const [overviewResult, performanceResult] = await Promise.allSettled([
      api<HarnessOverview>("/agent-harness/overview"),
      api<Performance>("/observability/performance"),
    ]);
    if (overviewResult.status === "fulfilled") setOverview(overviewResult.value);
    else setError(overviewResult.reason instanceof Error ? overviewResult.reason.message : "Harness 概览读取失败");
    if (performanceResult.status === "fulfilled") {
      setPerformance(performanceResult.value);
      setPerformanceNotice("");
    } else {
      setPerformance(undefined);
      setPerformanceNotice("链路性能观测暂不可用，后端启用 /observability/performance 后会自动显示。");
    }
    setLoading(false);
  }, [api]);

  useEffect(() => { void load(); }, [load]);

  // The contract exposes deepagents/context_engineering/fault_tolerance; the runtime
  // snapshot may instead expose runtime/policies. Normalize both without hiding either.
  const runtime = overview?.deepagents || {
    framework: "DeepAgents",
    version: overview?.runtime?.deepagents,
    langgraph_checkpointer: overview?.runtime?.langgraph ? `LangGraph ${overview.runtime.langgraph}` : undefined,
    runtime_mode: overview ? "langgraph" : undefined,
  };
  const budget = overview?.context_engineering?.default_budget_chars ?? overview?.context_engineering?.max_chars;
  const compaction = overview?.context_engineering?.compaction_strategy
    || [overview?.context_engineering?.history_order, overview?.context_engineering?.priority?.join(" > ")].filter(Boolean).join(" · ");
  const tolerance = {
    sql: overview?.fault_tolerance?.sql_max_retries ?? overview?.policies?.sql_max_attempts,
    verify: overview?.fault_tolerance?.verify_max_retries ?? overview?.policies?.verification_max_attempts,
    rollback: overview?.fault_tolerance?.supports_prompt_rollback ?? Boolean(overview?.policies?.rollback),
  };
  const langfuse = performance?.langfuse;
  const langfuseLabel = langfuse?.enabled ? "Langfuse 已接入"
    : langfuse?.configured ? "Langfuse 已配置 · SDK 未就绪"
      : langfuse?.sdk_installed ? "Langfuse SDK 已安装 · 未配置" : "Langfuse 未接入";
  const failedRuns = performance?.failed_runs ?? 0;
  const skills = overview?.skills || [];
  const tiers = overview?.memory_tiers || [];
  const slowNodes = performance?.slowest_nodes || [];
  const navigate: Navigate = (tab, opts) => onNavigateTab?.(tab, opts);

  return <section className="harness-bento-grid" aria-label="Harness 管控">
    <Card className="agent-panel harness-card harness-card--runtime">
      <div className="panel-heading">
        <div><strong>DeepAgents 运行时</strong><p>LangGraph 编排、检查点与上下文工程预算。</p></div>
        <Button tone="secondary" onClick={() => void load()} aria-label="刷新 Harness 概览"><RefreshCw size={15} aria-hidden="true" /></Button>
      </div>
      {error && <p className="agent-notice agent-notice-error" role="alert">{error}</p>}
      {!overview && !error ? <p className="agent-empty" role="status">{loading ? "正在读取 Harness 概览…" : "暂无概览数据。"}</p>
        : <dl className="harness-fact-grid">
          <div className="harness-fact"><dt>框架</dt><dd>{runtime.framework || "DeepAgents"}</dd></div>
          <div className="harness-fact"><dt>版本</dt><dd>{runtime.version || "—"}</dd></div>
          <div className="harness-fact"><dt>检查点</dt><dd>{runtime.langgraph_checkpointer || "—"}</dd></div>
          <div className="harness-fact"><dt>运行模式</dt><dd>{runtime.runtime_mode || "—"}</dd></div>
        </dl>}
      {overview && <dl className="harness-prop-list">
        <div className="harness-prop"><dt>默认上下文预算</dt><dd>{budget == null ? "—" : `${count(budget)} 字符`}</dd></div>
        <div className="harness-prop"><dt>压缩策略</dt><dd>{compaction || "—"}</dd></div>
      </dl>}
    </Card>

    <Card className="agent-panel harness-card harness-card--fault">
      <div className="panel-heading">
        <div><strong><ShieldAlert size={15} aria-hidden="true" />Think-Act-Observe 容错</strong><p>受限重试与可回滚的策略保护。</p></div>
        <Badge tone={tolerance.rollback ? "success" : "warning"}>{tolerance.rollback ? "支持回滚" : "回滚未启用"}</Badge>
      </div>
      <dl className="harness-prop-list">
        <div className="harness-prop"><dt>SQL 生成最大重试</dt><dd>{tolerance.sql ?? "—"} 次</dd></div>
        <div className="harness-prop"><dt>答案校验最大重试</dt><dd>{tolerance.verify ?? "—"} 次</dd></div>
        <div className="harness-prop"><dt>提示词回滚</dt><dd>{tolerance.rollback ? "已支持" : "未启用"}</dd></div>
      </dl>
      <p className="harness-hint">重试前先观测工具返回与校验反馈，超限后降级为可解释的失败状态。</p>
      <div className="harness-card-footer">
        <NavButton label="前往自进化与基准评估" onClick={() => navigate("evolution")} />
      </div>
    </Card>

    <Card className="agent-panel harness-card harness-card--memory">
      <div className="panel-heading">
        <div><strong><Layers size={15} aria-hidden="true" />记忆分层</strong><p>记忆按作用域、持久化与保留期分层治理。</p></div>
        <Badge tone="neutral">{tiers.length} 层</Badge>
      </div>
      {tiers.length > 0 ? <ul className="harness-memory-list">
        {tiers.map((tier, index) => <li key={tier.key || tier.id || index}>
          <div className="harness-memory-head">
            <strong>{tierName(tier)}</strong>
            <small>{[tier.key || tier.id, tier.scope, tier.persistence || tier.storage, tier.retention].filter(Boolean).join(" · ")}</small>
          </div>
          {tier.description && <p>{tier.description}</p>}
        </li>)}
      </ul> : <p className="agent-empty">{loading ? "正在读取记忆分层…" : "暂无记忆分层信息。"}</p>}
      <div className="harness-card-footer">
        <NavButton label="配置长期记忆" onClick={() => navigate("memory")} />
      </div>
    </Card>

    <Card className="agent-panel harness-card harness-card--skills">
      <div className="panel-heading">
        <div><strong><Sparkles size={15} aria-hidden="true" />Skills 生命周期</strong><p>技能版本、可用角色、必需工具与降级策略。</p></div>
        <div className="harness-heading-actions">
          <Badge tone="neutral">{skills.length} 个</Badge>
          <NavButton label="查看 MCP 工具目录" onClick={() => navigate("mcp")} />
        </div>
      </div>
      {skills.length > 0 ? <div className="harness-table-scroll harness-skills-table" role="region" aria-label="Skills 生命周期表格" tabIndex={0}>
        <table aria-label="Skills 生命周期">
          <thead><tr><th scope="col">技能</th><th scope="col">版本</th><th scope="col">状态</th><th scope="col">允许角色</th><th scope="col">降级策略</th></tr></thead>
          <tbody>{skills.map(skill => <tr key={skill.id}>
            <th scope="row">{skill.name || skill.id}<small>{skill.required_tools?.join(" · ") || "无必需工具"}</small></th>
            <td>{skill.version}</td>
            <td><Badge tone={tone(skill.status)}>{skill.status}</Badge></td>
            <td>{skill.allowed_roles?.join(" / ") || "—"}</td>
            <td>{skill.fallback_policy || "—"}</td>
          </tr>)}</tbody>
        </table>
      </div> : <p className="agent-empty">{loading ? "正在读取技能清单…" : "暂无技能注册信息。"}</p>}
    </Card>

    <Card className="agent-panel harness-card harness-card--trace">
      <div className="panel-heading">
        <div><strong><Gauge size={15} aria-hidden="true" />Trace / Span 性能概览</strong><p>首步耗时、分位延迟与慢节点排行。</p></div>
        <div className="harness-heading-actions">
          <Badge tone={langfuse?.enabled ? "success" : "neutral"}>{langfuseLabel}</Badge>
          {failedRuns > 0 && <NavButton label="查看最近失败运行" onClick={() => navigate("runs", { runStatus: "failed" })} />}
        </div>
      </div>
      {performanceNotice && <p className="agent-empty" role="status">{performanceNotice}</p>}
      {performance && <>
        <div className="harness-metric-grid">
          <div className="harness-metric"><span>TTFT 首步</span><strong>{duration(performance.avg_first_step_ms)}</strong><small>平均首步耗时</small></div>
          <div className="harness-metric"><span>P50</span><strong>{duration(performance.p50_duration_ms)}</strong><small>中位延迟</small></div>
          <div className="harness-metric"><span>P95</span><strong>{duration(performance.p95_duration_ms)}</strong><small>尾部延迟</small></div>
          <div className={performance.failure_rate != null && performance.failure_rate > 0.05 ? "harness-metric is-alert" : "harness-metric"}>
            <span>失败率</span><strong>{percent(performance.failure_rate)}</strong><small>{count(performance.failed_runs)} / {count(performance.total_runs)} 次运行</small>
          </div>
        </div>
        <div className="harness-table-scroll harness-slow-nodes-table">
          <table aria-label="慢节点排行">
            <thead><tr><th scope="col">节点</th><th scope="col">次数</th><th scope="col">平均耗时</th><th scope="col">P95</th><th scope="col">轨迹</th></tr></thead>
            <tbody>{slowNodes.map(node => <tr key={node.name}>
              <th scope="row">{node.name}</th><td>{count(node.count)}</td><td>{duration(node.avg_ms)}</td><td>{duration(node.p95_ms)}</td>
              <td className="harness-trace-action"><button type="button" className="harness-link-button" aria-label={`查看 ${node.name} 轨迹`}
                onClick={() => navigate("runs", { targetStepName: node.name })}>查轨迹 →</button></td>
            </tr>)}{!slowNodes.length && <tr><td colSpan={5}>暂无慢节点记录。</td></tr>}</tbody>
          </table>
        </div>
        <dl className="harness-prop-list">
          <div className="harness-prop"><dt>令牌用量</dt><dd>{count(performance.token_usage?.total_tokens)} tokens</dd></div>
          <div className="harness-prop"><dt>预估成本</dt><dd>${(performance.token_usage?.estimated_cost_usd ?? 0).toFixed(4)}</dd></div>
          <div className="harness-prop"><dt>Langfuse 状态</dt><dd>{langfuseLabel}{langfuse?.host ? ` · ${langfuse.host}` : ""}</dd></div>
        </dl>
      </>}
    </Card>

    <div className="harness-spec-strip">
      <HarnessSpecCard title="上下文压缩策略" stage="01 · 预算护栏" icon={Cpu}
        description="先为当前问题预留预算，再依次纳入最近问答和用户记忆。">
        <span className="harness-spec-pill">{budget == null ? "动态字符预算" : `预算 ${count(budget)} 字符`}</span>
        <span className="harness-spec-pill">最近轮次优先</span>
      </HarnessSpecCard>
      <HarnessSpecCard title="Langfuse 链路观测" stage="02 · 链路追踪" icon={Activity}
        description="汇总首步延迟与分位耗时，可在运行轨迹中追查慢节点和失败步骤。"
        action={<NavButton className="harness-link-button" label="查看运行轨迹" onClick={() => navigate("runs")} />}>
        <span className="harness-spec-pill">
          <span className={`governance-state-dot ${langfuse?.enabled ? "is-ok" : "is-muted"}`} aria-hidden="true" />
          {langfuseLabel}
        </span>
        <span className="harness-spec-pill">TTFT {duration(performance?.avg_first_step_ms)}</span>
      </HarnessSpecCard>
      <HarnessSpecCard title="策略注册与变更门禁" stage="03 · 变更门禁" icon={BrainCircuit}
        description="统一注册记忆层、技能与容错策略，变更须通过评估并由管理员审批。"
        action={<NavButton className="harness-link-button" label="自进化门禁" onClick={() => navigate("evolution")} />}>
        <span className="harness-spec-pill">
          {overview == null ? "记忆分层与技能注册" : `${tiers.length} 层记忆 · ${skills.length} 项技能`}
        </span>
        <span className="harness-spec-pill">双集门禁审批</span>
      </HarnessSpecCard>
    </div>
  </section>;
}
