import { useCallback, useEffect, useRef, useState } from "react";
import { Gauge, Play, Sparkles } from "lucide-react";
import { Badge, Button, Card, ConfirmDialog, Dialog, Input, Select } from "../../design-system/primitives";
import { ApiError } from "../../services/api";

type Api = <T>(path: string, init?: RequestInit) => Promise<T>;
type Scope = "rag_rerank" | "sql_generation";
type Decision = "approve" | "reject" | "rollback";
type EvaluationStatus = "queued" | "running" | "passed" | "failed" | "failed_gate";
type Evaluation = {
  id: string;
  status: EvaluationStatus;
  model: string;
  suite_version: string;
  failure_reason: string | null;
  metrics: {
    baseline?: Record<string, number>;
    candidate?: Record<string, number>;
    thresholds?: Record<string, number>;
  };
};
type Candidate = {
  id: string;
  scope: Scope;
  version: string;
  baseline_version: string;
  status: "candidate" | "approved" | "rejected" | "rolled_back";
  signal_counts: Record<string, number>;
  evaluation: Evaluation | null;
  decision_reason: string | null;
  decided_at?: string | null;
  prompt_text?: string | null;
};
type GenerationStatus = "queued" | "running" | "completed" | "failed";
type Generation = {
  id: string;
  scope: Scope;
  status: GenerationStatus;
  baseline_version: string;
  candidate_id: string | null;
  retry_of?: string | null;
  failure_reason: string | null;
};
type Signal = { id: string; kind: string; eligible?: boolean; run_id?: string; created_at?: string };
type SignalPool =
  | { status: "loading" }
  | { status: "ready"; items: Signal[] }
  | { status: "error"; message: string; refreshOverview?: boolean };
type GenerationSubmissions = Partial<Record<Scope, { retryId?: string }>>;
type Dataset = { id?: string; version: number; case_count: number };
type Evolution = {
  can_review: boolean;
  active_versions: Record<Scope, string>;
  candidates: Candidate[];
  generations?: Generation[];
  datasets?: Partial<Record<Scope, Dataset>>;
};
type HarnessCase = {
  id: string;
  category: string;
  question: string;
  expected_tools: string[];
  actual_tools: string[];
  rule_score: number;
  tool_score: number;
  geval_score: number;
  passed: boolean;
  failure_type?: string | null;
  reason?: string | null;
};
type HarnessRun = {
  status: string;
  pass_rate: number;
  quality_failures: number;
  runtime_exceptions: number;
  metrics: { rule_pass_rate: number; tool_correctness: number; geval_quality: number; coreference_pass_rate: number };
  cases: HarnessCase[];
};
type HarnessEvaluation = {
  framework_comparison: { dimension: string; runtime_guardrail: string; offline_harness: string }[];
  thresholds: Record<string, number>;
  latest_run: HarnessRun | null;
};

const scopes: Record<Scope, string> = { rag_rerank: "RAG 重排", sql_generation: "SQL 生成" };
const scopeKeys: Scope[] = ["rag_rerank", "sql_generation"];
const loadingSignalPools: Record<Scope, SignalPool> = { rag_rerank: { status: "loading" }, sql_generation: { status: "loading" } };
const generationsPath = "/hermes/evolution/generations";
const generationPollInterval = 2500;
const maxGenerationRetries = 3;
const signalNames: Record<string, string> = {
  rag_rerank_degraded: "重排降级",
  rag_missing_citation: "缺少引用",
  sql_guard_rejected: "SQL Guard 拒绝",
  sql_retry: "SQL 重试",
  sql_generation_failed: "SQL 生成失败",
};
const metricNames: Record<string, string> = {
  case_count: "用例数量",
  citation_precision: "引用精确率",
  citation_recall: "引用召回率",
  exact_quote: "逐字引用",
  rerank_fallbacks: "重排降级次数",
  sql_result_accuracy: "SQL 结果准确率",
  sql_guard_positive: "合规 SQL 放行率",
  sql_guard_negative: "违规 SQL 拒绝率",
};
const evaluationLabels: Record<EvaluationStatus, string> = {
  queued: "评估排队中",
  running: "成对评估中",
  passed: "评估通过 · 待审批",
  failed: "评估未完成",
  failed_gate: "门禁未通过",
};
// A passed evaluation means different things depending on where the candidate ended up:
// only a still-pending candidate is actually waiting for an approval decision.
const passedEvaluationLabels: Record<Candidate["status"], string> = {
  candidate: "评估通过 · 待审批",
  approved: "成对评估通过 · 已生效",
  rolled_back: "历史评估通过 · 已回滚",
  rejected: "历史评估通过 · 已拒绝",
};
const failureLabels: Record<string, string> = {
  evaluation_timeout: "评估超时",
  ollama_rerank_required: "当前 RAG 重排未使用 Ollama",
  ollama_demo_model_required: "需要配置本地 Ollama 演示模型",
  ollama_model_digest_unavailable: "无法读取 Ollama 模型标识",
  ollama_configuration_changed: "Ollama 配置已变更",
  ollama_model_changed: "评估期间的 Ollama 模型已变更",
  ollama_response_unavailable: "Ollama 未返回有效结果",
  demo_source_required: "找不到当前组织的只读 PostgreSQL 演示库",
  evaluation_execution_failed: "执行评估时发生错误",
  suite_or_prompt_changed: "演示用例或提示词版本已变更",
  generation_failed: "候选提示词生成失败",
  generation_timeout: "候选提示词生成超时",
};
const generationLabels: Record<GenerationStatus, string> = {
  queued: "排队中",
  running: "生成中",
  completed: "已完成",
  failed: "生成失败",
};
const decisionLabels: Record<Decision, string> = { approve: "批准生效", reject: "拒绝", rollback: "回滚" };
const candidateLabels = { approved: "当前生效", rejected: "已拒绝", rolled_back: "已回滚" };
const actionDescriptions: Record<Decision, string> = {
  approve: "批准后，仅后续排队的分析会使用该候选版本。",
  reject: "拒绝后候选版本不会生效，历史分析不受影响。",
  rollback: "回滚后，仅后续排队的分析恢复使用基线版本。",
};

