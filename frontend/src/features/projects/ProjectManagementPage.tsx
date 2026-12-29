import { useEffect, useState, type FormEvent } from "react";
import {
  ArrowRight, BookOpen, Building2, Check, Database, FileText, Lock, ShieldCheck, SlidersHorizontal, UserCheck, Users,
} from "lucide-react";
import { DataView } from "../../components/DataView";
import type { Member, OrganizationSummary, PermissionMatrix } from "../../app/domain-types";
import { Badge, Button, Input, Select } from "../../design-system/primitives";
import "./projects.css";

type Quotas = { max_concurrent_analyses: number; daily_analysis_runs: number; max_document_size_mb: number; retention_days: number };
type Props = { organization: OrganizationSummary; members: Member[]; permissions: PermissionMatrix | null; quotas: Quotas; setQuotas: (next: Quotas) => void; onNavigate: (nav: string) => void; onUpdateOwner: (userId: string) => Promise<boolean>; onUpdateQuotas: (event: FormEvent) => Promise<boolean> };

const accessLabels: Record<string, string> = { manage_members: "管理成员", manage_data_sources: "管理数据源", manage_knowledge: "管理知识库", run_analysis: "运行分析", view_audit: "查看审计" };
const roleLabels: Record<string, string> = { platform_admin: "平台管理员", org_admin: "组织管理员", analyst: "分析师", viewer: "只读成员" };
const accessOrder = ["manage_members", "manage_data_sources", "manage_knowledge", "run_analysis", "view_audit"] as const;
const roleOrder = ["platform_admin", "org_admin", "analyst", "viewer"] as const;

const quotaFields = [
  { label: "分析并发数", key: "max_concurrent_analyses", min: 1, max: 100, unit: "并发", hint: "同时运行的分析上限" },
  { label: "每日分析次数", key: "daily_analysis_runs", min: 1, max: 100000, unit: "次/日", hint: "每日可提交的分析总量" },
  { label: "单文件大小", key: "max_document_size_mb", min: 1, max: 1024, unit: "MB", hint: "单个知识库文档体积上限" },
  { label: "数据保留天数", key: "retention_days", min: 1, max: 3650, unit: "天", hint: "报告与运行记录的保留周期" },
] as const;

type SaveState = "idle" | "saving" | "saved" | "error";

function SaveHint({ state }: { state: SaveState }) {
  if (state === "saving") return <Badge tone="neutral">保存中…</Badge>;
  if (state === "saved") return <Badge tone="success">已保存</Badge>;
  if (state === "error") return <Badge tone="danger">保存失败</Badge>;
  return null;
}

