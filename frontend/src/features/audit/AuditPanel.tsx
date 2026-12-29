import { useState, type CSSProperties } from "react";
import { Badge, Button, Card, Dialog, EmptyState, Input, Select } from "../../design-system/primitives";

export type AuditEvent = {
  id: string;
  actor_id?: string;
  actor_role?: string;
  actor_name?: string;
  actor_email?: string;
  action: string;
  resource_type: string;
  resource_id?: string;
  occurred_at: string;
  details: Record<string, unknown>;
  summary?: string;
  trace_id?: string;
  input_summary?: string;
  result_summary?: string;
  failure_reason?: string;
};

type Props = {
  events: AuditEvent[];
  filter: string;
  setFilter: (value: string) => void;
  selected: AuditEvent | null;
  setSelected: (event: AuditEvent | null) => void;
  category?: string;
  setCategory?: (value: string) => void;
  page?: number;
  pageSize?: number;
  total?: number;
  onPageChange?: (page: number) => void;
  onPageSizeChange?: (pageSize: number) => void;
};

const actionLabels: Record<string, string> = {
  "auth.login": "用户登录", "auth.logout": "用户登出", "auth.oidc_login": "统一身份登录",
  "auth.oidc_pending_approval": "登录待审批", "auth.refresh": "会话续期", "auth.organization_switched": "切换组织",
  "analysis.cancelled": "取消分析", "analysis.retried": "重试分析", "analysis.watchdog_failed": "分析超时看护",
  "analysis.memory_failed": "记忆写入失败", "analysis.deleted": "删除分析记录",
  "dashboard.config_updated": "更新大屏配置",
  "data_source.demo_failed": "演示数据源初始化失败", "data_source.demo_imported": "导入演示数据", "data_source.demo_ready": "演示数据源就绪",
  "datasource.allowlist_updated": "更新表清单", "datasource.column_classifications_updated": "更新字段敏感分级", "datasource.created": "创建数据源", "datasource.deleted": "删除数据源",
  "dlp.sql_redacted": "DLP 脱敏 SQL 结果", "dlp.document_masked": "DLP 脱敏文档", "dlp.document_blocked": "DLP 阻断文档入库",
  "dlp.local_route_enforced": "DLP 强制本地向量模型", "dlp.prompt_injection_detected": "DLP 中和提示词注入",
  "ai.model_config.created": "新增模型配置", "ai.model_config.updated": "更新模型配置", "ai.model_config.activated": "切换启用大模型",
  "ai.model_config.reverted_to_env": "恢复系统默认模型", "ai.model_config.deleted": "删除模型配置", "ai.model_config.tested": "测试模型连通性",
  "ai.redaction_policy.updated": "更新脱敏策略",
  "datasource.enabled": "启用或停用数据源", "datasource.query_executed": "执行只读查询",
  "datasource.schema_sync_cancelled": "取消 Schema 同步", "datasource.schema_synced": "同步 Schema",
  "datasource.test_failed": "数据源测试失败", "datasource.tested": "测试数据源", "datasource.tls_updated": "更新 TLS 配置",
  "document.deleted": "删除文档", "document.ingestion_cancelled": "取消文档入库", "document.ingestion_queued": "文档入库排队",
  "document.ingestion_retried": "重试文档入库", "document.metadata_updated": "更新文档元数据", "document.restored": "恢复文档", "document.uploaded": "上传文档",
  "knowledge.searched": "检索知识库",
  "knowledge_base.created": "创建知识库", "knowledge_base.deleted": "删除知识库", "knowledge_base.restored": "恢复知识库", "knowledge_base.updated": "更新知识库",
  "member.disabled": "停用成员", "member.invitation_accepted": "接受邀请", "member.invitation_created": "创建邀请",
  "member.invitation_resent": "重发邀请", "member.invitation_revoked": "撤销邀请", "member.role_updated": "更新成员角色",
  "member.invitation_deleted": "删除成员邀请",
  "evolution.dataset_published": "发布组织评估数据集", "evolution.generation_requested": "提交候选生成", "evolution.generation_finished": "候选生成完成",
  "evolution.evaluation_requested": "提交成对评估", "evolution.evaluation_finished": "成对评估完成",
  "evolution.approve": "批准候选版本", "evolution.reject": "拒绝候选版本", "evolution.rollback": "回滚候选版本",
  "evolution.candidate_deleted": "删除候选提示词",
  "agent_approval.requested": "请求人工审批", "agent_approval.approved": "批准外部操作", "agent_approval.rejected": "拒绝外部操作", "agent_approval.expired": "审批已过期",
  "organization.owner_updated": "更新企业负责人", "organization.quota_updated": "更新组织配额", "organization.settings_updated": "更新组织设置",
  "platform.organization_created": "创建企业", "platform.organization_status_updated": "更新企业状态", "platform.organization_updated": "更新企业信息",
  "report.created": "生成报告", "report.download_failed": "报告下载失败", "report.downloaded": "下载报告",
  "report.export_queued": "报告导出排队", "report.export_retried": "重试报告导出", "report.deleted": "删除报告",
  "simulation.created": "创建情景推演", "simulation.explanation_requested": "请求知识库解读",
  "simulation.explanation_generated": "生成知识库解读", "simulation.explanation_failed": "知识库解读失败",
  "simulation.deleted": "删除推演记录",
  "ingestion_task.deleted": "清理失败摄取任务",
  "datasource.schema_sync_queued": "提交 Schema 同步",
  "task.watchdog_failed": "任务看护失败",
};

