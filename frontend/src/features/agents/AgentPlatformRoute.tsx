import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import {
  Activity, BrainCircuit, Check, Clock3, Cpu, DatabaseZap, ExternalLink, Gauge, Lock, Plus, RefreshCw,
  Route as RouteIcon, ServerCog, ShieldCheck, Sparkles, Trash2, X,
} from "lucide-react";
import { formatStatus, formatStepName } from "../analysis/run-labels";
import "./run-workspace.css";
import { NAV_ITEMS, NAV_PATHS } from "../../app/navigation";
import { canAccessNav } from "../../app/route-registry";
import type { AgentApproval, AgentStep, AnalysisRun, MCPServer, OrganizationSummary, UserMemory } from "../../app/domain-types";
import { AppShell } from "../../components/AppShell";
import { Badge, Button, Card, ConfirmDialog, Dialog, IconButton, Input, Select, Tabs } from "../../design-system/primitives";
import { API_BASE, apiRequest, clearStoredSession } from "../../services/api";
import { readCachedOrganization, writeCachedOrganization } from "../../services/session-cache";
import { EvolutionPanel } from "./EvolutionPanel";
import { HarnessPanel, type HarnessNavigateOptions, type HarnessTab } from "./HarnessPanel";
import { ModelConfigPanel } from "./ModelConfigPanel";
import { RedactionPolicyPanel } from "./RedactionPolicyPanel";
import { MemoryPanel } from "./MemoryPanel";
import { McpToolsPanel } from "./McpToolsPanel";

type Tab = "runs" | "harness" | "evolution" | "models" | "redaction" | "memory" | "mcp" | "approvals";
type RunTrace = { runId: string; steps: AgentStep[]; error?: string };

const tabs: { id: Tab; label: string; icon: typeof Activity }[] = [
  { id: "runs", label: "运行观测", icon: Activity },
  { id: "harness", label: "Harness 管控", icon: Gauge },
  { id: "evolution", label: "自进化", icon: Sparkles },
  { id: "models", label: "模型配置", icon: Cpu },
  { id: "redaction", label: "数据脱敏", icon: Lock },
  { id: "memory", label: "长期记忆", icon: BrainCircuit },
  { id: "mcp", label: "MCP 工具", icon: ServerCog },
  { id: "approvals", label: "人工审批", icon: ShieldCheck },
];

const runStatuses = ["completed", "failed", "running", "queued"] as const;

function statusTone(status: string) {
  return status === "completed" ? "success" : status === "failed" ? "danger" : status === "rejected" ? "danger" : "warning";
}

