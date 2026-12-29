import { Trash2 } from "lucide-react";
import { Badge, Button, EmptyState } from "../../design-system/primitives";

export type ReportRow = { id: string; title: string; status: string; created_at: string };

export type ReportSelection = {
  selectedIds: ReadonlySet<string>;
  failures: ReadonlyMap<string, string>;
  unattemptedIds: ReadonlySet<string>;
  disabled: boolean;
  onSelect: (id: string, checked: boolean) => void;
};

function statusLabel(status: string) {
  return status === "ready" ? "已生成" : status === "failed" ? "失败" : status;
}

export function ReportList({ reports, selectedId, onOpen, onDownload, onPreview, onDelete, deletingIds, selection }: {
  reports: ReportRow[];
  selectedId?: string;
  onOpen: (id: string) => void;
  onDownload: (id: string) => void;
  onPreview: (id: string) => void;
  onDelete?: (report: ReportRow) => void;
  deletingIds?: ReadonlySet<string>;
  selection?: ReportSelection;
}) {
  return reports.length ? <section className="report-list list-scroll">{reports.map((report) => {
    const failure = selection?.failures.get(report.id);
    const outcomeId = failure || selection?.unattemptedIds.has(report.id) ? `report-delete-outcome-${report.id}` : undefined;
    return <article className={`list-row${report.id === selectedId ? " selected" : ""}${selection ? " report-row-managing" : ""}`} key={report.id}>
      {selection && <label className="report-row-choice">
        <input type="checkbox" name="selected-reports" value={report.id} aria-label={`选择报告：${report.title}`}
          checked={selection.selectedIds.has(report.id)} disabled={selection.disabled} aria-describedby={outcomeId}
          onChange={(event) => selection.onSelect(report.id, event.currentTarget.checked)} />
      </label>}
      <Button tone="secondary" className="row-main-button" aria-pressed={report.id === selectedId} onClick={() => onOpen(report.id)}>
        <strong>{report.title}</strong>
        <span className="report-row-meta">
          <Badge tone={report.status === "ready" ? "success" : report.status === "failed" ? "danger" : "neutral"}>{statusLabel(report.status)}</Badge>
          <time dateTime={report.created_at}>{new Date(report.created_at).toLocaleString("zh-CN")}</time>
        </span>
      </Button>
      {outcomeId && <p id={outcomeId} className={failure ? "report-delete-error" : "report-delete-skipped"}>
        {failure ? <>删除失败：<span>{failure}</span></> : "未提交"}
      </p>}
      {!selection && <div className="report-row-actions">
        <Button tone="secondary" onClick={() => onPreview(report.id)}>预览 PDF</Button>
        <Button tone="secondary" onClick={() => onDownload(report.id)}>下载 PDF</Button>
        {onDelete && <Button tone="secondary" className="report-delete-button" disabled={deletingIds?.has(report.id)}
          aria-label={`删除报告：${report.title}`} title={deletingIds?.has(report.id) ? "正在删除…" : "删除报告"}
          onClick={() => onDelete(report)}>
          <Trash2 size={14} aria-hidden="true" />删除
        </Button>}
      </div>}
    </article>;
  })}</section> : <EmptyState title="没有符合条件的报告" description="调整筛选条件后重试，或先运行一次分析生成报告。" />;
}
