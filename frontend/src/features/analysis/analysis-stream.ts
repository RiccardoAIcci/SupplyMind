import type { AnalysisResult } from "../../app/domain-types";
import type { SseEvent } from "../../services/sse";

export type AnalysisStage = { id: string; name: string; status: "pending" | "running" | "completed" | "failed" | "skipped"; detail?: string };
export type StreamActivity = { event: string; message: string };
export type StreamTodoStatus = "pending" | "running" | "completed" | "failed" | "skipped";
export type StreamTodo = { id: string; title: string; status: StreamTodoStatus };
export type StreamContextBudget = { raw_chars: number; compressed_chars: number; reduction_pct: number; turns_kept: number };
type TerminalStatus = "completed" | "failed" | "cancelled" | "rejected";
export const isTerminalStatus = (status?: string): status is TerminalStatus =>
  status === "completed" || status === "failed" || status === "cancelled" || status === "rejected";
export const isActiveStatus = (status?: string) => status === "running" || status === "queued";
export type StreamSnapshot = {
  status: "idle" | "queued" | "running" | "waiting_approval" | TerminalStatus;
  runId?: string;
  stages: AnalysisStage[];
  activity: StreamActivity[];
  sqlDraft?: string;
  citationCount: number;
  rowCount?: number;
  result: AnalysisResult | null;
  error?: string;
  todos?: StreamTodo[];
  contextBudget?: StreamContextBudget;
  skills?: string[];
  tokenPreview?: string;
};

const labels: Record<string, string> = { router: "智能路由", memory: "加载记忆", rag: "深度检索", subagent: "并行子代理", schema: "读取数据结构", sql_planner: "生成查询", sql_guard: "校验查询", query: "执行查询", insight: "整理结论", approval: "等待审批", report: "生成报告" };
export const freshSnapshot = (): StreamSnapshot => ({ status: "idle", stages: Object.entries(labels).map(([id, name]) => ({ id, name, status: "pending" })), activity: [], citationCount: 0, result: null, todos: [], skills: [] });
const setStage = (snapshot: StreamSnapshot, id: string, status: AnalysisStage["status"], detail?: string) => ({ ...snapshot, stages: snapshot.stages.map((stage) => stage.id === id ? { ...stage, status, detail } : stage) });
const withActivity = (snapshot: StreamSnapshot, event: string, message: string): StreamSnapshot => ({ ...snapshot, activity: [...snapshot.activity, { event, message }].slice(-8) });

const retrievalLabels: Record<string, string> = {
  query_optimization: "优化检索词", dense_retrieval: "向量检索", bm25_retrieval: "关键词检索",
  graph_retrieval: "图谱检索", rrf_fusion: "融合候选", parent_context_mapping: "整理上下文",
};
const rerankLabels: Record<string, string> = { succeeded: "重排成功", fallback: "重排回退", skipped: "重排跳过" };

const todoStatuses: StreamTodoStatus[] = ["pending", "running", "completed", "failed"];
const phaseLabels: Record<string, string> = { think: "思考", plan: "规划", act: "执行", observe: "观察", verify: "校验", reflect: "反思" };
const todoLabels: Record<string, string> = { context_loader: "加载上下文", router: "识别问题类型", data_analysis: "数据分析", knowledge_research: "检索知识库", synthesis_agent: "汇总答案", answer_verifier: "校验答案", approval_gate: "审批确认", complete: "完成分析", simulation_explanation: "解释推演" };
// Graph node names map onto the coarse stage rail shown in the live workbench.
const nodeStages: Record<string, string> = { context_loader: "memory", router: "router", knowledge_research: "rag", data_analysis: "query", synthesis_agent: "insight", approval_gate: "approval" };
const maxTokenPreview = 240;

function readTodoStatus(value: unknown): StreamTodoStatus {
  return todoStatuses.includes(value as StreamTodoStatus) ? value as StreamTodoStatus : "pending";
}

function readTodos(data: Record<string, unknown>): StreamTodo[] | undefined {
  const source = Array.isArray(data.todos) ? data.todos : Array.isArray(data.plan) ? data.plan : Array.isArray(data.todo_list) ? data.todo_list : undefined;
  if (!source) return undefined;
  return source.flatMap((entry, index): StreamTodo[] => {
    if (!entry || typeof entry !== "object") return [];
    const item = entry as Record<string, unknown>;
    const id = String(item.id ?? item.todo_id ?? item.node ?? "").trim() || `todo-${index + 1}`;
    const title = String(item.title ?? item.content ?? item.task ?? item.name ?? item.label ?? item.detail ?? "").trim() || todoLabels[id] || id;
    return [{ id, title, status: readTodoStatus(item.status) }];
  });
}