const domainLabels: Record<string, string> = {
  auth: "身份认证", analysis: "分析", report: "报告", simulation: "情景推演", knowledge: "知识库",
  knowledge_base: "知识库", document: "文档", member: "成员", datasource: "数据源", data_source: "演示数据源",
  organization: "组织", platform: "平台", task: "后台任务", dashboard: "大屏配置",
  evolution: "自进化与审批", agent_approval: "自进化与审批", dlp: "DLP 数据安全", ai: "AI 模型与安全",
};

const resourceLabels: Record<string, string> = {
  user: "用户", organization: "企业", membership: "成员", invitation: "邀请", analysis_run: "分析运行", report: "报告",
  simulation_run: "情景推演", knowledge_base: "知识库", document: "文档", data_source: "数据源", ingestion_task: "入库任务",
  refresh_token: "会话令牌", dashboard: "运营大屏", mcp_server: "MCP Server", evolution_candidate: "候选版本",
  evolution_generation: "候选生成", agent_approval: "人工审批",
};

const roleLabels: Record<string, string> = {
  org_admin: "组织管理员", platform_admin: "平台管理员", analyst: "分析师", viewer: "只读成员", system: "系统",
};

const verbLabels: Record<string, string> = {
  created: "创建", updated: "更新", deleted: "删除", failed: "失败", completed: "完成", cancelled: "取消",
  retried: "重试", requested: "请求", enabled: "启用", disabled: "停用", restored: "恢复", queued: "排队",
  downloaded: "下载", tested: "测试", searched: "检索", accepted: "接受",
};

export const auditActionLabel = (action: string) => {
  if (actionLabels[action]) return actionLabels[action];
  const [domain, ...rest] = action.split(".");
  const verb = verbLabels[rest[0]] ?? rest.join(".");
  return domainLabels[domain] ? `${domainLabels[domain]} · ${verb}` : action;
};

export const auditResourceLabel = (value: string) => resourceLabels[value] || value;

export const auditRoleLabel = (value?: string) => (value ? roleLabels[value] || value : "系统");

export function auditStatus(event: AuditEvent): { label: string; tone: "neutral" | "success" | "warning" | "danger" } {
  if (event.failure_reason) return { label: "失败", tone: "danger" };
  if (event.action.includes("failed") || /\.(deleted|revoked|disabled|rejected)$/.test(event.action)) return { label: "需关注", tone: "warning" };
  return { label: "成功", tone: "success" };
}

const categories: { value: string; label: string; match: (action: string) => boolean }[] = [
  { value: "all", label: "全部动作", match: () => true },
  { value: "auth", label: "身份认证", match: (action) => action.startsWith("auth.") },
  { value: "analysis", label: "分析运行", match: (action) => action.startsWith("analysis.") },
  { value: "evolution", label: "自进化与审批", match: (action) => action.startsWith("evolution.") || action.startsWith("agent_approval.") },
  { value: "report", label: "报告与导出", match: (action) => action.startsWith("report.") },
  { value: "simulation", label: "情景推演", match: (action) => action.startsWith("simulation.") },
  { value: "knowledge", label: "知识库与文档", match: (action) => action.startsWith("knowledge") || action.startsWith("document.") },
  { value: "member", label: "成员与邀请", match: (action) => action.startsWith("member.") },
  { value: "datasource", label: "数据源", match: (action) => action.startsWith("datasource.") || action.startsWith("data_source.") },
  { value: "organization", label: "组织与平台", match: (action) => action.startsWith("organization.") || action.startsWith("platform.") },
];

const sensitiveKey = /token|secret|password|passwd|authorization|credential|api[_-]?key/i;

export function redactDetails(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactDetails);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .map(([key, entry]) => [key, sensitiveKey.test(key) ? "●●●" : redactDetails(entry)]));
  }
  return value;
}

