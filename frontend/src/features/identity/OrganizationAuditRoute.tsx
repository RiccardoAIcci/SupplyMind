import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { NAV_ITEMS, NAV_PATHS as paths } from "../../app/navigation";
import { canAccessNav } from "../../app/route-registry";
import type { Invitation, Member, OrganizationSummary } from "../../app/domain-types";
import type { AuditEvent } from "../audit/AuditPanel";
import { AppShell } from "../../components/AppShell";
import { ErrorState } from "../../design-system/primitives";
import { ApiError, API_BASE, apiRequest, clearStoredSession } from "../../services/api";
import { readCachedOrganization, writeCachedOrganization } from "../../services/session-cache";
import { OrganizationAuditPage } from "./OrganizationAuditPage";

const invitationMessages = {
  resend: { success: "邀请已重发，旧链接已失效。", failure: "邀请重发失败" },
  revoke: { success: "邀请已撤销，历史记录已保留。", failure: "邀请撤销失败" },
  delete: { success: "邀请记录已删除。", failure: "邀请记录删除失败" },
};

export function OrganizationAuditRoute() {
  const navigate = useNavigate();
  const [token, setToken] = useState(() => localStorage.getItem("supplymind_token") || "");
  const [organization, setOrganization] = useState<OrganizationSummary | null>(() => readCachedOrganization(token));
  const [members, setMembers] = useState<Member[]>([]);
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const invitationOperations = useRef(new Set<string>());
  const [busyInvitationIds, setBusyInvitationIds] = useState<ReadonlySet<string>>(() => new Set());
  const [auditEvents, setAuditEvents] = useState<AuditEvent[]>([]);
  const [auditFilter, setAuditFilter] = useState("");
  const [auditRunId, setAuditRunId] = useState("");
  const [auditCategory, setAuditCategory] = useState("all");
  const [auditPage, setAuditPage] = useState(1);
  const [auditPageSize, setAuditPageSize] = useState(10);
  const [auditTotal, setAuditTotal] = useState(0);
  const [auditLoading, setAuditLoading] = useState(true);
  const [selectedAudit, setSelectedAudit] = useState<AuditEvent | null>(null);
  const [invitationLink, setInvitationLink] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [denied, setDenied] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [retryTick, setRetryTick] = useState(0);
  const api = useCallback(<T,>(path: string, init?: RequestInit, read?: (response: Response) => Promise<T>) => apiRequest<T>(API_BASE, token, path, init, localStorage.getItem("supplymind_refresh") || undefined, (access, refresh) => { setToken(access); localStorage.setItem("supplymind_token", access); localStorage.setItem("supplymind_refresh", refresh); }, read), [token]);
  // Monotonic sequence: a slow, stale response can never overwrite newer state.
  const loadSeqRef = useRef(0);
  const auditSeqRef = useRef(0);
  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoadError("");
    setDenied(false);
    try {
      const nextOrganization = await api<OrganizationSummary>("/organization");
      if (seq !== loadSeqRef.current) return;
      setOrganization(nextOrganization);
      writeCachedOrganization(nextOrganization, token);
      if (!["org_admin", "platform_admin"].includes(nextOrganization.role)) {
        setDenied(true);
        setMembers([]);
        setInvitations([]);
        return;
      }
      const [membersResult, invitationsResult] = await Promise.allSettled([
        api<Member[]>("/members"), api<Invitation[]>("/members/invitations"),
      ]);
      if (seq !== loadSeqRef.current) return;
      if (membersResult.status === "fulfilled") setMembers(membersResult.value);
      if (invitationsResult.status === "fulfilled") setInvitations(invitationsResult.value);
      const failed = [membersResult, invitationsResult].find((item) => item.status === "rejected");
      if (failed?.status === "rejected") {
        const error = failed.reason;
        setNotice(error instanceof Error && "status" in error && error.status === 403
          ? "当前角色无法查看组织审计数据。"
          : error instanceof Error ? error.message : "部分组织管理数据读取失败，请稍后重试。");
      }
    } catch (error) {
      if (seq !== loadSeqRef.current) return;
      if (error instanceof ApiError && error.status === 403) {
        setOrganization(null);
        setDenied(true);
      } else {
        setLoadError(error instanceof Error ? error.message : "组织管理数据读取失败");
      }
    }
  }, [api]);
  const loadAudit = useCallback(async (params: { filter: string; category: string; runId: string; page: number; pageSize: number }) => {
    const seq = ++auditSeqRef.current;
    setAuditLoading(true);
    try {
      const query = new URLSearchParams({
        limit: String(params.pageSize),
        offset: String((params.page - 1) * params.pageSize),
      });
      if (params.filter.trim()) query.set("q", params.filter.trim());
      if (params.category !== "all") query.set("category", params.category);
      if (params.runId.trim()) query.set("run_id", params.runId.trim());
      const result = await api<{ items: AuditEvent[]; total: number }>(`/audit?${query}`, undefined, async (response) => {
        const items = (await response.json()) as AuditEvent[];
        const headerTotal = Number(response.headers.get("X-Total-Count"));
        return {
          items,
          total: Number.isFinite(headerTotal) && headerTotal >= 0 ? headerTotal : items.length,
        };
      });
      if (seq !== auditSeqRef.current) return;
      setAuditEvents(result.items);
      setAuditTotal(result.total);
    } catch (error) {
      if (seq === auditSeqRef.current) {
        setNotice(error instanceof Error && "status" in error && error.status === 403
          ? "当前角色无法查看组织审计数据。"
          : error instanceof Error ? error.message : "审计日志读取失败，请稍后重试。");
      }
    } finally {
      if (seq === auditSeqRef.current) setAuditLoading(false);
    }
  }, [api]);
  const guarded = ["org_admin", "platform_admin"].includes(organization?.role || "");
  const refreshAudit = () => loadAudit({ filter: auditFilter, category: auditCategory, runId: auditRunId, page: auditPage, pageSize: auditPageSize });
  useEffect(() => { if (!token) { navigate("/"); return; } void load(); }, [load, navigate, retryTick, token]);
  useEffect(() => {
    setAuditPage(1);
  }, [auditFilter, auditCategory, auditRunId, auditPageSize]);
  useEffect(() => {
    if (!token || !guarded) return;
    const timer = window.setTimeout(() => {
      void loadAudit({ filter: auditFilter, category: auditCategory, runId: auditRunId, page: auditPage, pageSize: auditPageSize });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [auditFilter, auditCategory, auditRunId, auditPage, auditPageSize, guarded, loadAudit, token]);
  const invite = async (event: FormEvent<HTMLFormElement>) => { event.preventDefault(); const formElement = event.currentTarget; const form = new FormData(formElement); try { const created = await api<Invitation>("/members/invitations", { method: "POST", body: JSON.stringify({ email: form.get("email"), role: form.get("role"), expires_in_days: 7 }) }); if (created.token) setInvitationLink(`${window.location.origin}/overview?invite=${encodeURIComponent(created.token)}`); formElement.reset(); setNotice("邀请已创建，请复制一次性链接并通过可信渠道发送。"); await load(); void refreshAudit(); } catch (error) { setNotice(error instanceof Error ? error.message : "邀请创建失败"); } };
  const roleChange = async (member: Member, role: string) => { try { await api(`/members/${member.user_id}`, { method: "PATCH", body: JSON.stringify({ role }) }); setNotice("成员角色已更新"); await load(); void refreshAudit(); } catch (error) { setNotice(error instanceof Error ? error.message : "成员角色更新失败"); } };
  const toggle = async (member: Member) => { try { await api(`/members/${member.user_id}/status`, { method: "PATCH", body: JSON.stringify({ is_active: !member.is_active }) }); setNotice("成员状态已更新"); await load(); void refreshAudit(); } catch (error) { setNotice(error instanceof Error ? error.message : "成员状态更新失败"); } };
  const mutateInvitation = async ({ id }: Invitation, action: keyof typeof invitationMessages) => {
    if (!guarded || invitationOperations.current.has(id) || !invitations.some((item) => item.id === id)) return;
    invitationOperations.current.add(id);
    setBusyInvitationIds(new Set(invitationOperations.current));
    const messages = invitationMessages[action];
    const path = `/members/invitations/${encodeURIComponent(id)}`;
    try {
      if (action === "delete") {
        await api(path, { method: "DELETE" });
        setInvitations((current) => current.filter((item) => item.id !== id));
      } else {
        const updated = await api<Invitation>(`${path}/${action}`, { method: "POST" });
        if (action === "resend" && updated.token) {
          setInvitationLink(`${window.location.origin}/overview?invite=${encodeURIComponent(updated.token)}`);
        }
      }
      setNotice(messages.success);
      await load();
      void refreshAudit();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : messages.failure);
    } finally {
      invitationOperations.current.delete(id);
      setBusyInvitationIds(new Set(invitationOperations.current));
    }
  };
  const changeAuditFilter = setAuditFilter;
  const changeAuditRun = setAuditRunId;
  return <AppShell nav="组织与审计" items={NAV_ITEMS.filter((item) => canAccessNav(item, organization?.role, null))} organizationName={organization?.name} onNavigate={(item) => navigate(paths[item])} onRefresh={() => { void load(); void refreshAudit(); }} onLogout={() => { clearStoredSession(); navigate("/"); }}>
    {notice && <p className="form-notice" role="status">{notice}</p>}
    {loadError
      ? <ErrorState title="无法读取组织与审计" description={loadError} retry={() => setRetryTick((tick) => tick + 1)} />
      : guarded ? <OrganizationAuditPage members={members} invitations={invitations} busyInvitationIds={busyInvitationIds} auditEvents={auditEvents} organization={organization} auditFilter={auditFilter} auditRunId={auditRunId} auditCategory={auditCategory} auditPage={auditPage} auditPageSize={auditPageSize} auditTotal={auditTotal} auditLoading={auditLoading} setAuditFilter={changeAuditFilter} setAuditRunId={changeAuditRun} setAuditCategory={setAuditCategory} onAuditPageChange={setAuditPage} onAuditPageSizeChange={setAuditPageSize} onInvite={invite} onRoleChange={roleChange} onToggle={toggle} onResend={(invitation) => mutateInvitation(invitation, "resend")} onRevoke={(invitation) => mutateInvitation(invitation, "revoke")} onDeleteInvitation={(invitation) => mutateInvitation(invitation, "delete")} selectedAudit={selectedAudit} setSelectedAudit={setSelectedAudit} invitationLink={invitationLink} onDismissInvitationLink={() => setInvitationLink(null)} />
        : denied ? <section className="access-denied"><h1>无权限访问组织与审计</h1><p>仅组织管理员可管理成员、邀请和配额。</p></section>
          : <p className="detail-hint" role="status">正在请求组织权限…</p>}
  </AppShell>;
}
