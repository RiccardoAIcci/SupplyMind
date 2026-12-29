import { useMemo, useState, type RefObject } from "react";
import { Link } from "react-router-dom";
import { SlidersHorizontal, Trash2 } from "lucide-react";
import { NAV_PATHS } from "../../app/navigation";
import type { AnalysisRun, Citation, KnowledgeBase, Report, ReportExport, Source } from "../../app/domain-types";
import { DataView } from "../../components/DataView";
import { Badge, Button, Card, Dialog, EmptyState, ErrorState, Input, Select, Skeleton } from "../../design-system/primitives";
import { analysisColumnLabel } from "../analysis/analysis-chart-data";
import { AnalysisCitations } from "../analysis/AnalysisCitations";
import { ReportExportStatus } from "./ReportExportStatus";
import { ReportList, type ReportSelection } from "./ReportList";
import "./reports.css";

export type ReportFilters = { title: string; status: string; createdBy: string; runId: string; createdFrom: string; createdTo: string };
type ReportManagement = ReportSelection & {
  deleting: boolean;
  onSelectAll: (checked: boolean) => void;
  onClear: () => void;
  onDelete: () => void;
};

type Props = {
  reports: Report[];
  selectedReport: (Report & { analysis_run_id?: string }) | null;
  exports: ReportExport[];
  sources: Source[];
  knowledgeBases: KnowledgeBase[];
  analysisRuns?: AnalysisRun[];
  filters: ReportFilters;
  setFilters: (filters: ReportFilters) => void;
  loading: boolean;
  error: string;
  detailLoading: boolean;
  detailError: string;
  onReload: () => void;
  onReloadDetail: () => void;
  onOpen: (id: string) => void;
  onClose: () => void;
  onDownload: (id: string) => void;
  onPreview: (id: string) => void;
  onRetryExport: (reportId: string, exportId: string) => void;
  onRegenerateExport: (reportId: string) => void;
  onDelete?: (report: Report) => void;
  deletingIds?: ReadonlySet<string>;
  management?: ReportManagement;
  onToggleManagement?: () => void;
  managementToggleDisabled?: boolean;
  bulkNotice?: string;
  batchProgress?: { completed: number; total: number; stopping: boolean } | null;
  onStopRemaining?: () => void;
  confirmingDeletion?: boolean;
  listHeadingRef?: RefObject<HTMLHeadingElement>;
};

type Block =
  | { kind: "heading"; level: number; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "list"; ordered: boolean; items: string[] }
  | { kind: "code"; lang: string; code: string }
  | { kind: "table"; head: string[]; rows: string[][] }
  | { kind: "rule" };

const headingPattern = /^(#{1,4})\s+(.*)$/;
const listPattern = /^\s*(?:[-*]|\d+\.)\s+(.*)$/;
const orderedPattern = /^\s*\d+\.\s+/;

function tableCells(line: string) {
  let value = line.trim();
  if (value.startsWith("|")) value = value.slice(1);
  if (value.endsWith("|") && !value.endsWith("\\|")) value = value.slice(0, -1);
  const cells: string[] = [];
  let current = "";
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    // An escaped pipe (\|) is cell content, not a delimiter.
    if (character === "\\" && value[index + 1] === "|") { current += "|"; index += 1; continue; }
    if (character === "|") { cells.push(current.trim()); current = ""; continue; }
    current += character;
  }
  cells.push(current.trim());
  return cells;
}

function isTableDivider(line: string) {
  return /^\s*\|?[\s:|-]+\|?\s*$/.test(line) && line.includes("-");
}

