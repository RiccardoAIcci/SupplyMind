import { useEffect, useState, type ReactNode } from "react";
import {
  Activity, AudioLines, BookOpen, Building2, Cpu, Database, PanelLeftClose, PanelLeftOpen, FileText, FolderKanban,
  GitBranch, LayoutDashboard, LogOut, RefreshCw, SlidersHorizontal, Users, Workflow,
} from "lucide-react";
import { NAV_GROUPS, type NavItem } from "../app/navigation";
import { API_BASE, apiRequest } from "../services/api";
import { readCachedOrganization } from "../services/session-cache";

type Props = {
  nav: NavItem;
  items: readonly NavItem[];
  organizationName?: string;
  systemStatus?: "ready" | "degraded";
  busy?: boolean;
  topbarActions?: ReactNode;
  children: ReactNode;
  onNavigate: (item: NavItem) => void;
  onRefresh: () => void;
  onLogout: () => void;
};

const icons = {
  运营总览: LayoutDashboard, 情景推演: GitBranch, 报告中心: FileText, 分析会话: AudioLines,
  知识库: BookOpen, "Agent 平台": Workflow, 数据源: Database, 模型配置: Cpu, 大屏配置: SlidersHorizontal,
  项目管理: FolderKanban, 组织与审计: Users, 企业管理: Building2, 系统状态: Activity,
};

const ROLE_LABELS: Record<string, string> = {
  platform_admin: "平台管理员",
  org_admin: "组织管理员",
  analyst: "分析师",
  viewer: "只读访客",
};

function useReadiness(provided: Props["systemStatus"], revision: number) {
  const [readiness, setReadiness] = useState<"ready" | "degraded" | "unavailable">();
  useEffect(() => {
    if (provided) return;
    const controller = new AbortController();
    async function check() {
      try {
        await apiRequest(API_BASE, "", "/health/ready", { signal: controller.signal });
        if (!controller.signal.aborted) setReadiness("ready");
      } catch (error) {
        if (!controller.signal.aborted) {
          setReadiness(error instanceof Error && "status" in error && error.status === 503 ? "degraded" : "unavailable");
        }
      }
    }
    void check();
    const timer = window.setInterval(() => void check(), 60_000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [provided, revision]);
  return provided ?? readiness;
}

export function AppShell({ nav, items, organizationName, systemStatus, busy, topbarActions, children, onNavigate, onRefresh, onLogout }: Props) {
  const [collapsed, setCollapsed] = useState(() => {
    const saved = localStorage.getItem("supplymind_sidebar_collapsed");
    return saved === null ? window.innerWidth <= 1120 : saved === "true";
  });
  const toggleSidebar = () => {
    localStorage.setItem("supplymind_sidebar_collapsed", String(!collapsed));
    setCollapsed(!collapsed);
  };
  const [revision, setRevision] = useState(0);
  const [account, setAccount] = useState(() => readCachedOrganization());
  useEffect(() => {
    setAccount(readCachedOrganization());
    const sync = () => setAccount(readCachedOrganization());
    window.addEventListener("supplymind:org-cached", sync);
    return () => window.removeEventListener("supplymind:org-cached", sync);
  }, [nav, organizationName]);
  const readiness = useReadiness(systemStatus, revision);
  const accountPrimary = account?.user_display_name || account?.user_email || account?.name || "已登录账户";
  const accountSecondary = account?.user_email && account?.user_display_name
    ? `${account.user_email} · ${ROLE_LABELS[account.role] || account.role}`
    : ROLE_LABELS[account?.role || ""] || account?.role || "工作区成员";
  const accountInitial = (accountPrimary.trim()[0] || "U").toUpperCase();
  const renderItem = (item: NavItem, className: string) => {
    const Icon = icons[item];
    return <button key={item} title={collapsed ? item : undefined} className={`${className}${nav === item ? " active" : ""}`} aria-current={nav === item ? "page" : undefined} onClick={() => onNavigate(item)}>
      <Icon size={17} aria-hidden="true" /><span>{item}</span>
    </button>;
  };
  const healthLabel = readiness === "ready" ? "服务就绪" : readiness === "degraded" ? "依赖异常" : readiness === "unavailable" ? "无法读取状态" : "正在检查服务";

  return <div className="app-shell workbench" data-sidebar-collapsed={collapsed}>
    <a className="workbench-skip-link" href="#workspace-main">跳到主要内容</a>
    <aside className="sidebar">
      <div className="sidebar-top">
        <button className="brand-button" onClick={() => onNavigate("运营总览")} aria-label="返回运营总览">
          <span className="workbench-brand-mark"><Workflow size={20} aria-hidden="true" /></span>
          <span>SupplyMind</span>
        </button>
      </div>
      <nav id="workspace-navigation" className="desktop-nav" aria-label="主导航">
        {NAV_GROUPS.map((group) => {
          const visible = group.items.filter((item) => items.includes(item));
          return visible.length > 0 && <section className="workbench-nav-group" data-group={group.label} key={group.label} aria-label={group.label}>
            <span className="workbench-nav-label">{group.label}</span>
            {visible.map((item) => renderItem(item, "nav-item"))}
          </section>;
        })}
      </nav>
      {account && (
        <div className="sidebar-account" title={`${accountPrimary} (${accountSecondary})`}>
          <span className="sidebar-account-avatar" aria-hidden="true">{accountInitial}</span>
          <div className="sidebar-account-meta">
            <strong>{accountPrimary}</strong>
            <small>{accountSecondary}</small>
          </div>
        </div>
      )}
      <div className="sidebar-footer">
        <button className="workbench-health" onClick={() => onNavigate("系统状态")} title={healthLabel} aria-label={"查看系统状态，" + healthLabel}>
          <span className={`workbench-health-dot ${readiness ?? ""}`} aria-hidden="true" /><span>{healthLabel}</span>
        </button>
        <button className="workbench-logout" onClick={onLogout} title="退出工作区" aria-label="退出工作区"><LogOut size={17} /></button>
      </div>
    </aside>
    <main id="workspace-main" className="workspace" tabIndex={-1}>
      <header className="topbar">
        <div className="workbench-context">
          <button className="sidebar-toggle" type="button" onClick={toggleSidebar} aria-controls="workspace-navigation"
            aria-expanded={!collapsed} aria-label={collapsed ? "展开侧栏" : "收起侧栏"} title={collapsed ? "展开侧栏" : "收起侧栏"}>
            {collapsed ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
          </button>
          <span className="workbench-organization"><Building2 size={15} aria-hidden="true" />{organizationName || "工作区"}</span>
        </div>
        <div className="topbar-actions">
          {topbarActions}
          <button className="icon-button" onClick={() => { onRefresh(); setRevision((value) => value + 1); }} disabled={busy} aria-label="刷新数据" title="刷新数据">
            <RefreshCw className={busy ? "refresh-icon is-busy" : "refresh-icon"} size={16} aria-hidden="true" />
          </button>
        </div>
      </header>
      {children}
    </main>
  </div>;
}