function readBudgets(data: Record<string, unknown>): StreamContextBudget | undefined {
  const nested = data.context_budget && typeof data.context_budget === "object" ? data.context_budget as Record<string, unknown> : data;
  const raw = Number(nested.raw_chars);
  const compressed = Number(nested.compressed_chars);
  if (!Number.isFinite(raw) || !Number.isFinite(compressed)) return undefined;
  const reported = Number(nested.reduction_pct);
  const reduction = Number.isFinite(reported)
    ? reported
    : raw > 0 ? Math.max(0, Math.round((1 - compressed / raw) * 1000) / 10) : 0;
  const turns = Number(nested.turns_kept ?? nested.turns);
  return { raw_chars: raw, compressed_chars: compressed, reduction_pct: reduction, turns_kept: Number.isFinite(turns) ? turns : 0 };
}

function readToken(data: Record<string, unknown>) {
  const value = data.token ?? data.delta ?? data.text ?? data.content;
  return typeof value === "string" ? value : "";
}

export function describeRetrievalStage(stage: Record<string, unknown>) {
  const name = String(stage.stage ?? "");
  const label = name === "llm_rerank" ? rerankLabels[String(stage.status)] || "重排结果未记录" : retrievalLabels[name] || name;
  return [
    label,
    typeof stage.candidate_count === "number" ? `${stage.candidate_count} 个候选` : "",
    typeof stage.result_count === "number" ? `${stage.result_count} 条结果` : "",
    typeof stage.elapsed_ms === "number" ? `${stage.elapsed_ms} ms` : "",
  ].filter(Boolean).join(" · ");
}

