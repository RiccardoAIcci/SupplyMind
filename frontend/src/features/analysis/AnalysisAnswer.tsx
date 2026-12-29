import { useMemo, useRef, useState } from "react";
import { BookOpen, Braces, CheckCheck, ChevronLeft, ChevronRight, Code2, Copy, Download, ListChecks, Maximize2, Table2 } from "lucide-react";
import type { AnalysisResult } from "../../app/domain-types";
import { Badge, Button, Card, Dialog, Input, Select } from "../../design-system/primitives";
import { AnalysisCitations } from "./AnalysisCitations";
import { AnalysisResultChart } from "./AnalysisResultChart";
import { analysisColumnLabel } from "./analysis-chart-data";

const insightTitles = { facts: "事实", risks: "风险", recommendations: "建议", assumptions: "假设", limitations: "局限" } as const;
const pageSizeOptions = [10, 20, 50] as const;

const cellText = (value: unknown) => value == null ? "—" : typeof value === "object" ? JSON.stringify(value) : String(value);

// Codes, dates and identifiers must stay on one line so 2026-10-24 never splits across rows.
const narrowPattern = /(?:^|_)(?:date|dates|at|time|no|code|id|row|day|days)$/i;
const narrowValue = /^\d{4}-\d{2}-\d{2}(?:[T ]|$)/;

function isNarrow(field: string, value: unknown) {
  return narrowPattern.test(field) || narrowValue.test(String(value ?? ""));
}