function isEvaluating(evaluation: Evaluation | null) {
  return evaluation?.status === "queued" || evaluation?.status === "running";
}

function isPendingGeneration(generation: Generation) {
  return generation.status === "queued" || generation.status === "running";
}

function isEligibleSignal(signal: Signal) {
  return signal.eligible !== false;
}

const candidateArchiveNotes: Partial<Record<Candidate["status"], string>> = {
  rolled_back: "该历史版本已回滚归档（无需审批）；如需升级，请在上方基于当前生效版本的异常信号生成新一代候选并评估审批。",
  rejected: "该历史版本已拒绝归档（无需审批）；如需升级，请在上方基于当前生效版本的异常信号生成新一代候选并评估审批。",
};

// Rank actionable work first so archived history never hides the live decisions.
function candidateRank(item: Candidate) {
  if (item.status === "candidate") return item.evaluation?.status === "passed" ? 0 : 1;
  return item.status === "approved" ? 2 : 3;
}

/** Stable priority ordering: equal ranks keep the backend relative order. */
function prioritizeCandidates(items: Candidate[]) {
  return items
    .map((item, index) => ({ item, index }))
    .sort((left, right) => candidateRank(left.item) - candidateRank(right.item) || left.index - right.index)
    .map(({ item }) => item);
}

const generationRank: Record<GenerationStatus, number> = { queued: 0, running: 1, completed: 2, failed: 2 };

/** Keep the freshest status per generation while preserving generations fetched earlier. */
function mergeGenerations(incoming: Generation[], current: Generation[]) {
  const merged = new Map<string, Generation>();
  for (const generation of [...incoming, ...current]) {
    const existing = merged.get(generation.id);
    if (!existing || generationRank[generation.status] >= generationRank[existing.status]) {
      merged.set(generation.id, generation);
    }
  }
  return [...merged.values()];
}

function signalDistribution(signals: Signal[]) {
  return Object.entries(signals.reduce<Record<string, number>>((counts, signal) => {
    counts[signal.kind] = (counts[signal.kind] ?? 0) + 1;
    return counts;
  }, {})).map(([kind, count]) => `${signalNames[kind] || kind} ${count} 次`).join(" · ");
}

function generationFailure(reason: string | null) {
  if (!reason) return "候选生成任务未完成，请重试。";
  return failureLabels[reason] || reason;
}

function metricValue(key: string, value?: number) {
  if (value === undefined) return "—";
  return key === "rerank_fallbacks" || key === "case_count" ? String(value) : Math.round(value * 100) + "%";
}

function failureMessage(reason: string) {
  const messages: Record<string, string> = {
    threshold: "未达阈值", regression: "相对基线退步", missing: "缺少指标", baseline: "基线测量失败",
  };
  return reason.split(", ").map((gate) => {
    const [type, metric] = gate.split(":");
    return metric && messages[type] ? (metricNames[metric] || metric) + "（" + messages[type] + "）" : failureLabels[gate] || gate;
  }).join("、");
}

function gateResult(key: string, candidate: number | undefined, threshold: number, baseline?: number) {
  if (candidate === undefined) return { pass: false, regressed: false, label: "缺少指标" };
  if (key === "rerank_fallbacks") {
    // Zero fallbacks is the only acceptable outcome; never allow regressions.
    const pass = candidate === 0 && (baseline === undefined || baseline === 0);
    return { pass, regressed: false, label: pass ? "0 次" : `候选 ${candidate} 次` };
  }
  const meetsThreshold = candidate >= threshold;
  const regressed = baseline !== undefined && candidate < baseline;
  const pass = meetsThreshold && !regressed;
  const delta = candidate - (regressed ? baseline : threshold);
  const deltaLabel = key === "case_count"
    ? `${delta > 0 ? "+" : ""}${delta}`
    : `${delta > 0 ? "+" : ""}${Math.round(delta * 100)}%`;
  return { pass, regressed, label: deltaLabel };
}

function evaluationBadge(evaluation: Evaluation, candidateStatus: Candidate["status"]) {
  if (evaluation.status === "passed") {
    const decided = candidateStatus === "rolled_back" || candidateStatus === "rejected";
    return { label: passedEvaluationLabels[candidateStatus], tone: decided ? "neutral" as const : "success" as const };
  }
  return {
    label: evaluationLabels[evaluation.status],
    tone: evaluation.status === "failed_gate" ? "danger" as const : "warning" as const,
  };
}