const thStyle: CSSProperties = {
  position: "sticky", top: 0, zIndex: 1, padding: "8px 10px", borderBottom: "1px solid var(--color-border)",
  background: "var(--color-surface-subtle)", color: "var(--color-text-muted)", fontSize: 11, fontWeight: 700, textAlign: "left", whiteSpace: "nowrap",
};
const tdStyle: CSSProperties = {
  padding: "10px", borderBottom: "1px solid var(--color-border)", fontSize: 12, verticalAlign: "top", textAlign: "left",
};

function Operator({ event }: { event: AuditEvent }) {
  return <span style={{ display: "grid", gap: 3, minWidth: 0 }}>
    <strong style={{ fontSize: 12, overflowWrap: "anywhere" }}>{event.actor_name || event.actor_email || (event.actor_id ? `用户 ${event.actor_id.slice(0, 8)}` : "系统")}</strong>
    {event.actor_email && event.actor_name && <small style={{ color: "var(--color-text-muted)", fontSize: 10 }}>{event.actor_email}</small>}
    <span><Badge tone={event.actor_role === "platform_admin" ? "warning" : "neutral"}>{auditRoleLabel(event.actor_role)}</Badge></span>
  </span>;
}

function AuditDialog({ event, onClose }: { event: AuditEvent | null; onClose: () => void }) {
  const status = event ? auditStatus(event) : null;
  return <Dialog open={Boolean(event)} onOpenChange={(open) => { if (!open) onClose(); }}
    title={event ? auditActionLabel(event.action) : "审计事件"} description={event ? new Date(event.occurred_at).toLocaleString("zh-CN") : undefined} size="lg">
    {event && <div style={{ display: "grid", gap: 16 }}>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 10 }}>
        <Card><small style={{ color: "var(--color-text-muted)", fontSize: 10 }}>状态</small><p style={{ margin: "6px 0 0" }}><Badge tone={status?.tone}>{status?.label}</Badge></p></Card>
        <Card><small style={{ color: "var(--color-text-muted)", fontSize: 10 }}>业务摘要</small><p style={{ margin: "6px 0 0", fontSize: 13 }}>{event.summary || auditActionLabel(event.action)}</p></Card>
        <Card><small style={{ color: "var(--color-text-muted)", fontSize: 10 }}>操作者</small><p style={{ margin: "6px 0 0" }}><Operator event={event} /></p></Card>
        <Card><small style={{ color: "var(--color-text-muted)", fontSize: 10 }}>资源</small><p style={{ margin: "6px 0 0", fontSize: 13, overflowWrap: "anywhere" }}>{auditResourceLabel(event.resource_type)}{event.resource_id ? ` · ${event.resource_id}` : ""}</p></Card>
        <Card><small style={{ color: "var(--color-text-muted)", fontSize: 10 }}>Trace ID</small><p style={{ margin: "6px 0 0", fontFamily: "Consolas, monospace", fontSize: 12, overflowWrap: "anywhere" }}>{event.trace_id || "未记录"}</p></Card>
      </div>
      {(event.input_summary || event.result_summary || event.failure_reason) && <div style={{ display: "grid", gap: 10 }}>
        {event.input_summary && <Card><small style={{ color: "var(--color-text-muted)", fontSize: 10 }}>输入摘要</small><p style={{ margin: "6px 0 0", fontSize: 13, lineHeight: 1.6 }}>{event.input_summary}</p></Card>}
        {event.result_summary && <Card><small style={{ color: "var(--color-text-muted)", fontSize: 10 }}>结果摘要</small><p style={{ margin: "6px 0 0", fontSize: 13, lineHeight: 1.6 }}>{event.result_summary}</p></Card>}
        {event.failure_reason && <Card><small style={{ color: "var(--color-danger)", fontSize: 10 }}>失败原因</small><p style={{ margin: "6px 0 0", fontSize: 13, lineHeight: 1.6, color: "var(--color-danger)" }}>{event.failure_reason}</p></Card>}
      </div>}
      <section>
        <h3 style={{ margin: "0 0 6px", fontSize: 13 }}>事件详情（已脱敏）</h3>
        <pre style={{ maxHeight: "40dvh", margin: 0, padding: 12, overflow: "auto", border: "1px solid var(--color-border)", borderRadius: "var(--radius-control)", background: "var(--color-surface-subtle)", font: "12px/1.6 Consolas, monospace", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{JSON.stringify(redactDetails(event.details || {}), null, 2)}</pre>
      </section>
    </div>}
  </Dialog>;
}