export function AgentPlatformRoute() {
  const navigate = useNavigate();
  const [search, setSearch] = useSearchParams();
  const tab = tabs.find((item) => item.id === search.get("tab"))?.id ?? "runs";
  const [token, setToken] = useState(() => localStorage.getItem("supplymind_token") || "");
  const [organization, setOrganization] = useState<OrganizationSummary | undefined>(() => readCachedOrganization(token) ?? undefined);
  const [runs, setRuns] = useState<AnalysisRun[]>([]);
  const [runsAvailable, setRunsAvailable] = useState(false);
  const [trace, setTrace] = useState<RunTrace>();
  const prefetchedTrace = useRef<RunTrace>();
  const [selectedRun, setSelectedRun] = useState<string>();
  const [pendingStepFocus, setPendingStepFocus] = useState<string>();
  const [stepFocusNotice, setStepFocusNotice] = useState("");
  const [stepDetail, setStepDetail] = useState<{ step: AgentStep; runId: string } | null>(null);
  const [runQuery, setRunQuery] = useState("");
  const [runStatus, setRunStatus] = useState("all");
  const [memories, setMemories] = useState<UserMemory[]>([]);
  const [memoryEnabled, setMemoryEnabled] = useState(true);
  const [servers, setServers] = useState<MCPServer[]>([]);
  const [approvals, setApprovals] = useState<AgentApproval[]>([]);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [notice, setNotice] = useState("");
  const [alert, setAlert] = useState("");
  const [loading, setLoading] = useState(false);
  const [newMemory, setNewMemory] = useState({ category: "kpi_interest", memory_key: "", content: "" });
  const [newServer, setNewServer] = useState({ name: "", endpoint: "" });
  const [savingMemory, setSavingMemory] = useState(false);
  const [savingServer, setSavingServer] = useState(false);
  const [togglingMemory, setTogglingMemory] = useState(false);
  const [confirm, setConfirm] = useState<{ title: string; description: string; confirmLabel: string; run: () => Promise<void> } | null>(null);
  const deletedRunIds = useRef(new Set<string>());
  const deleting = useRef(new Set<string>());
  const [deletingRunIds, setDeletingRunIds] = useState<ReadonlySet<string>>(() => new Set());
  const platformHeading = useRef<HTMLHeadingElement>(null);

  const [denied, setDenied] = useState(false);

  const api = useCallback(<T,>(path: string, init?: RequestInit) => apiRequest<T>(
    API_BASE, token, path, init, localStorage.getItem("supplymind_refresh") || undefined,
    (access, refresh) => { setToken(access); localStorage.setItem("supplymind_token", access); localStorage.setItem("supplymind_refresh", refresh); },
  ), [token]);

  const load = useCallback(async () => {
    setLoading(true); setNotice(""); setAlert("");
    const nextOrganization = await api<OrganizationSummary>("/organization").catch((error: unknown) => {
      setAlert(error instanceof Error ? error.message : "无法读取当前组织，请稍后重试。");
      return undefined;
    });
    if (!nextOrganization) { setLoading(false); return; }
    setOrganization(nextOrganization);
    writeCachedOrganization(nextOrganization, token);
    // Guard privileged endpoints: viewers must never trigger analyst-only calls.
    if (!canAccessNav("Agent 平台", nextOrganization.role, null)) {
      setDenied(true);
      setRuns([]); setMemories([]); setServers([]); setApprovals([]);
      setRunsAvailable(false);
      setPendingStepFocus(undefined);
      setTrace(undefined); setSelectedRun(undefined);
      setLoading(false);
      return;
    }
    setDenied(false);
    const supportsMcp = ["org_admin", "platform_admin"].includes(nextOrganization.role);
    const [runsResult, memoriesResult, settingsResult, serversResult, approvalsResult] = await Promise.allSettled([
      api<AnalysisRun[]>("/analyses?page=1&page_size=20"), api<UserMemory[]>("/me/memories"),
      api<{ enabled: boolean }>("/me/memory/settings"),
      supportsMcp ? api<MCPServer[]>("/mcp/servers") : Promise.resolve<MCPServer[] | undefined>(undefined),
      api<AgentApproval[]>("/agent-approvals?status=pending"),
    ]);
    setRunsAvailable(runsResult.status === "fulfilled");
    if (runsResult.status === "fulfilled") setRuns(runsResult.value.filter((run) => !deletedRunIds.current.has(run.id)));
    if (memoriesResult.status === "fulfilled") setMemories(memoriesResult.value);
    if (settingsResult.status === "fulfilled") setMemoryEnabled(settingsResult.value.enabled);
    if (supportsMcp && serversResult.status === "fulfilled" && serversResult.value) setServers(serversResult.value);
    if (!supportsMcp) setServers([]);
    if (approvalsResult.status === "fulfilled") setApprovals(approvalsResult.value);
    const failed = [runsResult, memoriesResult, settingsResult, supportsMcp ? serversResult : undefined, approvalsResult]
      .find((item) => item?.status === "rejected");
    if (failed?.status === "rejected") {
      const error = failed.reason;
      setAlert(error instanceof Error && "status" in error && error.status === 403
        ? "当前角色无法查看部分组织管理数据。"
        : error instanceof Error ? error.message : "部分 Agent 数据读取失败。");
    }
    setLoading(false);
  }, [api]);

  useEffect(() => { if (!token) navigate("/"); else void load(); }, [load, navigate, token]);

  const filteredRuns = useMemo(() => runs.filter((run) => {
    const matchesText = !runQuery || `${run.question} ${run.id}`.toLowerCase().includes(runQuery.toLowerCase());
    const matchesStatus = runStatus === "all" || run.status === runStatus;
    return matchesText && matchesStatus;
  }), [runs, runQuery, runStatus]);

  const currentRun = filteredRuns.find((run) => run.id === selectedRun) ?? filteredRuns[0];
  const runElapsedMs = currentRun?.started_at && currentRun.finished_at
    ? Math.max(0, Date.parse(currentRun.finished_at) - Date.parse(currentRun.started_at))
    : NaN;
  const runId = currentRun?.id;
  const readRunSteps = useCallback((id: string, signal: AbortSignal) =>
    api<AgentStep[]>("/analyses/" + encodeURIComponent(id) + "/steps", { signal }), [api]);

  useEffect(() => {
    if (tab !== "runs" || pendingStepFocus) return;
    if (!runId) { setTrace(undefined); return; }
    const readyTrace = prefetchedTrace.current;
    prefetchedTrace.current = undefined;
    if (readyTrace?.runId === runId) {
      setTrace(readyTrace);
      return;
    }
    const controller = new AbortController();
    setTrace(undefined);
    void readRunSteps(runId, controller.signal).then((steps) => {
      if (!controller.signal.aborted && !deletedRunIds.current.has(runId)) setTrace({ runId, steps });
    }).catch((error) => {
      if (!controller.signal.aborted && !deletedRunIds.current.has(runId)) {
        setTrace({ runId, steps: [], error: error instanceof Error ? error.message : "无法读取运行轨迹" });
      }
    });
    return () => controller.abort();
  }, [readRunSteps, runId, tab, refreshVersion, pendingStepFocus]);

  useEffect(() => {
    if (tab !== "runs" || !pendingStepFocus || loading) return;
    const targetName = pendingStepFocus;
    const label = formatStepName(targetName);
    const controller = new AbortController();
    const { signal } = controller;
    async function locateStep() {
      if (!runsAvailable) {
        setStepFocusNotice("最近运行读取失败，无法定位节点 " + label);
        setPendingStepFocus(undefined);
        return;
      }
      if (!runs.length) {
        setStepFocusNotice("暂无可查看的运行轨迹，无法定位节点 " + label);
        setPendingStepFocus(undefined);
        return;
      }
      let firstTrace: RunTrace | undefined;
      let readFailed = false;
      for (const run of runs) {
        try {
          const steps = await readRunSteps(run.id, signal);
          if (signal.aborted) return;
          const foundTrace = { runId: run.id, steps };
          if (run.id === runs[0].id) firstTrace = foundTrace;
          if (steps.some((step) => step.name === targetName)) {
            prefetchedTrace.current = foundTrace;
            setSelectedRun(run.id);
            setPendingStepFocus(undefined);
            return;
          }
        } catch {
          if (signal.aborted) return;
          readFailed = true;
        }
      }
      prefetchedTrace.current = firstTrace;
      setStepFocusNotice(readFailed
        ? "部分运行轨迹读取失败，无法确认节点 " + label + "，已打开最近运行轨迹"
        : "最近 20 次运行未触发节点 " + label + "，已打开最近运行轨迹");
      setPendingStepFocus(undefined);
    }
    void locateStep();
    return () => controller.abort();
  }, [loading, pendingStepFocus, readRunSteps, runs, runsAvailable, tab]);

  function cancelStepFocus() {
    setPendingStepFocus(undefined);
    setStepFocusNotice("");
  }

  function navigateFromHarness(nextTab: HarnessTab, options?: HarnessNavigateOptions) {
    if (nextTab === "runs") {
      setRunQuery("");
      setRunStatus(options?.runStatus ?? "all");
      setSelectedRun(undefined);
      setStepFocusNotice("");
      setPendingStepFocus(options?.targetStepName);
    }
    setSearch(nextTab === "runs" ? {} : { tab: nextTab });
  }

  const currentTrace = trace?.runId === runId ? trace : undefined;
  const totalStepElapsed = currentTrace?.steps.reduce((sum, step) => sum + (step.elapsed_ms ?? 0), 0) ?? 0;
  const formatShareLabel = (share: number) => (share > 0 && share < 0.1 ? "<0.1%" : `${share.toFixed(1)}%`);

  const kpis = useMemo(() => ({
    total: runs.length,
    completed: runs.filter((run) => run.status === "completed").length,
    failed: runs.filter((run) => run.status === "failed").length,
  }), [runs]);

  const stepTraceId = (step: AgentStep) => {
    const value = step.trace_id ?? step.output?.trace_id;
    return typeof value === "string" && value.trim() ? value : undefined;
  };
  const canManageMcp = ["org_admin", "platform_admin"].includes(organization?.role ?? "");
  const canWrite = !organization || ["analyst", "org_admin", "platform_admin"].includes(organization.role);

  const reportError = (error: unknown, fallback: string) => setAlert(error instanceof Error ? error.message : fallback);

  const toggleMemory = async () => {
    if (togglingMemory) return;
    const next = !memoryEnabled;
    setTogglingMemory(true);
    try {
      await api("/me/memory/settings", { method: "PATCH", body: JSON.stringify({ enabled: next }) });
      setMemoryEnabled(next);
      setNotice(next ? "长期记忆已启用" : "长期记忆已停用");
    } catch (error) {
      reportError(error, "记忆设置更新失败");
    } finally {
      setTogglingMemory(false);
    }
  };
  const createMemory = async (event: FormEvent) => {
    event.preventDefault();
    if (savingMemory) return;
    setAlert("");
    if (!newMemory.memory_key.trim() || !newMemory.content.trim()) {
      setAlert("请填写记忆键与记忆内容后再保存。");
      return;
    }
    setSavingMemory(true);
    try {
      const item = await api<UserMemory>("/me/memories", { method: "POST", body: JSON.stringify({ ...newMemory, confidence: 1 }) });
      setMemories((current) => [item, ...current]);
      setNewMemory({ category: "kpi_interest", memory_key: "", content: "" });
      setNotice("记忆已添加");
    } catch (error) { reportError(error, "记忆保存失败"); }
    finally { setSavingMemory(false); }
  };
  const removeMemory = async (id: string) => {
    try {
      await api(`/me/memories/${id}`, { method: "DELETE" });
      setMemories((current) => current.filter((item) => item.id !== id));
      setNotice("记忆已删除");
    } catch (error) { reportError(error, "记忆删除失败"); }
  };
  const createMemoryValue = async (value: { category: string; memory_key: string; content: string }) => {
    const item = await api<UserMemory>("/me/memories", { method: "POST", body: JSON.stringify({ ...value, confidence: 1 }) });
    setMemories((current) => [item, ...current]); setNotice("记忆已添加");
  };
  const updateMemoryValue = async (item: UserMemory, content: string) => {
    const updated = await api<UserMemory>(`/me/memories/${item.id}`, { method: "PATCH", body: JSON.stringify({ content, confidence: item.confidence }) });
    setMemories((current) => current.map((value) => value.id === updated.id ? updated : value)); setNotice("记忆已更新");
  };
  const clearMemories = () => setConfirm({ title: "清空全部长期记忆？", description: "此操作不可撤销，不会影响历史分析。", confirmLabel: "清空全部", run: async () => { await api("/me/memories", { method: "DELETE" }); setMemories([]); setNotice("长期记忆已清空"); } });
  const createServer = async (event: FormEvent) => {
    event.preventDefault();
    if (savingServer) return;
    setAlert("");
    if (!newServer.name.trim() || !newServer.endpoint.trim()) {
      setAlert("请填写服务名称与受控 HTTP 地址。");
      return;
    }
    setSavingServer(true);
    try {
      const item = await api<MCPServer>("/mcp/servers", { method: "POST", body: JSON.stringify({ name: newServer.name, transport: "streamable_http", endpoint: newServer.endpoint }) });
      setServers((current) => [item, ...current]);
      setNewServer({ name: "", endpoint: "" });
      setNotice("MCP Server 已添加");
    } catch (error) { reportError(error, "MCP Server 添加失败"); }
    finally { setSavingServer(false); }
  };
  const createServerValue = async (value: { name: string; transport: string; endpoint?: string; stdio_catalog_key?: string; auth_token?: string }) => {
    const item = await api<MCPServer>("/mcp/servers", { method: "POST", body: JSON.stringify(value) });
    setServers((current) => [item, ...current]); setNotice("MCP Server 已添加");
  };
  const testServer = async (id: string) => {
    try {
      const item = await api<MCPServer>(`/mcp/servers/${id}/test`, { method: "POST" });
      setServers((current) => current.map((server) => server.id === id ? item : server));
      setNotice("连接测试已完成");
    } catch (error) { reportError(error, "MCP Server 连接测试失败"); }
  };
  const toggleServer = async (server: MCPServer) => {
    try {
      const item = await api<MCPServer>(`/mcp/servers/${server.id}`, { method: "PATCH", body: JSON.stringify({ enabled: !server.enabled }) });
      setServers((current) => current.map((value) => value.id === item.id ? item : value));
    } catch (error) { reportError(error, "MCP Server 状态更新失败"); }
  };
  const removeServer = async (id: string) => {
    try {
      await api(`/mcp/servers/${id}`, { method: "DELETE" });
      setServers((current) => current.filter((item) => item.id !== id));
      setNotice("MCP Server 已删除");
    } catch (error) { reportError(error, "MCP Server 删除失败"); }
  };
  const decide = async (id: string, approved: boolean) => {
    try {
      const item = await api<AgentApproval>(`/agent-approvals/${id}/${approved ? "approve" : "reject"}`, { method: "POST", body: JSON.stringify({ reason: "已在控制台确认" }) });
      setApprovals((current) => current.filter((value) => value.id !== item.id));
      setNotice(approved ? "操作已批准" : "操作已拒绝");
    } catch (error) { reportError(error, approved ? "批准操作失败" : "拒绝操作失败"); }
  };

  const askDeleteMemory = (item: UserMemory) => setConfirm({
    title: "删除这条长期记忆？", description: `“${item.memory_key}”删除后不会影响历史分析记录。`,
    confirmLabel: "删除记忆", run: () => removeMemory(item.id),
  });
  const askDeleteServer = (server: MCPServer) => setConfirm({
    title: "删除这个 MCP Server？", description: `${server.name} 将立即停止被 Agent 调用，已完成的审计记录会保留。`,
    confirmLabel: "删除 Server", run: () => removeServer(server.id),
  });
  const removeRun = async (id: string) => {
    if (deleting.current.has(id) || deletedRunIds.current.has(id)) return;
    deleting.current.add(id);
    setDeletingRunIds(new Set(deleting.current));
    try {
      await api(`/analyses/${encodeURIComponent(id)}`, { method: "DELETE" });
      deletedRunIds.current.add(id);
      setRuns((current) => current.filter((run) => run.id !== id));
      setSelectedRun((current) => current === id ? undefined : current);
      setTrace((current) => current?.runId === id ? undefined : current);
      if (prefetchedTrace.current?.runId === id) prefetchedTrace.current = undefined;
      setNotice("分析运行记录已删除");
    } catch (error) {
      reportError(error, "分析运行删除失败");
    } finally {
      deleting.current.delete(id);
      setDeletingRunIds(new Set(deleting.current));
    }
  };
  const askDeleteRun = (run: AnalysisRun) => setConfirm({
    title: "删除这条分析记录？", description: `“${run.question}”的步骤轨迹与关联报告将一并清理，此操作不可撤销。`,
    confirmLabel: "删除记录", run: () => removeRun(run.id),
  });
  const askDecision = (item: AgentApproval, approved: boolean) => setConfirm({
    title: approved ? "批准这次操作？" : "拒绝这次操作？",
    description: `${item.tool_name} · ${item.side_effect}。审批结果会写入审计日志。`,
    confirmLabel: approved ? "批准操作" : "拒绝操作", run: () => decide(item.id, approved),
  });

  const runsPanel = <section className="agent-grid run-workspace">
    <div className="agent-kpi-strip">
      <Card className="agent-kpi"><small>总运行</small><strong>{kpis.total}</strong><span>最近 20 次分析</span></Card>
      <Card className="agent-kpi"><small>已完成</small><strong>{kpis.completed}</strong><span>含报告与洞察</span></Card>
      <Card className="agent-kpi"><small>失败</small><strong>{kpis.failed}</strong><span>可在轨迹中查看原因</span></Card>
    </div>
    <div className="agent-panel run-index">
      <div className="panel-heading"><h2>最近运行</h2><Badge tone="neutral">{filteredRuns.length}</Badge></div>
      <div className="agent-run-filters">
        <Input type="search" value={runQuery} onChange={(event) => { cancelStepFocus(); setRunQuery(event.target.value); }} placeholder="搜索问题或运行 ID" aria-label="搜索运行" />
        <Select value={runStatus} onChange={(event) => { cancelStepFocus(); setRunStatus(event.target.value); }} aria-label="按运行状态筛选">
          <option value="all">全部状态</option>
          {runStatuses.map((status) => <option key={status} value={status}>{formatStatus(status)}</option>)}
        </Select>
      </div>
      {filteredRuns.length ? <div className="agent-run-list">{filteredRuns.map((run) => <button key={run.id} className={runId === run.id ? "selected" : ""} aria-pressed={runId === run.id} onClick={() => { cancelStepFocus(); setSelectedRun(run.id); }}>
        <strong>{run.question}</strong><span className="run-index-meta"><span className={`run-state ${run.status}`}>{formatStatus(run.status)}</span><time dateTime={run.created_at}>{new Date(run.created_at).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}</time></span>
      </button>)}</div> : <p className="agent-empty" role="status">
        {loading ? "正在读取分析运行…" : runsAvailable && runStatus === "failed" && !kpis.failed
          ? "最近 20 次运行中无失败记录。" : runs.length ? "没有符合筛选条件的运行。" : "暂无分析运行。"}
      </p>}
    </div>
    <article className="agent-panel run-inspector">
      <div className="panel-heading"><h2><RouteIcon size={18} aria-hidden="true" />运行轨迹</h2>{currentRun && <div className="run-inspector-actions">
        <Link className="text-button" to={`${NAV_PATHS["分析会话"]}?run=${encodeURIComponent(currentRun.id)}`}>打开分析 ↗</Link>
        {canWrite && !["queued", "running", "waiting_approval"].includes(currentRun.status) && <Button tone="secondary" className="run-delete-button"
          disabled={deletingRunIds.has(currentRun.id)} title={deletingRunIds.has(currentRun.id) ? "正在删除…" : "删除这条运行记录"}
          onClick={() => askDeleteRun(currentRun)}>删除记录</Button>}
      </div>}</div>
      {currentRun && <header className="run-inspector-heading" key={currentRun.id}>
        <span className={`run-state ${currentRun.status}`}>{formatStatus(currentRun.status)}</span>
        <h3>{currentRun.question}</h3>
        <div className="run-facts">
          <span><Clock3 size={13} aria-hidden="true" />{new Date(currentRun.created_at).toLocaleString("zh-CN")}</span>
          <span>{{ data: "数据分析", knowledge: "知识检索", hybrid: "综合分析" }[currentRun.route || ""] || currentRun.route || "待路由"}</span>
          {Number.isFinite(runElapsedMs) && <span>运行耗时 {runElapsedMs.toLocaleString("zh-CN")} ms</span>}
          {totalStepElapsed > 0 && <span>步骤合计耗时 {totalStepElapsed.toLocaleString("zh-CN")} ms</span>}
          {currentRun.estimated_cost_usd != null && <span>预估费用 ${currentRun.estimated_cost_usd.toFixed(4)}</span>}
        </div>
      </header>}
      {stepFocusNotice && <p className="agent-notice run-focus-notice" role="status">{stepFocusNotice}</p>}
      {pendingStepFocus ? <p className="run-empty" role="status">正在最近 20 次运行中查找节点 {formatStepName(pendingStepFocus)}…</p>
        : !currentRun ? <p className="run-empty" role="status">{runs.length ? "没有符合筛选条件的运行，请调整关键词或状态筛选。" : "暂无可查看的运行。"}</p>
        : currentTrace?.steps.length ? <ol className="run-steps">{currentTrace.steps.map((step) => {
        const share = step.elapsed_ms != null && totalStepElapsed > 0 ? (step.elapsed_ms / totalStepElapsed) * 100 : null;
        const shareLabel = share != null ? formatShareLabel(share) : null;
        return <li key={step.id}>
        <Button tone="secondary" className="run-step-card" onClick={() => setStepDetail({ step, runId: runId ?? "" })}>
          <span className="run-step-head"><strong>{formatStepName(step.name)}</strong><Badge tone={statusTone(step.status)}>{formatStatus(step.status)}</Badge></span>
          <span className="run-step-meta">
            <span>{[step.prompt_version, step.elapsed_ms != null ? `${step.elapsed_ms.toLocaleString("zh-CN")} ms` : null].filter(Boolean).join(" · ") || "无版本信息"}</span>
            {shareLabel && <span className="run-step-share">耗时占比 {shareLabel}</span>}
          </span>
          {step.elapsed_ms != null && share != null && <span className="run-step-span" role="img" aria-label={`耗时 ${step.elapsed_ms} 毫秒，占比 ${shareLabel}`}
            data-tone={step.status === "failed" ? "danger" : step.status === "running" || step.status === "queued" ? "warning" : undefined}>
            <span style={{ display: "block", height: "100%", borderRadius: 99, width: `${step.elapsed_ms > 0 ? Math.max(1.5, Math.min(100, share)) : 0}%` }} />
          </span>}
          {step.input_summary && <span className="run-step-input">{step.input_summary}</span>}
          {step.error_message && <span className="run-step-error" role="alert">{step.error_message}</span>}
          <span className="run-step-link">查看输出与 Trace ID →</span>
        </Button>
      </li>;
      })}</ol> : <p className="run-empty" role="status">{currentTrace?.error || (currentTrace ? "此运行暂无节点轨迹。" : "正在读取轨迹…")}</p>}
    </article>
  </section>;

  const memoryPanel = <section className="agent-grid">
    <Card className="agent-panel">
      <div className="panel-heading">
        <div><strong>用户级长期记忆</strong><p>仅保存偏好、范围与 KPI 关注点，可随时关闭或清空。</p></div>
        <Button tone={memoryEnabled ? "secondary" : "primary"} disabled={togglingMemory} aria-busy={togglingMemory || undefined} onClick={() => void toggleMemory()}>{togglingMemory ? "正在保存…" : memoryEnabled ? "已启用 · 点击停用" : "已停用 · 点击启用"}</Button>
      </div>
      <form className="agent-inline-form" onSubmit={createMemory} aria-busy={savingMemory || undefined}>
        <Select value={newMemory.category} onChange={(event) => setNewMemory({ ...newMemory, category: event.target.value })} aria-label="记忆类别" disabled={savingMemory}>
          <option value="kpi_interest">KPI 关注</option><option value="factory_scope">工厂范围</option><option value="product_line">产品线</option><option value="time_range">时间范围</option>
        </Select>
        <Input value={newMemory.memory_key} onChange={(event) => setNewMemory({ ...newMemory, memory_key: event.target.value })} placeholder="记忆键" aria-label="记忆键" required disabled={savingMemory} />
        <Input value={newMemory.content} onChange={(event) => setNewMemory({ ...newMemory, content: event.target.value })} placeholder="内容" aria-label="记忆内容" required disabled={savingMemory} />
        <Button type="submit" aria-label="添加记忆" title={savingMemory ? "正在保存记忆…" : "添加记忆"} disabled={savingMemory || !newMemory.memory_key.trim() || !newMemory.content.trim()}>
          {savingMemory ? <RefreshCw className="spin-icon" size={16} /> : <Plus size={16} />}
        </Button>
      </form>
      {memories.length ? <div className="agent-memory-list">{memories.map((item) => <Card className="agent-memory-card" key={item.id}>
        <div><strong>{item.memory_key}</strong><small>{item.category} · 置信度 {Math.round(item.confidence * 100)}% · v{item.version}</small><p>{item.content}</p></div>
        <IconButton label="删除记忆" onClick={() => askDeleteMemory(item)}><Trash2 size={15} /></IconButton>
      </Card>)}</div> : <p className="agent-empty">暂无长期记忆。</p>}
    </Card>
    <aside className="agent-panel agent-policy"><BrainCircuit size={19} /><strong>记忆策略</strong><p>敏感凭据与个人身份信息不会写入长期记忆。记忆按组织和用户隔离，并携带置信度、来源和版本。</p></aside>
  </section>;

  const mcpPanel = <section className="agent-grid">
    {canManageMcp ? <>
      <Card className="agent-panel">
        <div className="panel-heading"><div><strong>受控 MCP Server</strong><p>仅允许白名单 HTTP 地址或部署目录预定义的 stdio 工具。</p></div></div>
        <form className="agent-inline-form" onSubmit={createServer} aria-busy={savingServer || undefined}>
          <Input value={newServer.name} onChange={(event) => setNewServer({ ...newServer, name: event.target.value })} placeholder="服务名称" aria-label="MCP 服务名称" required disabled={savingServer} />
          <Input value={newServer.endpoint} onChange={(event) => setNewServer({ ...newServer, endpoint: event.target.value })} placeholder="http://approved-host/mcp" aria-label="MCP 受控地址" required disabled={savingServer} />
          <Button type="submit" aria-label="添加 MCP Server" title={savingServer ? "正在添加 MCP Server…" : "添加 MCP Server"} disabled={savingServer || !newServer.name.trim() || !newServer.endpoint.trim()}>
            {savingServer ? <RefreshCw className="spin-icon" size={16} /> : <Plus size={16} />}
          </Button>
        </form>
        {servers.length ? <div className="agent-server-list">{servers.map((server) => <Card className="agent-server-card" key={server.id}>
          <div><span className={`server-status ${server.status}`} /><strong>{server.name}</strong><small>{server.transport} · {server.discovered_tools.length} 个工具</small><p>{server.endpoint || server.stdio_catalog_key}</p></div>
          <div className="agent-actions">
            <Badge tone={server.status === "connected" ? "success" : server.status === "failed" ? "danger" : "neutral"}>{server.status === "connected" ? "已连接" : server.status === "failed" ? "连接失败" : "未测试"}</Badge>
            <IconButton label="测试连接" onClick={() => void testServer(server.id)}><RefreshCw size={15} /></IconButton>
            <IconButton label={server.enabled ? "停用 Server" : "启用 Server"} onClick={() => void toggleServer(server)}><DatabaseZap size={15} /></IconButton>
            <IconButton label="删除 Server" onClick={() => askDeleteServer(server)}><Trash2 size={15} /></IconButton>
          </div>
        </Card>)}</div> : <p className="agent-empty">暂无外部 MCP Server。</p>}
      </Card>
      <aside className="agent-panel agent-policy"><ServerCog size={19} /><strong>内置工具</strong><p>平台内置 Schema、只读 SQL、Advanced RAG、图表与报告导出工具。所有调用都会进行租户令牌、RBAC、参数校验和审计。</p></aside>
    </> : <Card className="agent-panel">
      <div className="panel-heading"><div><strong>MCP Server 配置</strong><p>当前角色可查看运行轨迹与长期记忆，但外部 MCP Server 的配置仅对组织管理员和平台管理员开放。</p></div><Badge tone="neutral">需要管理员权限</Badge></div>
      <p className="agent-empty">分析师无法读取或新增 MCP Server；如需接入外部工具，请联系组织管理员。</p>
    </Card>}
  </section>;

  const approvalsPanel = <Card className="agent-panel">
    <div className="panel-heading"><div><strong>待审批操作</strong><p>只读分析自动执行；报告导出与外部副作用需要确认。</p></div><Badge tone={approvals.length ? "warning" : "neutral"}>{approvals.length}</Badge></div>
    {approvals.length ? <div className="agent-approval-list">{approvals.map((item) => <Card className="agent-approval-card" key={item.id}>
      <div><strong>{item.tool_name}</strong><small>运行 {item.analysis_run_id.slice(0, 8)} · {item.side_effect}</small><code>{JSON.stringify(item.request_payload)}</code></div>
      <div className="agent-actions">
        <Button tone="primary" onClick={() => askDecision(item, true)}><Check size={16} />批准</Button>
        <Button tone="danger" onClick={() => askDecision(item, false)}><X size={16} />拒绝</Button>
      </div>
    </Card>)}</div> : <p className="agent-empty">当前没有待审批操作。</p>}
  </Card>;

  if (denied) return <AppShell nav="Agent 平台" items={NAV_ITEMS.filter((item) => canAccessNav(item, organization?.role, null))} organizationName={organization?.name} busy={loading} onNavigate={(item) => navigate(NAV_PATHS[item])} onRefresh={() => void load()} onLogout={() => { clearStoredSession(); navigate("/"); }}>
    <section className="access-denied"><h1>无权限访问 Agent 平台</h1><p>仅分析师或组织管理员可访问 Agent 平台与运行轨迹。</p></section>
  </AppShell>;

  return <AppShell nav="Agent 平台" items={NAV_ITEMS.filter((item) => canAccessNav(item, organization?.role, null))} organizationName={organization?.name} busy={loading} onNavigate={(item) => navigate(NAV_PATHS[item])} onRefresh={() => { void load(); setRefreshVersion((version) => version + 1); }} onLogout={() => { clearStoredSession(); navigate("/"); }}>
    <section className="agent-platform">
      <div className="agent-platform-heading"><div><h1 ref={platformHeading} tabIndex={-1}>Agent 平台</h1><p>检查运行轨迹、评估提示词变更和处理待审批操作。</p></div><a className="icon-button" href={`${API_BASE.replace("/api/v1", "")}/.well-known/agent-card.json`} target="_blank" rel="noreferrer" title="查看 A2A Agent Card" aria-label="查看 A2A Agent Card"><ExternalLink size={16} /></a></div>
      <Tabs label="Agent 平台视图" value={tab} onValueChange={(value) => {
        if (value !== "runs") cancelStepFocus();
        setSearch(value === "runs" ? {} : { tab: value });
      }}
        items={tabs.map(({ id, label, icon: Icon }) => ({
          value: id,
          label: <span className="agent-tab-label"><Icon size={15} aria-hidden="true" />{label}{id === "approvals" && approvals.length > 0 ? <b>{approvals.length}</b> : null}</span>,
          content: id === "runs" ? runsPanel : id === "harness" ? <HarnessPanel api={api} onNavigateTab={navigateFromHarness} />
            : id === "evolution" ? <EvolutionPanel api={api} refreshVersion={refreshVersion} />
            : id === "models" ? <ModelConfigPanel api={api} canManage={canManageMcp} refreshVersion={refreshVersion} />
            : id === "redaction" ? <RedactionPolicyPanel api={api} canManage={canManageMcp} refreshVersion={refreshVersion} />
            : id === "memory" ? <MemoryPanel memories={memories} enabled={memoryEnabled} onToggle={toggleMemory} onCreate={createMemoryValue} onUpdate={updateMemoryValue} onDelete={(id) => { const item = memories.find((value) => value.id === id); if (item) askDeleteMemory(item); }} onClear={clearMemories} />
              : id === "mcp" ? <McpToolsPanel api={api} servers={servers} canManage={canManageMcp} onCreate={createServerValue} onTest={testServer} onToggle={toggleServer} onDelete={askDeleteServer} /> : approvalsPanel,
        }))} />
      {alert && <p className="agent-notice agent-notice-error" role="alert">{alert}</p>}
      {notice && <p className="agent-notice" role="status">{notice}</p>}
    </section>
    <Dialog open={Boolean(stepDetail)} onOpenChange={(open) => { if (!open) setStepDetail(null); }}
      title={stepDetail ? formatStepName(stepDetail.step.name) : "步骤详情"} description="节点状态、耗时、输入摘要与输出结果。" size="lg">
      {stepDetail && <div className="agent-step-detail">
        <div className="agent-step-facts">
          <span><small>状态</small><Badge tone={statusTone(stepDetail.step.status)}>{formatStatus(stepDetail.step.status)}</Badge></span>
          <span><small>耗时</small><strong>{stepDetail.step.elapsed_ms != null ? `${stepDetail.step.elapsed_ms} ms` : "—"}</strong></span>
          <span><small>提示词版本</small><strong>{stepDetail.step.prompt_version || "—"}</strong></span>
          <span><small>开始时间</small><strong>{new Date(stepDetail.step.created_at).toLocaleString("zh-CN")}</strong></span>
        </div>
        {stepDetail.step.input_summary && <div className="agent-step-block"><h3>输入摘要</h3><p>{stepDetail.step.input_summary}</p></div>}
        {stepDetail.step.error_message && <div className="agent-step-block agent-step-block-error"><h3>错误信息</h3><p>{stepDetail.step.error_message}</p></div>}
        <div className="agent-step-block"><h3>输出字段</h3><pre className="agent-step-output">{JSON.stringify(stepDetail.step.output ?? {}, null, 2)}</pre></div>
        <details className="agent-step-tech">
          <summary>查看调试标识（步骤 / 运行 / Trace ID）</summary>
          <div className="agent-step-tech-grid">
            <div><small>操作 ID（步骤 ID）</small><code className="agent-trace-id">{stepDetail.step.id || "—"}</code></div>
            <div><small>关联运行 ID</small><code className="agent-trace-id">{currentRun?.id || stepDetail.runId || "—"}</code></div>
            <div><small>Trace ID</small><code className="agent-trace-id">{stepTraceId(stepDetail.step) || "未记录"}</code></div>
          </div>
        </details>
      </div>}
    </Dialog>
    <ConfirmDialog open={Boolean(confirm)} onOpenChange={(open) => { if (!open) setConfirm(null); }}
      fallbackFocusRef={platformHeading}
      title={confirm?.title ?? ""} description={confirm?.description ?? ""} confirmLabel={confirm?.confirmLabel}
      onConfirm={() => { const action = confirm?.run; setConfirm(null); if (action) void action(); }} />
  </AppShell>;
}
