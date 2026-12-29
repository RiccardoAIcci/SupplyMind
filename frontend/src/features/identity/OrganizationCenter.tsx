import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { AuditPanel, type AuditEvent } from "../audit/AuditPanel";
import {
  Badge, Button, Card, ConfirmDialog, Dialog, EmptyState, Input, Select, Skeleton,
} from "../../design-system/primitives";

type Member = { user_id: string; display_name: string; email: string; role: string; is_active: boolean };
type Invitation = { id: string; email: string; role: string; status: string; expires_at: string; created_at: string; token?: string };
type Organization = { quota: Record<string, number>; quota_usage: Record<string, number>; member_count: number; active_member_count: number };

type Props = {
  members: Member[];
  invitations: Invitation[];
  auditEvents: AuditEvent[];
  organization: Organization | null;
  auditFilter: string;
  auditRunId: string;
  auditCategory: string;
  auditPage: number;
  auditPageSize: number;
  auditTotal: number;
  auditLoading?: boolean;
  setAuditFilter: (value: string) => void;
  setAuditRunId: (value: string) => void;
  setAuditCategory: (value: string) => void;
  onAuditPageChange: (page: number) => void;
  onAuditPageSizeChange: (pageSize: number) => void;
  onInvite: (event: FormEvent<HTMLFormElement>) => Promise<void>;
  onRoleChange: (member: Member, role: string) => Promise<void>;
  onToggle: (member: Member) => Promise<void>;
  onResend: (invitation: Invitation) => Promise<void>;
  onRevoke: (invitation: Invitation) => Promise<void>;
  onDeleteInvitation?: (invitation: Invitation) => Promise<void>;
  busyInvitationIds?: ReadonlySet<string>;
  selectedAudit: AuditEvent | null;
  setSelectedAudit: (event: AuditEvent | null) => void;
  invitationLink: string | null;
  onDismissInvitationLink: () => void;
};

const roleLabels: Record<string, string> = { org_admin: "组织管理员", analyst: "分析师", viewer: "只读成员", platform_admin: "平台管理员" };
// Roles an organization admin can assign from the member directory. Anything else
// (e.g. platform_admin) is managed by the platform and must render read-only.
const assignableRoles = new Set(["viewer", "analyst", "org_admin"]);

function Usage({ label, value, limit, unit = "" }: { label: string; value: number; limit?: number; unit?: string }) {
  const ratio = limit ? Math.min(100, Math.round((value / limit) * 100)) : 0;
  return <Card className="quota-card"><div className="quota-card-top"><span>{label}</span><strong>{value.toLocaleString("zh-CN")}{unit} <small>/ {limit?.toLocaleString("zh-CN") ?? "—"}{unit}</small></strong></div><div className="quota-track"><span style={{ width: `${ratio}%` }} /></div><small className={ratio >= 85 ? "quota-warning" : ""}>{ratio >= 85 ? "接近组织上限" : `${ratio}% 已使用`}</small></Card>;
}