function EvaluationMetrics({ evaluation, candidateStatus }: { evaluation: Evaluation; candidateStatus: Candidate["status"] }) {
  const { baseline, candidate, thresholds } = evaluation.metrics;
  const badge = evaluationBadge(evaluation, candidateStatus);
  return <div className="hermes-evaluation-metrics">
    <div className="hermes-evaluation-meta">
      <Badge tone="neutral">{evaluation.model || "模型未配置"}</Badge>
      <Badge tone="neutral">{evaluation.suite_version}</Badge>
      <Badge tone={badge.tone}>{badge.label}</Badge>
    </div>
    {thresholds && (baseline || candidate) && <div className="hermes-metrics-scroll" role="region" aria-label="成对评估指标" tabIndex={0}>
      <table className="hermes-metrics-table">
        <thead><tr><th scope="col">指标</th><th scope="col">基线</th><th scope="col">候选</th><th scope="col">门禁</th><th scope="col">对比</th></tr></thead>
        <tbody>{Object.entries(thresholds).map(([key, threshold]) => {
          const gate = gateResult(key, candidate?.[key], threshold, baseline?.[key]);
          return <tr key={key}>
            <th scope="row">{metricNames[key] || key}</th>
            <td>{metricValue(key, baseline?.[key])}</td>
            <td>{metricValue(key, candidate?.[key])}</td>
            <td>{key === "rerank_fallbacks" ? "= 0" : `≥ ${metricValue(key, threshold)}`}</td>
            <td><Badge tone={gate.pass ? "success" : "danger"}>{gate.pass ? "达标" : gate.regressed ? "退步" : "未达标"} {gate.label}</Badge></td>
          </tr>;
        })}</tbody>
      </table>
    </div>}
    {evaluation.failure_reason && <p className="form-error" role="alert">{failureMessage(evaluation.failure_reason)}</p>}
  </div>;
}

function failureBadge(kind?: string | null) {
  if (!kind) return { label: "通过", tone: "success" as const };
  return /runtime|exception|error/i.test(kind) ? { label: "运行异常", tone: "danger" as const }
    : { label: "质量失败", tone: "warning" as const };
}

function isCoreference(item: HarnessCase) {
  return /coref|指代/i.test(`${item.category} ${item.id}`);
}

const ratio = (value?: number) => value == null ? "—" : `${Math.round(value * 1000) / 10}%`;