export function mergeAnalysisEvent(snapshot: StreamSnapshot, event: SseEvent): StreamSnapshot {
  const data = event.data;
  if (isTerminalStatus(snapshot.status)) return snapshot;
  if (event.event === "queued") return withActivity({ ...snapshot, status: "queued", runId: String(data.run_id || snapshot.runId || "") || undefined }, "任务已创建", "已建立分析任务，正在读取可用资源");
  if (snapshot.status === "queued" || snapshot.status === "idle") snapshot = { ...snapshot, status: "running" };
  if (event.event === "fallback" && data.stage === "sql_planner" && Number(data.attempt) < Number(data.max_attempts)) {
    return withActivity(snapshot, "修正查询", "正在依据校验反馈重新生成只读查询");
  }
  if (event.event === "context_resolved") return withActivity(snapshot, "承接上文", `已读取同一会话的 ${Number(data.turns)} 轮问答`);
  if (event.event === "retry_scheduled") return withActivity(snapshot, "重新执行", "上一次执行未完成，正在自动重试");
  if (event.event === "route_selected") { const detail = `${String(data.route || "hybrid")} · 置信度 ${Number(data.confidence || 0).toFixed(2)}`; return withActivity(setStage(snapshot, "router", "completed", detail), "智能路由", detail); }
  if (event.event === "memory_loaded") { const detail = `已加载 ${Number(data.count || 0)} 条相关记忆`; return withActivity(setStage(snapshot, "memory", "completed", detail), "长期记忆", detail); }
  if (event.event === "subagent_started") { const detail = String(data.agent || ""); return withActivity(setStage(snapshot, "subagent", "running", detail), "子代理", `启动 ${detail}`); }
  if (event.event === "subagent_completed") { const detail = String(data.agent || ""); return withActivity(setStage(snapshot, "subagent", data.status === "failed" ? "failed" : "completed", detail), "子代理", `${detail} 已完成`); }
  if (event.event === "handoff") { const detail = `${String(data.from || "agent")} → ${String(data.to || "agent")}`; return withActivity(snapshot, "任务交接", detail); }
  if (event.event === "retrieval_stage") { const detail = describeRetrievalStage(data); return withActivity(setStage(snapshot, "rag", "running", detail), "知识检索", detail); }
  if (event.event === "degraded") { const detail = `${String(data.stage || "runtime")} 已降级`; return withActivity(snapshot, "降级保护", detail); }
  if (event.event === "approval_required") return withActivity({ ...snapshot, status: "waiting_approval" }, "需要审批", "高风险操作正在等待确认");
  if (event.event === "plan_created") {
    const todos = readTodos(data) ?? [];
    return withActivity({ ...snapshot, todos }, "制定计划", `已拆解 ${todos.length} 个执行待办`);
  }
  if (event.event === "todo_updated") {
    const id = String(data.id ?? data.todo_id ?? data.node ?? "").trim();
    const title = String(data.title ?? data.content ?? data.detail ?? "").trim();
    const status = readTodoStatus(data.status);
    const current = snapshot.todos || [];
    const todos = id && current.some((todo) => todo.id === id)
      ? current.map((todo) => todo.id === id ? { ...todo, title: title || todo.title, status } : todo)
      : id ? [...current, { id, title: title || todoLabels[id] || id, status }] : current;
    const label = todos.find((todo) => todo.id === id)?.title || id || "待办";
    const statusLabel = status === "completed" ? "已完成" : status === "failed" ? "失败" : status === "running" ? "进行中" : "待执行";
    return withActivity({ ...snapshot, todos }, "更新待办", `${label} · ${statusLabel}`);
  }
  if (event.event === "context_compressed") {
    const contextBudget = readBudgets(data);
    if (!contextBudget) return snapshot;
    return withActivity({ ...snapshot, contextBudget }, "上下文压缩", `${contextBudget.raw_chars} → ${contextBudget.compressed_chars} 字符 · 压缩 ${contextBudget.reduction_pct}%`);
  }
  if (event.event === "skill_loaded") {
    const name = String(data.name ?? data.skill ?? data.skill_id ?? "").trim();
    if (!name) return snapshot;
    const skills = snapshot.skills?.includes(name) ? snapshot.skills : [...(snapshot.skills || []), name].slice(-8);
    return withActivity({ ...snapshot, skills }, "加载技能", `已装载 ${name}`);
  }
  if (event.event === "think_act_observe") {
    const phase = String(data.phase ?? "").toLowerCase();
    const phaseLabel = phaseLabels[phase] || String(data.phase || "执行");
    const node = String(data.node ?? data.stage ?? "");
    const title = String(data.title ?? "").trim();
    const detail = String(data.message ?? data.summary ?? data.action ?? data.detail ?? "").trim() || title || "推进下一步";
    const stepStatus = String(data.status ?? "");
    const stageId = nodeStages[node] || (node in labels ? node : "");
    const nextStatus: AnalysisStage["status"] = stepStatus === "failed" ? "failed"
      : stepStatus === "completed" || phase === "observe" || phase === "verify" ? "completed" : "running";
    const next = stageId ? setStage(snapshot, stageId, nextStatus, detail) : snapshot;
    return withActivity(next, `Think-Act-Observe · ${phaseLabel}`, title && title !== detail ? `${title} · ${detail}` : detail);
  }
  if (event.event === "token") {
    const chunk = readToken(data);
    if (!chunk) return snapshot;
    return { ...snapshot, tokenPreview: `${snapshot.tokenPreview || ""}${chunk}`.slice(-maxTokenPreview) };
  }
  if (event.event === "step_started") { const step = String(data.step || ""); const detail = String(data.message || "处理中"); return withActivity(setStage(snapshot, step, "running", detail), labels[step] || "正在处理", detail); }
  if (event.event === "sql_draft" || event.event === "sql_repair") { const detail = event.event === "sql_repair" ? "正在修复查询" : "已生成查询草案"; return withActivity({ ...setStage(snapshot, "sql_planner", event.event === "sql_repair" ? "running" : "completed", detail), sqlDraft: String(data.sql || "") || snapshot.sqlDraft }, "查询规划", detail); }
  if (event.event === "tool_result" && data.tool === "knowledge.search") { const detail = `找到 ${Number(data.result_count || 0)} 条引用`; return withActivity({ ...setStage(snapshot, "rag", "completed", detail), citationCount: Number(data.result_count || 0) }, "知识检索", detail); }
  if (event.event === "tool_result" && data.tool === "sql.query") { const detail = `返回 ${Number(data.row_count || 0)} 行`; return withActivity({ ...setStage(snapshot, "query", "completed", detail), rowCount: Number(data.row_count || 0) }, "只读查询", detail); }
  if (event.event === "chart_ready") return withActivity(setStage(snapshot, "insight", "completed", "图表已就绪"), "结果整理", "图表已就绪");
  if (isTerminalStatus(event.event)) {
    const status = event.event;
    const runId = String(data.run_id || snapshot.runId || "") || undefined;
    const label = { completed: "分析完成", failed: "分析失败", cancelled: "分析已取消", rejected: "分析已拒绝" }[status];
    const message = String(data.message || (status === "completed" ? "业务结论与证据已生成" : label));
    const activeStatus = status === "completed" ? "completed" : status === "cancelled" ? "skipped" : "failed";
    return withActivity({
      ...snapshot, runId, status, error: status === "completed" ? undefined : message,
      stages: snapshot.stages.map(stage => {
        if (stage.status === "running") return { ...stage, status: activeStatus, detail: message };
        return stage.status === "pending" ? { ...stage, status: "skipped" } : stage;
      }),
      todos: snapshot.todos?.map(todo => todo.status === "running" ? { ...todo, status: activeStatus }
        : todo.status === "pending" ? { ...todo, status: "skipped" } : todo),
      result: status === "completed" ? { run_id: runId, sql: typeof data.sql === "string" ? data.sql : undefined,
        result: data.result as AnalysisResult["result"], report_id: typeof data.report_id === "string" ? data.report_id : undefined } : null,
    }, label, message);
  }
  if (event.event === "approval_decided") return withActivity(snapshot, "审批已处理", "审批结果已记录");
  return snapshot;
}