export function AuditPanel({
  events, filter, setFilter, selected, setSelected,
  category: categoryProp, setCategory: setCategoryProp,
  page = 1, pageSize, total, onPageChange, onPageSizeChange,
}: Props) {
  const [localCategory, setLocalCategory] = useState("all");
  const category = categoryProp ?? localCategory;
  const setCategory = setCategoryProp ?? setLocalCategory;
  const resolvedPageSize = pageSize && pageSize > 0 ? pageSize : 10;
  const resolvedTotal = total ?? events.length;
  const totalPages = Math.max(1, Math.ceil(resolvedTotal / resolvedPageSize));
  const changePageSize = (value: string) => {
    if (onPageSizeChange) onPageSizeChange(Number(value));
  };

  return <section className="audit-section">
    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "flex-end", justifyContent: "space-between", gap: 10 }}>
      <div><h3 style={{ margin: "0 0 4px", fontSize: 16 }}>最近审计动作</h3><p style={{ margin: 0, color: "var(--color-text-muted)", fontSize: 12 }}>关键操作会记录操作者、业务摘要与 Trace ID。</p></div>
      <div style={{ display: "grid", gridTemplateColumns: "minmax(180px, 1fr) 150px", gap: 8, width: "min(420px, 100%)" }}>
        <Input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="搜索动作、资源或操作者" aria-label="筛选审计动作" />
        <Select value={category} onChange={(event) => setCategory(event.target.value)} aria-label="按动作类别筛选">
          {categories.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
        </Select>
      </div>
    </div>
    {events.length ? <div style={{ overflowX: "auto", marginTop: 12, borderTop: "1px solid var(--color-border)" }}>
      <table style={{ width: "100%", borderCollapse: "collapse" }} aria-label="审计事件">
        <thead><tr>
          <th scope="col" style={thStyle}>时间</th>
          <th scope="col" style={thStyle}>动作</th>
          <th scope="col" style={thStyle}>摘要与资源</th>
          <th scope="col" style={thStyle}>操作者</th>
          <th scope="col" style={thStyle}>Trace ID</th>
        </tr></thead>
        <tbody>{events.map((event) => {
          const status = auditStatus(event);
          return <tr key={event.id}>
            <td style={{ ...tdStyle, color: "var(--color-text-muted)", whiteSpace: "nowrap" }}><time dateTime={event.occurred_at}>{new Date(event.occurred_at).toLocaleString("zh-CN")}</time></td>
            <td style={tdStyle}><Button tone="secondary" className="audit-open-button" style={{ minHeight: 28, padding: "0 9px", fontSize: 11 }} onClick={() => setSelected(event)}>{auditActionLabel(event.action)}</Button><div style={{ marginTop: 5 }}><Badge tone={status.tone}>{status.label}</Badge></div></td>
            <td style={tdStyle}>
              <strong style={{ display: "block", fontSize: 12 }}>{event.summary || auditActionLabel(event.action)}</strong>
              <small style={{ display: "block", marginTop: 3, color: "var(--color-text-muted)", fontSize: 10 }}>{auditResourceLabel(event.resource_type)}{event.resource_id ? ` · ${event.resource_id.slice(0, 16)}` : ""}</small>
            </td>
            <td style={tdStyle}><Operator event={event} /></td>
            <td style={{ ...tdStyle, fontFamily: "Consolas, monospace", fontSize: 10, overflowWrap: "anywhere" }}>{event.trace_id ? event.trace_id.slice(0, 12) : "—"}</td>
          </tr>;
        })}</tbody>
      </table>
    </div> : <EmptyState title={filter || category !== "all" ? "没有匹配记录" : "暂无审计事件"} description={filter || category !== "all" ? "尝试更换动作类别或关键词。" : "组织操作产生的审计记录会显示在这里。"} />}
    <nav role="navigation" aria-label="审计日志分页"
      style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 10, marginTop: 12, padding: "10px 2px", borderTop: "1px solid var(--color-border)" }}>
      <span style={{ color: "var(--color-text-muted)", fontSize: 12 }}>共 {resolvedTotal} 条 · 第 {page} / {totalPages} 页</span>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        <Select value={String(resolvedPageSize)} onChange={(event) => changePageSize(event.target.value)} aria-label="每页审计条数" style={{ minWidth: 110 }}>
          <option value="10">10 条/页</option>
          <option value="20">20 条/页</option>
          <option value="50">50 条/页</option>
        </Select>
        <Button tone="secondary" disabled={page <= 1} onClick={() => onPageChange?.(1)}>首页</Button>
        <Button tone="secondary" disabled={page <= 1} onClick={() => onPageChange?.(page - 1)}>上一页</Button>
        <Button tone="secondary" disabled={page >= totalPages} onClick={() => onPageChange?.(page + 1)}>下一页</Button>
        <Button tone="secondary" disabled={page >= totalPages} onClick={() => onPageChange?.(totalPages)}>末页</Button>
      </div>
    </nav>
    <AuditDialog event={selected} onClose={() => setSelected(null)} />
  </section>;
}
