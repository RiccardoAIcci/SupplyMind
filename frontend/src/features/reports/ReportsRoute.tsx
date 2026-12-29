import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { UNSAFE_NavigationContext, matchPath, useLocation, useNavigate, useSearchParams, type Location } from "react-router-dom";
import { NAV_ITEMS, NAV_PATHS as paths } from "../../app/navigation";
import { canAccessNav } from "../../app/route-registry";
import type { AnalysisRun, KnowledgeBase, OrganizationSummary, Report, ReportExport, Source } from "../../app/domain-types";
import { AppShell } from "../../components/AppShell";
import { ConfirmDialog } from "../../design-system/primitives";
import { ApiError, API_BASE, AUTH_EXPIRED_EVENT, apiBlob, apiRequest, clearStoredSession } from "../../services/api";
import { readCachedOrganization, writeCachedOrganization } from "../../services/session-cache";
import { ReportsPage, type ReportFilters } from "./ReportsPage";

const initialFilters: ReportFilters = { title: "", status: "", createdBy: "", runId: "", createdFrom: "", createdTo: "" };

type ManagementSelection = {
  selectedIds: ReadonlySet<string>;
  failures: ReadonlyMap<string, string>;
  unattemptedIds: ReadonlySet<string>;
};
type ReportAccount = { user_id: string; tenant_id: string; role: string };
type Credentials = { access: string; refresh: string | null };
type BatchProgress = { completed: number; total: number; stopping: boolean };

const scopeChanged = "报告管理范围已变化，请重新选择。";
const recheckAfterRefresh = Symbol();

function readCredentials(): Credentials {
  return { access: localStorage.getItem("supplymind_token") || "", refresh: localStorage.getItem("supplymind_refresh") };
}

function sameCredentials(left: Credentials, right: Credentials) {
  return left.access === right.access && left.refresh === right.refresh;
}

function sameAccount(left: ReportAccount, right: ReportAccount) {
  return left.user_id === right.user_id && left.tenant_id === right.tenant_id && left.role === right.role;
}
type DeleteTarget =
  | { kind: "single"; report: Report }
  | { kind: "bulk"; ids: string[]; listSeq: number };

/** Serialized list query. Also used as the identity of the list a response belongs to. */
function buildReportQuery(filters: ReportFilters, runId: string) {
  const query = new URLSearchParams();
  if (filters.title) query.set("title", filters.title);
  if (filters.status) query.set("status", filters.status);
  if (filters.createdBy) query.set("created_by", filters.createdBy);
  if (runId) query.set("run_id", runId);
  if (filters.createdFrom) query.set("created_from", new Date(filters.createdFrom).toISOString());
  if (filters.createdTo) query.set("created_to", new Date(filters.createdTo).toISOString());
  return query.toString();
}

