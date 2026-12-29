import type { AgentStep, AnalysisResult, AnalysisRun } from "../../app/domain-types";
import { Activity, Clock3, ListChecks, Sparkles, Workflow } from "lucide-react";
import { Badge } from "../../design-system/primitives";
import { AnalysisAnswer, AnalysisAnswerTools } from "./AnalysisAnswer";
import { AnalysisComposer, type AnalysisComposerProps } from "./AnalysisComposer";
import { AnalysisFailure } from "./AnalysisFailure";
import { isActiveStatus, type AnalysisStage, type StreamActivity, type StreamContextBudget, type StreamTodo } from "./analysis-stream";
import { AnalysisRunTrace } from "./AnalysisRunDetail";

type Props = AnalysisComposerProps & {
  stages?: AnalysisStage[];
  activity?: StreamActivity[];
  recordedSteps?: AgentStep[];
  citationCount?: number;
  rowCount?: number;
  error?: string;
  result: AnalysisResult | null;
  events?: string[];
  run?: AnalysisRun;
  runId?: string;
  resultOnly?: boolean;
  attachmentStatusText?: string;
  todos?: StreamTodo[];
  contextBudget?: StreamContextBudget;
  skills?: string[];
  tokenPreview?: string;
  sqlDraft?: string;
};

const stageStatusLabels: Record<AnalysisStage["status"], string> = {
  pending: "待执行", running: "进行中", completed: "已完成", failed: "失败", skipped: "已跳过",
};
const todoStatusLabels: Record<StreamTodo["status"], string> = {
  pending: "待执行", running: "进行中", completed: "已完成", failed: "失败", skipped: "已跳过",
};
const phaseNames = [
  { key: "think", label: "Think", hint: "思考与规划" },
  { key: "act", label: "Act", hint: "调用工具" },
  { key: "observe", label: "Observe", hint: "观察结果" },
];

const number = (value: number) => value.toLocaleString("zh-CN");

function HarnessWorkbench({ stages, activity, todos, contextBudget, skills, tokenPreview, sqlDraft, attachmentStatusText }: {
  stages: AnalysisStage[];
  activity: StreamActivity[];
  todos: StreamTodo[];
  contextBudget?: StreamContextBudget;
  skills: string[];
  tokenPreview?: string;
  sqlDraft?: string;
  attachmentStatusText?: string;
}) {
  const completed = stages.filter((stage) => stage.status === "completed").length;
  const active = stages.find((stage) => stage.status === "running");
  const recent = activity.slice(-6);
  return <section className="harness-workbench" aria-label="Harness 实时执行过程">
    <header className="harness-heading">
      <div>
        <span className="harness-kicker"><Workflow size={14} aria-hidden="true" />Harness 实时执行工作台</span>
        <h3>{active ? `${active.name} · ${active.detail || "进行中"}` : "正在编排执行阶段…"}</h3>
      </div>
      <div className="harness-heading-meta">
        <Badge tone="warning">实时运行</Badge>
        {stages.length > 0 && <span>{completed}/{stages.length} 阶段</span>}
      </div>
    </header>
    {stages.length > 0 && <ol className="harness-stage-grid" aria-label="执行阶段">
      {stages.map((stage) => <li className="harness-stage" key={stage.id} data-status={stage.status}>
        <span className="harness-stage-dot" aria-hidden="true" />
        <strong>{stage.name}</strong>
        <span className="harness-stage-state">{stageStatusLabels[stage.status]}</span>
        {stage.detail && <small>{stage.detail}</small>}
      </li>)}
    </ol>}
    {todos.length > 0 && <section className="harness-block" aria-label="Todo 规划清单">
      <h4><ListChecks size={14} aria-hidden="true" />Todo 规划清单</h4>
      <ol className="harness-todos">
        {todos.map((todo) => <li className="harness-todo" key={todo.id} data-status={todo.status}>
          <span className="harness-todo-dot" aria-hidden="true" />
          <span>{todo.title}</span>
          <small>{todoStatusLabels[todo.status]}</small>
        </li>)}
      </ol>
    </section>}
    {(contextBudget || skills.length > 0) && <div className="harness-badges" aria-label="上下文与技能状态">
      {contextBudget && <span className="harness-badge" data-kind="compressed" title={`原始 ${number(contextBudget.raw_chars)} 字符，压缩后 ${number(contextBudget.compressed_chars)} 字符`}>
        <b>上下文压缩 {contextBudget.reduction_pct}%</b>
        <span>{number(contextBudget.raw_chars)} → {number(contextBudget.compressed_chars)} 字符 · 保留 {contextBudget.turns_kept} 轮</span>
      </span>}
      {skills.map((skill) => <span className="harness-badge" data-kind="skill" key={skill}><Sparkles size={12} aria-hidden="true" />{skill}</span>)}
    </div>}
    <section className="harness-block" aria-label="Think-Act-Observe 实时流水线">
      <h4><Activity size={14} aria-hidden="true" />Think · Act · Observe</h4>
      <div className="harness-phases" aria-hidden="true">
        {phaseNames.map((phase) => <span key={phase.key}><b>{phase.label}</b>{phase.hint}</span>)}
      </div>
      {recent.length > 0 ? <ol className="harness-flow-list">
        {recent.map((item, index) => <li key={`${item.event}-${index}`}>
          <strong>{item.event}</strong><span>{item.message}</span>
        </li>)}
      </ol> : <p className="detail-hint" role="status">{attachmentStatusText || "等待运行步骤…"}</p>}
      {sqlDraft && <pre className="harness-sql" aria-label="查询草案"><code>{sqlDraft}</code></pre>}
      {tokenPreview && <p className="harness-token"><span>生成流</span><code>{tokenPreview}</code></p>}
    </section>
  </section>;
}

