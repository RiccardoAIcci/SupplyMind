import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { Trash2 } from "lucide-react";
import type { KnowledgeBase, OrganizationSummary } from "../../app/domain-types";
import { NAV_ITEMS, NAV_PATHS } from "../../app/navigation";
import { canAccessNav } from "../../app/route-registry";
import { AppShell } from "../../components/AppShell";
import { Badge, Button, ConfirmDialog, EmptyState, Input, Select, Skeleton } from "../../design-system/primitives";
import { API_BASE, apiRequest, clearStoredSession } from "../../services/api";
import { readCachedOrganization, writeCachedOrganization } from "../../services/session-cache";
import { SimulationDetails, SimulationExplanation, percent, type SimulationRun } from "./SimulationDetails";
import "./simulations.css";

type Options = {
  suppliers: { supplier_code: string; supplier_name: string }[];
  data_source_name: string;
  default_start_date: string | null;
  default_end_date: string | null;
};

type SimulationSource = { id: string; name: string; is_demo: boolean };
type ExplanationLibrary = KnowledgeBase & { is_archived?: boolean; document_count?: number };

const PAGE_SIZE = 10;
const WRITER_ROLES = ["analyst", "org_admin", "platform_admin"];
const EXPLANATION_STATUS: Record<string, string> = {
  queued: "解读已排队", running: "正在生成解读", completed: "解读已完成",
  failed: "解读失败", cancelled: "解读已取消",
};

function isPending(status?: string | null) {
  return status === "queued" || status === "running";
}

function message(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback;
}

/** Prefer a populated demo library, then any library with documents, then the first one. */
function preferredLibraryId(libraries: ExplanationLibrary[]) {
  const populated = libraries.filter((library) => (library.document_count ?? 0) > 0);
  const demo = populated.find((library) => library.name.includes("演示验收"));
  return (demo ?? populated[0] ?? libraries[0])?.id ?? "";
}

function libraryLabel(library: ExplanationLibrary) {
  const count = library.document_count;
  return typeof count === "number" ? `${library.name} · ${count} 份文档` : library.name;
}