function HarnessEvaluationPanel({ api }: { api: <T>(path: string, init?: RequestInit) => Promise<T> }) {
  const [evaluation, setEvaluation] = useState<HarnessEvaluation>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    try {
      setEvaluation(await api<HarnessEvaluation>("/hermes/harness-evaluation"));
      setError("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Harness 评估读取失败");
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => { void refresh(); }, [refresh]);

  const run = async () => {
    setBusy(true);
    setNotice("");
    setError("");
    try {
      await api("/hermes/harness-evaluation/run", { method: "POST" });
      await refresh();
      setNotice("基准评估已完成，结果已刷新。");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "运行基准评估失败");
    } finally {
      setBusy(false);
    }
  };

  const latest = evaluation?.latest_run;
  const metrics = latest?.metrics;
  const matrix = evaluation?.framework_comparison || [];
  const cases = latest?.cases || [];
  const thresholds = evaluation?.thresholds || {};

  return <Card className="agent-panel">
    <div className="panel-heading">
      <div>
        <strong><Gauge size={16} aria-hidden="true" />Harness 评估方案（业务规则 / ToolCorrectness / GEval / 历史指代）</strong>
        <p>对照 Runtime Guardrail 与 Offline Harness，把质量失败与运行异常分开诊断。</p>
      </div>
      <div className="agent-actions">
        {latest && <Badge tone={latest.status === "passed" ? "success" : latest.status === "failed" ? "danger" : "warning"}>{latest.status}</Badge>}
        <Button type="button" onClick={() => void run()} loading={busy} disabled={busy}>
          <Play size={14} aria-hidden="true" />运行基准评估
        </Button>
      </div>
    </div>
    {error && <p role="alert" className="agent-notice agent-notice-error">{error}</p>}
    {notice && <p role="status" className="agent-notice">{notice}</p>}
    {!evaluation && !error && <p className="agent-empty" role="status">{loading ? "正在读取 Harness 评估方案…" : "暂无评估数据。"}</p>}
    {evaluation && <>
      {matrix.length > 0 && <div className="hermes-metrics-scroll" role="region" aria-label="评估框架对比表格" tabIndex={0}>
        <table aria-label="评估框架对比">
          <thead><tr><th scope="col">维度</th><th scope="col">Runtime Guardrail</th><th scope="col">Offline Harness</th></tr></thead>
          <tbody>{matrix.map(item => <tr key={item.dimension}>
            <th scope="row">{item.dimension}</th><td>{item.runtime_guardrail}</td><td>{item.offline_harness}</td>
          </tr>)}</tbody>
        </table>
      </div>}
      {latest ? <>
        <div className="hermes-signal-grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(128px, 1fr))" }}>
          <div className={latest.pass_rate >= (thresholds.pass_rate ?? 0.9) ? "hermes-signal" : "hermes-signal watch"}>
            <span>综合通过率</span><strong>{ratio(latest.pass_rate)}</strong><small>{cases.length} 个用例</small>
          </div>
          <div className="hermes-signal"><span>业务规则</span><strong>{ratio(metrics?.rule_pass_rate)}</strong><small>规则判定通过</small></div>
          <div className="hermes-signal"><span>ToolCorrectness</span><strong>{ratio(metrics?.tool_correctness)}</strong><small>工具选择正确</small></div>
          <div className="hermes-signal"><span>GEval 质量</span><strong>{ratio(metrics?.geval_quality)}</strong><small>答案质量评分</small></div>
          <div className="hermes-signal"><span>历史指代</span><strong>{ratio(metrics?.coreference_pass_rate)}</strong><small>指代消解通过</small></div>
          <div className={latest.runtime_exceptions > 0 ? "hermes-signal blocked" : "hermes-signal"}>
            <span>异常拆分</span><strong>{latest.quality_failures} / {latest.runtime_exceptions}</strong><small>质量失败 / 运行异常</small>
          </div>
        </div>
        {Object.keys(thresholds).length > 0 && <p className="hermes-signal-counts">
          阈值：{Object.entries(thresholds).map(([key, value]) => `${key} ≥ ${ratio(value)}`).join(" · ")}
        </p>}
        {cases.length > 0 && <div className="hermes-metrics-scroll" role="region" aria-label="Harness 评估用例诊断表格" tabIndex={0}>
          <table aria-label="Harness 评估用例诊断">
            <thead><tr><th scope="col">用例</th><th scope="col">类别</th><th scope="col">期望工具</th><th scope="col">实际工具</th><th scope="col">规则</th><th scope="col">Tool</th><th scope="col">GEval</th><th scope="col">判定</th></tr></thead>
            <tbody>{cases.map(item => {
              const failure = failureBadge(item.passed ? null : item.failure_type);
              return <tr key={item.id}>
                <th scope="row">{item.question || item.id}{item.reason && <small>{item.reason}</small>}</th>
                <td>{item.category}{isCoreference(item) && <Badge tone="neutral">历史指代</Badge>}</td>
                <td>{item.expected_tools?.join(" / ") || "—"}</td>
                <td>{item.actual_tools?.join(" / ") || "—"}</td>
                <td>{ratio(item.rule_score)}</td>
                <td>{ratio(item.tool_score)}</td>
                <td>{ratio(item.geval_score)}</td>
                <td><Badge tone={failure.tone}>{failure.label}</Badge></td>
              </tr>;
            })}</tbody>
          </table>
        </div>}
      </> : <p className="agent-empty">尚未运行 Harness 基准评估。点击“运行基准评估”生成业务规则、ToolCorrectness、GEval 与历史指代诊断。</p>}
    </>}
  </Card>;
}

function GenerationPoller({ api, id, onUpdate }: { api: Api; id: string; onUpdate: (generation: Generation) => void }) {
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let inFlight = false;
    let failures = 0;
    const timer = window.setInterval(async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const next = await api<Generation>(generationsPath + "/" + encodeURIComponent(id), { signal });
        if (signal.aborted) return;
        failures = 0;
        if (!isPendingGeneration(next)) window.clearInterval(timer);
        onUpdate(next);
      } catch (cause) {
        if (signal.aborted) return;
        const unavailable = cause instanceof ApiError && (cause.status === 403 || cause.status === 404);
        if (unavailable || ++failures > maxGenerationRetries) window.clearInterval(timer);
      } finally {
        inFlight = false;
      }
    }, generationPollInterval);
    return () => {
      window.clearInterval(timer);
      controller.abort();
    };
  }, [api, id, onUpdate]);
  return null;
}

