import { FormEvent, useState } from "react";
import type { DocumentMediaMetadata } from "../../app/domain-types";
import { Button, Dialog, Input, Select, Textarea } from "../../design-system/primitives";
import { KNOWLEDGE_FILE_TYPES } from "./file-types";

export type DocumentTaskRow = { id: string; filename: string; status: string; is_archived?: boolean; category?: string; embedding_model?: string; embedding_dimension?: number; error_message?: string; ingestion_task_id?: string; knowledge_base_id?: string; duplicate?: boolean; metric_name?: string; metric_definition?: string; metric_formula?: string; metric_unit?: string; applicable_factories?: string[]; applicable_product_lines?: string[]; sensitivity_level?: string; allowed_roles?: string[]; effective_from?: string; media_metadata?: DocumentMediaMetadata };
type Metadata = { metric_name: string; metric_definition: string; metric_formula: string; metric_unit: string; applicable_factories: string[]; applicable_product_lines: string[]; sensitivity_level?: string; allowed_roles?: string[]; effective_from: string | null };
type Props = { documents: DocumentTaskRow[]; knowledgeBaseId: string; organizationRole?: string; onSource: (document: DocumentTaskRow) => void; onRetry: (taskId: string) => void; onCancel: (taskId: string) => void; onArchive: (document: DocumentTaskRow) => void; onDelete: (document: DocumentTaskRow) => void; onReplace: (document: DocumentTaskRow, file: File) => Promise<void>; onMetadata: (document: DocumentTaskRow, metadata: Metadata) => Promise<void> };

const statusLabels: Record<string, string> = {
  completed: "已完成", archived: "已归档", processing: "处理中", queued: "排队中", failed: "失败",
};
const sensitivityLabels: Record<string, string> = {
  public: "公开", internal: "内部", confidential: "机密", restricted: "高密",
};

function MetadataEditor({ document, onSave }: { document: DocumentTaskRow; onSave: (metadata: Metadata) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [form, setForm] = useState({ metric_name: document.metric_name || "", metric_definition: document.metric_definition || "", metric_formula: document.metric_formula || "", metric_unit: document.metric_unit || "", applicable_factories: (document.applicable_factories || []).join(", "), applicable_product_lines: (document.applicable_product_lines || []).join(", "), sensitivity_level: document.sensitivity_level || "internal", allowed_roles: (document.allowed_roles || []).join(","), effective_from: document.effective_from ? document.effective_from.slice(0, 10) : "" });
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      await onSave({
        metric_name: form.metric_name, metric_definition: form.metric_definition, metric_formula: form.metric_formula, metric_unit: form.metric_unit,
        applicable_factories: form.applicable_factories.split(",").map((item) => item.trim()).filter(Boolean),
        applicable_product_lines: form.applicable_product_lines.split(",").map((item) => item.trim()).filter(Boolean),
        sensitivity_level: form.sensitivity_level,
        allowed_roles: form.allowed_roles.split(",").map((item) => item.trim()).filter(Boolean),
        effective_from: form.effective_from ? `${form.effective_from}T00:00:00Z` : null,
      });
      setOpen(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "指标口径保存失败，请稍后重试。");
    } finally {
      setSaving(false);
    }
  }
  return <>
    <button type="button" className="text-button" onClick={() => setOpen(true)}>编辑口径与密级</button>
    <Dialog open={open} onOpenChange={setOpen} title="编辑口径与文档权限" size="md"
      description="维护指标名称、定义、公式与文档密级/角色访问控制（Document ACL）。">
      <form className="metadata-editor" onSubmit={(event) => void submit(event)}>
        <div className="metadata-editor-grid">
          <label>文档密级
            <Select value={form.sensitivity_level} onChange={(event) => setForm({ ...form, sensitivity_level: event.target.value })}>
              <option value="public">公开（全员可读）</option>
              <option value="internal">内部（组织内可读）</option>
              <option value="confidential">机密（隐藏只读成员）</option>
              <option value="restricted">高密（仅管理员/授权角色）</option>
            </Select>
          </label>
          <label>允许访问角色
            <Select value={form.allowed_roles} onChange={(event) => setForm({ ...form, allowed_roles: event.target.value })}>
              <option value="">遵循密级默认规则</option>
              <option value="org_admin,platform_admin">仅管理员</option>
              <option value="analyst,org_admin,platform_admin">分析师及管理员</option>
            </Select>
          </label>
          <label>指标名称<Input value={form.metric_name} onChange={(event) => setForm({ ...form, metric_name: event.target.value })} /></label>
          <label>单位<Input value={form.metric_unit} onChange={(event) => setForm({ ...form, metric_unit: event.target.value })} /></label>
          <label className="metadata-editor-wide">定义<Textarea rows={3} value={form.metric_definition} onChange={(event) => setForm({ ...form, metric_definition: event.target.value })} /></label>
          <label className="metadata-editor-wide">公式<Input value={form.metric_formula} onChange={(event) => setForm({ ...form, metric_formula: event.target.value })} /></label>
          <label>适用工厂<Input value={form.applicable_factories} placeholder="逗号分隔" onChange={(event) => setForm({ ...form, applicable_factories: event.target.value })} /></label>
          <label>适用产品线<Input value={form.applicable_product_lines} placeholder="逗号分隔" onChange={(event) => setForm({ ...form, applicable_product_lines: event.target.value })} /></label>
          <label>生效日期<Input type="date" value={form.effective_from} onChange={(event) => setForm({ ...form, effective_from: event.target.value })} /></label>
        </div>
        {error && <p className="export-error" role="alert">{error}</p>}
        <div className="metadata-editor-actions">
          <Button type="submit" tone="primary" loading={saving}>保存口径</Button>
          <Button type="button" tone="secondary" onClick={() => setOpen(false)}>取消</Button>
        </div>
      </form>
    </Dialog>
  </>;
}

