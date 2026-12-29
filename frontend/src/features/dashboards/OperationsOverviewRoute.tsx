import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { Dashboard, DashboardFilters } from "../../app/types";
import type { OrganizationSummary } from "../../app/domain-types";
import { NAV_ITEMS, NAV_PATHS as paths } from "../../app/navigation";
import { canAccessNav } from "../../app/route-registry";
import { AppShell } from "../../components/AppShell";
import { API_BASE, apiRequest, clearStoredSession } from "../../services/api";
import { readCachedOrganization, writeCachedOrganization } from "../../services/session-cache";
import { loadCharts } from "../../services/charts";
import { AuthScreen } from "../auth/AuthScreen";
import { OperationsOverviewPage } from "./OperationsOverviewPage";

type Dimensions = {
  selected_source_id?: string;
  sources?: { id: string; name: string; engine?: string; database_name?: string }[];
  factories: string[];
  product_lines: string[];
  suppliers: string[];
};
type DashboardConfig = { dashboard_id: string; refresh_interval_seconds: number; visible_widgets: string[] };
type ChartOption = Parameters<import("../../services/charts-runtime").ChartInstance["setOption"]>[0];

export function OperationsOverviewRoute() {
  const navigate = useNavigate();
  const { search } = useLocation();
  const [token, setToken] = useState(() => localStorage.getItem("supplymind_token") || "");
  const [dashboard, setDashboard] = useState<Dashboard | null>(null);
  const [organization, setOrganization] = useState<OrganizationSummary | null>(() => readCachedOrganization(token));
  const [dimensions, setDimensions] = useState<Dimensions>({ factories: [], product_lines: [], suppliers: [] });
  const [config, setConfig] = useState<DashboardConfig>({ dashboard_id: "", refresh_interval_seconds: 300, visible_widgets: [] });
  const [filters, setFilters] = useState<DashboardFilters>({ factory: "", productLine: "", period: "30d" });
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState("");
  const [dashboardError, setDashboardError] = useState("");
  const inviteToken = new URLSearchParams(search).get("invite") || "";
  const trendRef = useRef<HTMLDivElement>(null);
  const factoryRef = useRef<HTMLDivElement>(null);
  const supplierRef = useRef<HTMLDivElement>(null);
  const requestNumber = useRef(0);
  const api = useCallback(<T,>(path: string, init?: RequestInit) => apiRequest<T>(API_BASE, token, path, init, localStorage.getItem("supplymind_refresh") || undefined, (access, refresh) => { setToken(access); localStorage.setItem("supplymind_token", access); localStorage.setItem("supplymind_refresh", refresh); }), [token]);
  const load = useCallback(async (nextFilters = filters) => {
    const request = ++requestNumber.current;
    setRefreshing(true); setDashboardError("");
    try {
      const query = new URLSearchParams({ ...(nextFilters.dataSourceId ? { data_source_id: nextFilters.dataSourceId } : {}), ...(nextFilters.factory ? { factory: nextFilters.factory } : {}), ...(nextFilters.productLine ? { product_line: nextFilters.productLine } : {}), period: nextFilters.period });
      const dimPath = nextFilters.dataSourceId ? `/dashboards/supply-chain/dimensions?data_source_id=${encodeURIComponent(nextFilters.dataSourceId)}` : "/dashboards/supply-chain/dimensions";
      const [nextDashboard, nextDimensions, nextConfig, nextOrganization] = await Promise.all([
        api<Dashboard>(`/dashboards/supply-chain?${query}`), api<Dimensions>(dimPath), api<DashboardConfig>("/dashboards/supply-chain/config"), api<OrganizationSummary>("/organization"),
      ]);
      if (request === requestNumber.current) {
        setDashboard(nextDashboard); setDimensions(nextDimensions); setConfig(nextConfig); setOrganization(nextOrganization); writeCachedOrganization(nextOrganization, token);
      }
    } catch (error) {
      if (request === requestNumber.current) {
        setDashboard(null);
        setDashboardError(error instanceof Error ? error.message : "运营数据读取失败");
      }
    } finally {
      if (request === requestNumber.current) setRefreshing(false);
    }
  }, [api, filters]);
  useEffect(() => { if (token) void load(); }, [load, token]);
  useEffect(() => {
    if (!token) return;
    const seconds = config.refresh_interval_seconds;
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    let timer: number | undefined;
    const refresh = () => { if (document.visibilityState === "visible") void load(); };
    const start = () => {
      window.clearInterval(timer);
      timer = window.setInterval(refresh, seconds * 1000);
    };
    start();
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") { refresh(); start(); }
      else window.clearInterval(timer);
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [config.refresh_interval_seconds, load, token]);
  useEffect(() => {
    if (!dashboard) return;
    const trendElement = trendRef.current;
    const factoryElement = factoryRef.current;
    const supplierElement = supplierRef.current;
    let disposed = false;
    const charts: { dispose: () => void; resize: () => void }[] = [];
    const render = async () => {
      const echarts = await loadCharts();
      if (disposed) return;
      const animate = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const make = (element: HTMLDivElement, option: ChartOption) => {
        const chart = echarts.init(element);
        chart.setOption({ ...option, animation: animate, animationDuration: 320 });
        charts.push(chart);
      };
      if (trendElement) make(trendElement, echarts.trendOption(dashboard.trend));
      if (factoryElement) {
        const factories = (dashboard.rankings?.factories || []).flatMap(item =>
          item.rate == null ? [] : [{ label: item.factory || "未命名工厂", rate: item.rate }]);
        make(factoryElement, echarts.rankingOption(factories, "生产达成率", "#245c48"));
      }
      if (supplierElement) {
        const suppliers = (dashboard.rankings?.suppliers || []).flatMap(item =>
          item.rate == null ? [] : [{ ...item, label: item.supplier_name || "未命名供应商", rate: item.rate }]);
        make(supplierElement, echarts.rankingOption(suppliers, "交付准时率", "#506c7e"));
      }
    };
    const observer = new ResizeObserver(() => charts.forEach((chart) => chart.resize()));
    for (const element of [trendElement, factoryElement, supplierElement]) {
      if (element) observer.observe(element);
    }
    void render();
    return () => { disposed = true; observer.disconnect(); charts.forEach((chart) => chart.dispose()); };
  }, [config.visible_widgets, dashboard]);
  const saveConfig = (seconds: number) => { setRefreshing(true); void api<DashboardConfig>("/dashboards/supply-chain/config", { method: "PATCH", body: JSON.stringify({ refresh_interval_seconds: seconds, visible_widgets: config.visible_widgets }) }).then(setConfig).catch((error) => setNotice(error instanceof Error ? error.message : "刷新策略保存失败")).finally(() => setRefreshing(false)); };
  const openAnalysis = (question: string) => navigate(`/analysis?question=${encodeURIComponent(question)}`);
  if (!token) {
    return (
      <AuthScreen key={inviteToken} inviteToken={inviteToken} onAuthenticated={({ access_token, refresh_token }) => {
        if (refresh_token) localStorage.setItem("supplymind_refresh", refresh_token);
        else localStorage.removeItem("supplymind_refresh");
        localStorage.setItem("supplymind_token", access_token);
        setToken(access_token);
      }} />
    );
  }
  return <AppShell nav="运营总览" items={NAV_ITEMS.filter((item) => canAccessNav(item, organization?.role, null))} organizationName={organization?.name} busy={refreshing} onNavigate={(item) => navigate(paths[item])} onRefresh={() => void load()} onLogout={() => { clearStoredSession(); navigate("/"); }}>
    {notice && <p className="form-notice" role="status">{notice}</p>}
    <OperationsOverviewPage dashboard={dashboard} dimensions={dimensions} filters={filters} refreshing={refreshing} error={dashboardError} config={config} canConfigure={["org_admin", "platform_admin"].includes(organization?.role || "")} onChangeFilters={setFilters} onRefresh={() => void load()} onSaveConfig={saveConfig} onOpenAnalysis={openAnalysis} chartRef={trendRef} factoryChartRef={factoryRef} supplierChartRef={supplierRef} />
  </AppShell>;
}