function EvolutionSignalWorkbench({ evolution, signalPools, error, generations, submissions, reviewBusy, onReadSignals, onSubmit }: {
  evolution: Evolution;
  signalPools: Record<Scope, SignalPool>;
  error: string;
  generations: Generation[];
  submissions: GenerationSubmissions;
  reviewBusy: boolean;
  onReadSignals: (scope: Scope) => void;
  onSubmit: (scope: Scope, retryId?: string) => void;
}) {
  const active = generations.filter(isPendingGeneration);
  return <section className="evolution-signal-workbench" aria-label="线上异常信号池与候选生成">
    <div className="evolution-signal-workbench__heading">
      <div>
        <strong>线上异常信号池与候选生成</strong>
        <p>基于当前生效版本的线上异常信号，一键生成新一代候选提示词，再进入成对评估与审批。</p>
      </div>
      <Badge tone="neutral">管理员治理动作</Badge>
    </div>
    {error && <p role="alert" className="agent-notice agent-notice-error">{error}</p>}
    {active.length > 0 && <div className="evolution-generation-status" role="status">
      <span className="evolution-generation-dot" aria-hidden="true" />
      <div>
        <strong>正在基于异常信号生成候选提示词…</strong>
        <small>{active.map((item) => `${scopes[item.scope]} · ${generationLabels[item.status]}`).join(" · ")}</small>
      </div>
    </div>}
    <div className="evolution-signal-cards">
      {scopeKeys.map((scope) => {
        const pool = signalPools[scope];
        const scoped = pool.status === "ready" ? pool.items : [];
        const eligible = scoped.filter(isEligibleSignal);
        const archived = scoped.length - eligible.length;
        const baseline = evolution.active_versions[scope];
        const hasCandidate = evolution.candidates.some((candidate) => candidate.scope === scope && candidate.status === "candidate");
        const pending = active.some((item) => item.scope === scope);
        const failed = generations.find((item) => item.scope === scope && item.status === "failed"
          && item.baseline_version === baseline
          && !generations.some((successor) => successor.retry_of === item.id));
        const submission = submissions[scope];
        const retrying = Boolean(failed && submission?.retryId === failed.id);
        const generating = Boolean(submission && !submission.retryId);
        const busy = Boolean(submission) || reviewBusy || pool.status === "loading";
        return <section className="evolution-signal-card" key={scope} aria-label={`${scopes[scope]} 异常信号池`}>
          <div className="evolution-signal-card__head">
            <div>
              <strong>{scopes[scope]}</strong>
              <small>生效版本 <code>{baseline || "—"}</code></small>
            </div>
            {pool.status === "ready" && <Badge tone={eligible.length ? "warning" : "neutral"}>{eligible.length} 条有效信号</Badge>}
          </div>
          {pool.status === "loading" && <p className="evolution-signal-hint" role="status">正在读取异常信号…</p>}
          {pool.status === "error" && <div className="evolution-signal-read-error">
            <p className="agent-notice agent-notice-error" role="alert">异常信号读取失败。{pool.message}</p>
            <Button type="button" tone="secondary" onClick={() => onReadSignals(scope)}>重试读取</Button>
          </div>}
          {pool.status === "ready" && <p className="evolution-signal-distribution">{signalDistribution(eligible) || "当前生效版本暂无新增异常信号"}</p>}
          {archived > 0 && <p className="evolution-signal-archived">另有 {archived} 条历史旧版本信号已归档</p>}
          {pending ? <p className="evolution-signal-progress" role="status">正在基于异常信号生成候选提示词…</p>
            : hasCandidate ? <p className="evolution-signal-hint">当前已有待决策候选版本，请先在下方完成评估与审批。</p>
            : <>
              {(pool.status !== "ready" || !failed || eligible.length > 0) && <Button type="button" className="evolution-generate-button"
                disabled={!eligible.length || busy} aria-busy={generating || undefined} onClick={() => onSubmit(scope)}>
                {generating ? "正在提交…" : "基于异常信号生成候选版本"}
              </Button>}
              {failed && <div className="evolution-generation-failed">
                <div role="alert"><strong>候选生成失败</strong><p>{generationFailure(failed.failure_reason)}</p></div>
                <Button type="button" tone="secondary" disabled={busy || (pool.status === "error" && pool.refreshOverview)}
                  aria-busy={retrying || undefined} onClick={() => onSubmit(scope, failed.id)}>
                  {retrying ? "正在重试…" : "重试生成"}
                </Button>
              </div>}
            </>}
        </section>;
      })}
    </div>
  </section>;
}

