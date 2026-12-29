export type SourceRow = { id: string; name: string; engine: string; host: string; port: number; database_name: string; allowed_tables: string[]; status?: string };
type Props = { sources: SourceRow[]; activeAction?: string | null; testFeedback?: Record<string, { ok: boolean; text: string }>; canManage: boolean; onOpen: (id: string) => void; onTest: (id: string) => void; onSync: (id: string) => void; onToggle: (id: string) => void };
export function SourceList({ sources, activeAction, testFeedback, canManage, onOpen, onTest, onSync, onToggle }: Props) {
  if (!sources.length) return <p className="detail-hint">还没有数据源，请由组织管理员接入只读数据库。</p>;
  return <div className="source-table-scroll">
    <table className="source-table">
      <thead><tr><th scope="col">连接名称</th><th scope="col">数据库</th><th scope="col">状态</th>{canManage && <th scope="col">操作</th>}</tr></thead>
      <tbody>{sources.map((source) => {
        const disabled = source.status === "disabled";
        const label = disabled ? "已停用" : source.status === "failed" ? "连接异常" : source.status === "syncing" ? "同步中" : source.status === "active" ? "已启用" : "待确认";
        const action = activeAction?.startsWith("source:" + source.id + ":") ? activeAction.split(":").at(-1) : null;
        const working = Boolean(action);
        const feedback = testFeedback?.[source.id];
        return <tr className="datasource-row" key={source.id}>
          <th scope="row"><button className="row-main-button" onClick={() => onOpen(source.id)} disabled={working}>
            <strong>{source.name}</strong><small>{source.host}:{source.port}</small>
          </button></th>
          <td>{source.database_name}<small>{source.engine} · {source.allowed_tables.length} 张表</small></td>
          <td>
            <span>{label}</span>
            {action === "test" && <span className="source-test-feedback" data-pending="true">正在测试连接…</span>}
            {action !== "test" && feedback && <span className="source-test-feedback" data-ok={feedback.ok} aria-live="polite">{feedback.ok ? `✓ ${feedback.text}` : `✕ ${feedback.text}`}</span>}
          </td>
          {canManage && <td><div className="row-actions">
            <button className="text-button" onClick={() => onTest(source.id)} disabled={working || disabled || source.status === "syncing"}>{action === "test" ? "测试中…" : "测试连接"}</button>
            <button className="text-button" onClick={() => onSync(source.id)} disabled={working || disabled || source.status === "syncing"}>{action === "sync" ? "提交中…" : "同步 Schema"}</button>
            <button className="text-button" onClick={() => onToggle(source.id)} disabled={working}>{action === "toggle" ? "处理中…" : disabled ? "启用" : "停用"}</button>
          </div></td>}
        </tr>;
      })}</tbody>
    </table>
  </div>;
}