export function ProjectManagementPage(p: Props) {
  const canManage = ["org_admin", "platform_admin"].includes(p.organization?.role || "");
  const [ownerState, setOwnerState] = useState<SaveState>("idle");
  const [quotaState, setQuotaState] = useState<SaveState>("idle");
  // Keep a local draft so a failed PATCH never mutates the saved owner.
  const [draftOwnerId, setDraftOwnerId] = useState(p.organization.owner_user_id || "");
  useEffect(() => { setDraftOwnerId(p.organization.owner_user_id || ""); }, [p.organization.owner_user_id]);
  const resources = [
    { label: "成员", count: p.organization.member_count, nav: "组织与审计", action: "查看成员", Icon: Users, guarded: true },
    { label: "数据源", count: p.organization.data_source_count, nav: "数据源", action: "查看数据源", Icon: Database, guarded: false },
    { label: "知识库", count: p.organization.knowledge_base_count, nav: "知识库", action: "打开知识库", Icon: BookOpen, guarded: false },
    { label: "报告", count: p.organization.report_count, nav: "报告中心", action: "打开报告中心", Icon: FileText, guarded: false },
  ] as const;
  const roles = p.permissions?.roles ?? {};
  const roleKeys = Object.keys(roles);
  const matrixRoles = [
    ...roleOrder.filter((role) => roleKeys.includes(role)),
    ...roleKeys.filter((role) => !(roleOrder as readonly string[]).includes(role)),
  ];
  const currentRoleAccess = roles[p.organization.role] || {};
  const accessKeys = [
    ...accessOrder.filter((key) => key in currentRoleAccess),
    ...Object.keys(currentRoleAccess).filter((key) => !(accessOrder as readonly string[]).includes(key)),
  ];
  const invalidFields = quotaFields.filter((field) => {
    const value = p.quotas[field.key];
    return !Number.isInteger(value) || value < field.min || value > field.max;
  });
  const owner = p.members.find((member) => member.user_id === p.organization.owner_user_id);

  const submitOwner = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!draftOwnerId) return;
    setOwnerState("saving");
    void p.onUpdateOwner(draftOwnerId).then((ok) => setOwnerState(ok ? "saved" : "error"));
  };
  const submitQuotas = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (invalidFields.length) return;
    setQuotaState("saving");
    void p.onUpdateQuotas(event).then((ok) => setQuotaState(ok ? "saved" : "error"));
  };

  return <DataView kicker="" title="项目管理" copy="统一查看组织资源、成员权限和运行配额。">
    <div className="pm-stat-strip">
      {resources.map((resource) => {
        const disabled = resource.guarded && !canManage;
        return <button type="button" key={resource.label} className="pm-stat"
          disabled={disabled} onClick={() => p.onNavigate(resource.nav)}>
          <span className="pm-stat-head">
            <span className="pm-stat-label">{resource.label}</span>
            <resource.Icon className="pm-stat-icon" size={15} strokeWidth={1.75} aria-hidden="true" />
          </span>
          <strong className="pm-stat-value">{resource.count}</strong>
          <span className="pm-stat-action">
            <span>{disabled ? "仅管理员可查看" : resource.action}</span>
            {!disabled && <ArrowRight size={13} aria-hidden="true" />}
          </span>
        </button>;
      })}
    </div>

    <div className="pm-bento">
      <div className="pm-column">
        <section className="pm-card pm-overview" aria-label="组织概览">
          <div className="pm-card-head">
            <span className="pm-card-icon" aria-hidden="true"><Building2 size={15} strokeWidth={1.8} /></span>
            <div className="pm-card-head-text">
              <p className="pm-eyebrow">当前组织</p>
              <h2 className="pm-org-name">{p.organization.name}</h2>
              <p className="pm-org-slug">组织标识 · {p.organization.slug}</p>
            </div>
            <span className="pm-role-badge"><ShieldCheck size={13} aria-hidden="true" />{roleLabels[p.organization.role] || p.organization.role}</span>
          </div>
          <div className="pm-access">
            <p className="pm-access-title">当前角色权限</p>
            {accessKeys.length
              ? <ul className="pm-access-grid">
                {accessKeys.map((key) => {
                  const allowed = Boolean(currentRoleAccess[key]);
                  return <li className={allowed ? "is-allowed" : "is-denied"} key={key}>
                    <span className="pm-access-icon" aria-hidden="true">{allowed ? <Check size={13} strokeWidth={2.2} /> : <Lock size={12} />}</span>
                    <span className="pm-access-label">{accessLabels[key] || key}</span>
                    <span className="pm-sr-only">{allowed ? "允许" : "受限"}</span>
                  </li>;
                })}
              </ul>
              : <p className="pm-empty">权限数据暂不可用</p>}
          </div>
        </section>

        <section className="pm-card">
          <div className="pm-card-head">
            <span className="pm-card-icon" aria-hidden="true"><UserCheck size={15} strokeWidth={1.8} /></span>
            <div className="pm-card-head-text">
              <h3>企业负责人</h3>
              <p className="pm-card-meta">仅组织管理员可修改，保存后会记录审计事件。</p>
            </div>
            <SaveHint state={ownerState} />
          </div>
          <form className="pm-form" onSubmit={submitOwner}>
            <label className="pm-field">
              <span className="pm-field-label">负责人</span>
              <Select value={draftOwnerId} disabled={!canManage || ownerState === "saving"} onChange={(event) => { setDraftOwnerId(event.target.value); setOwnerState("idle"); }}>
                <option value="">请选择组织成员</option>
                {p.members.filter((member) => member.is_active).map((member) => <option key={member.user_id} value={member.user_id}>{member.display_name} · {member.email}</option>)}
              </Select>
            </label>
            <p className="pm-info-strip">
              <span className="pm-info-strip-label">当前已保存负责人</span>
              <span className="pm-info-strip-value">{owner ? `${owner.display_name}（${owner.email}）` : p.organization.owner_user_id ? "成员列表中未找到该用户" : "尚未设置"}</span>
            </p>
            <ul className="pm-owner-facts">
              <li><Check size={12} strokeWidth={2.6} aria-hidden="true" />负责人须为启用状态的成员</li>
              <li><Check size={12} strokeWidth={2.6} aria-hidden="true" />变更会记录组织审计事件</li>
            </ul>
            <div className="pm-actions">
              <Button type="submit" className="pm-save-button" disabled={!canManage || ownerState === "saving" || !draftOwnerId} loading={ownerState === "saving"}>{ownerState === "saving" ? "保存中..." : "保存负责人"}</Button>
            </div>
          </form>
        </section>
      </div>

      <div className="pm-column">
        <section className="pm-card">
          <div className="pm-card-head">
            <span className="pm-card-icon" aria-hidden="true"><SlidersHorizontal size={15} strokeWidth={1.8} /></span>
            <div className="pm-card-head-text">
              <h3>组织配额</h3>
              <p className="pm-card-meta">保存前请确认影响范围，超出范围的参数无法提交。</p>
            </div>
            <SaveHint state={quotaState} />
          </div>
          <form className="pm-form" onSubmit={submitQuotas}>
            <div className="pm-quota-grid">
              {quotaFields.map((field) => {
                const value = p.quotas[field.key];
                const invalid = !Number.isInteger(value) || value < field.min || value > field.max;
                return <div className={`pm-quota-field${invalid ? " is-invalid" : ""}`} key={field.key}>
                  <div className="pm-quota-head">
                    <label htmlFor={`pm-quota-${field.key}`}>{field.label}</label>
                    <span className="pm-quota-unit">{field.unit}</span>
                  </div>
                  <Input id={`pm-quota-${field.key}`} type="number" disabled={!canManage || quotaState === "saving"} min={field.min} max={field.max} step={1} value={value}
                    aria-invalid={invalid || undefined} aria-describedby={`pm-quota-hint-${field.key}`} aria-label={field.label}
                    onChange={(event) => { p.setQuotas({ ...p.quotas, [field.key]: Number(event.target.value) }); setQuotaState("idle"); }} />
                  <small id={`pm-quota-hint-${field.key}`} className="pm-quota-hint">
                    {invalid ? `请输入 ${field.min}–${field.max} 之间的整数。` : `范围 ${field.min}–${field.max} · ${field.hint}`}
                  </small>
                </div>;
              })}
            </div>
            <div className="pm-form-footer">
              {invalidFields.length > 0 && <p role="alert" className="pm-alert">有 {invalidFields.length} 项配额超出允许范围，请修正后再保存。</p>}
              <Button type="submit" className="pm-save-button" disabled={!canManage || quotaState === "saving" || invalidFields.length > 0} loading={quotaState === "saving"}>{quotaState === "saving" ? "保存中..." : "保存配额"}</Button>
            </div>
          </form>
        </section>

        <section className="pm-card">
          <div className="pm-card-head">
            <span className="pm-card-icon" aria-hidden="true"><ShieldCheck size={15} strokeWidth={1.8} /></span>
            <div className="pm-card-head-text">
              <h3>权限矩阵</h3>
              <p className="pm-card-meta">RBAC 由角色能力决定，跨组织资源统一返回 404。</p>
            </div>
            <Badge tone="neutral">{roleKeys.length} 个角色</Badge>
          </div>
          {matrixRoles.length
            ? <div className="pm-matrix-scroll">
              <table className="pm-matrix">
                <caption className="pm-sr-only">权限矩阵：角色与能力的对应关系</caption>
                <thead>
                  <tr>
                    <th scope="col">角色</th>
                    {accessOrder.map((action) => <th scope="col" key={action}>{accessLabels[action]}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {matrixRoles.map((role) => <tr key={role}>
                    <th scope="row">{roleLabels[role] || role}</th>
                    {accessOrder.map((action) => {
                      const allowed = Boolean(roles[role]?.[action]);
                      return <td key={action}>
                        <span className={`pm-matrix-mark ${allowed ? "is-allowed" : "is-denied"}`} aria-hidden="true">
                          {allowed ? <Check size={15} strokeWidth={2} /> : <span className="pm-matrix-dash">—</span>}
                        </span>
                        <span className="pm-sr-only">{allowed ? "允许" : "受限"}</span>
                      </td>;
                    })}
                  </tr>)}
                </tbody>
              </table>
            </div>
            : <p className="pm-empty">权限数据暂不可用</p>}
        </section>
      </div>
    </div>
  </DataView>;
}
