import type { NavItem } from "./navigation";
import type { PermissionMatrix } from "./domain-types";

export const NAV_CAPABILITIES: Partial<Record<NavItem, string>> = {
  "项目管理": "manage_members",
  "模型配置": "manage_members",
  "大屏配置": "manage_members",
  "组织与审计": "view_audit",
  "分析会话": "run_analysis",
  "Agent 平台": "run_analysis",
};

export function canAccessNav(item: NavItem, role: string | undefined, permissions: PermissionMatrix | null): boolean {
  if (item === "企业管理") return role === "platform_admin";
  const administrator = role === "org_admin" || role === "platform_admin";
  const analysisRole = administrator || role === "analyst";
  if (item === "数据源" || item === "知识库") return analysisRole;

  const capability = NAV_CAPABILITIES[item];
  if (!capability) return true;
  if (!role) return false;
  if (permissions) return permissions.roles[role]?.[capability] === true;
  return capability === "run_analysis" ? analysisRole : administrator;
}
