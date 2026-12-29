import { useState } from "react";
import { Badge, Button, Dialog } from "../../design-system/primitives";
import { AnalysisFailure } from "./AnalysisFailure";
import { isRunDeletionBlocked } from "./AnalysisHistory";
import { BookOpen, Clock3, Database, ListTree } from "lucide-react";
import { formatStepName, formatStatus } from "./run-labels";
import type {
  AgentStep,
  AnalysisRun,
  KnowledgeBase,
  Source,
} from "../../app/domain-types";
import { DocumentPreview } from "../knowledge/DocumentPreview";
import { describeRetrievalStage, isActiveStatus, isTerminalStatus, type StreamActivity } from "./analysis-stream";

type Props = {
  run: AnalysisRun;
  sources: Source[];
  knowledgeBases: KnowledgeBase[];
  submitting: boolean;
  cancelling?: boolean;
  onCancel: (id: string) => void;
  onRetry: (id: string) => void;
  onDelete?: (run: AnalysisRun) => void;
  deleting?: boolean;
};

export function AnalysisRunDetail({
  run,
  sources,
  knowledgeBases,
  submitting,
  cancelling,
  onCancel,
  onRetry,
  onDelete,
  deleting,
}: Props) {
  const source = sources.find((item) => item.id === run.data_source_id);
  const knowledgeBase = knowledgeBases.find(
    (item) => item.id === run.knowledge_base_id,
  );
  const attachmentCitation = run.result?.citations?.find((citation) => citation.attachment_id === run.image_attachment_id);
  return (
    <section className="analysis-run-header">
      <div className="run-byline"><span className="run-state" data-status={run.status}>运行状态：{formatStatus(run.status)}</span>
        <time dateTime={run.created_at}><Clock3 size={13} aria-hidden="true" />{new Date(run.created_at).toLocaleString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}</time>
      </div>
      <h2>{run.question}</h2>
      {(source || knowledgeBase) && <dl className="analysis-run-meta">
        {source && <div><dt><Database size={14} aria-hidden="true" />数据源</dt><dd>{source.name}</dd></div>}
        {knowledgeBase && <div><dt><BookOpen size={14} aria-hidden="true" />知识库</dt><dd>{knowledgeBase.name}</dd></div>}
      </dl>}
      {(run.error_message || (run.status === "failed" && !run.guard_error)) && <AnalysisFailure message={run.error_message || "分析未能完成，请重试。"} />}
      <div className="row-actions analysis-actions">
        {run.image_attachment_id && <DocumentPreview attachmentId={run.image_attachment_id}
          filename={attachmentCitation?.document_name || "提问图片"} label="查看提问图片" />}
        {isActiveStatus(run.status) && (
          <button type="button" className="secondary-button" disabled={cancelling} onClick={() => onCancel(run.id)}>
            {cancelling ? "正在取消…" : "取消分析"}
          </button>
        )}
        {["failed", "cancelled"].includes(run.status) && (
          <button
            type="button" className="primary-button"
            onClick={() => onRetry(run.id)}
            disabled={submitting}
          >
            重试分析
          </button>
        )}
        {onDelete && !isRunDeletionBlocked(run.status) && (
          <button
            type="button" className="secondary-button analysis-delete-button"
            disabled={deleting}
            onClick={() => onDelete(run)}
          >
            删除记录
          </button>
        )}
      </div>
    </section>
  );
}

type TraceProps = {
  run?: AnalysisRun;
  runId?: string;
  steps: AgentStep[];
  activity: StreamActivity[];
  events?: string[];
  loading: boolean;
};

type Tone = "neutral" | "success" | "warning" | "danger";

const phaseLabels: Record<string, { label: string; tone: Tone }> = {
  think: { label: "Think · 思考", tone: "neutral" },
  plan: { label: "Think · 规划", tone: "neutral" },
  act: { label: "Act · 执行", tone: "warning" },
  tool: { label: "Act · 工具", tone: "warning" },
  observe: { label: "Observe · 观察", tone: "success" },
  verify: { label: "Verify · 校验", tone: "success" },
  reflect: { label: "Reflect · 反思", tone: "neutral" },
};

function stepTone(status: string) {
  if (status === "completed") return "success";
  if (status === "failed" || status === "rejected") return "danger";
  if (status === "running" || status === "queued") return "warning";
  return "neutral";
}

const numeric = (value: number) => value.toLocaleString("zh-CN");

