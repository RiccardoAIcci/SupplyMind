import { Badge, Button } from "../../design-system/primitives";

export type ExportItem = { id: string; format: string; status: string; error_message?: string; created_at: string };

function exportLabel(status: string) {
  return { completed: "已生成", failed: "失败", queued: "排队中", running: "生成中" }[status] ?? status;
}

function exportTone(status: string) {
  return status === "completed" ? "success" : status === "failed" ? "danger" : "warning";
}

export function ReportExportStatus({ items, reportId, onRetry, onRegenerate }: { items: ExportItem[]; reportId: string; onRetry: (reportId: string, exportId: string) => void; onRegenerate: (reportId: string) => void }) {
  return <section className="report-exports">
    <div className="panel-heading"><h4>导出历史</h4><Button tone="secondary" onClick={() => onRegenerate(reportId)}>重新生成 PDF</Button></div>
    {items.length ? items.map((item) => <div className="export-row" key={item.id}>
      <Badge tone="neutral">{item.format.toUpperCase()}</Badge>
      <Badge tone={exportTone(item.status) as "success" | "danger" | "warning"}>{exportLabel(item.status)}</Badge>
      {item.error_message && <small className="export-error">{item.error_message}</small>}
      {item.status === "failed" && <Button tone="secondary" onClick={() => onRetry(reportId, item.id)}>重试</Button>}
      <time dateTime={item.created_at}>{new Date(item.created_at).toLocaleString("zh-CN")}</time>
    </div>) : <p className="detail-hint">尚未创建导出任务。</p>}
  </section>;
}
