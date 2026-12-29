export const NAV_PATHS = {
  "运营总览": "/overview",
  "项目管理": "/project",
  "企业管理": "/platform/organizations",
  "大屏配置": "/dashboard/configuration",
  "分析会话": "/analysis",
  "情景推演": "/simulations",
  "Agent 平台": "/agent-platform",
  "数据源": "/data-sources",
  "模型配置": "/models",
  "知识库": "/knowledge",
  "报告中心": "/reports",
  "组织与审计": "/audit",
  "系统状态": "/system-status",
} as const;

export type NavItem = keyof typeof NAV_PATHS;
export const NAV_ITEMS = Object.keys(NAV_PATHS) as NavItem[];

export const NAV_GROUPS: readonly { label: string; items: readonly NavItem[] }[] = [
  { label: "运营", items: ["运营总览", "情景推演", "报告中心"] },
  { label: "分析", items: ["分析会话", "知识库", "Agent 平台"] },
  { label: "配置", items: ["数据源", "模型配置", "大屏配置", "项目管理"] },
  { label: "治理", items: ["组织与审计", "企业管理", "系统状态"] },
];