function HarnessSummary({ stages, todos, citationCount, rowCount, stepCount, status }: {
  stages: AnalysisStage[];
  todos: StreamTodo[];
  citationCount: number;
  rowCount?: number;
  stepCount: number;
  status: string;
}) {
  const completed = stages.filter((stage) => stage.status === "completed").length;
  const executed = stages.filter((stage) => stage.status !== "skipped").length;
  const doneTodos = todos.filter((todo) => todo.status === "completed").length;
  const success = status === "completed";
  const failed = status === "failed" || status === "rejected";
  return <section className={success ? "harness-summary" : "run-byline"} aria-label="Harness 执行摘要">
    {success ? <><Clock3 size={15} aria-hidden="true" /><strong>执行完成</strong></>
      : <Badge tone={failed ? "danger" : "neutral"}>{failed ? "执行失败" : status === "cancelled" ? "已取消" : "等待审批"}</Badge>}
    {success && executed > 0 && <span>{completed}/{executed} 阶段完成{executed < stages.length && ` · ${stages.length - executed} 个已跳过`}</span>}
    {stepCount > 0 && <span>{stepCount} 个节点轨迹</span>}
    {todos.length > 0 && <span>待办 {doneTodos}/{todos.length} 完成</span>}
    {citationCount > 0 && <span>{citationCount} 条引用</span>}
    {rowCount != null && <span>{number(rowCount)} 行结果</span>}
  </section>;
}

export function AnalysisPanel(p: Props) {
  const activity = p.activity || [];
  const steps = p.recordedSteps || [];
  const stages = p.stages || [];
  const todos = p.todos || [];
  const skills = p.skills || [];
  const evidence = p.result ?? (p.run?.sql || p.run?.sql_draft ? {
    run_id: p.run.id, sql: p.run.sql, sql_draft: p.run.sql_draft,
  } : null);
  const hasTrace = Boolean(p.run || p.runId || p.loading || steps.length || activity.length || p.events?.length);
  const status = p.run?.status ?? (p.result ? "completed" : undefined);
  const live = status ? isActiveStatus(status) : p.loading;
  return <section className="analysis-workbench">
    {!p.resultOnly && <AnalysisComposer {...p} />}
    {p.result && <AnalysisAnswer result={p.result} />}
    {live && <HarnessWorkbench stages={stages} activity={activity} todos={todos}
      contextBudget={p.contextBudget} skills={skills} tokenPreview={p.tokenPreview}
      sqlDraft={p.sqlDraft || p.result?.sql_draft} attachmentStatusText={p.attachmentStatusText} />}
    {!live && status && <HarnessSummary stages={stages} todos={todos} citationCount={p.result?.result?.citations?.length ?? p.citationCount ?? 0}
      rowCount={p.rowCount ?? p.result?.result?.rows?.length} stepCount={steps.length} status={status} />}
    {(live || p.error) && <section className="analysis-live-status">
      <strong>{!live && p.run ? "操作提示" : "实时运行状态"}</strong>
      {p.error ? <AnalysisFailure message={p.error} /> : <p role="status">
        {p.attachmentStatusText || activity.at(-1)?.message || (p.runId ? "等待运行步骤…" : "正在提交问题…")}
      </p>}
      {!p.error && p.run && isActiveStatus(p.run.status) && !stages.length && <p className="analysis-live-progress" role="status">
        {p.run.status === "queued" ? "该运行仍在排队中" : "该运行仍在执行中"}，系统每 2 秒自动刷新状态；如需终止，请点击“取消分析”。
      </p>}
    </section>}
    {(evidence || hasTrace) && <div className="answer-actions">
      {evidence && <AnalysisAnswerTools key={evidence.run_id} result={evidence} knowledgeBaseId={p.knowledgeBaseId}
        rowCount={p.rowCount} citationCount={p.citationCount} />}
      {hasTrace && <AnalysisRunTrace run={p.run} runId={p.runId} steps={steps} activity={activity} events={p.events} loading={p.loading} />}
    </div>}
  </section>;
}
