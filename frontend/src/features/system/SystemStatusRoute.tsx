import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { NAV_ITEMS, NAV_PATHS as paths } from "../../app/navigation";
import { canAccessNav } from "../../app/route-registry";
import type { OrganizationSummary } from "../../app/domain-types";
import { AppShell } from "../../components/AppShell";
import { API_BASE, apiRequest, clearStoredSession } from "../../services/api";
import { readCachedOrganization, readCachedSystemStatus, writeCachedOrganization, writeCachedSystemStatus } from "../../services/session-cache";
import { SystemStatusPage } from "./SystemStatusPage";
import type { LoadBenchmark, PerformanceSnapshot, SystemStatusData } from "./SystemStatusPanel";

type FailedTask = { id: string; document_id: string; status: string; dead_letter?: boolean; attempts?: number; error_message?: string; created_at: string };

export function SystemStatusRoute() {
  const navigate = useNavigate();
  const [token, setToken] = useState(() => localStorage.getItem("supplymind_token") || "");
  const [organization, setOrganization] = useState<OrganizationSummary | null>(() => readCachedOrganization(token));
  const [details, setDetails] = useState<SystemStatusData | null>(null);
  const [cachedStatus, setCachedStatus] = useState<"ready" | "degraded" | undefined>(() => readCachedSystemStatus(token));
  const [failedTasks, setFailedTasks] = useState<FailedTask[]>([]);
  const retrying = useRef(new Set<string>());
  const deleting = useRef(new Set<string>());
  const [retryingIds, setRetryingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [deletingIds, setDeletingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [performance, setPerformance] = useState<PerformanceSnapshot>();
  const [performanceError, setPerformanceError] = useState("");
  const [benchmark, setBenchmark] = useState<LoadBenchmark>();
  const [benchmarkError, setBenchmarkError] = useState("");
  const [benchmarkBusy, setBenchmarkBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [noticeRole, setNoticeRole] = useState<"status" | "alert">("status");
  const api = useCallback(<T,>(path: string, init?: RequestInit) => apiRequest<T>(API_BASE, token, path, init, localStorage.getItem("supplymind_refresh") || undefined, (access, refresh) => { setToken(access); localStorage.setItem("supplymind_token", access); localStorage.setItem("supplymind_refresh", refresh); }), [token]);
  const getFailedTasks = useCallback(
    () => api<FailedTask[]>("/ingestion-tasks?status=failed&page=1&page_size=20"), [api],
  );
  const load = useCallback(async () => {
    setNotice("");
    const orgPromise = api<OrganizationSummary>("/organization");
    const statusPromise = api<SystemStatusData>("/system/status");
    const performancePromise = api<PerformanceSnapshot>("/observability/performance");
    const adminPromise = orgPromise.then(async (nextOrganization) => {
      setOrganization(nextOrganization);
      writeCachedOrganization(nextOrganization, token);
      const isAdmin = ["org_admin", "platform_admin"].includes(nextOrganization.role);
      if (!isAdmin) {
        setFailedTasks([]);
        setBenchmark(undefined);
        setBenchmarkError("");
        return;
      }
      const [tasksResult, benchmarkResult] = await Promise.allSettled([
        getFailedTasks(),
        api<LoadBenchmark>("/system/load-benchmark"),
      ]);
      if (tasksResult.status === "fulfilled") setFailedTasks(tasksResult.value);
      else {
        setNoticeRole("alert");
        setNotice(tasksResult.reason instanceof Error ? tasksResult.reason.message : "系统状态读取失败");
      }
      if (benchmarkResult.status === "fulfilled") { setBenchmark(benchmarkResult.value); setBenchmarkError(""); }
      else setBenchmarkError("压测接口暂不可用，后端启用 /system/load-benchmark 后会自动显示。");
    });

    const [statusResult, orgResult, performanceResult] = await Promise.allSettled([
      statusPromise,
      adminPromise,
      performancePromise,
    ]);
    if (statusResult.status === "fulfilled") {
      setDetails(statusResult.value);
      if (statusResult.value.status === "ready" || statusResult.value.status === "degraded") {
        setCachedStatus(statusResult.value.status);
        writeCachedSystemStatus(statusResult.value.status, token);
      }
    } else {
      setNoticeRole("alert");
      setNotice(statusResult.reason instanceof Error ? statusResult.reason.message : "系统状态读取失败");
    }
    if (orgResult.status === "rejected") {
      setNoticeRole("alert");
      setNotice(orgResult.reason instanceof Error ? orgResult.reason.message : "系统状态读取失败");
    }
    if (performanceResult.status === "fulfilled") { setPerformance(performanceResult.value); setPerformanceError(""); }
    else setPerformanceError("链路性能观测暂不可用，后端启用 /observability/performance 后会自动显示。");
  }, [api, getFailedTasks, token]);
  useEffect(() => { if (!token) { navigate("/"); return; } void load(); }, [load, navigate, token]);
  const retry = async (id: string) => {
    const target = failedTasks.find((task) => task.id === id);
    if (!target || retrying.current.has(id) || deleting.current.has(id)) return;
    retrying.current.add(id);
    setRetryingIds(new Set(retrying.current));
    const isDeadLetter = Boolean(target.dead_letter);
    const endpoint = isDeadLetter ? `/ingestion-tasks/${id}/dead-letter/retry` : `/ingestion-tasks/${id}/retry`;
    try {
      await api(endpoint, { method: "POST" });
      setFailedTasks((current) => current.filter((task) => task.id !== id));
      setNoticeRole("status");
      setNotice(isDeadLetter ? "死信任务已重新入队" : "失败任务已重新入队");
    } catch (error) {
      const message = error instanceof Error ? error.message : "任务重新入队失败";
      setNoticeRole("alert");
      setNotice(message);
      try {
        const refreshed = await getFailedTasks();
        setFailedTasks((current) => {
          if (current === failedTasks) return refreshed;
          // Another row changed while this request was pending. Reconcile only this row.
          const latest = refreshed.find((task) => task.id === id);
          return latest ? current.map((task) => task.id === id ? latest : task) : current.filter((task) => task.id !== id);
        });
      } catch {
        setNotice(`${message}。失败任务列表刷新失败，请刷新页面后重试。`);
      }
    } finally {
      retrying.current.delete(id);
      setRetryingIds(new Set(retrying.current));
    }
  };
  const removeTask = async (id: string) => {
    if (retrying.current.has(id) || deleting.current.has(id) || !failedTasks.some((task) => task.id === id)) return;
    deleting.current.add(id);
    setDeletingIds(new Set(deleting.current));
    try {
      await api(`/ingestion-tasks/${encodeURIComponent(id)}`, { method: "DELETE" });
      setFailedTasks((current) => current.filter((task) => task.id !== id));
      setNoticeRole("status");
      setNotice("失败摄取任务记录已移除。");
    } catch (error) {
      setNoticeRole("alert");
      setNotice(error instanceof Error ? error.message : "失败摄取任务记录移除失败");
    } finally {
      deleting.current.delete(id);
      setDeletingIds(new Set(deleting.current));
    }
  };
  const runBenchmark = (concurrency: number, iterations: number) => {
    setBenchmarkBusy(true);
    setBenchmarkError("");
    void api<LoadBenchmark>("/system/load-benchmark/run", { method: "POST", body: JSON.stringify({ concurrency, iterations }) })
      .then((next) => {
        setBenchmark((current) => ({ ...next, locust_command: next.locust_command || current?.locust_command, script_path: next.script_path || current?.script_path }));
        setNoticeRole("status");
        setNotice("有界压测已完成，结果已刷新。");
      })
      .catch((error) => setBenchmarkError(error instanceof Error ? error.message : "有界压测执行失败"))
      .finally(() => setBenchmarkBusy(false));
  };
  return <AppShell nav="系统状态" items={NAV_ITEMS.filter((item) => canAccessNav(item, organization?.role, null))} organizationName={organization?.name} systemStatus={details?.status === "ready" || details?.status === "degraded" ? details.status : cachedStatus} onNavigate={(item) => navigate(paths[item])} onRefresh={() => void load()} onLogout={() => { clearStoredSession(); navigate("/"); }}>
    {notice && <p className="form-notice" role={noticeRole}>{notice}</p>}
    <SystemStatusPage details={details} showDeadLetters={["org_admin", "platform_admin"].includes(organization?.role || "")} failedTasks={failedTasks} retryingIds={retryingIds} onRetry={retry}
      deletingIds={deletingIds} onDeleteTask={(id) => void removeTask(id)}
      performance={performance} performanceError={performanceError} benchmark={benchmark} benchmarkError={benchmarkError}
      benchmarkBusy={benchmarkBusy} onRunBenchmark={runBenchmark} />
  </AppShell>;
}
