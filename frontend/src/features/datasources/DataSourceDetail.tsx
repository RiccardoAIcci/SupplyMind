import { useState, type FormEvent } from "react";
import { ChevronRight, Play } from "lucide-react";
import type { SchemaTable, Source } from "../../app/domain-types";
import { Select } from "../../design-system/primitives";

export type Schema = { tables: SchemaTable[]; table_count: number };
export type Task = { id: string; status: string; started_at?: string; finished_at?: string; error_message?: string; celery_task_id?: string };
export type QueryResult = { sql: string; tables: string[]; rows: Record<string, unknown>[]; row_count: number; max_rows: number; elapsed_ms: number; redacted: boolean; redaction_summary?: Record<string, number> };
type Props = {
  source: Source; schema: Schema | null; tasks: Task[]; allowlist: string[];
  detailErrors: { schema: string; tasks: string }; onReload: () => void;
  setAllowlist: (value: string[]) => void; onSaveAllowlist: () => void;
  onSaveClassifications?: (classifications: Record<string, string>) => Promise<void>;
  onSync: () => void;
  onCancelTask: (id: string) => void; canManage: boolean; canQuery: boolean; busy: boolean;
  onRunQuery: (sql: string) => Promise<QueryResult>; onClose: () => void;
};
const tableName = (table: SchemaTable) => table.name || table.table_name || "";
const displayDate = (date?: string) => date ? new Date(date).toLocaleString("zh-CN") : "—";
const taskLabels: Record<string, string> = { queued: "排队中", running: "同步中", completed: "已完成", succeeded: "已完成", failed: "失败", cancelled: "已取消" };
const sourceLabels: Record<string, string> = { disabled: "已停用", active: "已启用", failed: "连接异常", syncing: "同步中" };
const classificationOptions = [
  ["internal", "内部"],
  ["public", "公开"],
  ["pii", "敏感 PII"],
  ["confidential", "商业机密"],
] as const;

function SchemaBrowser({
  schema, source, canManage, busy, onSaveClassifications,
}: {
  schema: Schema | null; source: Source; canManage: boolean; busy: boolean;
  onSaveClassifications?: (classifications: Record<string, string>) => Promise<void>;
}) {
  const [name, select] = useState("");
  const [draft, setDraft] = useState<Record<string, string>>(() => ({ ...(source.column_classifications || {}) }));
  const tables = schema?.tables || [];
  const current = tables.find(table => tableName(table) === name) || tables[0];
  const currentTableName = current ? tableName(current) : "";
  return <section aria-labelledby="snapshot-title">
    <div className="source-section-heading">
      <h3 id="snapshot-title">Schema 快照与字段分级</h3>
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <span>{tables.length} 张表</span>
        {canManage && onSaveClassifications && current && (
          <button type="button" className="secondary-button" disabled={busy} onClick={() => void onSaveClassifications(draft)}>保存字段分级</button>
        )}
      </div>
    </div>
    {current ? <div className="source-browser">
      <div className="source-table-index" aria-label="快照中的表" role="group">{tables.map(table => {
        const key = tableName(table);
        return <button key={key} type="button" aria-pressed={table === current} onClick={() => select(key)}>
          <span>{key}</span><ChevronRight size={14} aria-hidden="true" />
        </button>;
      })}</div>
      <div key={currentTableName} className="source-fields source-reveal">
        <h4>{currentTableName}</h4>
        {current.comment && <p>{current.comment}</p>}
        <div className="detail-meta"><span>{current.columns?.length || 0} 列</span><span>主键 {current.primary_key?.join("、") || "无"}</span><span>外键 {current.foreign_keys?.length || 0}</span><span>索引 {current.indexes?.length || 0}</span><span>采样上限 {current.sample_limit ?? 100} 行</span></div>
        <div className="source-grid-scroll"><table className="source-grid" aria-label={`${currentTableName} 的字段`}><thead><tr>{["列名", "类型", "可为空", "敏感分级", "注释"].map(label => <th scope="col" key={label}>{label}</th>)}</tr></thead>
          <tbody>{current.columns?.map(column => {
            const colKey = `${currentTableName}.${column.name}`;
            const level = draft[colKey] || source.column_classifications?.[colKey] || "internal";
            return <tr key={column.name}>
              <th scope="row">{column.name}</th>
              <td>{column.type}</td>
              <td>{column.nullable == null ? "—" : column.nullable ? "是" : "否"}</td>
              <td>{canManage ? <Select aria-label={`${colKey} 敏感分级`} value={level} disabled={busy} style={{ minHeight: 32, paddingBlock: 4, fontSize: 12 }} onChange={(e) => setDraft(prev => ({ ...prev, [colKey]: e.target.value }))}>
                {classificationOptions.map(([val, label]) => <option key={val} value={val}>{label}</option>)}
              </Select> : (classificationOptions.find(([val]) => val === level)?.[1] || "内部")}</td>
              <td>{column.comment || "—"}</td>
            </tr>;
          })}</tbody>
        </table></div>
      </div>
    </div> : <p className="detail-hint">{schema ? "当前快照没有可查看的表。" : "尚无快照，请先同步 Schema。"}</p>}
  </section>;
}

