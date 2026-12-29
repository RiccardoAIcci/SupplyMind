import { lazy, Suspense, useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { NAV_ITEMS, NAV_PATHS as paths } from "../../app/navigation";
import type { OrganizationSummary, Source } from "../../app/domain-types";
import { canAccessNav } from "../../app/route-registry";
import { AppShell } from "../../components/AppShell";
import { ErrorState } from "../../design-system/primitives";
import { ApiError, API_BASE, apiRequest, clearStoredSession } from "../../services/api";
import { readCachedOrganization, writeCachedOrganization } from "../../services/session-cache";
import type { QueryResult, Schema, Task } from "./DataSourceDetail";
import { DataSourcesPage } from "./DataSourcesPage";
import "./datasource.css";

const DataSourceDetail = lazy(() => import("./DataSourceDetail"));
const emptyDraft = { name: "", engine: "postgresql", host: "", port: "5432", database_name: "", username: "", password: "", allowed_tables: "", tls_required: true };

export function DataSourcesRoute() {
  const nav = useNavigate();
  const [token, setToken] = useState(() => localStorage.getItem("supplymind_token") || "");
  const [sources, setSources] = useState<Source[]>([]);
  const [organization, setOrganization] = useState<OrganizationSummary | null>(() => readCachedOrganization(token));
  const [selected, setSelected] = useState<Source | null>(null);
  const [schema, setSchema] = useState<Schema | null>(null);
  const [detailErrors, setDetailErrors] = useState({ schema: "", tasks: "" });
  const [tasks, setTasks] = useState<Task[]>([]);
  const selectionVersion = useRef(0);
  const [allowlist, setAllowlist] = useState<string[]>([]);
  const [draft, setDraft] = useState(emptyDraft);
  const [activeAction, setActiveAction] = useState<string | null>(null);
  const [testFeedback, setTestFeedback] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState("");
  const [noticeRole, setNoticeRole] = useState<"status" | "alert">("status");
  const [denied, setDenied] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [retryTick, setRetryTick] = useState(0);
  const api = useCallback(<T,>(path: string, init?: RequestInit) => apiRequest<T>(API_BASE, token, path, init, localStorage.getItem("supplymind_refresh") || undefined, (access, refresh) => { setToken(access); localStorage.setItem("supplymind_token", access); localStorage.setItem("supplymind_refresh", refresh); }), [token]);
  const load = useCallback(async () => {
    setLoading(true);
    setLoadError("");
    try {
      // Resolve the role first so a viewer never issues forbidden source calls.
      const org = await api<OrganizationSummary>("/organization");
      setOrganization(org);
      writeCachedOrganization(org, token);
      if (!canAccessNav("数据源", org.role, null)) {
        setDenied(true);
        setSources([]);
        setSelected(null);
        return;
      }
      setDenied(false);
      const items = await api<Source[]>("/data-sources");
      setSources(items);
    } catch (error) {
      if (error instanceof ApiError && error.status === 403) {
        setDenied(true);
        setSources([]);
      } else {
        setLoadError(error instanceof Error ? error.message : "数据源读取失败");
      }
    } finally {
      setLoading(false);
    }
  }, [api]);
  const open = useCallback(async (id: string) => {
    const version = ++selectionVersion.current;
    setActiveAction(`source:${id}:open`);
    setSelected(previous => previous?.id === id ? previous : null);
    try {
      const [connection, nextSchema, nextTasks] = await Promise.allSettled([
        api<Source>(`/data-sources/${id}`), api<Schema | null>(`/data-sources/${id}/schema`), api<Task[]>(`/data-sources/${id}/sync-tasks`),
      ]);
      if (selectionVersion.current !== version) return;
      if (connection.status === "rejected") throw connection.reason;
      setSelected(connection.value); setAllowlist(connection.value.allowed_tables);
      setSchema(nextSchema.status === "fulfilled" ? nextSchema.value : null);
      setTasks(nextTasks.status === "fulfilled" ? nextTasks.value : []);
      setDetailErrors({
        schema: nextSchema.status === "rejected" ? nextSchema.reason?.message || "快照读取失败" : "",
        tasks: nextTasks.status === "rejected" ? nextTasks.reason?.message || "同步记录读取失败" : "",
      });
    } catch (error) {
      if (selectionVersion.current === version) setNotice(error instanceof Error ? error.message : "数据源详情读取失败");
    } finally {
      if (selectionVersion.current === version) setActiveAction(current => current === `source:${id}:open` ? null : current);
    }
  }, [api]);
  useEffect(() => { if (!token) nav("/"); else void load(); }, [token, nav, load, retryTick]);
  const action = async (key: string, path: string, body?: unknown, method = "POST", successNotice = "") => { setActiveAction(key); setNotice(""); try { await api(path, { method, body: body === undefined ? undefined : JSON.stringify(body) }); await load(); if (successNotice) { setNoticeRole("status"); setNotice(successNotice); } return true; } catch (error) { setNoticeRole("alert"); setNotice(error instanceof Error ? error.message : "操作失败"); return false; } finally { setActiveAction(current => current === key ? null : current); } };
  const testSource = async (id: string) => {
    const key = `source:${id}:test`;
    setActiveAction(key);
    setNotice("");
    try {
      const result = await api<Record<string, unknown>>(`/data-sources/${id}/test`, { method: "POST" });
      await load();
      const latency = typeof result?.latency_ms === "number" ? `（${result.latency_ms} ms）` : "";
      setTestFeedback((current) => ({ ...current, [id]: { ok: true, text: `连接正常${latency}` } }));
      setNoticeRole("status");
      setNotice(`连接测试通过${latency}，可继续同步 Schema。`);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "连接测试失败";
      setTestFeedback((current) => ({ ...current, [id]: { ok: false, text: detail } }));
      setNoticeRole("alert");
      setNotice(detail);
    } finally {
      setActiveAction(current => current === key ? null : current);
    }
  };
  const create = (event: FormEvent) => { event.preventDefault(); void action("create", "/data-sources", { ...draft, port: Number(draft.port), allowed_tables: [] }).then((saved) => { if (saved) setDraft(emptyDraft); }); };
  async function refreshAfter(id: string, operation: Promise<boolean>) {
    const version = selectionVersion.current;
    if (await operation && selectionVersion.current === version) await open(id);
  }
  const canManage = ["org_admin", "platform_admin"].includes(organization?.role || "");
  return <AppShell nav="数据源" items={NAV_ITEMS.filter((item) => canAccessNav(item, organization?.role, null))} organizationName={organization?.name} busy={loading} onNavigate={(item) => nav(paths[item])} onRefresh={() => void load().catch((error) => setNotice(error instanceof Error ? error.message : "数据源读取失败"))} onLogout={() => { clearStoredSession(); nav("/"); }}>
    {notice && <p className="form-notice" role={noticeRole}>{notice}</p>}
    {loadError
      ? <ErrorState title="无法读取数据源" description={loadError} retry={() => setRetryTick((tick) => tick + 1)} />
      : denied
        ? <section className="access-denied"><h1>无权限访问数据源</h1><p>仅分析师或组织管理员可查看和维护数据源。</p></section>
        : <DataSourcesPage loading={loading} canManage={canManage} activeAction={activeAction} testFeedback={testFeedback} sources={sources} draft={draft} setDraft={setDraft}
      onImportDemo={() => void action("import", "/data-sources/import-demo")} onCreate={create} onOpen={(id) => void open(id)}
      onTest={(id) => void testSource(id)}
      onSync={(id) => void refreshAfter(id, action(`source:${id}:sync`, `/data-sources/${id}/sync`))}
      onToggle={(id) => { const update = action(`source:${id}:toggle`, `/data-sources/${id}/disable`); if (selected?.id === id) void refreshAfter(id, update); }}>
      {!selected && activeAction?.endsWith(":open") && <p role="status" className="detail-hint">正在读取数据源详情…</p>}
      {selected && <Suspense fallback={<p role="status" className="detail-hint">正在打开数据源详情…</p>}>
        <DataSourceDetail key={selected.id} source={selected} schema={schema} tasks={tasks} detailErrors={detailErrors} onReload={() => void open(selected.id)} allowlist={allowlist} setAllowlist={setAllowlist}
          busy={Boolean(activeAction)} canManage={canManage} canQuery={canManage || organization?.role === "analyst"}
          onSaveAllowlist={() => void refreshAfter(selected.id, action(`source:${selected.id}:allowlist`, `/data-sources/${selected.id}/allowlist`, { allowed_tables: allowlist }, "PATCH", "白名单已保存。"))}
          onSaveClassifications={classifications => refreshAfter(selected.id, action(`source:${selected.id}:classifications`, `/data-sources/${selected.id}/column-classifications`, { column_classifications: classifications }, "PUT", "字段敏感分级已保存。"))}
          onSync={() => void refreshAfter(selected.id, action(`source:${selected.id}:sync`, `/data-sources/${selected.id}/sync`))}
          onCancelTask={id => void refreshAfter(selected.id, action(`source:${selected.id}:sync:${id}:cancel`, `/data-sources/${selected.id}/sync-tasks/${id}/cancel`))}
          onRunQuery={sql => api<QueryResult>(`/data-sources/${selected.id}/query`, { method: "POST", body: JSON.stringify({ sql }) })}
          onClose={() => { selectionVersion.current++; setSelected(null); setActiveAction(current => current?.endsWith(":open") ? null : current); }} />
      </Suspense>}
    </DataSourcesPage>}
  </AppShell>;
}
