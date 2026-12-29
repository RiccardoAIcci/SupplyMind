import { useMemo, useState, type FormEvent } from "react";
import { BrainCircuit, Factory, Gauge, Layers, Pencil, Plus, Trash2, TrendingUp } from "lucide-react";
import type { UserMemory } from "../../app/domain-types";
import { Badge, Button, Card, IconButton, Input, Select } from "../../design-system/primitives";

const labels: Record<string, string> = { kpi_interest: "KPI 关注", factory_scope: "工厂范围", product_line: "产品线", time_range: "时间范围", communication: "沟通偏好", role_context: "角色上下文" };
const presets = [
  ["factory_scope", "factories", "关注上海与成都工厂"], ["kpi_interest", "core_kpis", "核心 KPI：准时交付率与缺货风险"],
  ["time_range", "analysis_window", "默认分析周期：近 30 天"],
] as const;

export function MemoryPanel({ memories, enabled, onToggle, onCreate, onUpdate, onDelete, onClear }: { memories: UserMemory[]; enabled: boolean; onToggle: () => Promise<void>; onCreate: (value: { category: string; memory_key: string; content: string }) => Promise<void>; onUpdate: (item: UserMemory, content: string) => Promise<void>; onDelete: (id: string) => void; onClear: () => void }) {
  const [form, setForm] = useState({ category: "kpi_interest", memory_key: "", content: "" });
  const [query, setQuery] = useState(""); const [category, setCategory] = useState("all"); const [editing, setEditing] = useState<UserMemory>();
  const visible = useMemo(() => memories.filter((item) => (category === "all" || item.category === category) && `${item.memory_key} ${item.content}`.toLowerCase().includes(query.toLowerCase())), [memories, category, query]);
  const submit = async (event: FormEvent) => { event.preventDefault(); await onCreate(form); setForm({ category: "kpi_interest", memory_key: "", content: "" }); };
  const coverage = useMemo(() => new Set(memories.map((item) => item.category)).size, [memories]);
  const averageConfidence = useMemo(() => memories.length ? `${Math.round((memories.reduce((sum, item) => sum + item.confidence, 0) / memories.length) * 100)}%` : "—", [memories]);
  return <section className="memory-workbench">
    <div className="governance-bento" role="region" aria-label="长期记忆概览">
      <div className="governance-bento__cell"><BrainCircuit aria-hidden="true"/><div><small>长期记忆</small><strong>{memories.length}</strong></div></div>
      <div className="governance-bento__cell"><TrendingUp aria-hidden="true"/><div><small>当前状态</small><strong><span className={`governance-state-dot ${enabled ? "is-ok" : "is-muted"}`} aria-hidden="true" />{enabled ? "已启用" : "已停用"}</strong></div></div>
      <div className="governance-bento__cell"><Layers aria-hidden="true"/><div><small>覆盖类别</small><strong>{coverage}</strong></div></div>
      <div className="governance-bento__cell"><Gauge aria-hidden="true"/><div><small>平均置信度</small><strong>{averageConfidence}</strong></div></div>
    </div>
    <Card className="agent-panel memory-main"><div className="panel-heading"><div><strong>长期记忆</strong><p>仅用于当前组织和当前用户的后续分析。</p></div><div className="agent-actions"><Button tone={enabled ? "secondary" : "primary"} onClick={() => void onToggle()}>{enabled ? "已启用 · 点击停用" : "已停用 · 点击启用"}</Button><Button tone="secondary" disabled={!memories.length} onClick={onClear}>清空全部</Button></div></div>
      <div className="governance-toolbar"><div className="filter-pills">{[["all", "全部"], ["kpi_interest", "KPI 关注"], ["factory_scope", "工厂范围"], ["product_line", "产品线"], ["time_range", "时间范围"]].map(([id, text]) => <button type="button" className={category === id ? "is-active" : ""} onClick={() => setCategory(id)} key={id}>{text}</button>)}</div><Input aria-label="搜索长期记忆" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索记忆" /></div>
      <form className="agent-inline-form memory-form" onSubmit={submit}><Select aria-label="记忆类别" value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>{Object.entries(labels).map(([id, label]) => <option value={id} key={id}>{label}</option>)}</Select><Input aria-label="记忆键" placeholder="记忆键" value={form.memory_key} onChange={(e) => setForm({ ...form, memory_key: e.target.value })}/><Input aria-label="记忆内容" placeholder="内容" value={form.content} onChange={(e) => setForm({ ...form, content: e.target.value })}/><Button type="submit" disabled={!form.memory_key || !form.content}><Plus size={15} aria-hidden="true"/>添加记忆</Button></form>
      <div className="preset-pills">{presets.map(([kind, key, content]) => <button type="button" key={key} onClick={() => setForm({ category: kind, memory_key: key, content })}>{content}</button>)}</div>
      <div className="agent-memory-list">{visible.map((item) => <Card className="agent-memory-card" key={item.id}><div><Badge tone="neutral">{labels[item.category] ?? item.category}</Badge><strong>{item.memory_key}</strong><p>{item.content}</p><div className="confidence"><span style={{ width: `${item.confidence * 100}%` }}/><small>{Math.round(item.confidence * 100)}% · v{item.version} · {new Date(item.updated_at).toLocaleDateString("zh-CN")}</small></div></div><div className="agent-actions"><IconButton label="编辑记忆" onClick={() => setEditing(item)}><Pencil size={15}/></IconButton><IconButton label="删除记忆" onClick={() => onDelete(item.id)}><Trash2 size={15}/></IconButton></div></Card>)}</div>
      {!visible.length && <p className="agent-empty">尚无符合条件的长期记忆。</p>}
    </Card><aside className="agent-panel agent-policy"><Factory aria-hidden="true" size={19}/><strong>记忆策略与四层隔离</strong><p>租户隔离 → 用户隔离 → PII/凭据拦截 → 版本溯源。敏感数据不会写入长期记忆。</p></aside>
    {editing && <div className="memory-edit" role="dialog" aria-modal="true" aria-label="编辑长期记忆"><div className="memory-edit__dialog"><h2>编辑长期记忆</h2><Input aria-label="编辑记忆内容" value={editing.content} onChange={(e) => setEditing({ ...editing, content: e.target.value })}/><div className="agent-actions"><Button tone="secondary" onClick={() => setEditing(undefined)}>取消</Button><Button onClick={() => { void onUpdate(editing, editing.content); setEditing(undefined); }}>保存</Button></div></div></div>}
  </section>;
}