function SqlQuery({ source, onRunQuery }: Pick<Props, "source" | "onRunQuery">) {
  const [sql, setSql] = useState("");
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<QueryResult | null>(null);
  const [error, setError] = useState("");
  const disabled = source.status === "disabled";
  const canRun = !disabled && !running && Boolean(sql.trim());
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!canRun) return;
    setRunning(true); setResult(null); setError("");
    try { setResult(await onRunQuery(sql.trim())); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "查询失败，请重试。"); }
    finally { setRunning(false); }
  }
  const columns = Array.from(new Set(result?.rows.flatMap(row => Object.keys(row))));
  return <section className="source-query" aria-labelledby="query-title">
    <form onSubmit={submit}>
      <div className="source-section-heading"><h3 id="query-title"><label htmlFor="source-query-sql">只读查询</label></h3></div>
      <textarea id="source-query-sql" name="sql" aria-label="只读查询 SQL" spellCheck={false} autoComplete="off" rows={4} value={sql} placeholder="输入 SELECT 查询…" disabled={disabled} onChange={event => setSql(event.target.value)} onKeyDown={event => {
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
          event.preventDefault(); if (canRun) event.currentTarget.form?.requestSubmit();
        }
      }} />
      <div className="source-query-actions"><span>{disabled ? "连接已停用" : `${/Mac/i.test(navigator.platform) ? "⌘" : "Ctrl"} + Enter 执行`}</span>
        <button className="primary-button" type="submit" disabled={!canRun}><Play size={14} aria-hidden="true" />{running ? "查询中…" : "执行只读查询"}</button>
      </div>
    </form>
    <div className="source-query-status" role="status">{running ? "正在读取查询结果…" : result ? `返回 ${result.row_count} 行 · ${result.elapsed_ms} ms` : ""}</div>
    {error && <p className="source-query-error" role="alert">{error}</p>}
    {result && <div className="source-output source-reveal">
      {columns.length ? <div className="source-grid-scroll"><table aria-label="查询结果" className="source-grid"><thead><tr>{columns.map(column => <th scope="col" key={column}>{column}</th>)}</tr></thead>
        <tbody>{result.rows.map((row, index) => <tr key={index}>{columns.map(column => { const value = row[column]; return <td key={column}>{value == null ? "NULL" : typeof value === "object" ? JSON.stringify(value) : String(value)}</td>; })}</tr>)}</tbody>
      </table></div> : <p className="detail-hint">没有匹配的记录。</p>}
      <details><summary>执行信息</summary><pre>{result.sql}</pre><div className="detail-meta"><span>涉及表 {result.tables.join("、") || "—"}</span><span>返回上限 {result.max_rows} 行</span><span>{result.redacted ? `已启用脱敏${result.redaction_summary && Object.values(result.redaction_summary).some(v => v > 0) ? `（命中 ${Object.values(result.redaction_summary).reduce((a, b) => a + b, 0)} 处）` : ""}` : "未启用脱敏"}</span></div></details>
    </div>}
  </section>;
}

export default function DataSourceDetail(p: Props) {
  const {source} = p;
  return <section className="detail-panel source-detail" aria-labelledby="source-detail-title">
    <header className="panel-heading"><div><h2 id="source-detail-title">{source.name}</h2><p>{source.engine} · {source.host}:{source.port} · {source.database_name}</p></div><button className="text-button" onClick={p.onClose}>关闭</button></header>
    <div className="detail-meta"><span>{sourceLabels[source.status || ""] || "待确认"}</span><span>允许表 {source.allowed_tables.length} 张</span><span>最近同步 {source.last_synced_at ? displayDate(source.last_synced_at) : "尚未同步"}</span></div>
    {p.detailErrors.schema ? <div role="alert"><h3>Schema 快照</h3><p>{p.detailErrors.schema}</p><button className="text-button" disabled={p.busy} onClick={p.onReload}>重新读取快照</button></div> : <SchemaBrowser schema={p.schema} source={source} canManage={p.canManage} busy={p.busy} onSaveClassifications={p.onSaveClassifications} />}
    {p.canQuery && <SqlQuery source={source} onRunQuery={p.onRunQuery} />}
    <details className="source-maintenance"><summary>分析白名单 <span>{source.allowed_tables.length} 张表</span></summary>
      <p className="detail-hint">只能选择最近一次 Schema 快照中的表。</p>
      <div className="allowlist-grid">{p.schema?.tables.map(table => { const name = tableName(table); return <label key={name}><input type="checkbox" disabled={!p.canManage || p.busy} checked={p.allowlist.includes(name)} onChange={event => p.setAllowlist(event.target.checked ? [...p.allowlist, name] : p.allowlist.filter(item => item !== name))} />{name}</label>; })}</div>
      {!!source.allowed_tables.length && <p className="detail-hint">已允许：{source.allowed_tables.join("、")}</p>}
      {p.canManage && <button className="secondary-button" onClick={p.onSaveAllowlist} disabled={p.busy || !p.schema}>保存白名单</button>}
    </details>
    <details className="source-maintenance"><summary>Schema 同步任务 <span>{p.detailErrors.tasks ? "读取失败" : `${p.tasks.length} 条记录`}</span></summary>
      {p.tasks.slice(0, 5).map(task => <div className="sync-task-row" key={task.id}><strong>{taskLabels[task.status] || task.status}</strong><span>{task.celery_task_id || task.id}</span><time>{displayDate(task.finished_at || task.started_at)}</time>{task.error_message && <small>{task.error_message}</small>}{p.canManage && ["queued", "running"].includes(task.status) && <button className="text-button" onClick={() => p.onCancelTask(task.id)} disabled={p.busy}>取消任务</button>}</div>)}
      {p.detailErrors.tasks && <p role="alert">{p.detailErrors.tasks} <button className="text-button" onClick={p.onReload} disabled={p.busy}>重试</button></p>}
      {!p.detailErrors.tasks && !p.tasks.length && <p className="detail-hint">尚未发起 Schema 同步。</p>}
      {p.canManage && <button className="secondary-button" onClick={p.onSync} disabled={p.busy || source.status === "disabled" || source.status === "syncing"}>重新同步</button>}
    </details>
  </section>;
}