function readNumber(source: Record<string, unknown> | undefined, key: string) {
  const value = source?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function contextBudgetLabel(output: Record<string, unknown>) {
  const raw = output.context_budget;
  if (!raw || typeof raw !== "object") return "";
  const budget = raw as Record<string, unknown>;
  const before = readNumber(budget, "raw_chars");
  const after = readNumber(budget, "compressed_chars");
  if (before != null && after != null) return `上下文 ${numeric(before)} → ${numeric(after)} 字符`;
  const size = readNumber(budget, "chars") ?? readNumber(budget, "budget_chars");
  return size != null ? `上下文预算 ${numeric(size)} 字符` : "";
}

function traceIdOf(step: AgentStep) {
  const value = step.trace_id ?? step.output?.trace_id;
  return typeof value === "string" && value.trim() ? value : undefined;
}

function phaseOf(step: AgentStep) {
  const value = step.output?.phase;
  if (typeof value !== "string") return undefined;
  return phaseLabels[value.toLowerCase()] ?? { label: value, tone: "neutral" as Tone };
}

export function AnalysisRunTrace({ run, runId, steps, activity, events, loading }: TraceProps) {
  const [open, setOpen] = useState(false);
  const id = run?.id || runId;
  const versions = Object.entries(run?.prompt_versions ?? {});
  const maxElapsed = Math.max(...steps.map((step) => step.elapsed_ms ?? 0), 1);
  const totalElapsed = steps.reduce((sum, step) => sum + (step.elapsed_ms ?? 0), 0);
  return <>
    <Button type="button" tone="secondary" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <ListTree size={16} aria-hidden="true" />运行过程{steps.length > 0 && <span>{steps.length} 步</span>}
    </Button>
    <Dialog title="运行过程" open={open} onOpenChange={setOpen} size="xl">
      <div className="analysis-run-trace">
        <dl className="analysis-trace-meta">
          {id && <div><dt>运行 ID</dt><dd>{id}</dd></div>}
          {run?.graph_version && <div><dt>工作流版本</dt><dd>{run.graph_version}</dd></div>}
          {versions.map(([scope, version]) => <div key={scope}>
            <dt>{scope === "rag_rerank" ? "RAG 重排" : scope === "sql_generation" ? "SQL 生成" : scope}提示词版本</dt><dd>{version}</dd>
          </div>)}
        </dl>
        <ol className="trace-steps" aria-label="运行步骤">
          {steps.length ? steps.map(step => {
            const retrieval = Array.isArray(step.output?.retrieval_trace) ? step.output.retrieval_trace : [];
            const phase = phaseOf(step);
            const traceId = traceIdOf(step);
            const budget = step.output ? contextBudgetLabel(step.output) : "";
            const elapsed = step.elapsed_ms;
            const width = elapsed != null ? Math.max(2, Math.round((elapsed / maxElapsed) * 100)) : 0;
            const share = elapsed != null && totalElapsed > 0 ? Math.round((elapsed / totalElapsed) * 100) : 0;
            const unfinished = isTerminalStatus(run?.status) && isActiveStatus(step.status);
            const tone = unfinished ? (run?.status === "failed" || run?.status === "rejected" ? "danger" : "neutral") : stepTone(step.status);
            const label = unfinished ? (run?.status === "completed" ? "已结束" : "已中断") : formatStatus(step.status);
            return <li key={step.id}>
              <div className="trace-step-heading"><strong>{formatStepName(step.name)}</strong>
                <Badge tone={tone}>{label}</Badge>
                {phase && <Badge tone={phase.tone}>{phase.label}</Badge>}
                {step.elapsed_ms != null && <small>{step.elapsed_ms} ms</small>}
              </div>
              {elapsed != null && <div className="trace-span" data-tone={tone} role="img"
                aria-label={`耗时占比：${elapsed} 毫秒，占本次运行 ${share}%`}>
                <span className="trace-span-fill" aria-hidden="true" style={{ width: `${width}%` }} />
                <span className="trace-span-label">{elapsed} ms · 占本次运行 {share}%</span>
              </div>}
              {(step.id || traceId || budget) && <div className="trace-chips">
                {step.id && <code className="trace-chip" title={step.id}>步骤 ID · {step.id}</code>}
                {traceId && <code className="trace-chip" title={traceId}>Trace ID · {traceId}</code>}
                {budget && <span className="trace-chip" title={budget}>{budget}</span>}
              </div>}
              {step.input_summary && <p>{step.input_summary}</p>}
              {step.prompt_version && <p>提示词版本 · {step.prompt_version}</p>}
              {step.error_message && <p className="form-error">{step.error_message}</p>}
              {retrieval.length > 0 && <ul className="analysis-retrieval-stages" aria-label="检索阶段">
                {retrieval.map((stage, i) => stage && <li key={i}>{describeRetrievalStage(stage)}</li>)}
              </ul>}
            </li>;
          }) : activity.length ? activity.map((item, i) =>
            <li key={i}><strong>{item.event}</strong><p>{item.message}</p></li>)
            : events?.map((event, i) => <li key={i}>{event}</li>)}
        </ol>
        {!steps.length && !activity.length && !events?.length && <p role="status">{loading ? "等待运行步骤…" : "暂无运行步骤。"}</p>}
      </div>
    </Dialog>
  </>;
}
