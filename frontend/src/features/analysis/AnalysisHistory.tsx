import { CheckCircle2, Clock3, Loader2, Trash2, XCircle } from "lucide-react";
import { isActiveStatus } from "./analysis-stream";
import { formatStatus } from "./run-labels";

export type AnalysisHistoryRow = { id: string; question: string; status: string; created_at: string };
export function isRunDeletionBlocked(status: string) {
  return isActiveStatus(status) || status === "waiting_approval" || status === "processing";
}

const timestamp = new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
const statusIcons = {
  completed: CheckCircle2,
  failed: XCircle,
  cancelled: XCircle,
  rejected: XCircle,
  running: Loader2,
  processing: Loader2,
  queued: Clock3,
  waiting_approval: Clock3,
} as const;

export function AnalysisHistory({ runs, selectedId, onOpen, onDelete, deletingIds }: {
  runs: AnalysisHistoryRow[];
  selectedId?: string;
  onOpen: (id: string) => void;
  onDelete?: (run: AnalysisHistoryRow) => void;
  deletingIds?: ReadonlySet<string>;
}) {
  return <section className="analysis-history" aria-label="会话历史">
    {runs.length ? <div className="analysis-history-list">{runs.map((run) => {
      const StatusIcon = statusIcons[run.status as keyof typeof statusIcons];
      const deletable = Boolean(onDelete) && !isRunDeletionBlocked(run.status);
      const selected = selectedId === run.id;
      return <div className={`analysis-history-item ${selected ? "selected" : ""}`} key={run.id}>
        <button className={`analysis-history-row ${selected ? "selected" : ""}`} type="button"
          aria-current={selected ? "true" : undefined} onClick={() => onOpen(run.id)}>
          <span className="history-main"><strong title={run.question}>{run.question}</strong>
            <small><time dateTime={run.created_at} title={new Date(run.created_at).toLocaleString("zh-CN")}>{timestamp.format(new Date(run.created_at))}</time><span className="history-status" data-status={run.status}>{StatusIcon && <StatusIcon size={12} aria-hidden="true" />}{formatStatus(run.status)}</span></small>
          </span>
        </button>
        {deletable && <button type="button" className="analysis-history-delete"
          aria-label={`删除会话：${run.question}`} title="删除记录" disabled={deletingIds?.has(run.id)}
          onClick={() => onDelete?.(run)}>
          <Trash2 size={13} aria-hidden="true" />
        </button>}
      </div>;
    })}</div> : <div className="history-empty">
      <span className="history-empty-icon" aria-hidden="true">
        <svg viewBox="0 0 32 32" width="30" height="30" fill="none">
          <rect x="4.75" y="7.75" width="22.5" height="16.5" rx="4" stroke="currentColor" strokeWidth="1.4" />
          <path d="M9.5 20v-3.6M14 20v-7.4M18.5 20v-5.2M23 20v-2.4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      </span>
      <p className="detail-hint">暂无分析运行记录。</p>
      <small>提交问题后，运行记录会按时间归档在这里。</small>
    </div>}
  </section>;
}
