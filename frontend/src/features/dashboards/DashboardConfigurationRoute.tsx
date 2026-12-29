import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { NAV_ITEMS, NAV_PATHS as paths } from "../../app/navigation";
import type { OrganizationSummary } from "../../app/domain-types";
import { canAccessNav } from "../../app/route-registry";
import { AppShell } from "../../components/AppShell";
import { ErrorState } from "../../design-system/primitives";
import { ApiError, API_BASE, apiRequest, clearStoredSession } from "../../services/api";
import { readCachedOrganization, writeCachedOrganization } from "../../services/session-cache";
import { DashboardConfigurationPage } from "./DashboardConfigurationPage";

type Config = { dashboard_id: string; refresh_interval_seconds: number; visible_widgets: string[] };

export function DashboardConfigurationRoute() {
  const navigate = useNavigate();
  const [token, setToken] = useState(() => localStorage.getItem("supplymind_token") || "");
  const [organization, setOrganization] = useState<OrganizationSummary | null>(() => readCachedOrganization(token));
  const [config, setConfig] = useState<Config>({ dashboard_id: "", refresh_interval_seconds: 300, visible_widgets: [] });
  const [notice, setNotice] = useState("");
  const [denied, setDenied] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [retryTick, setRetryTick] = useState(0);
  const api = useCallback(<T,>(path: string, init?: RequestInit) => apiRequest<T>(API_BASE, token, path, init, localStorage.getItem("supplymind_refresh") || undefined, (access, refresh) => { setToken(access); localStorage.setItem("supplymind_token", access); localStorage.setItem("supplymind_refresh", refresh); }), [token]);
  const load = useCallback(async () => {
    setLoadError("");
    setDenied(false);
    try {
      // The role check precedes the privileged config read so viewers stay unprivileged.
      const nextOrganization = await api<OrganizationSummary>("/organization");
      setOrganization(nextOrganization);
      writeCachedOrganization(nextOrganization, token);
      if (!canAccessNav("大屏配置", nextOrganization.role, null)) {
        setDenied(true);
        return;
      }
      setConfig(await api<Config>("/dashboards/supply-chain/config"));
    } catch (error) {
      if (error instanceof ApiError && error.status === 403) {
        setOrganization(null);
        setDenied(true);
      } else {
        setLoadError(error instanceof Error ? error.message : "大屏配置读取失败");
      }
    }
  }, [api]);
  useEffect(() => { if (!token) { navigate("/"); return; } void load(); }, [load, navigate, retryTick, token]);
  const save = async (seconds: number, widgets: string[]) => {
    setNotice("");
    try {
      const saved = await api<Config>("/dashboards/supply-chain/config", { method: "PATCH", body: JSON.stringify({ refresh_interval_seconds: seconds, visible_widgets: widgets }) });
      setConfig(saved);
      setNotice("大屏配置已保存");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "大屏配置保存失败");
    }
  };
  const allowed = canAccessNav("大屏配置", organization?.role, null);
  return <AppShell nav="大屏配置" items={NAV_ITEMS.filter((item) => canAccessNav(item, organization?.role, null))} organizationName={organization?.name} onNavigate={(item) => navigate(paths[item])} onRefresh={() => void load()} onLogout={() => { clearStoredSession(); navigate("/"); }}>
    {notice && <p className="form-notice" role="status">{notice}</p>}
    {loadError
      ? <ErrorState title="无法读取大屏配置" description={loadError} retry={() => setRetryTick((tick) => tick + 1)} />
      : denied
        ? <section className="access-denied"><h1>无权限访问大屏配置</h1><p>仅组织管理员可修改指标显隐和刷新策略。</p></section>
        : organization && allowed
          ? <DashboardConfigurationPage config={config} onSave={save} />
          : <p className="detail-hint" role="status">正在请求配置权限…</p>}
  </AppShell>;
}
