import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Lock } from "lucide-react";
import { NAV_ITEMS, NAV_PATHS } from "../../app/navigation";
import { canAccessNav } from "../../app/route-registry";
import type { OrganizationSummary } from "../../app/domain-types";
import { AppShell } from "../../components/AppShell";
import { Button } from "../../design-system/primitives";
import { API_BASE, apiRequest, clearStoredSession } from "../../services/api";
import { readCachedOrganization, writeCachedOrganization } from "../../services/session-cache";
import { ModelConfigPanel } from "./ModelConfigPanel";
import "./run-workspace.css";

export function ModelConfigRoute() {
  const navigate = useNavigate();
  const [token, setToken] = useState(() => localStorage.getItem("supplymind_token") || "");
  const [organization, setOrganization] = useState<OrganizationSummary | undefined>(
    () => readCachedOrganization(token) ?? undefined,
  );
  const [denied, setDenied] = useState(false);
  const [loading, setLoading] = useState(false);
  const [alert, setAlert] = useState("");
  const [refreshVersion, setRefreshVersion] = useState(0);

  const api = useCallback(
    <T,>(path: string, init?: RequestInit) =>
      apiRequest<T>(
        API_BASE,
        token,
        path,
        init,
        localStorage.getItem("supplymind_refresh") || undefined,
        (access, refresh) => {
          setToken(access);
          localStorage.setItem("supplymind_token", access);
          localStorage.setItem("supplymind_refresh", refresh);
        },
      ),
    [token],
  );

  const load = useCallback(async () => {
    setLoading(true);
    setAlert("");
    try {
      const nextOrg = await api<OrganizationSummary>("/organization");
      setOrganization(nextOrg);
      writeCachedOrganization(nextOrg, token);
      setDenied(!canAccessNav("模型配置", nextOrg.role, null));
    } catch (error) {
      setAlert(error instanceof Error ? error.message : "读取组织与模型配置失败，请稍后重试。");
    } finally {
      setLoading(false);
    }
  }, [api, token]);

  useEffect(() => {
    if (!token) {
      navigate("/login", { replace: true });
      return;
    }
    void load();
  }, [load, navigate, token]);

  const logout = () => {
    clearStoredSession();
    navigate("/login", { replace: true });
  };

  const navItems = NAV_ITEMS.filter((item) => canAccessNav(item, organization?.role, null));
  const dailyUsed = organization?.quota_usage?.analysis_runs_today ?? organization?.quota_usage?.daily_analysis_runs ?? 0;
  const dailyLimit = organization?.quota?.daily_analysis_runs ?? organization?.quota?.max_daily_analysis_runs;
  const maxConcurrent = organization?.quota?.max_concurrent_runs;

  return (
    <AppShell
      nav="模型配置"
      items={navItems}
      organizationName={organization?.name}
      busy={loading}
      onNavigate={(item) => navigate(NAV_PATHS[item])}
      onRefresh={() => {
        setRefreshVersion((value) => value + 1);
        void load();
      }}
      onLogout={logout}
    >
      <section className="data-view">
        <header className="view-intro">
          <div>
            <p className="section-kicker">AI 模型治理</p>
            <h1>模型配置</h1>
            <p>可视化选择与切换对话、推理、向量与重排大模型，支持在线连通测试与加密存库。</p>
          </div>
          <Button
            tone="secondary"
            type="button"
            onClick={() => navigate("/agent-platform?tab=redaction")}
          >
            <Lock size={14} aria-hidden="true" />
            数据脱敏与隔离策略
          </Button>
        </header>
        {alert && <p className="form-notice" role="alert">{alert}</p>}
        {denied ? (
          <section className="access-denied" role="alert">
            <h1>无权限访问模型配置</h1>
            <p>仅组织管理员或平台管理员可切换和修改租户大模型配置。</p>
          </section>
        ) : (
          <>
            {organization && (dailyLimit != null || maxConcurrent != null) && (
              <section className="model-quota-strip" aria-label="组织调用配额">
                <div>
                  <strong>组织模型配额与并发</strong>
                  <small>当前组织：{organization.name}</small>
                </div>
                <div className="model-quota-metrics">
                  {dailyLimit != null && (
                    <div className="model-quota-pill">
                      <span>今日分析运行</span>
                      <strong>{dailyUsed} / {dailyLimit}</strong>
                    </div>
                  )}
                  {maxConcurrent != null && (
                    <div className="model-quota-pill">
                      <span>并发上限</span>
                      <strong>{maxConcurrent} 路</strong>
                    </div>
                  )}
                  <div className="model-quota-pill">
                    <span>数据源 / 知识库</span>
                    <strong>{organization.data_source_count} / {organization.knowledge_base_count}</strong>
                  </div>
                </div>
              </section>
            )}
            <ModelConfigPanel
              api={api}
              canManage={["org_admin", "platform_admin"].includes(organization?.role || "")}
              refreshVersion={refreshVersion}
            />
          </>
        )}
      </section>
    </AppShell>
  );
}
