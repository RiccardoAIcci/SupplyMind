import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { NAV_ITEMS, NAV_PATHS as paths, type NavItem } from "../../app/navigation";
import { canAccessNav } from "../../app/route-registry";
import type { Member, OrganizationSummary, PermissionMatrix } from "../../app/domain-types";
import { AppShell } from "../../components/AppShell";
import { ErrorState } from "../../design-system/primitives";
import { ApiError, API_BASE, apiRequest, clearStoredSession } from "../../services/api";
import { readCachedOrganization, writeCachedOrganization } from "../../services/session-cache";
import { ProjectManagementPage } from "./ProjectManagementPage";

type Quotas = { max_concurrent_analyses: number; daily_analysis_runs: number; max_document_size_mb: number; retention_days: number };
const emptyQuotas: Quotas = { max_concurrent_analyses: 4, daily_analysis_runs: 100, max_document_size_mb: 10, retention_days: 90 };

export function ProjectManagementRoute() {
  const navigate = useNavigate();
  const [token, setToken] = useState(() => localStorage.getItem("supplymind_token") || "");
  const [organization, setOrganization] = useState<OrganizationSummary | null>(() => readCachedOrganization(token));
  const [members, setMembers] = useState<Member[]>([]);
  const [permissions, setPermissions] = useState<PermissionMatrix | null>(null);
  const [quotas, setQuotas] = useState<Quotas>(emptyQuotas);
  const [denied, setDenied] = useState(false);
  const [notice, setNotice] = useState("");
  const [loadError, setLoadError] = useState("");
  const [retryTick, setRetryTick] = useState(0);
  const api = useCallback(<T,>(path: string, init?: RequestInit) => apiRequest<T>(API_BASE, token, path, init, localStorage.getItem("supplymind_refresh") || undefined, (access, refresh) => { setToken(access); localStorage.setItem("supplymind_token", access); localStorage.setItem("supplymind_refresh", refresh); }), [token]);
  const load = useCallback(async () => {
    setLoadError("");
    try {
      // Permissions are advisory for the guard; a failure must not hide the denial state.
      const [nextOrganization, nextPermissions] = await Promise.all([
        api<OrganizationSummary>("/organization"),
        api<PermissionMatrix>("/organization/permissions").catch(() => null),
      ]);
      setOrganization(nextOrganization); setPermissions(nextPermissions);
      writeCachedOrganization(nextOrganization, token);
      setQuotas((current) => ({ ...current, ...nextOrganization.quota }));
      // Guard member data: only roles that can manage this organization may read the directory.
      const allowed = canAccessNav("项目管理", nextOrganization.role, nextPermissions);
      setDenied(!allowed);
      if (!allowed) { setMembers([]); return; }
      setMembers(await api<Member[]>("/members"));
    } catch (error) {
      if (error instanceof ApiError && error.status === 403) {
        setOrganization(null);
        setDenied(true);
        setMembers([]);
      } else {
        setLoadError(error instanceof Error ? error.message : "项目管理数据读取失败");
      }
    }
  }, [api]);
  useEffect(() => { if (!token) { navigate("/"); return; } void load(); }, [load, navigate, retryTick, token]);
  const updateOwner = async (userId: string) => { if (!userId) { setNotice("请选择负责人"); return false; } try { const saved = await api<OrganizationSummary>("/organization/settings", { method: "PATCH", body: JSON.stringify({ owner_user_id: userId }) }); setOrganization(saved); setNotice("组织负责人已更新"); return true; } catch (error) { setNotice(error instanceof Error ? error.message : "负责人保存失败"); return false; } };
  const updateQuotas = async (event: FormEvent) => { event.preventDefault(); try { const saved = await api<Record<string, number>>("/organization/quotas", { method: "PATCH", body: JSON.stringify(quotas) }); setQuotas((current) => ({ ...current, ...saved })); setNotice("组织配额已保存"); return true; } catch (error) { setNotice(error instanceof Error ? error.message : "配额保存失败"); return false; } };
  return <AppShell nav="项目管理" items={NAV_ITEMS.filter((item) => canAccessNav(item, organization?.role, permissions))} organizationName={organization?.name} onNavigate={(item) => navigate(paths[item])} onRefresh={() => void load()} onLogout={() => { clearStoredSession(); navigate("/"); }}>
    {notice && <p className="form-notice" role="status">{notice}</p>}
    {loadError
      ? <ErrorState title="无法读取项目管理数据" description={loadError} retry={() => setRetryTick((tick) => tick + 1)} />
      : denied ? <section className="access-denied"><h1>无权限访问项目管理</h1><p>仅组织管理员可查看和修改组织配额、负责人与权限配置。</p></section>
        : organization ? <ProjectManagementPage organization={organization} members={members} permissions={permissions} quotas={quotas} setQuotas={setQuotas} onNavigate={(item) => navigate(paths[item as NavItem] || "/overview")} onUpdateOwner={updateOwner} onUpdateQuotas={updateQuotas} />
          : <p className="detail-hint" role="status">正在读取组织资源…</p>}
  </AppShell>;
}