export function EvolutionPanel({ api, refreshVersion }: {
  api: Api;
  refreshVersion: number;
}) {
  const [evolution, setEvolution] = useState<Evolution>();
  const [error, setError] = useState("");
  const [formError, setFormError] = useState("");
  const [reviewError, setReviewError] = useState("");
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<{ id: string; decision: Decision }>();
  const [scopeFilter, setScopeFilter] = useState<Scope | "all">("all");
  const [reason, setReason] = useState("");
  const [signalPools, setSignalPools] = useState(loadingSignalPools);
  const [generationError, setGenerationError] = useState("");
  const [generations, setGenerations] = useState<Generation[]>([]);
  const [submissions, setSubmissions] = useState<GenerationSubmissions>({});
  const [deleteCandidate, setDeleteCandidate] = useState<Candidate>();
  const [bootstrapScope, setBootstrapScope] = useState<Scope>();
  const [mutationNotice, setMutationNotice] = useState("");
  const candidateHeading = useRef<HTMLHeadingElement>(null);
  const inFlightSubmissions = useRef(new Set<Scope>());
  const mutationLifetime = useRef<AbortController>();
  const overviewRequest = useRef<AbortController>();
  const signalRequests = useRef<Partial<Record<Scope, AbortController>>>({});
  const pending = evolution?.candidates.some((candidate) => isEvaluating(candidate.evaluation));
  const candidates = prioritizeCandidates((evolution?.candidates ?? []).filter((item) => scopeFilter === "all" || item.scope === scopeFilter));

  const cancelSignalReads = useCallback(() => {
    for (const request of Object.values(signalRequests.current)) request.abort();
    signalRequests.current = {};
  }, []);

  const loadSignals = useCallback(async (scope: Scope) => {
    signalRequests.current[scope]?.abort();
    const request = new AbortController();
    signalRequests.current[scope] = request;
    setSignalPools((current) => ({ ...current, [scope]: { status: "loading" } }));
    let pool: SignalPool;
    try {
      const items = await api<Signal[]>("/hermes/evolution/signals?scope=" + scope + "&eligible_only=true", { signal: request.signal });
      if (!Array.isArray(items)) throw new Error("异常信号响应格式无效。");
      pool = { status: "ready", items };
    } catch (cause) {
      pool = { status: "error", message: cause instanceof Error ? cause.message : "请稍后重试。" };
    }
    if (request.signal.aborted) return;
    delete signalRequests.current[scope];
    setSignalPools((current) => ({ ...current, [scope]: pool }));
  }, [api]);

  const refresh = useCallback(async (committedMessage?: string): Promise<boolean> => {
    overviewRequest.current?.abort();
    const request = new AbortController();
    overviewRequest.current = request;
    cancelSignalReads();
    setSignalPools(loadingSignalPools);
    try {
      const next = await api<Evolution>("/hermes/evolution", { signal: request.signal });
      if (request.signal.aborted) return false;
      setEvolution(next);
      if (next.generations?.length) setGenerations((current) => mergeGenerations(next.generations ?? [], current));
      setError("");
      if (next.can_review === true) for (const scope of scopeKeys) void loadSignals(scope);
      return true;
    } catch (cause) {
      if (request.signal.aborted) return false;
      const message = cause instanceof Error ? cause.message : "请稍后重试";
      setError(committedMessage ? `${committedMessage}，自进化概览刷新失败：${message}` : message);
      const pool: SignalPool = { status: "error", message: "请重新读取自进化记录。", refreshOverview: true };
      setSignalPools({ rag_rerank: pool, sql_generation: pool });
      return false;
    } finally {
      if (overviewRequest.current === request) overviewRequest.current = undefined;
    }
  }, [api, cancelSignalReads, loadSignals]);

  useEffect(() => {
    const lifetime = new AbortController();
    mutationLifetime.current = lifetime;
    return () => {
      lifetime.abort();
      overviewRequest.current?.abort();
      cancelSignalReads();
    };
  }, [cancelSignalReads]);

  useEffect(() => { void refresh(); }, [refresh, refreshVersion]);
  useEffect(() => {
    if (!pending) return;
    const timer = window.setInterval(() => {
      if (!overviewRequest.current) void refresh();
    }, 3500);
    return () => window.clearInterval(timer);
  }, [pending, refresh]);

  const applyGeneration = useCallback((generation: Generation) => {
    setGenerations((current) => mergeGenerations([generation], current));
    if (!isPendingGeneration(generation)) void refresh();
  }, [refresh]);

  async function submitGeneration(scope: Scope, retryId?: string) {
    const signal = mutationLifetime.current?.signal;
    const pool = signalPools[scope];
    if (evolution?.can_review !== true || !signal || signal.aborted || busy || inFlightSubmissions.current.has(scope)) return;
    if (overviewRequest.current || signalRequests.current[scope] || pool.status === "loading" || (pool.status === "error" && pool.refreshOverview)) return;
    const signalIds = pool.status === "ready"
      ? Array.from(new Set(pool.items.filter(isEligibleSignal).map((item) => item.id).filter(Boolean)))
      : [];
    if (!retryId && !signalIds.length) return;
    inFlightSubmissions.current.add(scope);
    setSubmissions((current) => ({ ...current, [scope]: { retryId } }));
    setGenerationError("");
    try {
      const generation = retryId
        ? await api<Generation>(generationsPath + "/" + encodeURIComponent(retryId) + "/retry", { method: "POST", signal })
        : await api<Generation>(generationsPath, { method: "POST", signal, body: JSON.stringify({ scope, signal_ids: signalIds }) });
      if (!signal.aborted) applyGeneration(generation);
    } catch (cause) {
      const fallback = retryId ? "重试候选生成失败" : "候选生成请求失败";
      if (!signal.aborted) setGenerationError(cause instanceof Error ? cause.message : fallback);
    } finally {
      inFlightSubmissions.current.delete(scope);
      if (!signal.aborted) setSubmissions((current) => ({ ...current, [scope]: undefined }));
    }
  }

  async function update(id: string, action: "evaluations" | Decision, reviewReason?: string) {
    const signal = mutationLifetime.current?.signal;
    if (!signal || signal.aborted) return;
    setBusy(true);
    setError("");
    setReviewError("");
    try {
      await api("/hermes/evolution/candidates/" + id + "/" + action, {
        method: "POST",
        signal,
        body: reviewReason ? JSON.stringify({ reason: reviewReason }) : undefined,
      });
      if (signal.aborted) return;
      setReview(undefined);
      setReason("");
      setFormError("");
      setReviewError("");
      await refresh();
    } catch (cause) {
      if (signal.aborted) return;
      const message = cause instanceof Error ? cause.message : "提交操作失败";
      // Keep the dialog (and the typed reason) intact so the operator can retry.
      if (reviewReason !== undefined) setReviewError(message);
      else setError(message);
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  function startReview(id: string, decision: Decision) {
    setReview({ id, decision });
    setReason("");
    setFormError("");
    setReviewError("");
  }

  function submitReview() {
    if (!review) return;
    if (!reason.trim()) {
      setFormError("请填写审批理由，便于审计追溯。");
      return;
    }
    void update(review.id, review.decision, reason.trim());
  }

  function needsDataset(scope: Scope) {
    if (!evolution?.datasets?.[scope]) return true;
    return error.includes("组织评估数据集");
  }

  async function bootstrapDataset(scope: Scope) {
    const signal = mutationLifetime.current?.signal;
    if (!signal || signal.aborted || bootstrapScope || evolution?.can_review !== true) return;
    setBootstrapScope(scope);
    setMutationNotice("");
    setError("");
    try {
      const { id, version, case_count } = await api<Required<Dataset>>("/hermes/evolution/datasets/bootstrap", {
        method: "POST", signal, body: JSON.stringify({ scope }),
      });
      if (signal.aborted) return;
      setEvolution((current) => current && {
        ...current, datasets: { ...current.datasets, [scope]: { id, version, case_count } },
      });
      if (await refresh("评估数据集已初始化") && !signal.aborted) {
        setMutationNotice("已初始化组织评估数据集，现在可运行成对评估。");
      }
    } catch (cause) {
      if (!signal.aborted) setError(cause instanceof Error ? cause.message : "初始化组织评估数据集失败");
    } finally {
      if (!signal.aborted) setBootstrapScope(undefined);
    }
  }

  async function removeCandidate(item: Candidate) {
    const signal = mutationLifetime.current?.signal;
    if (!signal || signal.aborted || busy) return;
    setBusy(true);
    setError("");
    setMutationNotice("");
    try {
      await api(`/hermes/evolution/candidates/${encodeURIComponent(item.id)}`, { method: "DELETE", signal });
      if (signal.aborted) return;
      setEvolution((current) => current && {
        ...current, candidates: current.candidates.filter((candidate) => candidate.id !== item.id),
      });
      if (await refresh("候选提示词已删除") && !signal.aborted) setMutationNotice("候选提示词已删除。");
    } catch (cause) {
      if (!signal.aborted) setError(cause instanceof Error ? cause.message : "删除候选提示词失败");
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  return <>
  {evolution?.can_review === true && <>
    {generations.filter(isPendingGeneration).map(({ id }) => <GenerationPoller key={id} api={api} id={id} onUpdate={applyGeneration} />)}
    <EvolutionSignalWorkbench evolution={evolution} signalPools={signalPools} error={generationError} generations={generations}
      submissions={submissions} reviewBusy={busy} onSubmit={(scope, id) => void submitGeneration(scope, id)}
      onReadSignals={(scope) => {
        const pool = signalPools[scope];
        if (pool.status !== "error" || overviewRequest.current) return;
        if (pool.refreshOverview) void refresh();
        else void loadSignals(scope);
      }} />
  </>}
  <section className="agent-grid hermes-evolution-grid" aria-label="Hermes 自进化">
    <Card className="agent-panel">
      <div className="panel-heading">
        <div><strong>提示词版本与候选改进</strong><p>使用固定演示用例比较基线和候选版本。通过门禁后由管理员决定是否启用。</p></div>
        {evolution && <Badge tone={evolution.can_review ? "success" : "neutral"}>{evolution.can_review ? "可审批" : "只读"}</Badge>}
      </div>
      {error && <p role="alert" className="agent-notice">{error}</p>}
      {mutationNotice && <p role="status" className="agent-notice">{mutationNotice}</p>}
      {evolution ? <>
        <div className="hermes-active-versions">{(Object.entries(scopes) as [Scope, string][]).map(([scope, title]) => {
          const dataset = evolution.datasets?.[scope];
          return <Card className="hermes-signal hermes-dataset-card" key={scope}>
            <span>{title} · 生效版本</span>
            <code>{evolution.active_versions[scope]}</code>
            {evolution.can_review && dataset && <span className="hermes-dataset-badge">评估集 v{dataset.version}（{dataset.case_count} 例）</span>}
            {evolution.can_review && needsDataset(scope) && <Button type="button" tone="secondary" className="hermes-dataset-bootstrap"
              disabled={Boolean(bootstrapScope)} aria-busy={bootstrapScope === scope || undefined}
              onClick={() => void bootstrapDataset(scope)}>
              {bootstrapScope === scope ? "正在初始化…" : "初始化默认评估数据集"}
            </Button>}
          </Card>;
        })}</div>
        <div className="evolution-candidate-toolbar">
          <h2 ref={candidateHeading} tabIndex={-1}>候选版本</h2>
          <label>范围<Select value={scopeFilter} onChange={(event) => setScopeFilter(event.target.value as Scope | "all")}>
            <option value="all">全部</option>
            {(Object.entries(scopes) as [Scope, string][]).map(([scope, title]) => <option key={scope} value={scope}>{title}</option>)}
          </Select></label>
        </div>
        {candidates.length ? <div className="hermes-candidate-list hermes-candidates">
          {candidates.map((item) => {
            const evaluating = isEvaluating(item.evaluation);
            const candidateStatus = item.status !== "candidate" ? candidateLabels[item.status]
              : item.evaluation ? evaluationLabels[item.evaluation.status] : "待评估";
            const tone = item.status === "approved" ? "success" : item.status === "rejected" || item.status === "rolled_back" ? "danger"
              : item.evaluation?.status === "passed" ? "success" : item.evaluation?.status === "failed_gate" ? "danger" : "warning";
            return <Card className="hermes-candidate" key={item.id}>
              <div className="hermes-candidate-heading">
                <div><strong>{scopes[item.scope]}</strong><small>{item.baseline_version} → {item.version}</small></div>
                <Badge tone={tone}>{candidateStatus}</Badge>
              </div>
              <p className="hermes-signal-counts">{Object.entries(item.signal_counts).map(([kind, count]) => (signalNames[kind] || kind) + " " + count + " 次").join(" · ")}</p>
              {item.prompt_text && <details className="candidate-prompt-preview">
                <summary>查看候选提示词增量</summary>
                <pre>{item.prompt_text}</pre>
              </details>}
              {item.evaluation && <EvaluationMetrics evaluation={item.evaluation} candidateStatus={item.status} />}
              {item.decision_reason && <div className="candidate-decision">
                <strong>{item.status === "rolled_back" ? "回滚记录" : "审批记录"}</strong>
                {item.decided_at && <time dateTime={item.decided_at}>{new Date(item.decided_at).toLocaleString("zh-CN")}</time>}
                <p>{item.decision_reason}</p>
              </div>}
              {evolution.can_review && <div className="hermes-review-actions">
                {item.status === "candidate" && <>
                  <Button type="button" tone="secondary" disabled={busy || evaluating} loading={evaluating && busy} onClick={() => void update(item.id, "evaluations")}>
                    {evaluating ? "评估已提交" : item.evaluation ? "重新评估" : "运行成对评估"}
                  </Button>
                  {item.evaluation?.status === "passed" && <Button type="button" disabled={busy} onClick={() => startReview(item.id, "approve")}>{decisionLabels.approve}</Button>}
                  <Button type="button" tone="secondary" disabled={busy} onClick={() => startReview(item.id, "reject")}>{decisionLabels.reject}</Button>
                </>}
                {item.status === "approved" && <Button type="button" tone="secondary" disabled={busy} onClick={() => startReview(item.id, "rollback")}>{decisionLabels.rollback}</Button>}
                {item.status !== "approved" && Boolean(item.prompt_text) && !evaluating && <Button type="button" tone="secondary" className="hermes-candidate-delete" disabled={busy} onClick={() => setDeleteCandidate(item)}>删除候选</Button>}
              </div>}
              {(item.status === "rolled_back" || item.status === "rejected") && <p className="candidate-archive-note">
                {candidateArchiveNotes[item.status]}
              </p>}
            </Card>;
          })}
        </div> : <p className="agent-empty">暂无候选改进。发生重排降级、缺少引用或 SQL 生成异常时，系统会记录相应信号。</p>}
      </> : !error && <p className="agent-empty" role="status">正在读取自进化记录。</p>}
      <Dialog open={Boolean(review)} onOpenChange={(open) => { if (!open) { setReview(undefined); setFormError(""); setReviewError(""); } }}
        title={review ? `${decisionLabels[review.decision]}审批` : "候选审批"} description={review ? actionDescriptions[review.decision] : undefined}
        footer={<><Button tone="secondary" onClick={() => { setReview(undefined); setFormError(""); setReviewError(""); }}>取消</Button><Button disabled={busy || !review} onClick={submitReview}>确认{review ? decisionLabels[review.decision] : ""}</Button></>}>
        <label className="hermes-review-field">审批理由
          <Input id={"review-reason-" + (review?.id ?? "")} required maxLength={500} value={reason} onChange={(event) => { setReason(event.target.value); setFormError(""); setReviewError(""); }} placeholder="说明本次审批依据，至少填写一句" aria-label="审批理由" />
        </label>
        {formError && <p role="alert" className="agent-notice agent-notice-error">{formError}</p>}
        {reviewError && <p className="form-error" role="alert">{reviewError}</p>}
      </Dialog>
      <ConfirmDialog open={Boolean(deleteCandidate)} onOpenChange={(open) => { if (!open) setDeleteCandidate(undefined); }}
        fallbackFocusRef={candidateHeading}
        title="删除这个候选提示词？"
        description={deleteCandidate ? `“${scopes[deleteCandidate.scope]} ${deleteCandidate.version}”候选版本及其评估记录将被永久删除，当前生效版本不受影响。` : ""}
        confirmLabel="删除候选"
        onConfirm={() => { const item = deleteCandidate; setDeleteCandidate(undefined); if (item) void removeCandidate(item); }} />
    </Card>
    <aside className="agent-panel agent-policy hermes-safeguards">
      <Sparkles size={19} /><strong>自进化规则</strong>
      <p>每次分析排队时固定 RAG 重排和 SQL 生成的生效版本。审批或回滚只影响后续排队的分析。</p>
      <p>SQL 评估使用只读演示库与现有 SQL Guard。任何范围的候选都需要单独审批。</p>
    </aside>
  </section>
  <section className="agent-grid" aria-label="Harness 评估" style={{ gridTemplateColumns: "minmax(0, 1fr)", marginTop: 14 }}>
    <HarnessEvaluationPanel api={api} key={refreshVersion} />
  </section>
  </>;
}