function csvCell(value: unknown) {
  const text = value == null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
  // Neutralize spreadsheet formula injection without disturbing signed numbers.
  const numericText = /^[+-]?\d+(?:\.\d+)?$/.test(text);
  const safe = !numericText && /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function queryRowsCsv(rows: Record<string, unknown>[], codes = false) {
  const fields = Array.from(new Set(rows.flatMap(Object.keys)));
  const header = fields.map(field => csvCell(codes ? field : analysisColumnLabel(field)));
  const body = rows.map(row => fields.map(field => csvCell(row[field])).join(","));
  // UTF-8 BOM keeps Excel from mis-detecting the encoding on Chinese headers.
  return "\uFEFF" + [header.join(","), ...body].join("\r\n");
}

// Internal lineage columns stay out of the primary ledger; the CSV export keeps every key.
const technicalColumns = new Set(["snapshot_id", "metric_version", "data_source_id", "data_source_name"]);

function LedgerTable({ rows, fields, numeric, codes, label }: {
  rows: Record<string, unknown>[];
  fields: string[];
  numeric: Set<string>;
  codes: boolean;
  label: string;
}) {
  return <table aria-label={label}>
    <thead><tr>{fields.map(field => {
      const displayLabel = codes ? field : analysisColumnLabel(field);
      return <th key={field} scope="col" data-number={numeric.has(field)} data-field={field} title={field} aria-label={displayLabel}>
        <span className="ledger-col-head">
          <span>{displayLabel}</span>
          {!codes && displayLabel !== field && <code className="ledger-col-code" aria-hidden="true">{field}</code>}
        </span>
      </th>;
    })}</tr></thead>
    <tbody>{rows.map((row, i) => <tr key={i}>{fields.map(field => {
      const value = row[field];
      return <td key={field} title={cellText(value)} data-number={numeric.has(field)} data-nowrap={isNarrow(field, value)}>{cellText(value)}</td>;
    })}</tr>)}</tbody>
  </table>;
}

function QueryRows({ rows, raw = false }: { rows: Record<string, unknown>[]; raw?: boolean }) {
  const [page, setPage] = useState(0);
  const [size, setSize] = useState<number>(pageSizeOptions[1]);
  const [search, setSearch] = useState("");
  const [codes, setCodes] = useState(false);
  const [full, setFull] = useState(false);
  const [status, setStatus] = useState("");
  const fields = useMemo(() => Array.from(new Set(rows.flatMap(Object.keys))), [rows]);
  const visibleFields = useMemo(() => {
    const primary = fields.filter(field => !technicalColumns.has(field));
    return primary.length ? primary : fields;
  }, [fields]);
  const numeric = useMemo(() => new Set(fields.filter(field => {
    const values = rows.map(row => row[field]).filter(value => value != null);
    return values.length > 0 && values.every(value => typeof value === "number" || (typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value)));
  })), [fields, rows]);
  const filtered = useMemo(() => {
    const keyword = search.trim().toLowerCase();
    if (!keyword) return rows;
    return rows.filter(row => fields.some(field => String(row[field] ?? "").toLowerCase().includes(keyword)));
  }, [fields, rows, search]);
  const pages = Math.max(1, Math.ceil(filtered.length / size));
  const current = Math.min(page, pages - 1);
  const first = current * size;
  const visible = filtered.slice(first, first + size);
  if (!fields.length) return <pre className="schema-preview">{JSON.stringify(rows, null, 2)}</pre>;
  const shownFields = codes ? fields : visibleFields;
  const title = raw ? "原始查询行" : "查询明细";
  const exportCsv = () => {
    try {
      const blob = new Blob([queryRowsCsv(filtered, codes)], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${raw ? "原始查询明细" : "查询明细"}-${filtered.length}行.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setStatus(`已导出 ${filtered.length} 行 CSV`);
    } catch {
      setStatus("导出失败，请检查浏览器权限");
    }
  };
  return <section className="query-ledger" aria-label={title}>
    <header><Table2 size={17} aria-hidden="true" /><h3>{title}</h3>
      <span>{search.trim() ? `${filtered.length} / ${rows.length} 行` : `${rows.length} 行`}</span>
    </header>
    <div className="query-ledger-toolbar">
      <Input type="search" value={search} onChange={(event) => { setSearch(event.target.value); setPage(0); }}
        placeholder="筛选明细行" aria-label="筛选明细行" className="query-search" />
      <Select value={size} onChange={(event) => { setSize(Number(event.target.value)); setPage(0); }}
        aria-label="每页行数" className="query-pagesize">
        {pageSizeOptions.map(option => <option key={option} value={option}>{option} 行</option>)}
      </Select>
      <Button type="button" tone="secondary" aria-pressed={codes} onClick={() => setCodes(!codes)}>
        <Braces size={15} aria-hidden="true" />显示字段代码
      </Button>
      <Button type="button" tone="secondary" onClick={exportCsv}>
        <Download size={15} aria-hidden="true" />导出 CSV
      </Button>
      <Button type="button" tone="secondary" aria-haspopup="dialog" aria-expanded={full} onClick={() => setFull(true)}>
        <Maximize2 size={15} aria-hidden="true" />放大全览
      </Button>
      <span className="query-toolbar-status" role="status">{status}</span>
    </div>
    <div className="query-ledger-scroll" role="region" aria-label={raw ? "原始查询行表" : "查询结果表"} tabIndex={0}>
      {visible.length > 0
        ? <LedgerTable rows={visible} fields={shownFields} numeric={numeric} codes={codes} label={raw ? "原始查询结果" : "查询结果"} />
        : <p className="detail-hint query-ledger-empty" role="status">没有符合筛选条件的明细行。</p>}
    </div>
    {filtered.length > size && <nav className="query-pager" aria-label="查询明细分页">
      <span aria-live="polite">第 {first + 1}–{Math.min(first + size, filtered.length)} 行，共 {filtered.length} 行</span>
      <button type="button" aria-label="上一页明细" disabled={!current} onClick={() => setPage(current - 1)}><ChevronLeft size={16} /></button>
      <button type="button" aria-label="下一页明细" disabled={current + 1 >= pages} onClick={() => setPage(current + 1)}><ChevronRight size={16} /></button>
    </nav>}
    <Dialog open={full} onOpenChange={setFull} title="查询明细全览" size="xl"
      description={`共 ${filtered.length} 行，${fields.length} 个字段。字段代码可对照“显示字段代码”切换。`}>
      <div className="query-ledger query-ledger-full" aria-label="查询明细全览">
        <div className="query-ledger-scroll" role="region" aria-label="查询明细全览表" tabIndex={0}>
          <LedgerTable rows={filtered} fields={shownFields} numeric={numeric} codes={codes}
            label={raw ? "原始查询结果全览" : "查询结果全览"} />
        </div>
      </div>
    </Dialog>
  </section>;
}

export function AnalysisAnswer({ result }: { result: AnalysisResult }) {
  const data = result.result;
  const rows = data?.rows || [];
  const citations = data?.citations || [];
  const hasEvidence = Boolean(rows.length || citations.length);
  const summary = data?.direct_answer?.trim() || data?.insight?.trim();
  return <section className="analysis-answer" aria-label="分析结果">
    <section className="answer-brief">
      <header><span className="brief-icon"><CheckCheck size={19} aria-hidden="true" /></span>
        <h3>{hasEvidence ? "分析结论" : "未返回可用于判断的证据"}</h3>
      </header>
      <p className="analysis-summary"><AnswerText text={summary || (hasEvidence ? "可在下方核对本次分析使用的数据和引用。" : "本次分析未返回结果行或知识依据。")} /></p>
      {hasEvidence && <div className="answer-origins">
        {rows.length > 0 && <span><Table2 size={14} aria-hidden="true" />{rows.length} 行查询结果</span>}
        {citations.length > 0 && <span><BookOpen size={14} aria-hidden="true" />{citations.length} 条引用</span>}
      </div>}
    </section>
    {rows.length > 0 && <><AnalysisResultChart rows={rows} sql={result.sql} spec={data?.chart} /><QueryRows key={result.run_id} rows={rows} /></>}
  </section>;
}

function AnswerText({ text }: { text: string }) {
  return <>{text.split(/(\*\*[^*\n]+\*\*)/).map((part, i) =>
    i % 2 ? <strong key={i}>{part.slice(2, -2)}</strong> : part)}</>;
}

function SqlBlock({ title, sql }: { title: string; sql: string }) {
  const code = useRef<HTMLElement>(null);
  const [status, setStatus] = useState("");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(sql);
      setStatus("已复制");
    } catch {
      const selection = window.getSelection();
      if (!selection || !code.current) { setStatus("请手动复制 SQL"); return; }
      const range = document.createRange();
      range.selectNodeContents(code.current);
      selection.removeAllRanges();
      selection.addRange(range);
      if (document.execCommand?.("copy")) {
        selection.removeAllRanges();
        setStatus("已复制");
      } else setStatus("已选中 SQL，请手动复制");
    }
  };
  return <section className="analysis-sql" aria-label={title}>
    <header><h3>{title}</h3><span role="status">{status}</span>
      <Button type="button" tone="secondary" onClick={() => void copy()}>
        <Copy size={14} aria-hidden="true" />复制 SQL
      </Button>
    </header>
    <pre tabIndex={0}><code ref={code}>{sql}</code></pre>
  </section>;
}

