import { useMemo, useState, type FormEvent } from "react";
import { EmptyState } from "../../components/EmptyState";
import { Pagination } from "../../components/Pagination";
import { Button, ConfirmDialog, Dialog, Input } from "../../design-system/primitives";
import "./system.css";

export type PlatformOrganization = {
  id: string;
  slug: string;
  name: string;
  owner_name?: string | null;
  member_count: number;
  active_member_count: number;
  data_source_count: number;
  knowledge_base_count: number;
  report_count: number;
  created_at: string;
  is_active: boolean;
  quota: Record<string, number>;
};

type Props = { organizations: PlatformOrganization[]; onToggle: (organization: PlatformOrganization) => Promise<void>; onRename: (organization: PlatformOrganization, name: string) => Promise<void> };

export function OrganizationAdminPanel({ organizations, onToggle, onRename }: Props) {
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [activeOrganizationId, setActiveOrganizationId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [renameTarget, setRenameTarget] = useState<PlatformOrganization | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [pendingToggle, setPendingToggle] = useState<PlatformOrganization | null>(null);
  const filtered = useMemo(() => organizations.filter((item) => `${item.name} ${item.slug}`.toLowerCase().includes(search.toLowerCase())), [organizations, search]);

  const run = (item: PlatformOrganization, task: () => Promise<void>) => {
    setActiveOrganizationId(item.id);
    void task().finally(() => setActiveOrganizationId(null));
  };
  const openRename = (item: PlatformOrganization) => {
    setRenameTarget(item);
    setRenameValue(item.name);
  };
  const submitRename = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const target = renameTarget;
    const name = renameValue.trim();
    if (!target || !name) return;
    setRenameTarget(null);
    if (name !== target.name) run(target, () => onRename(target, name));
  };

  return <section className="platform-admin-panel">
    <div className="list-toolbar tenant-directory-toolbar"><div><h2 className="tenant-directory-title">企业目录</h2><span>{filtered.length} 家企业</span><span className="data-source-note">仅平台管理员可见</span></div><Input className="tenant-search" type="search" value={search} onChange={(event) => { setSearch(event.target.value); setPage(1); }} placeholder="搜索企业名称或标识" aria-label="搜索企业" /></div>
    {filtered.length ? <div className="tenant-table"><div className="tenant-table-head"><span>企业</span><span>负责人</span><span>资源</span><span>状态</span><span>操作</span></div>{filtered.slice((page - 1) * 10, page * 10).map((item) => { const working = activeOrganizationId === item.id; return <article className={`tenant-table-row ${item.is_active ? "" : "is-inactive"}`} key={item.id}><div><button className="text-button tenant-detail-toggle" aria-expanded={expandedId === item.id} onClick={() => setExpandedId(expandedId === item.id ? null : item.id)}>{item.name}</button><small>{item.slug}</small></div><span>{item.owner_name || "未设置"}</span><span>{item.member_count} 成员 · {item.data_source_count} 数据源 · {item.knowledge_base_count} 知识库</span><span className={`status-chip ${item.is_active ? "" : "muted"}`}><i />{item.is_active ? "已启用" : "已停用"}</span><div className="row-actions"><button className="row-action" disabled={working} onClick={() => openRename(item)}>{working ? "处理中..." : "编辑"}</button><button className={`row-action ${item.is_active ? "danger-action" : ""}`} disabled={working} onClick={() => setPendingToggle(item)}>{working ? "处理中..." : item.is_active ? "停用" : "启用"}</button></div>
      {expandedId === item.id && <dl className="tenant-resource-detail">
        <div><dt>活跃成员</dt><dd>{item.active_member_count} / {item.member_count}</dd></div>
        <div><dt>报告</dt><dd>{item.report_count}</dd></div>
        <div><dt>创建时间</dt><dd>{new Date(item.created_at).toLocaleString("zh-CN")}</dd></div>
      </dl>}
    </article>; })}</div> : <EmptyState title="暂无企业" copy="没有找到匹配的企业组织。" />}
    {filtered.length > 10 && <Pagination page={page} pageSize={10} total={filtered.length} onPageChange={setPage} onPageSizeChange={() => undefined} />}

    <Dialog open={Boolean(renameTarget)} onOpenChange={(open) => { if (!open) setRenameTarget(null); }}
      title="修改企业名称" description="更新后仅影响企业显示名称，不改变企业标识或资源归属。">
      <form onSubmit={submitRename} className="tenant-rename-form">
        <label>企业名称
          <Input autoFocus required value={renameValue} onChange={(event) => setRenameValue(event.target.value)} aria-label="企业名称" />
        </label>
        <div className="tenant-dialog-actions">
          <Button type="button" tone="secondary" onClick={() => setRenameTarget(null)}>取消</Button>
          <Button type="submit" disabled={!renameValue.trim()}>保存名称</Button>
        </div>
      </form>
    </Dialog>

    <ConfirmDialog open={Boolean(pendingToggle)} onOpenChange={(open) => { if (!open) setPendingToggle(null); }}
      title={pendingToggle?.is_active ? "停用这家企业？" : "启用这家企业？"}
      description={pendingToggle ? (pendingToggle.is_active ? `${pendingToggle.name} 的成员将无法继续访问平台资源，可随时重新启用。` : `${pendingToggle.name} 将恢复平台访问权限。`) : ""}
      confirmLabel={pendingToggle?.is_active ? "确认停用" : "确认启用"}
      onConfirm={() => { const item = pendingToggle; setPendingToggle(null); if (item) run(item, () => onToggle(item)); }} />
  </section>;
}