export function ReportsRoute() {
  const navigate = useNavigate();
  const [search, setSearch] = useSearchParams();
  const location = useLocation();
  const { navigator } = useContext(UNSAFE_NavigationContext);
  const history = navigator as typeof navigator & { readonly location?: Location };
  const runId = search.get("run_id") ?? "";
  const reportId = search.get("report") ?? "";
  const [initialCredentials] = useState(readCredentials);
  const token = initialCredentials.access;
  const credentials = useRef<Credentials | null>(initialCredentials);
  const [organization, setOrganization] = useState<OrganizationSummary | null>(() => readCachedOrganization(token));
  const [verifiedAccount, setVerifiedAccount] = useState<ReportAccount | null>(null);
  const [contextRevision, setContextRevision] = useState(0);
  const [reports, setReports] = useState<Report[]>([]);
  const [sources, setSources] = useState<Source[]>([]);
  const [knowledgeBases, setKnowledgeBases] = useState<KnowledgeBase[]>([]);
  const [analysisRuns, setAnalysisRuns] = useState<AnalysisRun[]>([]);
  const [filters, setFilters] = useState(initialFilters);
  const [selectedReport, setSelectedReport] = useState<Report | null>(null);
  const [exportsByReport, setExportsByReport] = useState<Record<string, ReportExport[]>>({});
  const [notice, setNotice] = useState("");
  const deletedIds = useRef(new Set<string>());
  const deleting = useRef(new Set<string>());
  const [deletingIds, setDeletingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [management, setManagement] = useState<ManagementSelection | null>(null);
  const [bulkNotice, setBulkNotice] = useState("");
  const [batchProgress, setBatchProgress] = useState<BatchProgress | null>(null);
  const batchInFlight = useRef<{ stop: boolean } | null>(null);
  const activeDeletionScope = useRef<object | null>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const deletionFallback = useRef<{ id: string; index: number } | null>(null);
  const currentSelection = useRef({ reportId, reports });
  useLayoutEffect(() => { currentSelection.current = { reportId, reports }; }, [reportId, reports]);
  const [loading, setLoading] = useState(true);
  const [listRevision, setListRevision] = useState(0);
  const preserveSelectionOnReload = useRef(false);
  const [listError, setListError] = useState("");
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [retryDeletedDetail, setRetryDeletedDetail] = useState<{ id: string } | null>(null);
  const detailRetry = retryDeletedDetail?.id === reportId ? retryDeletedDetail : null;
  // The query whose response currently backs `reports`. Comparing it with the query the
  // filters describe tells us whether the rendered list is older than the user's request.
  const [loadedQuery, setLoadedQuery] = useState<string | null>(null);
  // The last list response, tagged with the query it answers and the request sequence that
  // produced it. Auto-selection is *derived* from this committed state only, never from the
  // async callback: a response that lands while the browser is already leaving `/reports`,
  // restoring another history entry or switching runs can at most queue a state update, and
  // the effect that writes the URL re-checks the committed location/query/sequence first.
  const [loadedList, setLoadedList] = useState<{ queryKey: string; seq: number; items: Report[] } | null>(null);
  // Closing the detail or traversing history preserves the user's selection until a
  // fresh list load or an explicit sidebar visit asks for the first row again.
  const autoSelectSuppressed = useRef(false);
  // Latest request wins: every load/open bumps its sequence and aborts the previous
  // request, so a slow older response can never overwrite newer data or loading flags.
  const listSeq = useRef(0);
  const listAbort = useRef<AbortController | null>(null);
  const detailSeq = useRef(0);
  const detailRequest = useRef<{ id: string; controller: AbortController } | null>(null);
  const invalidateDeletionScope = useCallback(() => {
    activeDeletionScope.current = null;
    setManagement(null);
    setDeleteTarget(null);
    setBulkNotice("");
  }, []);
  const revokeDeletionPermission = useCallback(() => {
    invalidateDeletionScope();
    setVerifiedAccount(null);
  }, [invalidateDeletionScope]);
  const getCredentials = useCallback(() => {
    const current = credentials.current;
    if (!current || !sameCredentials(current, readCredentials())) throw new Error(scopeChanged);
    return current;
  }, []);
  const acceptRefresh = useCallback((previous: Credentials, access: string, refresh: string) => {
    const current = getCredentials();
    const next = { access, refresh };
    // Read requests can share the same refresh response. Only accept that response or a
    // rotation of the credentials this request started with, never a replacement login.
    if (sameCredentials(current, next)) return current;
    if (current !== previous) throw new Error(scopeChanged);
    localStorage.setItem("supplymind_token", access);
    localStorage.setItem("supplymind_refresh", refresh);
    credentials.current = next;
    return next;
  }, [getCredentials]);
  const api = useCallback(async <T,>(path: string, init?: RequestInit, onRefresh?: (current: Credentials) => void) => {
    const current = getCredentials();
    return apiRequest<T>(API_BASE, current.access, path, init, current.refresh ?? undefined, (access, refresh) => {
      const next = acceptRefresh(current, access, refresh);
      onRefresh?.(next);
    });
  }, [acceptRefresh, getCredentials]);
  const fetchBlob = useCallback(async (path: string) => {
    const current = getCredentials();
    return apiBlob(API_BASE, current.access, path, undefined, current.refresh ?? undefined,
      (access, refresh) => acceptRefresh(current, access, refresh));
  }, [acceptRefresh, getCredentials]);
  const readAccount = useCallback(async (signal?: AbortSignal) => {
    let checked: Credentials;
    let account: ReportAccount;
    do {
      signal?.throwIfAborted();
      checked = getCredentials();
      account = await api<ReportAccount>("/me", { signal, cache: "no-store" }, (next) => { checked = next; });
    } while (checked !== getCredentials());
    return { account, checked };
  }, [api, getCredentials]);
  // `setSearchParams` gets a new identity on every URL change; keeping it in a ref stops
  // that from re-creating `load` and re-fetching the list on unrelated navigations.
  const setSearchRef = useRef(setSearch);
  setSearchRef.current = setSearch;
  // Explicit writes (clicks, closes) push a plain entry; auto-selection replaces the current
  // entry and tags it with `autoSelectedReportId` so the marker travels with that entry only.
  const writeReportParam = useCallback((id: string, autoSelected = false) => {
    setSearchRef.current((previous) => {
      if ((previous.get("report") ?? "") === id) return previous;
      const next = new URLSearchParams(previous);
      if (id) next.set("report", id); else next.delete("report");
      return next;
    }, { replace: true, state: autoSelected && id ? { autoSelectedReportId: id } : null });
  }, []);
  // Only ever records the response in state. Nothing here touches the URL: the write is done
  // by the post-commit effect below, which no longer runs once the user has left the route.
  const load = useCallback(async (preserveSelection = false) => {
    if (!preserveSelection) autoSelectSuppressed.current = false;
    listAbort.current?.abort();
    const controller = new AbortController();
    listAbort.current = controller;
    const seq = ++listSeq.current;
    const queryKey = buildReportQuery(filters, runId);
    setDeleteTarget((current) => current?.kind === "bulk" ? null : current);
    setLoading(true); setListError("");
    try {
      const response = await api<Report[]>(`/reports?${queryKey}`, { signal: controller.signal });
      if (seq !== listSeq.current) return;
      const nextReports = response.filter((report) => !deletedIds.current.has(report.id));
      setReports(nextReports);
      setManagement((current) => {
        if (!current || batchInFlight.current) return current;
        const visibleIds = new Set(nextReports.map((report) => report.id));
        return {
          selectedIds: new Set([...current.selectedIds].filter((id) => visibleIds.has(id))),
          failures: new Map([...current.failures].filter(([id]) => visibleIds.has(id))),
          unattemptedIds: new Set([...current.unattemptedIds].filter((id) => visibleIds.has(id))),
        };
      });
      setLoadedQuery(queryKey);
      setLoading(false);
      setLoadedList({ queryKey, seq, items: nextReports });
    } catch (error) {
      if (seq !== listSeq.current) return;
      setReports([]); setLoadedQuery(queryKey);
      setLoadedList({ queryKey, seq, items: [] });
      setListError(error instanceof Error ? error.message : "报告读取失败");
      setLoading(false);
    } finally {
      if (listAbort.current === controller) listAbort.current = null;
    }
  }, [api, filters, runId]);
  const loadContext = useCallback(async (signal: AbortSignal) => {
    const [nextSources, nextKnowledge, nextOrganization, nextRuns, nextAccount] = await Promise.allSettled([
      api<Source[]>("/data-sources", { signal }), api<KnowledgeBase[]>("/knowledge-bases?page=1&page_size=100", { signal }),
      api<OrganizationSummary>("/organization", { signal }), api<AnalysisRun[]>("/analyses?page=1&page_size=25", { signal }), readAccount(signal),
    ]);
    if (signal.aborted || !credentials.current || !sameCredentials(credentials.current, readCredentials())) return;
    if (nextSources.status === "fulfilled") setSources(nextSources.value);
    if (nextKnowledge.status === "fulfilled") setKnowledgeBases(nextKnowledge.value);
    if (nextOrganization.status === "fulfilled") {
      setOrganization(nextOrganization.value);
      writeCachedOrganization(nextOrganization.value, credentials.current.access);
    }
    const account = nextAccount.status === "fulfilled" ? nextAccount.value.account : null;
    if (account?.user_id && nextOrganization.status === "fulfilled"
      && account.tenant_id === nextOrganization.value.id && account.role === nextOrganization.value.role) {
      setVerifiedAccount((previous) => previous && sameAccount(previous, account) ? previous : account);
    } else {
      setVerifiedAccount(null);
    }
    if (nextRuns.status === "fulfilled" && Array.isArray(nextRuns.value)) setAnalysisRuns(nextRuns.value);
  }, [api, readAccount]);
  const invalidateSession = useCallback(() => {
    credentials.current = null;
    revokeDeletionPermission();
    setOrganization(null);
  }, [revokeDeletionPermission]);
  useEffect(() => {
    if (!token) { navigate("/"); return; }
    const controller = new AbortController();
    const invalidateOnSessionChange = (event: StorageEvent) => {
      if (event.key !== null && event.key !== "supplymind_token" && event.key !== "supplymind_refresh") return;
      invalidateSession();
    };
    window.addEventListener("storage", invalidateOnSessionChange);
    window.addEventListener(AUTH_EXPIRED_EVENT, invalidateSession);
    void loadContext(controller.signal);
    return () => {
      controller.abort();
      window.removeEventListener("storage", invalidateOnSessionChange);
      window.removeEventListener(AUTH_EXPIRED_EVENT, invalidateSession);
    };
  }, [contextRevision, invalidateSession, loadContext, navigate, token]);
  useEffect(() => {
    if (!verifiedAccount) return;
    const checkCachedChange = () => {
      const cached = readCachedOrganization(credentials.current?.access);
      // Other screens can announce a change. Cache entries can revoke a permission but
      // only a server response can grant it.
      if (cached && (cached.id !== verifiedAccount.tenant_id || cached.role !== verifiedAccount.role)) {
        revokeDeletionPermission();
      }
    };
    window.addEventListener("supplymind:org-cached", checkCachedChange);
    return () => window.removeEventListener("supplymind:org-cached", checkCachedChange);
  }, [revokeDeletionPermission, verifiedAccount]);
  useEffect(() => {
    if (!token) return;
    const preserveSelection = preserveSelectionOnReload.current;
    preserveSelectionOnReload.current = false;
    void load(preserveSelection);
    // Invalidate this run even if the transport ignores `abort()`: a late response must not
    // write reports, loading flags or the URL once this load has been torn down.
    return () => { listSeq.current += 1; listAbort.current?.abort(); };
  }, [load, listRevision, token]);
  const open = useCallback(async () => {
    if (deletedIds.current.has(reportId) || deleting.current.has(reportId)) return;
    detailRequest.current?.controller.abort();
    const seq = ++detailSeq.current;
    if (!reportId) { setSelectedReport(null); setDetailError(""); setDetailLoading(false); return; }
    const controller = new AbortController();
    detailRequest.current = { id: reportId, controller };
    setDetailLoading(true); setDetailError("");
    try {
      const path = `/reports/${encodeURIComponent(reportId)}`;
      const [report, items] = await Promise.all([api<Report>(path, { signal: controller.signal }), api<ReportExport[]>(`${path}/exports`, { signal: controller.signal })]);
      if (seq !== detailSeq.current) return;
      setSelectedReport(report); setExportsByReport((current) => ({ ...current, [reportId]: items }));
    } catch (error) {
      if (seq !== detailSeq.current) return;
      setSelectedReport(null); setDetailError(error instanceof Error ? error.message : "报告详情读取失败");
    } finally {
      if (detailRequest.current?.controller === controller) detailRequest.current = null;
      if (seq === detailSeq.current) setDetailLoading(false);
    }
  }, [api, reportId]);
  useEffect(() => {
    if (!token) return;
    void open();
    return () => { detailSeq.current += 1; detailRequest.current?.controller.abort(); };
  }, [detailRetry, open, token]);
  // Belt-and-braces unmount guard: both sequences advance so nothing can write state or the
  // URL after the component is gone, whatever the transport does with the abort signal.
  useEffect(() => () => {
    listSeq.current += 1;
    detailSeq.current += 1;
    listAbort.current?.abort();
    detailRequest.current?.controller.abort();
  }, []);
  // A sidebar navigation away from reports makes both requests obsolete immediately.
  const invalidateInFlight = useCallback(() => {
    invalidateDeletionScope();
    listSeq.current += 1;
    detailSeq.current += 1;
    listAbort.current?.abort();
    detailRequest.current?.controller.abort();
  }, [invalidateDeletionScope]);
  useEffect(() => {
    // The browser restores its URL before React commits it. An outstanding refresh
    // can still supply data for the same query or report, but cannot choose the URL.
    // The load/open effects cancel only requests whose dependencies actually change.
    const preserveHistorySelection = () => { autoSelectSuppressed.current = true; };
    window.addEventListener("popstate", preserveHistorySelection);
    return () => window.removeEventListener("popstate", preserveHistorySelection);
  }, []);
  const currentQueryKey = buildReportQuery(filters, runId);
  const listPending = loading || loadedQuery !== currentQueryKey;
  const canManage = verifiedAccount !== null && ["analyst", "org_admin", "platform_admin"].includes(verifiedAccount.role);
  const deletionScope = useMemo(() => ({ verifiedAccount, filters, runId }), [verifiedAccount, filters, runId]);
  useLayoutEffect(() => {
    activeDeletionScope.current = deletionScope;
    setManagement(null);
    setDeleteTarget(null);
    return () => { activeDeletionScope.current = null; };
  }, [deletionScope]);
  // The list for the current query is finally loaded, non-empty, and nothing is selected:
  // the auto-selection has not been committed to the URL yet, so keep the detail skeleton.
  const listReady = !loading && !listError && loadedQuery === currentQueryKey && reports.length > 0;
  // Only the latest committed list for this route may choose a report.
  useEffect(() => {
    if (!token || !matchPath(paths["报告中心"], location.pathname)) return;
    // Browser history can move before React Router commits, even between entries that share the default key.
    const liveLocation = history.location;
    if (liveLocation && (liveLocation.key !== location.key || liveLocation.pathname !== location.pathname
      || liveLocation.search !== location.search || liveLocation.hash !== location.hash)) return;
    const fallback = deletionFallback.current;
    deletionFallback.current = null;
    if (reportId && deletedIds.current.has(reportId)) {
      const valid = loadedQuery === currentQueryKey
        ? reports.filter((report) => !deletedIds.current.has(report.id) && !deleting.current.has(report.id))
        : [];
      const adjacent = fallback?.id === reportId ? valid[fallback.index] : undefined;
      writeReportParam(adjacent?.id ?? valid[0]?.id ?? "", fallback?.id === reportId);
      return;
    }
    if (!loadedList) return;
    if (loadedList.queryKey !== currentQueryKey) return;
    if (loadedList.seq !== listSeq.current) return;
    if (autoSelectSuppressed.current) return;
    const firstId = loadedList.items[0]?.id ?? "";
    if (!reportId) {
      if (firstId) writeReportParam(firstId, true);
      return;
    }
    if (loadedList.items.some((report) => report.id === reportId)) return;
    // The fresh list no longer contains the current report. Only a row this route picked on
    // *this* history entry follows the list; an explicit deep link or click keeps its target,
    // and a marker inherited from another entry must never rewrite the URL.
    if (location.state?.autoSelectedReportId !== reportId) return;
    writeReportParam(firstId, true);
  }, [token, loadedList, loadedQuery, currentQueryKey, reportId, reports, writeReportParam, location, history]);
  function selectReport(id: string) {
    setSearch((previous) => {
      const next = new URLSearchParams(previous);
      if (id) next.set("report", id); else next.delete("report");
      return next;
    });
  }
  function closeReport() {
    autoSelectSuppressed.current = true;
    selectReport("");
  }
  function updateFilters(next: ReportFilters) {
    const { runId: nextRun, ...rest } = next;
    const filtersChanged = Object.entries(rest).some(([key, value]) => filters[key as keyof Omit<ReportFilters, "runId">] !== value);
    const runChanged = runId !== nextRun;
    if (!filtersChanged && !runChanged) return;
    invalidateDeletionScope();
    if (filtersChanged) setFilters({ ...rest, runId: "" });
    if (runChanged) setSearch((previous) => {
      const query = new URLSearchParams(previous);
      if (nextRun) query.set("run_id", nextRun); else query.delete("run_id");
      query.delete("report");
      return query;
    }, { replace: true, state: null });
    // Invalidate the in-flight list synchronously, before the re-render and the new load
    // effect: the response for the old query must never land in that gap and write its first
    // row back (which would also drop the new run_id).
    listSeq.current += 1;
    listAbort.current?.abort();
    if (runChanged) {
      // The run switch drops `report`, so a detail response for the old target is stale too.
      detailSeq.current += 1;
      detailRequest.current?.controller.abort();
    }
  }

  // The URL or credentials can change before React renders the new context.
  function isCurrentDeletionScope() {
    const live = history.location ?? location;
    return activeDeletionScope.current === deletionScope && canManage && credentials.current !== null
      && sameCredentials(credentials.current, readCredentials()) && Boolean(matchPath(paths["报告中心"], live.pathname))
      && (new URLSearchParams(live.search).get("run_id") ?? "") === runId;
  }

  const canManageList = canManage && !listPending && !listError && Boolean(loadedList?.items.length);
  const managementDisabled = !canManageList || deletingIds.size > 0;

  function canChangeSelection() {
    return canManageList && loadedList?.seq === listSeq.current && !deleting.current.size && isCurrentDeletionScope();
  }

  function toggleManagement() {
    if (batchInFlight.current) return;
    if (management) {
      setManagement(null);
      setBulkNotice("");
    } else if (canChangeSelection()) {
      setManagement({ selectedIds: new Set(), failures: new Map(), unattemptedIds: new Set() });
      setBulkNotice("");
    }
  }

  function selectForDeletion(id: string, checked: boolean) {
    if (!canChangeSelection()) return;
    setManagement((current) => {
      if (!current) return current;
      const selectedIds = new Set(current.selectedIds);
      if (checked) selectedIds.add(id); else selectedIds.delete(id);
      const failures = new Map(current.failures);
      if (!checked) failures.delete(id);
      return { ...current, selectedIds, failures };
    });
  }

  function selectListForDeletion(checked: boolean) {
    if (!canChangeSelection()) return;
    setManagement((current) => current && {
      ...current,
      selectedIds: new Set(checked ? reports.map((report) => report.id) : []),
      failures: checked ? current.failures : new Map(),
    });
  }

  function confirmSelection() {
    if (!management || !canChangeSelection()) return;
    const ids = reports.filter((report) => management.selectedIds.has(report.id)).map((report) => report.id);
    if (ids.length) setDeleteTarget({ kind: "bulk", ids, listSeq: listSeq.current });
  }

  function stopRemaining() {
    if (!batchInFlight.current || batchInFlight.current.stop) return;
    batchInFlight.current.stop = true;
    setBatchProgress((current) => current && { ...current, stopping: true });
  }

  const removeReports = async () => {
    const target = deleteTarget;
    if (!target || batchInFlight.current) return;
    if (!verifiedAccount || !isCurrentDeletionScope() || (target.kind === "bulk"
      && (!canChangeSelection() || target.listSeq !== listSeq.current))) {
      setDeleteTarget(null);
      return;
    }
    const ids = target.kind === "single" ? [target.report.id] : target.ids;
    if (ids.some((id) => deleting.current.has(id) || deletedIds.current.has(id))) return;
    const batch = target.kind === "bulk" ? { stop: false } : null;
    if (batch) {
      batchInFlight.current = batch;
      setBatchProgress({ completed: 0, total: ids.length, stopping: false });
      setBulkNotice("");
      setNotice("");
    }
    for (const id of ids) deleting.current.add(id);
    setDeleteTarget(null);
    setDeletingIds(new Set(deleting.current));
    if (detailRequest.current && ids.includes(detailRequest.current.id)) {
      detailSeq.current += 1;
      detailRequest.current.controller.abort();
      setDetailLoading(false);
    }

    const removed = new Set<string>();
    const failures = new Map<string, string>();
    let interruption = "";
    // Pause apiRequest's automatic 401 retry so /me can verify the rotated credentials.
    const pauseForRefresh = () => { throw recheckAfterRefresh; };
    for (const id of ids) {
      const path = `/reports/${encodeURIComponent(id)}`;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (batch?.stop || !isCurrentDeletionScope()) break;
        try {
          let verified = await readAccount();
          while (isCurrentDeletionScope() && !batch?.stop && verified.checked !== credentials.current) {
            verified = await readAccount();
          }
          if (!isCurrentDeletionScope() || batch?.stop) break;
          if (!sameAccount(verifiedAccount, verified.account)) {
            revokeDeletionPermission();
            break;
          }
        } catch {
          if (isCurrentDeletionScope() && !batch?.stop) {
            revokeDeletionPermission();
            interruption = "无法验证当前报告管理权限，请刷新后重试。";
          }
          break;
        }
        try {
          await api(path, { method: "DELETE" }, pauseForRefresh);
          removed.add(id);
        } catch (error) {
          if (error === recheckAfterRefresh && attempt === 0) continue;
          if (error === recheckAfterRefresh) {
            revokeDeletionPermission();
            interruption = "无法验证当前报告管理权限，请刷新后重试。";
            break;
          }
          failures.set(id, error instanceof Error ? error.message : "报告删除失败");
        }
        break;
      }
      if (!removed.has(id) && !failures.has(id)) break;
      if (batch) {
        const completed = removed.size + failures.size;
        setBatchProgress((current) => current && { ...current, completed });
      }
    }
    for (const id of ids) deleting.current.delete(id);
    setDeletingIds(new Set(deleting.current));
    if (batch) {
      if (document.activeElement?.matches(".report-batch-feedback button")) {
        listHeading.current?.focus({ preventScroll: true });
      }
      batchInFlight.current = null;
      setBatchProgress(null);
    }
    if (!credentials.current || !sameCredentials(credentials.current, readCredentials())) return;
    const selection = currentSelection.current;
    const liveLocation = history.location;
    const liveReportId = liveLocation ? new URLSearchParams(liveLocation.search).get("report") : selection.reportId;
    if (removed.size) {
      for (const id of removed) deletedIds.current.add(id);
      if (liveReportId && removed.has(liveReportId)) {
        const previousIndex = selection.reports.findIndex((report) => report.id === liveReportId);
        const index = previousIndex < 0 ? -1 : selection.reports
          .slice(0, previousIndex)
          .filter((report) => !deletedIds.current.has(report.id) && !deleting.current.has(report.id)).length;
        deletionFallback.current = { id: liveReportId, index };
      }
      const seq = ++listSeq.current;
      if (listAbort.current && !listAbort.current.signal.aborted) {
        listAbort.current.abort();
        preserveSelectionOnReload.current = true;
        setListRevision((revision) => revision + 1);
      }
      setReports((current) => current.filter((report) => !deletedIds.current.has(report.id)));
      setLoadedList((current) => current
        ? { ...current, seq, items: current.items.filter((report) => !deletedIds.current.has(report.id)) }
        : current);
      setSelectedReport((current) => current && removed.has(current.id) ? null : current);
      setExportsByReport((current) => {
        const next = { ...current };
        for (const id of removed) delete next[id];
        return next;
      });
    }
    if (liveReportId && ids.includes(liveReportId) && !removed.has(liveReportId)) {
      setRetryDeletedDetail({ id: liveReportId });
    }
    if (target.kind === "single") {
      setNotice(removed.size ? "报告已删除。" : failures.get(target.report.id) ?? (interruption || scopeChanged));
      return;
    }

    const unattemptedIds = new Set(ids.filter((id) => !removed.has(id) && !failures.has(id)));
    if (isCurrentDeletionScope()) {
      const selectedIds = new Set(selection.reports.filter((report) => failures.has(report.id)).map((report) => report.id));
      setManagement((current) => current && { selectedIds, failures, unattemptedIds });
    }
    const summary = [`已删除 ${removed.size} 份报告`];
    if (failures.size) summary.push(`${failures.size} 份删除失败`);
    if (unattemptedIds.size) {
      summary.push(`${unattemptedIds.size} 份未提交`);
      if (!interruption) interruption = batch?.stop ? "已停止。" : scopeChanged;
    }
    setBulkNotice(`${interruption}${summary.join("，")}。`);
  };
  const download = async (id: string, previewWindow?: Window | null) => {
    try {
      const downloadPath = `/reports/${id}/exports/pdf/download`;
      let pdf: Blob;
      try {
        pdf = await fetchBlob(downloadPath);
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 404)) throw error;
        await api(`/reports/${id}/exports/pdf`, { method: "POST" });
        setNotice("PDF 已进入导出队列，正在等待生成...");
        let ready: Blob | undefined;
        for (let attempt = 0; attempt < 20; attempt += 1) {
          await new Promise((resolve) => window.setTimeout(resolve, 1500));
          const exportStatus = await api<ReportExport>(`/reports/${id}/exports/pdf`);
          setExportsByReport((current) => ({ ...current, [id]: [exportStatus, ...(current[id] ?? []).filter((item) => item.id !== exportStatus.id)] }));
          if (exportStatus.status === "failed") throw new Error(`PDF 导出失败：${exportStatus.error_message || "未知原因"}`);
          if (exportStatus.status === "completed") {
            ready = await fetchBlob(downloadPath);
            break;
          }
        }
        if (!ready) throw new Error("PDF 导出仍在进行中，请稍后在导出记录中重试。");
        pdf = ready;
      }
      const url = URL.createObjectURL(pdf);
      if (previewWindow) { previewWindow.location.href = url; window.setTimeout(() => URL.revokeObjectURL(url), 60_000); setNotice("PDF 已在新窗口打开"); return; }
      const link = document.createElement("a"); link.href = url; link.download = `${id}.pdf`; link.click(); URL.revokeObjectURL(url); setNotice("PDF 下载已开始");
    } catch (error) { previewWindow?.close(); setNotice(error instanceof Error ? error.message : "PDF 下载失败"); }
  };
  const preview = (id: string) => { const previewWindow = window.open("", "_blank"); if (!previewWindow) { setNotice("浏览器阻止了预览窗口，请允许弹窗后重试。"); return; } previewWindow.document.title = "SupplyMind PDF 预览"; previewWindow.document.body.textContent = "正在准备 PDF，请勿关闭此窗口..."; void download(id, previewWindow); };
  const retryExport = (reportId: string, exportId: string) => { void api<ReportExport>(`/reports/${reportId}/exports/${exportId}/retry`, { method: "POST" }).then((updated) => { setExportsByReport((current) => ({ ...current, [reportId]: [updated, ...(current[reportId] ?? []).filter((item) => item.id !== updated.id)] })); setNotice("PDF 导出已重新排队"); }).catch((error) => setNotice(error instanceof Error ? error.message : "PDF 重试失败")); };
  const regenerateExport = (reportId: string) => { void api<ReportExport>(`/reports/${reportId}/exports/pdf?force=true`, { method: "POST" }).then((updated) => { setExportsByReport((current) => ({ ...current, [reportId]: [updated, ...(current[reportId] ?? []).filter((item) => item.id !== updated.id)] })); setNotice("正在按最新渲染规则重新生成 PDF..."); }).catch((error) => setNotice(error instanceof Error ? error.message : "PDF 重新生成失败")); };
  // Skeleton while a report is targeted but its detail has not arrived yet, and while the
  // list is still resolving the first auto-selection, so the empty state never flashes.
  const awaitingDetail = Boolean(reportId) && selectedReport?.id !== reportId && !detailError;
  const awaitingAutoSelection = listReady && !reportId && !autoSelectSuppressed.current;
  const pendingDetail = detailLoading || awaitingDetail
    || (listPending && !autoSelectSuppressed.current && !reportId && !listError)
    || awaitingAutoSelection;
  return <AppShell nav="报告中心" items={NAV_ITEMS.filter((item) => canAccessNav(item, organization?.role, null))} organizationName={organization?.name} busy={loading} onNavigate={(item) => {
    if (paths[item] === paths["报告中心"]) autoSelectSuppressed.current = false;
    else invalidateInFlight();
    navigate(paths[item]);
  }} onRefresh={() => { setContextRevision((revision) => revision + 1); void load(); void open(); }}
      onLogout={() => { invalidateSession(); clearStoredSession(); navigate("/"); }}>
    {notice && <p className="form-notice" role="status">{notice}</p>}
    <ReportsPage reports={reports} selectedReport={selectedReport?.id === reportId ? selectedReport : null}
      exports={exportsByReport[selectedReport?.id ?? ""] ?? []} sources={sources} knowledgeBases={knowledgeBases} analysisRuns={analysisRuns}
      filters={{ ...filters, runId }} setFilters={updateFilters} loading={listPending} error={listError} onReload={() => void load()}
      detailLoading={pendingDetail} detailError={detailError} onReloadDetail={() => void open()} onOpen={selectReport} onClose={closeReport}
      onDownload={(id) => void download(id)} onPreview={preview} onRetryExport={retryExport} onRegenerateExport={regenerateExport}
      onDelete={canManage && !management && !batchProgress ? (report) => {
        if (isCurrentDeletionScope()) setDeleteTarget({ kind: "single", report });
      } : undefined}
      deletingIds={deletingIds} listHeadingRef={listHeading}
      bulkNotice={bulkNotice} batchProgress={batchProgress} onStopRemaining={stopRemaining} confirmingDeletion={Boolean(deleteTarget)}
      onToggleManagement={canManage ? toggleManagement : undefined}
      managementToggleDisabled={Boolean(batchProgress) || (!management && managementDisabled)}
      management={canManage && management ? {
        ...management,
        disabled: managementDisabled,
        deleting: Boolean(batchProgress),
        onSelect: selectForDeletion,
        onSelectAll: selectListForDeletion,
        onClear: () => selectListForDeletion(false),
        onDelete: confirmSelection,
      } : undefined} />
    <ConfirmDialog open={Boolean(deleteTarget)} onOpenChange={(open) => { if (!open) setDeleteTarget(null); }}
      fallbackFocusRef={listHeading}
      title={deleteTarget?.kind === "bulk" ? `删除 ${deleteTarget.ids.length} 份报告？` : "删除这份报告？"}
      description={deleteTarget?.kind === "bulk"
        ? "选中的报告及其 PDF 导出文件将被永久删除，原始分析运行记录会保留。报告将逐份删除，执行中可停止剩余报告。"
        : deleteTarget ? `“${deleteTarget.report.title}”及其 PDF 导出文件将被永久删除，原始分析运行记录会保留。` : ""}
      confirmLabel={deleteTarget?.kind === "bulk" ? `删除 ${deleteTarget.ids.length} 份报告` : "删除报告"} onConfirm={() => void removeReports()} />
  </AppShell>;
}
