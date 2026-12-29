import { useState, type FormEvent, type ReactNode } from "react";
import { DataView } from "../../components/DataView";
import type { Source } from "../../app/domain-types";
import { SourceList } from "./SourceList";

type Draft = { name: string; engine: string; host: string; port: string; database_name: string; username: string; password: string; allowed_tables: string; tls_required: boolean };
type Props = {
  activeAction?: string | null;
  testFeedback?: Record<string, { ok: boolean; text: string }>;
  canManage: boolean;
  loading: boolean;
  sources: Source[];
  draft: Draft;
  setDraft: (draft: Draft) => void;
  onImportDemo: () => void;
  onCreate: (event: FormEvent) => void;
  onOpen: (id: string) => void;
  onTest: (id: string) => void;
  onSync: (id: string) => void;
  onToggle: (id: string) => void;
  children?: ReactNode;
};

export function DataSourcesPage(p: Props) {
  const [search, setSearch] = useState("");
  const [engine, setEngine] = useState("");
  const name = search.trim().toLocaleLowerCase();
  const sources = p.sources.filter((source) => (!engine || source.engine === engine)
    && (!name || `${source.name} ${source.database_name}`.toLocaleLowerCase().includes(name)));

  return <DataView kicker="" title="数据源" copy="管理只读数据库连接、Schema 快照和分析允许访问的表。">
    <section className="panel sources-inventory" aria-labelledby="sources-inventory-title">
      <div className="panel-heading"><h2 id="sources-inventory-title">数据库连接</h2>{!p.loading && <span>{sources.length} 个</span>}</div>
      <div className="sources-filter">
        <label>名称<input type="search" value={search} onChange={(event) => setSearch(event.target.value)} aria-label="按数据源名称筛选" /></label>
        <label>类型<select value={engine} onChange={(event) => setEngine(event.target.value)} aria-label="按数据库类型筛选">
          <option value="">全部类型</option><option value="postgresql">PostgreSQL</option><option value="mysql">MySQL</option>
        </select></label>
      </div>
      {p.loading ? <p className="detail-hint" role="status">正在读取数据库连接…</p>
        : p.sources.length > 0 && !sources.length ? <p className="detail-hint">没有符合当前条件的数据源。</p>
          : <SourceList sources={sources} canManage={p.canManage} activeAction={p.activeAction} testFeedback={p.testFeedback} onOpen={p.onOpen} onTest={p.onTest} onSync={p.onSync} onToggle={p.onToggle} />}
    </section>
    {p.children}
    {p.canManage && <details className="panel sources-create">
      <summary>接入只读数据源</summary>
      <form className="source-form" onSubmit={p.onCreate}>
        <label>名称<input required aria-label="数据源名称" value={p.draft.name} onChange={(event) => p.setDraft({ ...p.draft, name: event.target.value })} /></label>
        <label>数据库类型<select aria-label="数据库类型" value={p.draft.engine} onChange={(event) => p.setDraft({ ...p.draft, engine: event.target.value, port: event.target.value === "mysql" ? "3306" : "5432" })}><option value="postgresql">PostgreSQL</option><option value="mysql">MySQL</option></select></label>
        <label>主机<input required aria-label="数据库主机" value={p.draft.host} onChange={(event) => p.setDraft({ ...p.draft, host: event.target.value })} /></label>
        <label>端口<input required inputMode="numeric" aria-label="数据库端口" value={p.draft.port} onChange={(event) => p.setDraft({ ...p.draft, port: event.target.value })} /></label>
        <label>数据库<input required aria-label="数据库名称" value={p.draft.database_name} onChange={(event) => p.setDraft({ ...p.draft, database_name: event.target.value })} /></label>
        <label>只读用户名<input required aria-label="只读用户名" value={p.draft.username} onChange={(event) => p.setDraft({ ...p.draft, username: event.target.value })} /></label>
        <label>密码<input required type="password" autoComplete="new-password" aria-label="只读密码" value={p.draft.password} onChange={(event) => p.setDraft({ ...p.draft, password: event.target.value })} /></label>
        <label className="source-security-option"><input type="checkbox" checked={p.draft.tls_required} onChange={(event) => p.setDraft({ ...p.draft, tls_required: event.target.checked })} />使用 TLS 加密连接</label>
        <p className="detail-hint source-form-hint">创建后先测试连接并同步 Schema，再勾选允许分析的表。</p>
        <button className="primary-button" disabled={Boolean(p.activeAction)}>{p.activeAction === "create" ? "接入中…" : "接入数据源"}</button>
      </form>
      <div className="sources-demo-actions">
        <button className="secondary-button" onClick={p.onImportDemo} disabled={Boolean(p.activeAction)}>{p.activeAction === "import" ? "导入中…" : "一键导入演示数据"}</button>
      </div>
    </details>}
  </DataView>;
}