export function AnalysisAnswerTools({ result, knowledgeBaseId, rowCount, citationCount }: {
  result: AnalysisResult; knowledgeBaseId?: string; rowCount?: number; citationCount?: number;
}) {
  const [modal, setModal] = useState<"insights" | "evidence" | null>(null);
  const data = result.result;
  const rows = data?.rows ?? [];
  const insights = (Object.keys(insightTitles) as (keyof typeof insightTitles)[])
    .map(key => ({ key, items: data?.insights?.[key]?.filter(text => text.trim()) || [] }))
    .filter(group => group.items.length);
  return <>
    {insights.length > 0 && <Button type="button" tone="secondary" aria-haspopup="dialog" onClick={() => setModal("insights")}>
      <ListChecks size={16} aria-hidden="true" />分析说明
    </Button>}
    {(result.sql || result.sql_draft || rows.length > 0) && <Button type="button" tone="secondary" aria-haspopup="dialog" onClick={() => setModal("evidence")}>
      <Code2 size={16} aria-hidden="true" />分析证据
    </Button>}
    <AnalysisCitations citations={data?.citations} knowledgeBaseId={knowledgeBaseId} />
    <Dialog open={modal === "insights"} onOpenChange={open => { if (!open) setModal(null); }} title="分析说明" size="lg">
      <div className="analysis-insights">{insights.map(({ key, items }) =>
        <Card key={key} className="analysis-insight">
          <h3><Badge tone={key === "risks" ? "warning" : key === "recommendations" ? "success" : "neutral"}>{insightTitles[key]}</Badge></h3>
          <ul>{items.map((item, i) => <li key={i}><AnswerText text={item} /></li>)}</ul>
        </Card>)}</div>
    </Dialog>
    <Dialog open={modal === "evidence"} onOpenChange={open => { if (!open) setModal(null); }} title="分析证据" size="xl"
      description={`查询结果 ${rowCount ?? rows.length} 行，引用 ${data?.citations?.length ?? citationCount ?? 0} 条。`}>
      <div className="analysis-evidence-body">
        {result.sql && <SqlBlock title="最终 SQL" sql={result.sql} />}
        {result.sql_draft && result.sql_draft !== result.sql && <SqlBlock title="SQL 草案" sql={result.sql_draft} />}
        {rows.length > 0 ? <QueryRows rows={rows} raw /> : <p className="detail-hint">本次查询没有返回原始行。</p>}
      </div>
    </Dialog>
  </>;
}