export function SimulationRoute() {
  const navigate = useNavigate();
  const [search, setSearch] = useSearchParams();
  const activeId = search.get("run");
  const activeRun = useRef(activeId);
  useLayoutEffect(() => { activeRun.current = activeId; }, [activeId]);
  const searchSetter = useRef(setSearch);
  searchSetter.current = setSearch;
  const [token, setToken] = useState(() => localStorage.getItem("supplymind_token") || "");
  const [organization, setOrganization] = useState<OrganizationSummary | null>(() => readCachedOrganization(token));
  const [sources, setSources] = useState<SimulationSource[] | null>(null);
  const [sourceId, setSourceId] = useState("");
  const [sourceError, setSourceError] = useState("");
  const [optionsRevision, setOptionsRevision] = useState(0);
  const [options, setOptions] = useState<Options | null>(null);
  const [libraries, setLibraries] = useState<ExplanationLibrary[] | null>(null);
  const [libraryId, setLibraryId] = useState("");
  const [fields, setFields] = useState({ supplier_code: "", delay_days: "2", start_date: "", end_date: "" });
  const [history, setHistory] = useState<SimulationRun[] | null>(null);
  const [page, setPage] = useState(1);
  const [lastPage, setLastPage] = useState<number | null>(null);
  const currentPage = useRef<number | null>(1);
  const historySeq = useRef(0);
  const deletedIds = useRef(new Set<string>());
  const deleting = useRef(false);
  const historyHeading = useRef<HTMLHeadingElement>(null);
  const [detail, setDetail] = useState<SimulationRun | null>(null);
  const [creating, setCreating] = useState(false);
  const [explaining, setExplaining] = useState(false);
  const [notice, setNotice] = useState("");
  const [status, setStatus] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<SimulationRun | null>(null);
  const [deletingId, setDeletingId] = useState("");
  const [optionsError, setOptionsError] = useState("");
  const [libraryError, setLibraryError] = useState("");
  const [explainError, setExplainError] = useState("");
  const canRun = !!organization && WRITER_ROLES.includes(organization.role);

  const api = useCallback(<T,>(path: string, init?: RequestInit) => apiRequest<T>(
    API_BASE, token, path, init, localStorage.getItem("supplymind_refresh") || undefined,
    (access, refresh) => {
      localStorage.setItem("supplymind_token", access);
      localStorage.setItem("supplymind_refresh", refresh);
      setToken(access);
    },
  ), [token]);

  const selectRun = useCallback((id?: string, replace = false) => {
    activeRun.current = id ?? null;
    searchSetter.current(id ? { run: id } : {}, { replace });
  }, []);
  const changePage = useCallback((nextPage: number) => {
    currentPage.current = nextPage;
    setHistory(null);
    setPage(nextPage);
  }, []);
  const loadHistory = useCallback(async (nextPage: number, signal?: AbortSignal) => {
    const seq = ++historySeq.current;
    try {
      const response = await api<SimulationRun[]>(`/simulations?page=${nextPage}&page_size=${PAGE_SIZE}`, { signal });
      if (signal?.aborted || seq !== historySeq.current || nextPage !== currentPage.current) return;
      const runs = response.filter((run) => !deletedIds.current.has(run.id));
      if (!runs.length && nextPage > 1) {
        setLastPage(nextPage - 1);
        changePage(nextPage - 1);
        return;
      }
      setHistory(runs);
      if (activeRun.current && deletedIds.current.has(activeRun.current)) selectRun(runs[0]?.id, true);
    } catch (error) {
      if (signal?.aborted || seq !== historySeq.current || nextPage !== currentPage.current) return;
      setNotice(message(error, "无法读取推演历史"));
      if (activeRun.current && deletedIds.current.has(activeRun.current)) selectRun(undefined, true);
    }
  }, [api, changePage, selectRun]);

  const loadSetup = useCallback(async (signal?: AbortSignal) => {
    if (!token) return;
    try {
      const org = await api<OrganizationSummary>("/organization", { signal });
      if (signal?.aborted) return;
      setOrganization(org);
      writeCachedOrganization(org, token);
      if (!WRITER_ROLES.includes(org.role)) return;
      await Promise.all([
        api<SimulationSource[]>("/simulations/sources", { signal }).then((next) => {
          if (signal?.aborted) return;
          setSources(next);
          setSourceError("");
          setSourceId((current) => next.some((source) => source.id === current) ? current : (next.length === 1 ? next[0].id : ""));
        }).catch((error) => {
          if (!signal?.aborted) {
            setSources(null);
            setSourceId("");
            setSourceError(message(error, "无法读取数据源"));
          }
        }),
        api<ExplanationLibrary[]>("/knowledge-bases?page=1&page_size=100", { signal }).then((next) => {
          if (signal?.aborted) return;
          const active = next.filter((item) => !item.is_archived);
          setLibraries(active);
          setLibraryId((current) => active.some((item) => item.id === current) ? current : preferredLibraryId(active));
          setLibraryError("");
        }).catch((error) => {
          if (!signal?.aborted) setLibraryError(message(error, "无法读取可用知识库"));
        }),
      ]);
    } catch (error) {
      if (!signal?.aborted) setNotice(message(error, "无法读取当前组织"));
    }
  }, [api, token]);

  useEffect(() => {
    setOptions(null);
    setOptionsError("");
    if (!sourceId) return;
    const controller = new AbortController();
    void api<Options>(`/simulations/options?source_id=${encodeURIComponent(sourceId)}`, { signal: controller.signal })
      .then((next) => {
        if (controller.signal.aborted) return;
        setFields((current) => ({
          ...current,
          supplier_code: next.suppliers[0]?.supplier_code || "",
          start_date: next.default_start_date || "",
          end_date: next.default_end_date || "",
        }));
        setOptions(next);
      })
      .catch((error) => {
        if (!controller.signal.aborted) setOptionsError(message(error, "无法读取供应商和日期范围"));
      });
    return () => controller.abort();
  }, [api, optionsRevision, sourceId]);

  const loadDetail = useCallback(async (id: string, signal?: AbortSignal) => {
    if (deletedIds.current.has(id)) return;
    try {
      const run = await api<SimulationRun>(`/simulations/${encodeURIComponent(id)}`, { signal });
      if (!signal?.aborted && activeRun.current === id && !deletedIds.current.has(id)) {
        setDetail(run);
        setHistory((current) => current?.map((item) => item.id === run.id ? run : item) ?? current);
      }
    } catch (error) {
      if (!signal?.aborted && activeRun.current === id && !deletedIds.current.has(id)) {
        if (error instanceof Error && "status" in error && [403, 404].includes(Number(error.status))) {
          setDetail(null);
          setHistory((current) => current?.filter((item) => item.id !== id) ?? current);
        }
        setNotice(message(error, "无法读取推演记录"));
      }
    }
  }, [api]);

  useEffect(() => {
    if (!token) { navigate("/", { replace: true }); return; }
    const controller = new AbortController();
    void loadSetup(controller.signal);
    return () => controller.abort();
  }, [token, navigate, loadSetup]);

  useEffect(() => {
    if (!token) return;
    currentPage.current = page;
    const controller = new AbortController();
    void loadHistory(page, controller.signal);
    return () => controller.abort();
  }, [token, page, loadHistory]);
  useEffect(() => () => { currentPage.current = null; }, []);

  useEffect(() => {
    if (!token || !activeId) return;
    const controller = new AbortController();
    setLibraryId("");
    setExplainError("");
    void loadDetail(activeId, controller.signal);
    return () => controller.abort();
  }, [token, activeId, loadDetail]);

  const selected = detail?.id === activeId ? detail : null;
  const waiting = isPending(selected?.explanation_status);
  useEffect(() => {
    if (!activeId || !waiting) return;
    const controller = new AbortController();
    let timer: number;
    const poll = async () => {
      await loadDetail(activeId, controller.signal);
      if (!controller.signal.aborted) timer = window.setTimeout(poll, 2500);
    };
    timer = window.setTimeout(poll, 2500);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [activeId, waiting, loadDetail]);

  const selectedLibraryId = libraries?.some((library) => library.id === libraryId) ? libraryId : (libraries ? preferredLibraryId(libraries) : "");

  async function start(event: FormEvent) {
    event.preventDefault();
    if (!options || !sourceId) return;
    const delay = Number(fields.delay_days);
    if (fields.delay_days === "" || !Number.isInteger(delay) || delay < 0 || delay > 30) {
      setNotice("请输入 0 至 30 之间的整数天数");
      return;
    }
    if (fields.start_date > fields.end_date) {
      setNotice("起始日期不得晚于结束日期");
      return;
    }
    setCreating(true);
    setNotice("");
    try {
      const run = await api<SimulationRun>("/simulations", {
        method: "POST", body: JSON.stringify({ ...fields, delay_days: delay, data_source_id: sourceId }),
      });
      setDetail(run);
      selectRun(run.id);
      setLastPage(null);
      if (currentPage.current === 1) void loadHistory(1);
      else changePage(1);
    } catch (error) {
      setNotice(message(error, "无法运行推演"));
    } finally {
      setCreating(false);
    }
  }

  async function explain(event: FormEvent, id: string) {
    event.preventDefault();
    if (!selectedLibraryId) {
      setExplainError("请选择用于解读的知识库");
      return;
    }
    setExplaining(true);
    setExplainError("");
    try {
      const response = await api<{ run_id: string; status: string }>(`/simulations/${encodeURIComponent(id)}/explain`, {
        method: "POST", body: JSON.stringify({ knowledge_base_id: selectedLibraryId }),
      });
      setDetail((current) => current?.id === id ? {
        ...current, explanation_run_id: response.run_id, explanation_status: response.status, explanation_error: null,
        explanation_knowledge_base_id: selectedLibraryId,
        explanation_knowledge_base_name: libraries?.find((item) => item.id === selectedLibraryId)?.name ?? null,
      } : current);
      if (!isPending(response.status) && activeRun.current === id) void loadDetail(id);
    } catch (error) {
      if (activeRun.current === id) setExplainError(message(error, "无法生成解读"));
    } finally {
      setExplaining(false);
    }
  }

  function refresh() {
    setNotice("");
    setStatus("");
    void loadSetup();
    setOptionsRevision((value) => value + 1);
    setLastPage(null);
    void loadHistory(page);
    if (activeId) void loadDetail(activeId);
  }

  async function removeSimulation(target: SimulationRun) {
    if (deleting.current || deletedIds.current.has(target.id)) return;
    deleting.current = true;
    setDeletingId(target.id);
    setNotice("");
    setStatus("");
    try {
      await api(`/simulations/${encodeURIComponent(target.id)}`, { method: "DELETE" });
      deletedIds.current.add(target.id);
      setHistory((current) => current?.filter((run) => run.id !== target.id) ?? current);
      setDetail((current) => current?.id === target.id ? null : current);
      setLastPage(null);
      setStatus("推演记录已删除。");
      if (currentPage.current !== null) await loadHistory(currentPage.current);
    } catch (error) {
      setNotice(message(error, "推演记录删除失败"));
    } finally {
      deleting.current = false;
      setDeletingId("");
    }
  }

  return (
    <AppShell nav="情景推演" items={NAV_ITEMS.filter((item) => canAccessNav(item, organization?.role, null))} organizationName={organization?.name} busy={creating || explaining}
      onNavigate={(item) => navigate(NAV_PATHS[item])} onRefresh={refresh}
      onLogout={() => { clearStoredSession(); navigate("/"); }}>
      <div className="simulation-workspace">
        <header className="workbench-page-header">
          <div><h1>情景推演</h1><p>评估供应商延期对采购交付的影响。</p></div>
        </header>
        {notice && <p className="simulation-error" role="alert">{notice}</p>}
        {status && <p className="form-notice" role="status">{status}</p>}
        <div className="simulation-layout">
          <div className="simulation-controls">
            {canRun && <section className="panel simulation-panel simulation-setup" aria-labelledby="simulation-setup-title">
              <div className="simulation-section-heading">
                <h2 id="simulation-setup-title">推演参数</h2>
                <Badge tone="neutral">只读数据源</Badge>
              </div>
              {sourceError && <div className="simulation-message">
                <p className="simulation-error" role="alert">{sourceError}</p>
                <Button tone="secondary" onClick={() => void loadSetup()}>重试数据源</Button>
              </div>}
              {!sources && !sourceError && <Skeleton lines={2} />}
              {sources?.length === 0 && <p className="simulation-muted">暂无可用的采购 PostgreSQL 数据源。<Link to={NAV_PATHS["数据源"]}>查看数据源</Link></p>}
              {sources && sources.length > 0 && <label className="simulation-source-selector">数据源<Select value={sourceId}
                disabled={creating}
                onChange={(event) => {
                  const next = event.target.value;
                  if (next === sourceId) return;
                  setNotice("");
                  setOptions(null);
                  setSourceId(next);
                }}>
                <option value="">选择数据源</option>
                {sources.map((source) => <option key={source.id} value={source.id}>{source.name}{source.is_demo && !source.name.includes("演示") ? "（演示）" : ""}</option>)}
              </Select></label>}
              {optionsError && <p className="simulation-error" role="alert">{optionsError}</p>}
              {sourceId && !options && !optionsError && <Skeleton lines={3} />}
              {options?.suppliers.length === 0 && <p className="simulation-muted">这个数据源没有可用于推演的供应商。</p>}
              {options && <form className="simulation-form" onSubmit={start}>
                <label>供应商<Select required value={fields.supplier_code}
                  onChange={(event) => setFields({ ...fields, supplier_code: event.target.value })}>
                  <option value="" disabled>选择供应商</option>
                  {options.suppliers.map((supplier) => <option key={supplier.supplier_code} value={supplier.supplier_code}>
                    {supplier.supplier_name}（{supplier.supplier_code}）
                  </option>)}
                </Select></label>
                <label>计划交付起始日期<Input type="date" required value={fields.start_date}
                  onChange={(event) => setFields({ ...fields, start_date: event.target.value })} /></label>
                <label>计划交付结束日期<Input type="date" required value={fields.end_date}
                  onChange={(event) => setFields({ ...fields, end_date: event.target.value })} /></label>
                <label>延期天数<Input type="number" min="0" max="30" step="1" required value={fields.delay_days}
                  onChange={(event) => setFields({ ...fields, delay_days: event.target.value })} /></label>
                <Button type="submit" disabled={creating || !fields.supplier_code}>
                  {creating ? "正在推演…" : "运行推演"}
                </Button>
              </form>}
            </section>}
            <section className="panel simulation-panel simulation-history" aria-labelledby="simulation-history-title">
              <div className="simulation-section-heading">
                <h2 id="simulation-history-title" ref={historyHeading} tabIndex={-1}>推演历史</h2>
                {history && history.length > 0 && <Badge tone="neutral">{history.length} 条</Badge>}
              </div>
              {!history && !notice && <Skeleton lines={3} />}
              {history?.length === 0 && <EmptyState title="暂无推演记录" description="运行一次推演后，历史记录会显示在这里。" />}
              {history && history.length > 0 && <ul>
                {history.map((run) => <li key={run.id} className={`simulation-history-row${run.id === activeId ? " selected" : ""}`}>
                  <Button tone="secondary" className="simulation-history-item" aria-pressed={run.id === activeId}
                    onClick={() => { setNotice(""); setStatus(""); selectRun(run.id); }}>
                    <strong>{run.parameters.supplier_code} <span>延期 {run.parameters.delay_days} 天</span></strong>
                    <span className="simulation-history-rate">{percent(run.result.baseline_on_time_rate)} → {percent(run.result.simulated_on_time_rate)}</span>
                    <time dateTime={run.created_at}>{new Date(run.created_at).toLocaleString("zh-CN")}</time>
                  </Button>
                  {canRun && !isPending(run.explanation_status) && <button type="button" className="simulation-history-delete"
                    aria-label={`删除推演：${run.parameters.supplier_code} 延期 ${run.parameters.delay_days} 天`} title="删除推演"
                    disabled={Boolean(deletingId)} onClick={() => setDeleteTarget(run)}>
                    <Trash2 size={14} aria-hidden="true" />
                  </button>}
                </li>)}
              </ul>}
              {(page > 1 || history?.length === PAGE_SIZE) && <div className="simulation-pager">
                <Button tone="secondary" disabled={page <= 1} onClick={() => changePage(page - 1)}>上一页</Button>
                <Button tone="secondary" disabled={history?.length !== PAGE_SIZE || (lastPage !== null && page >= lastPage)} onClick={() => changePage(page + 1)}>下一页</Button>
              </div>}
            </section>
          </div>
          <div className="simulation-current">
            {selected ? <>
              <SimulationDetails key={selected.id} run={selected} actions={canRun && !waiting && (
                <Button type="button" tone="secondary" className="simulation-delete-button" disabled={Boolean(deletingId)}
                  title={deletingId === selected.id ? "正在删除…" : "删除这条推演记录"} onClick={() => setDeleteTarget(selected)}>
                  删除推演
                </Button>
              )} />
              {(canRun || selected.explanation_status) && <section className="panel simulation-panel" aria-labelledby="simulation-explanation-title">
                <div className="simulation-section-heading">
                  <div>
                    <h2 id="simulation-explanation-title">知识库解读</h2>
                    {selected.explanation_knowledge_base_name && <p>{selected.explanation_knowledge_base_name}</p>}
                  </div>
                  {selected.explanation_status && <span role="status" className="simulation-source">
                    <Badge tone={selected.explanation_status === "failed" ? "danger" : selected.explanation_status === "completed" ? "success" : "neutral"}>
                      {EXPLANATION_STATUS[selected.explanation_status] ?? selected.explanation_status}
                    </Badge>
                  </span>}
                </div>
                {(explainError || selected.explanation_error) && <p className="simulation-error" role="alert">
                  {explainError || selected.explanation_error}
                </p>}
                <SimulationExplanation run={selected} />
                {selected.explanation_status === "completed" && selected.explanation_run_id && <div className="simulation-result-links">
                  <Link to={`${NAV_PATHS["分析会话"]}?run=${encodeURIComponent(selected.explanation_run_id)}`}>查看分析运行</Link>
                  <Link to={`${NAV_PATHS["报告中心"]}?run_id=${encodeURIComponent(selected.explanation_run_id)}`}>查看关联报告</Link>
                </div>}
                {canRun && !waiting && selected.explanation_status !== "completed" && <>
                  {libraryError && <p className="simulation-error" role="alert">{libraryError}</p>}
                  {libraries?.length === 0 && <p className="simulation-muted">在知识库中添加采购资料后可生成解读。</p>}
                  {libraries && libraries.length > 0 && <form className="simulation-explain-form"
                    onSubmit={(event) => void explain(event, selected.id)}>
                    <label>解读知识库<Select required value={selectedLibraryId} onChange={(event) => setLibraryId(event.target.value)}>
                      {libraries.map((library) => <option key={library.id} value={library.id}>{libraryLabel(library)}</option>)}
                    </Select></label>
                    <Button type="submit" tone="secondary" disabled={explaining || !selectedLibraryId}>
                      {explaining ? "正在提交…" : selected.explanation_status === "failed" ? "重新生成解读" : "生成解读"}
                    </Button>
                  </form>}
                </>}
              </section>}
            </> : <section className="panel simulation-panel simulation-empty" aria-label="推演结果">
              <h2>推演结果</h2>
              <p>{activeId && !notice ? "正在读取已保存的推演…" : canRun ? "运行一次推演，或从历史记录打开已有推演。" : "从历史记录打开一次推演。"}</p>
            </section>}
          </div>
        </div>
      </div>
      <ConfirmDialog open={Boolean(deleteTarget)} onOpenChange={(open) => { if (!open) setDeleteTarget(null); }}
        fallbackFocusRef={historyHeading}
        title="删除这条推演记录？"
        description={deleteTarget ? `“${deleteTarget.parameters.supplier_code} 延期 ${deleteTarget.parameters.delay_days} 天”推演及其知识库解读将被永久删除，此操作不可撤销。` : ""}
        confirmLabel="删除推演" onConfirm={() => { const target = deleteTarget; setDeleteTarget(null); if (target) void removeSimulation(target); }} />
    </AppShell>
  );
}