export function DocumentTaskList({ documents, knowledgeBaseId, organizationRole, onSource, onRetry, onCancel, onArchive, onDelete, onReplace, onMetadata }: Props) {
  const rows = documents.filter((document) => document.knowledge_base_id === knowledgeBaseId);
  const canManage = !!organizationRole && ["org_admin", "platform_admin"].includes(organizationRole);
  const [actionError, setActionError] = useState<{ id: string; message: string } | null>(null);
  return <div className="knowledge-task-list">
    {rows.length ? rows.map((document) => {
      const statusLabel = document.is_archived ? statusLabels.archived : statusLabels[document.status] || document.status;
      const details = [
        document.category || "未分类",
        document.embedding_model ? (document.embedding_dimension ? `${document.embedding_model} · ${document.embedding_dimension}d` : document.embedding_model) : "未向量化",
        document.metric_name ? `指标：${document.metric_name}` : "",
      ].filter(Boolean).join(" · ");
      return <div className="knowledge-task-row" key={document.id}>
        <span>{document.filename}{document.duplicate && <small className="export-error">重复文件，已复用现有版本</small>}</span>
        <span className={`status-dot-label ${document.status}`}>{statusLabel}</span>
        <span className="document-meta" title={details}>
          {sensitivityLabels[document.sensitivity_level || "internal"] || "内部"} · {document.category || "未分类"}
          {document.media_metadata?.redaction?.total ? ` · DLP已脱敏 ${document.media_metadata.redaction.total} 处` : ""}
          {document.metric_name ? ` · 指标：${document.metric_name}` : ""}
        </span>
        {document.metric_definition && <small className="detail-hint">定义：{document.metric_definition}</small>}
        {document.metric_formula && <small className="detail-hint">公式：{document.metric_formula}{document.metric_unit ? `（${document.metric_unit}）` : ""}</small>}
        {document.media_metadata?.warnings?.map((warning, index) => <small key={index} className="export-error">{warning}</small>)}
        {document.error_message && <small className="export-error">{document.error_message}</small>}
        {document.status === "completed" && <button className="text-button" onClick={() => onSource(document)}>查看原文</button>}
        {document.ingestion_task_id && document.status === "failed" && <button className="text-button" onClick={() => onRetry(document.ingestion_task_id!)}>重试摄取</button>}
        {document.ingestion_task_id && ["queued", "processing"].includes(document.status) && <button className="text-button" onClick={() => onCancel(document.ingestion_task_id!)}>取消摄取</button>}
        {canManage && <>
          <MetadataEditor document={document} onSave={(metadata) => onMetadata(document, metadata)} />
          <label className="text-button">替换上传<input type="file" accept={KNOWLEDGE_FILE_TYPES} hidden onChange={(event) => { const file = event.target.files?.[0]; if (file) { setActionError(null); void onReplace(document, file).catch((cause) => setActionError({ id: document.id, message: cause instanceof Error ? cause.message : "文档替换失败" })); } event.currentTarget.value = ""; }} /></label>
          <button className="text-button" onClick={() => onArchive(document)}>{document.is_archived ? "恢复" : "归档"}</button>
          {!["queued", "processing"].includes(document.status) && <button className="text-button" onClick={() => onDelete(document)}>删除</button>}
        </>}
        {actionError?.id === document.id && <small className="export-error" role="alert">{actionError.message}</small>}
      </div>;
    }) : <p className="detail-hint">当前知识库还没有文档。</p>}
  </div>;
}