function parseReport(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const blocks: Block[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) { index += 1; continue; }
    const fence = line.match(/^```(\w*)/);
    if (fence) {
      const code: string[] = [];
      index += 1;
      while (index < lines.length && !lines[index].startsWith("```")) { code.push(lines[index]); index += 1; }
      index += 1;
      blocks.push({ kind: "code", lang: fence[1] || "text", code: code.join("\n") });
      continue;
    }
    if (line.trimStart().startsWith("|") && isTableDivider(lines[index + 1] ?? "")) {
      const head = tableCells(line);
      const rows: string[][] = [];
      index += 2;
      while (index < lines.length && lines[index].trimStart().startsWith("|")) { rows.push(tableCells(lines[index])); index += 1; }
      blocks.push({ kind: "table", head, rows });
      continue;
    }
    const heading = line.match(headingPattern);
    if (heading) {
      blocks.push({ kind: "heading", level: heading[1].length, text: heading[2].trim() });
      index += 1;
      continue;
    }
    if (listPattern.test(line)) {
      const ordered = orderedPattern.test(line);
      const items: string[] = [];
      while (index < lines.length && listPattern.test(lines[index]) && orderedPattern.test(lines[index]) === ordered) {
        items.push((lines[index].match(listPattern)?.[1] ?? "").trim());
        index += 1;
      }
      blocks.push({ kind: "list", ordered, items });
      continue;
    }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) { blocks.push({ kind: "rule" }); index += 1; continue; }
    const paragraph: string[] = [line.trim()];
    index += 1;
    while (index < lines.length && lines[index].trim()
      && !lines[index].startsWith("```") && !headingPattern.test(lines[index])
      && !listPattern.test(lines[index]) && !lines[index].trimStart().startsWith("|")) {
      paragraph.push(lines[index].trim());
      index += 1;
    }
    blocks.push({ kind: "paragraph", text: paragraph.join(" ") });
  }
  return blocks;
}

function Inline({ text }: { text: string }) {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).filter(Boolean);
  return <>{parts.map((part, index) => {
    if (part.startsWith("**") && part.endsWith("**")) return <strong key={index}>{part.slice(2, -2)}</strong>;
    if (part.startsWith("`") && part.endsWith("`")) return <code key={index}>{part.slice(1, -1)}</code>;
    return <span key={index}>{part}</span>;
  })}</>;
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (!navigator.clipboard?.writeText) { setCopied(false); return; }
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  };
  return <figure className="report-code">
    <figcaption><span>{lang.toUpperCase()}</span><Button tone="secondary" className="report-code-copy" onClick={() => void copy()}>{copied ? "已复制" : "复制"}</Button></figcaption>
    <pre><code>{code}</code></pre>
  </figure>;
}

/** Legacy reports stored raw Python dict reprs in citation bullets, e.g. "采购手册.md · {'start': 12, 'end': 48}". */
function citationLocation(body: string) {
  const read = (key: string) => new RegExp(`['"]${key}['"]\\s*:\\s*['"]?([^,'"}\\s]+)['"]?`).exec(body)?.[1] || "";
  const start = read("start");
  const end = read("end");
  if (start && end) return `字符 ${start}–${end}`;
  const page = read("page");
  if (page) return `第 ${page} 页`;
  const slide = read("slide");
  if (slide) return `第 ${slide} 张幻灯片`;
  const sheet = read("sheet");
  if (sheet) return `工作表 ${sheet}`;
  return "";
}

function cleanCitationLine(item: string) {
  const match = /^(.+?)\s*·\s*\{(.*)\}\s*$/.exec(item.trim());
  if (!match) return item;
  const label = match[1].trim();
  const location = citationLocation(match[2]);
  return `**${label}**（原文片段${location ? ` · ${location}` : ""}）`;
}

