import { useState, type RefObject } from "react";
import { ConfirmDialog } from "../../design-system/primitives";

type Task = { id: string; document_id: string; status: string; dead_letter?: boolean; attempts?: number; error_message?: string; created_at: string };

export function DeadLetterPanel({ tasks, retryingIds, onRetry, deletingIds, onDelete, fallbackFocusRef }: {
  tasks: Task[];
  retryingIds: ReadonlySet<string>;
  onRetry: (id: string) => void;
  deletingIds?: ReadonlySet<string>;
  onDelete?: (id: string) => void;
  fallbackFocusRef?: RefObject<HTMLElement>;
}) {
  const [pendingDelete, setPendingDelete] = useState<{ id: string; label: string } | null>(null);
  const dead = tasks.filter((task) => task.dead_letter || task.status === "failed");
  if (!dead.length) return null;
  return <section className="system-deadletter" aria-label="失败与死信任务">
    <div className="system-deadletter-head">
      <h3>待处理摄取异常（{dead.length} 项）</h3>
      <p>仅组织管理员可重新入队，所有操作会记录审计。</p>
    </div>
    <div className="system-deadletter-list">
      {dead.map((task) => <div key={task.id} className="system-task-row">
        <span><b className="access-dot blocked" />{task.dead_letter ? "死信" : "失败"} · 已尝试 {task.attempts || 0} 次</span>
        <small title={task.error_message}>{task.error_message || "任务失败，等待人工处理"}</small>
        <button type="button" className="text-button" disabled={retryingIds.has(task.id) || deletingIds?.has(task.id)} onClick={() => onRetry(task.id)}>
          {retryingIds.has(task.id) ? "正在重新入队…" : "重新入队"}
        </button>
        {onDelete && <button type="button" className="text-button system-task-delete"
          disabled={retryingIds.has(task.id) || deletingIds?.has(task.id)} title="移除这条失败任务记录"
          onClick={() => setPendingDelete({ id: task.id, label: task.error_message || task.id })}>
          {deletingIds?.has(task.id) ? "正在移除…" : "移除"}
        </button>}
      </div>)}
    </div>
    <ConfirmDialog open={Boolean(pendingDelete)} onOpenChange={(open) => { if (!open) setPendingDelete(null); }}
      fallbackFocusRef={fallbackFocusRef}
      title="移除这条失败摄取任务？"
      description={pendingDelete ? `该失败任务记录（${pendingDelete.label.slice(0, 80)}）将被永久移除，已入库的文档与审计记录会保留。` : ""}
      confirmLabel="移除记录"
      onConfirm={() => { const target = pendingDelete; setPendingDelete(null); if (target) onDelete?.(target.id); }} />
  </section>;
}
