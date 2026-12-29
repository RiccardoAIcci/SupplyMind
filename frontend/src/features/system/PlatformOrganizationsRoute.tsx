import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { NAV_ITEMS, NAV_PATHS as paths } from "../../app/navigation";
import { canAccessNav } from "../../app/route-registry";
import type { OrganizationSummary } from "../../app/domain-types";
import { AppShell } from "../../components/AppShell";
import { ErrorState } from "../../design-system/primitives";
import { ApiError, API_BASE, apiRequest, clearStoredSession } from "../../services/api";
import { readCachedOrganization, writeCachedOrganization } from "../../services/session-cache";
import { PlatformOrganizationsPage } from "./PlatformOrganizationsPage";
import type { PlatformOrganization } from "./OrganizationAdminPanel";


export function PlatformOrganizationsRoute() {
  const navigate = useNavigate();
  const [token, setToken] = useState(() => localStorage.getItem("supplymind_token") || "");
  const [organization, setOrganization] = useState<OrganizationSummary | null>(() => readCachedOrganization(token));
  const [organizations, setOrganizations] = useState<PlatformOrganization[]>([]);
  const [notice, setNotice] = useState("");
  const [denied, setDenied] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [retryTick, setRetryTick] = useState(0);
  const api = useCallback(<T,>(path: string, init?: RequestInit) => apiRequest<T>(API_BASE, token, path, init, localStorage.getItem("supplymind_refresh") || undefined, (access, refresh) => { setToken(access); localStorage.setItem("supplymind_token", access); localStorage.setItem("supplymind_refresh", refresh); }), [token]);
  const load = useCallback(async () => {
    setLoadError("");
    setDenied(false);
    try {
      const nextOrganization = await api<OrganizationSummary>("/organization");
      setOrganization(nextOrganization);
      writeCachedOrganization(nextOrganization, token);
      if (nextOrganization.role !== "platform_admin") {
        setDenied(true);
        setOrganizations([]);
        return;
      }
      setOrganizations(await api<PlatformOrganization[]>("/platform/organizations?page=1&page_size=100"));
    } catch (error) {
      if (error instanceof ApiError && error.status === 403) {
        setOrganization(null);
        setDenied(true);
        setOrganizations([]);
      } else {
        setLoadError(error instanceof Error ? error.message : "企业目录读取失败");
      }
    }
  }, [api]);
  useEffect(() => { if (!token) { navigate("/"); return; } void load(); }, [load, navigate, retryTick, token]);
  const update = async (item: PlatformOrganization, path: string, body: unknown) => {
    try {
      const saved = await api<PlatformOrganization>(path, { method: path.endsWith("/status") ? "POST" : "PATCH", body: JSON.stringify(body) });
      setOrganizations((current) => current.map((entry) => entry.id === saved.id ? saved : entry));
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "企业更新失败");
    }
  };
  const allowed = organization?.role === "platform_admin";
  return <AppShell nav="企业管理" items={NAV_ITEMS.filter((item) => canAccessNav(item, organization?.role, null))} organizationName={organization?.name} onNavigate={(item) => navigate(paths[item])} onRefresh={() => void load()} onLogout={() => { clearStoredSession(); navigate("/"); }}>
    {notice && <p className="form-notice" role="status">{notice}</p>}
    {loadError
      ? <ErrorState title="无法读取企业目录" description={loadError} retry={() => setRetryTick((tick) => tick + 1)} />
      : denied
        ? <section className="access-denied"><h1>无权限访问企业管理</h1><p>仅平台管理员可管理企业组织。</p></section>
        : allowed
          ? <PlatformOrganizationsPage organizations={organizations} onToggle={(item) => update(item, `/platform/organizations/${item.id}/status`, { is_active: !item.is_active })} onRename={(item, name) => update(item, `/platform/organizations/${item.id}`, { name })} />
          : <p className="detail-hint" role="status">正在请求企业权限…</p>}
  </AppShell>;
}