const normalizeHeading = (text: string) => text.replace(/[*`#\s]/g, "");
const TECHNICAL_RESULT_COLUMNS = new Set(["snapshot_id", "metric_version", "data_source_id", "data_source_name"]);

function duplicatesTitle(heading: string, title: string) {
  const block = normalizeHeading(heading);
  const own = normalizeHeading(title);
  if (!block || !own) return false;
  return block === own || block.endsWith(own) || own.endsWith(block);
}

/** Dependency-free structured renderer for the SupplyMind report markdown. */
function ReportBody({ markdown, title }: { markdown: string; title?: string }) {
  const blocks = useMemo(() => parseReport(markdown), [markdown]);
  if (!blocks.length) return <p className="detail-hint">报告正文暂不可用。</p>;
  return <article className="markdown-preview report-rendered">
    {blocks.map((block, index) => {
      if (block.kind === "heading") {
        // The detail heading already shows the report title; skip the duplicated giant h1
        // when the body has more content (a title-only document keeps its heading intact).
        if (index === 0 && blocks.length > 1 && block.level <= 1 && title && duplicatesTitle(block.text, title)) return null;
        const Tag = (block.level <= 1 ? "h1" : block.level === 2 ? "h2" : "h3") as "h1" | "h2" | "h3";
        return <Tag key={index} className="report-heading"><Inline text={block.text} /></Tag>;
      }
      if (block.kind === "paragraph") return <p key={index}><Inline text={block.text} /></p>;
      if (block.kind === "rule") return <hr key={index} />;
      if (block.kind === "list") {
        const Tag = block.ordered ? "ol" : "ul";
        return <Tag key={index} className="report-list-block">{block.items.map((item, itemIndex) => <li key={itemIndex}><Inline text={cleanCitationLine(item)} /></li>)}</Tag>;
      }
      if (block.kind === "code") return <CodeBlock key={index} lang={block.lang} code={block.code} />;
      const visibleCols = block.head.map((col, idx) => ({ col: col.trim(), idx }))
        .filter(({ col }) => !TECHNICAL_RESULT_COLUMNS.has(col));
      const columns = visibleCols.length ? visibleCols : block.head.map((col, idx) => ({ col: col.trim(), idx }));
      return <div key={index} className="report-table-wrap">
        <table className="report-table">
          <thead><tr>{columns.map(({ col }, cellIndex) => {
            const label = analysisColumnLabel(col);
            return <th key={cellIndex} scope="col" title={col} aria-label={label}>
              <span className="report-col-head">
                <span className="report-col-label">{label}</span>
                {label !== col && <code className="report-col-code" aria-hidden="true">{col}</code>}
              </span>
            </th>;
          })}</tr></thead>
          <tbody>{block.rows.map((row, rowIndex) => <tr key={rowIndex}>{columns.map(({ idx }, cellIndex) => {
            const cell = row[idx] ?? "";
            return <td key={cellIndex} title={cell}><Inline text={cell} /></td>;
          })}</tr>)}</tbody>
        </table>
      </div>;
    })}
  </article>;
}

export function ReportsPage(p: Props) {
  const { filters, selectedReport, detailLoading, detailError, management } = p;
  const [rawOpen, setRawOpen] = useState(false);
  const [moreFilters, setMoreFilters] = useState(false);
  const update = (patch: Partial<ReportFilters>) => p.setFilters({ ...filters, ...patch });
  const sourceName = p.sources.find((item) => item.id === selectedReport?.data_source_id)?.name;
  const libraryName = p.knowledgeBases.find((item) => item.id === selectedReport?.knowledge_base_id)?.name;
  const statusLabel = selectedReport?.status === "ready" ? "已生成" : selectedReport?.status === "failed" ? "生成失败" : selectedReport?.status;
  const analysisRuns = p.analysisRuns ?? [];
  const staleRunId = Boolean(filters.runId) && !analysisRuns.some((run) => run.id === filters.runId);
  const selectedCount = management?.selectedIds.size ?? 0;
  const allSelected = selectedCount > 0 && selectedCount === p.reports.length;

  return <DataView kicker="" title="报告中心" copy="按标题或分析运行查找报告，查看结构化正文、证据和 PDF 导出状态。">
    <Card className="report-filters">
      <div className="report-filters-inner" role="group" aria-label="报告筛选">
      <label>报告标题<Input value={filters.title} onChange={(event) => update({ title: event.target.value })} aria-label="按报告标题筛选" placeholder="输入报告标题" /></label>
      <label>状态<Select value={filters.status} onChange={(event) => update({ status: event.target.value })} aria-label="按报告状态筛选"><option value="">全部状态</option><option value="ready">已生成</option><option value="failed">失败</option></Select></label>
      <label>分析运行
        <Select value={filters.runId} onChange={(event) => update({ runId: event.target.value })} aria-label="按分析运行筛选">
          <option value="">全部运行</option>
          {staleRunId && <option value={filters.runId}>{`${filters.runId.slice(0, 8)}…（当前筛选）`}</option>}
          {analysisRuns.map((run) => <option key={run.id} value={run.id} title={run.question}>
            {`${run.question.slice(0, 32)} · ${new Date(run.created_at).toLocaleDateString("zh-CN")}`}
          </option>)}
        </Select>
      </label>
      <div className="report-filter-actions">
        <Button type="button" tone="secondary" aria-expanded={moreFilters} aria-controls="report-more-filters"
          onClick={() => setMoreFilters((value) => !value)}>
          <SlidersHorizontal size={15} aria-hidden="true" />高级筛选
        </Button>
      </div>
      {moreFilters && <div className="report-more-filters" id="report-more-filters">
        <label>创建人<Input value={filters.createdBy} onChange={(event) => update({ createdBy: event.target.value })} aria-label="按创建人筛选" placeholder="输入创建人姓名或邮箱" /></label>
        <label>开始时间<Input type="datetime-local" value={filters.createdFrom} onChange={(event) => update({ createdFrom: event.target.value })} aria-label="报告开始时间" /></label>
        <label>结束时间<Input type="datetime-local" value={filters.createdTo} onChange={(event) => update({ createdTo: event.target.value })} aria-label="报告结束时间" /></label>
      </div>}
      </div>
    </Card>
    <div className="reports-workspace">
      <div className="panel report-index" aria-label="报告列表" data-confirming-delete={p.confirmingDeletion || undefined}>
        <div className="panel-heading">
          <h2 ref={p.listHeadingRef} tabIndex={-1}>报告</h2>
          <div className="report-index-actions">
            {!p.loading && !p.error && <Badge tone="neutral">{p.reports.length} 份</Badge>}
            {p.onToggleManagement && <Button type="button" tone="secondary" className="report-manage-button"
              disabled={p.managementToggleDisabled} aria-expanded={Boolean(management)}
              aria-controls={management ? "report-management" : undefined} onClick={p.onToggleManagement}>
              {management ? "退出管理" : "管理"}
            </Button>}
          </div>
        </div>
        {management && <div id="report-management" className="report-management" role="group" aria-label="批量管理报告">
          <div className="report-management-selection">
            <label className="report-select-all">
              <input type="checkbox" name="all-listed-reports" checked={allSelected}
                ref={(input) => { if (input) input.indeterminate = selectedCount > 0 && !allSelected; }}
                disabled={management.disabled || p.reports.length === 0}
                onChange={(event) => management.onSelectAll(event.currentTarget.checked)} />
              全选当前列表
            </label>
            <span className="report-selection-count" role="status">已选 {selectedCount} 份</span>
          </div>
          <div className="report-management-actions">
            <Button type="button" tone="secondary" disabled={management.disabled || selectedCount === 0} onClick={management.onClear}>
              清空选择
            </Button>
            <Button type="button" tone="secondary" className="report-delete-button"
              disabled={management.disabled || selectedCount === 0} onClick={management.onDelete}>
              {management.deleting ? "正在删除…" : "删除所选"}
            </Button>
          </div>
        </div>}
        <div className="report-batch-feedback">
          <p className="report-batch-result" role="status">
            {p.batchProgress
              ? `已处理 ${p.batchProgress.completed} / ${p.batchProgress.total} 份报告${p.batchProgress.stopping ? "。等待当前请求结束。" : ""}`
              : p.bulkNotice}
          </p>
          {p.batchProgress && <Button type="button" tone="secondary"
            aria-disabled={p.batchProgress.stopping} onClick={p.onStopRemaining}>停止剩余</Button>}
        </div>
        {p.loading ? <Skeleton lines={4} /> : p.error
          ? <ErrorState description={p.error} retry={p.onReload} />
          : <ReportList reports={p.reports} selectedId={selectedReport?.id} onOpen={p.onOpen} onDownload={p.onDownload} onPreview={p.onPreview}
            onDelete={p.onDelete} deletingIds={p.deletingIds} selection={management} />}
      </div>
      <section className="detail-panel report-detail" aria-label="报告详情">
        {detailLoading ? <Skeleton lines={5} /> : detailError
          ? <div className="report-detail-error"><ErrorState description={detailError} retry={p.onReloadDetail} /><Button tone="secondary" onClick={p.onClose}>关闭</Button></div>
          : selectedReport ? <>
            <div className="panel-heading report-detail-heading">
              <div><h2>{selectedReport.title}</h2>
                <div className="detail-meta">
                  <Badge tone={selectedReport.status === "ready" ? "success" : selectedReport.status === "failed" ? "danger" : "neutral"}>{statusLabel}</Badge>
                  <time dateTime={selectedReport.created_at}>{new Date(selectedReport.created_at).toLocaleString("zh-CN")}</time>
                  {sourceName && <span className="report-meta-tag report-meta-tag--source">{sourceName}</span>}
                  {libraryName && <span className="report-meta-tag report-meta-tag--knowledge">{libraryName}</span>}
                  {selectedReport.analysis_run_id && <Link className="report-analysis-link" to={`${NAV_PATHS["分析会话"]}?run=${encodeURIComponent(selectedReport.analysis_run_id)}`}>查看分析运行</Link>}
                </div>
              </div>
              <Button tone="secondary" onClick={p.onClose}>关闭</Button>
            </div>
            <div className="report-document-actions">
              <Button tone="secondary" onClick={() => p.onPreview(selectedReport.id)}>预览 PDF</Button>
              <Button onClick={() => p.onDownload(selectedReport.id)}>下载 PDF</Button>
              <Button tone="secondary" onClick={() => setRawOpen(true)}>查看原文</Button>
              {p.onDelete && <Button tone="secondary" className="report-delete-button" disabled={p.deletingIds?.has(selectedReport.id)}
                title={p.deletingIds?.has(selectedReport.id) ? "正在删除…" : "删除报告"} onClick={() => p.onDelete?.(selectedReport)}>
                <Trash2 size={14} aria-hidden="true" />删除报告
              </Button>}
            </div>
            <ReportBody key={selectedReport.id} markdown={selectedReport.markdown || ""} title={selectedReport.title} />
            {selectedReport.analysis_sql_draft && <details className="result-detail"><summary>SQL 草案</summary><pre className="sql-preview">{selectedReport.analysis_sql_draft}</pre></details>}
            {selectedReport.analysis_sql && <details className="result-detail"><summary>最终 SQL</summary><pre className="sql-preview">{selectedReport.analysis_sql}</pre></details>}
            <AnalysisCitations citations={selectedReport.citations as Citation[] | undefined} knowledgeBaseId={selectedReport.knowledge_base_id} />
            <ReportExportStatus items={p.exports} reportId={selectedReport.id} onRetry={p.onRetryExport} onRegenerate={p.onRegenerateExport} />
            <Dialog open={rawOpen} onOpenChange={setRawOpen} title="报告原文" description="Markdown 原文仅用于核对渲染结果。" size="lg">
              <pre className="report-raw">{selectedReport.markdown || "报告正文暂不可用。"}</pre>
            </Dialog>
          </> : <EmptyState title="尚未选择报告" description="选择报告后查看结构化正文、引用和导出记录。" />}
      </section>
    </div>
  </DataView>;
}