export function OrganizationCenter(props: Props) {
  const [tab, setTab] = useState<"members" | "invitations" | "quota" | "audit">("members");
  const [memberFilter, setMemberFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [pendingToggle, setPendingToggle] = useState<Member | null>(null);
  const [pendingRole, setPendingRole] = useState<{ member: Member; role: string } | null>(null);
  const [pendingRevoke, setPendingRevoke] = useState<Invitation | null>(null);
  const [pendingDeleteInvitation, setPendingDeleteInvitation] = useState<Invitation | null>(null);
  const organizationHeading = useRef<HTMLHeadingElement>(null);
  const [linkCopied, setLinkCopied] = useState(false);
  useEffect(() => setLinkCopied(false), [props.invitationLink]);
  const filteredMembers = useMemo(() => props.members.filter((member) => {
    const matchesText = !memberFilter || `${member.display_name} ${member.email}`.toLowerCase().includes(memberFilter.toLowerCase());
    const matchesStatus = statusFilter === "all" || (statusFilter === "active" ? member.is_active : !member.is_active);
    return matchesText && matchesStatus;
  }), [props.members, memberFilter, statusFilter]);
  const pending = props.invitations.filter((item) => item.status === "pending");
  const quota = props.organization?.quota || {};
  const usage = props.organization?.quota_usage || {};

  const copyInvitationLink = async () => {
    if (!props.invitationLink) return;
    await navigator.clipboard.writeText(props.invitationLink);
    setLinkCopied(true);
  };

  return <section className="org-center">
    <div className="org-overview"><div><h2 ref={organizationHeading} tabIndex={-1}>团队与访问控制</h2><p>管理成员、邀请、用量和组织级审计。</p></div><div className="org-stats"><span><strong>{props.organization?.active_member_count ?? 0}</strong><small>活跃成员</small></span><span><strong>{pending.length}</strong><small>待处理邀请</small></span></div></div>
    <div className="org-tabs" role="tablist" aria-label="组织管理分区">{([["members", "成员与邀请"], ["invitations", "邀请管理"], ["quota", "配额与用量"], ["audit", "审计日志"]] as const).map(([id, label]) => <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? "org-tab active" : "org-tab"} onClick={() => setTab(id)}>{label}{id === "invitations" && pending.length > 0 ? <b>{pending.length}</b> : null}</button>)}</div>

    {tab === "members" && <div className="org-section">
      <form className="invite-composer" onSubmit={props.onInvite}>
        <div><strong>邀请新的团队成员</strong><small>邀请链接将在 7 天后失效。</small></div>
        <Input required type="email" name="email" placeholder="name@company.com" aria-label="成员邮箱" />
        <Select name="role" defaultValue="viewer" aria-label="成员角色"><option value="viewer">只读成员</option><option value="analyst">分析师</option><option value="org_admin">组织管理员</option></Select>
        <Button type="submit">发送邀请 <span aria-hidden="true">→</span></Button>
      </form>
      <div className="list-toolbar">
        <div><strong>成员目录</strong><span>{filteredMembers.length} 人</span></div>
        <div className="toolbar-controls">
          <Input value={memberFilter} onChange={(event) => setMemberFilter(event.target.value)} placeholder="搜索姓名或邮箱" aria-label="搜索成员" />
          <Select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)} aria-label="筛选成员状态"><option value="all">全部状态</option><option value="active">已启用</option><option value="inactive">已停用</option></Select>
        </div>
      </div>
      {filteredMembers.length ? <div className="member-table">
        <div className="member-table-head"><span>成员</span><span>角色</span><span>状态</span><span>操作</span></div>
        {filteredMembers.map((member) => <article className={`member-table-row ${member.is_active ? "" : "is-inactive"}`} key={member.user_id}>
          <div className="member-identity"><span className="member-avatar">{(member.display_name || member.email).slice(0, 1).toUpperCase()}</span><span><strong>{member.display_name}</strong><small>{member.email}</small></span></div>
          {assignableRoles.has(member.role)
            ? <Select value={member.role} onChange={(event) => { const role = event.target.value; if (role !== member.role) setPendingRole({ member, role }); }} aria-label={`${member.email}角色`}><option value="viewer">只读成员</option><option value="analyst">分析师</option><option value="org_admin">组织管理员</option></Select>
            : <Select value={member.role} disabled aria-label={`${member.email}角色`} title={`${roleLabels[member.role] || member.role}由平台统一管理，不可在组织内变更`}><option value={member.role}>{roleLabels[member.role] || member.role}</option></Select>}
          <span><Badge tone={member.is_active ? "success" : "neutral"}>{member.is_active ? "已启用" : "已停用"}</Badge></span>
          <Button tone={member.is_active ? "secondary" : "primary"} onClick={() => setPendingToggle(member)}>{member.is_active ? "停用成员" : "重新启用"}</Button>
        </article>)}
      </div> : <EmptyState title="暂无匹配成员" description="调整搜索条件，或从上方邀请新的团队成员。" />}
    </div>}

    {tab === "invitations" && <div className="org-section">
      <div className="section-heading-row"><div><h3>邀请管理</h3><p>查看邀请状态并处理即将过期的邀请。</p></div><Badge tone="warning">{pending.length} 待处理</Badge></div>
      {props.invitations.length ? <div className="invitation-list">{props.invitations.map((item) => <Card className="invitation-row" key={item.id}>
        <div className="invitation-icon" aria-hidden="true">@</div>
        <div><strong>{item.email}</strong><p>{roleLabels[item.role] || item.role} · {item.status === "pending" ? `截止 ${new Date(item.expires_at).toLocaleDateString("zh-CN")}` : item.status === "revoked" ? "已撤销" : item.status}</p></div>
        <Badge tone={item.status === "pending" ? "warning" : "neutral"}>{item.status === "pending" ? "待处理" : item.status === "revoked" ? "已撤销" : item.status}</Badge>
        {item.status !== "accepted" && <div className="invitation-actions">
          {item.status === "pending" && <>
            <Button tone="secondary" disabled={props.busyInvitationIds?.has(item.id)} onClick={() => void props.onResend(item)}>重新发送</Button>
            <Button tone="danger" disabled={props.busyInvitationIds?.has(item.id)} onClick={() => setPendingRevoke(item)}>撤销邀请</Button>
          </>}
          {props.onDeleteInvitation && <Button tone="secondary" className="invitation-delete-button" disabled={props.busyInvitationIds?.has(item.id)} onClick={() => setPendingDeleteInvitation(item)}>删除记录</Button>}
        </div>}
      </Card>)}</div> : <EmptyState title="暂无邀请" description="成员邀请发送后会显示在这里。" />}
    </div>}

    {tab === "quota" && <div className="org-section">
      <div className="section-heading-row"><div><h3>组织配额与用量</h3><p>用量统计按当前组织计算，接近上限时会提前提示。</p></div><Badge tone="neutral">实时统计</Badge></div>
      <div className="quota-grid">
        <Usage label="并发分析" value={usage.concurrent_analyses || 0} limit={quota.max_concurrent_analyses} />
        <Usage label="今日分析" value={usage.daily_analysis_runs || 0} limit={quota.daily_analysis_runs} />
        <Usage label="文档存储" value={Math.round((usage.document_storage_bytes || 0) / 1024)} limit={Math.round((quota.max_document_storage_mb || 10) * 1024)} unit=" KB" />
        <Usage label="报告文件" value={usage.report_storage_files || 0} limit={quota.max_report_files} unit=" 个" />
      </div>
    </div>}

    {tab === "audit" && <div className="org-section">
      <div className="section-heading-row"><div><h3>审计日志</h3><p>关键操作会被记录，支持按动作类别、关键词和运行上下文追溯。</p></div><Badge tone="neutral">{props.auditLoading ? "读取中" : `${props.auditTotal} 条记录`}</Badge></div>
      <label className="audit-run-filter">
        按运行 ID 筛选
        <Input value={props.auditRunId} onChange={(event) => props.setAuditRunId(event.target.value)} placeholder="运行 ID" aria-label="按运行 ID 筛选审计" />
      </label>
      {props.auditLoading ? <Skeleton lines={4} />
        : <AuditPanel events={props.auditEvents} category={props.auditCategory} setCategory={props.setAuditCategory}
          page={props.auditPage} pageSize={props.auditPageSize} total={props.auditTotal}
          onPageChange={props.onAuditPageChange} onPageSizeChange={props.onAuditPageSizeChange}
          filter={props.auditFilter} setFilter={props.setAuditFilter} selected={props.selectedAudit} setSelected={props.setSelectedAudit} />}
    </div>}

    <ConfirmDialog open={Boolean(pendingToggle)} onOpenChange={(open) => { if (!open) setPendingToggle(null); }}
      title={pendingToggle?.is_active ? "停用这个成员？" : "重新启用这个成员？"}
      description={pendingToggle ? `${pendingToggle.email} 将${pendingToggle.is_active ? "无法继续访问当前组织资源。" : "恢复当前组织访问权限。"}` : ""}
      confirmLabel={pendingToggle?.is_active ? "确认停用" : "确认启用"}
      onConfirm={() => { const member = pendingToggle; setPendingToggle(null); if (member) void props.onToggle(member); }} />

    <ConfirmDialog open={Boolean(pendingRole)} onOpenChange={(open) => { if (!open) setPendingRole(null); }}
      title="变更成员角色？" description={pendingRole ? `${pendingRole.member.email} 的角色将从 ${roleLabels[pendingRole.member.role] || pendingRole.member.role} 变更为 ${roleLabels[pendingRole.role] || pendingRole.role}，权限立即生效。` : ""}
      confirmLabel="确认变更"
      onConfirm={() => { const next = pendingRole; setPendingRole(null); if (next) void props.onRoleChange(next.member, next.role); }} />

    <ConfirmDialog open={Boolean(pendingRevoke)} onOpenChange={(open) => { if (!open) setPendingRevoke(null); }}
      fallbackFocusRef={organizationHeading}
      title="撤销这条邀请？" description={pendingRevoke ? `${pendingRevoke.email} 将无法再使用当前邀请链接加入组织。这个操作不会删除历史记录。` : ""}
      confirmLabel="确认撤销"
      onConfirm={() => { const invitation = pendingRevoke; setPendingRevoke(null); if (invitation) void props.onRevoke(invitation); }} />

    <ConfirmDialog open={Boolean(pendingDeleteInvitation)} onOpenChange={(open) => { if (!open) setPendingDeleteInvitation(null); }}
      fallbackFocusRef={organizationHeading}
      title="删除这条邀请记录？"
      description={pendingDeleteInvitation ? `${pendingDeleteInvitation.email} 的邀请记录将被永久删除，对应邀请链接会立即失效，此操作不可撤销。` : ""}
      confirmLabel="删除记录"
      onConfirm={() => { const invitation = pendingDeleteInvitation; setPendingDeleteInvitation(null); if (invitation) void props.onDeleteInvitation?.(invitation); }} />

    <Dialog open={Boolean(props.invitationLink)} onOpenChange={(open) => { if (!open) props.onDismissInvitationLink(); }}
      title="复制一次性邀请链接" description="此链接只在当前窗口展示。请通过可信渠道发送给受邀成员；重发或撤销后，旧链接立即失效。"
      footer={<><Button tone="secondary" onClick={props.onDismissInvitationLink}>关闭</Button><Button onClick={() => void copyInvitationLink()}>{linkCopied ? "已复制" : "复制链接"}</Button></>}>
      <Input readOnly value={props.invitationLink ?? ""} aria-label="一次性邀请链接" onFocus={(event) => event.currentTarget.select()} />
    </Dialog>
  </section>;
}
