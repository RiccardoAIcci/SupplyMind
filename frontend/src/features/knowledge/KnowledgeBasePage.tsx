import { useId, useState, type FormEvent, type ReactNode } from "react";
import { BookOpen, FilePlus, Upload, Plus, Search } from "lucide-react";
import type { Citation, Document, DocumentSource, DocumentVersion, KnowledgeDetail } from "../../app/domain-types";
import { Dialog, Select } from "../../design-system/primitives";
import { CitationEvidence } from "../analysis/AnalysisCitations";
import { DocumentTaskList, type DocumentTaskRow } from "./DocumentTaskList";
import { DocumentSourcePanel } from "./DocumentSourcePanel";
import { EvidencePane } from "./EvidencePane";
import { KNOWLEDGE_FILE_TYPES } from "./file-types";
import "./knowledge-workspace.css";

const tabs = [["documents", "文档"], ["search", "检索"], ["graph", "知识图谱"], ["ontology", "本体语义"]] as const;
export type KnowledgeMode = typeof tabs[number][0];
type Metadata = {
  metric_name: string;
  metric_definition: string;
  metric_formula: string;
  metric_unit: string;
  applicable_factories: string[];
  applicable_product_lines: string[];
  sensitivity_level?: string;
  allowed_roles?: string[];
  effective_from: string | null;
};
type Props = {
  libraries: JSX.Element;
  documents: Document[];
  busy: boolean;
  loading: boolean;
  error: string;
  onReload: () => void;
  onUpload: (event: FormEvent<HTMLFormElement>, id: string) => Promise<void>;
  onAnalyze: () => void;
  selected: KnowledgeDetail | null;
  mode: KnowledgeMode;
  setMode: (mode: KnowledgeMode) => void;
  onToggleArchive: () => void;
  onRequestArchive: () => void;
  onRequestDelete: () => void;
  onUpdate: (event: FormEvent<HTMLFormElement>) => void;
  query: string;
  setQuery: (query: string) => void;
  onSearch: (event: FormEvent) => void;
  searched: boolean;
  citations: Citation[];
  role?: string;
  onSource: (document: DocumentTaskRow) => void;
  onRetry: (id: string) => void;
  onCancel: (id: string) => void;
  onArchiveDocument: (document: DocumentTaskRow) => void;
  onDeleteDocument: (document: DocumentTaskRow) => void;
  onReplace: (document: DocumentTaskRow, file: File) => Promise<void>;
  onMetadata: (document: DocumentTaskRow, metadata: Metadata) => Promise<void>;
  source: DocumentSource | null;
  sourceVersions: DocumentVersion[];
  onSourceVersion: (version: number) => void;
  onReindex: () => void;
  onCloseSource: () => void;
  graph?: ReactNode;
  ontology?: ReactNode;
};

function UploadForm({ scope, busy, onUpload }: { scope: KnowledgeDetail; busy: boolean; onUpload: Props["onUpload"] }) {
  const [filename, setFilename] = useState("");
  return <form className="knowledge-upload-inline" onSubmit={event => void onUpload(event, scope.id)} onReset={() => setFilename("")}>
    <label className="library-file-picker"><Upload size={22} aria-hidden="true" /><span><strong>{filename || "选择文档或媒体"}</strong><small>PDF、Markdown、TXT、PNG、JPEG、WAV、MP3、M4A、MP4</small></span>
      <input type="file" name="file" accept={KNOWLEDGE_FILE_TYPES} required disabled={busy} aria-label={`${scope.name}上传文档`} onChange={event => setFilename(event.target.files?.[0]?.name || "")} /></label>
    <div className="knowledge-upload-acl">
      <Select name="sensitivity_level" defaultValue="internal" disabled={busy} aria-label="文档密级">
        <option value="public">公开文档</option>
        <option value="internal">内部资料</option>
        <option value="confidential">机密资料</option>
        <option value="restricted">高密（仅授权）</option>
      </Select>
      <Select name="allowed_roles" defaultValue="" disabled={busy} aria-label="允许检索角色">
        <option value="">按默认密级权限</option>
        <option value="org_admin,platform_admin">仅管理员可见</option>
        <option value="analyst,org_admin,platform_admin">分析师与管理员</option>
      </Select>
      <button className="primary-button" disabled={busy || !filename} type="submit">开始摄取</button>
    </div>
  </form>;
}

export function KnowledgeBasePage(p: Props) {
  const id = useId();
  const [citationIndex, setCitationIndex] = useState(0);
  const canManage = ["org_admin", "platform_admin"].includes(p.role ?? "");
  const availableTabs = p.graph || p.mode === "graph" ? tabs : tabs.filter(([value]) => value !== "graph");
  const currentCitation = p.citations[citationIndex] ?? p.citations[0];
  const scope = p.selected;
  const mode = p.mode;
  const newSearch = (event: FormEvent) => {
    setCitationIndex(0);
    p.onSearch(event);
  };

  return <section className="knowledge-workspace">
    <h1>知识库</h1>
    <div className="knowledge-workspace-grid">
      {p.libraries}
      <div className="knowledge-workspace-main" aria-busy={p.loading}>
        {p.error && <section className="knowledge-section" role="alert">
          <p>{p.error}</p><button type="button" className="secondary-button" onClick={p.onReload}>重试加载</button>
        </section>}
        {p.loading && !scope && <p role="status">正在读取知识库…</p>}
        {!scope && !p.error && !p.loading && <section className="knowledge-section">
          <BookOpen aria-hidden="true" /><h2>选择知识库</h2><p>选择后可浏览文档、检索原文和查看关系。</p>
        </section>}
        {scope && <>
          <header className="knowledge-scope-header">
            <div>
              <div className="knowledge-scope-title"><h2>{scope.name}</h2>{scope.is_archived && <span className="status-chip">已归档</span>}</div>
              {scope.description && <p>{scope.description}</p>}
            </div>
            {!scope.is_archived && <button type="button" className="secondary-button" onClick={p.onAnalyze}>在分析中使用</button>}
          </header>
          <div role="tablist" className="knowledge-mode-tabs" aria-label="知识库视图"
            onKeyDown={(event) => {
              if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
              event.preventDefault();
              const index = Math.max(0, availableTabs.findIndex(([value]) => value === mode));
              const target = event.key === "Home" ? 0 : event.key === "End" ? availableTabs.length - 1
                : (index + (event.key === "ArrowRight" ? 1 : -1) + availableTabs.length) % availableTabs.length;
              p.setMode(availableTabs[target][0]);
              event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="tab"]')[target]?.focus();
            }}>
            {availableTabs.map(([value, label]) => (
              <button key={value} type="button" id={`${id}-${value}`} role="tab" aria-controls={`${id}-panel`}
                tabIndex={mode === value ? 0 : -1} aria-selected={mode === value} onClick={() => p.setMode(value)}>{label}</button>
            ))}
          </div>
          <div id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-${mode}`} className="knowledge-view-panel">
            {mode === "graph" && (p.graph || <p className="detail-hint" role="status">图谱不可用。请确认知识库仍启用且你有访问权限。</p>)}
            {mode === "ontology" && (p.ontology || <p className="detail-hint" role="status">本体语义引擎不可用。请确认后端已启用 /ontology 接口。</p>)}
            {mode === "search" && <div className="knowledge-mode-grid">
              <section className="knowledge-section">
                <h3>检索原文</h3>
                <form className="knowledge-search" onSubmit={newSearch}>
                  <input type="search" value={p.query} onChange={(event) => p.setQuery(event.target.value)}
                    placeholder="搜索指标口径、实体或业务编号" aria-label="知识库检索预览" />
                  <button className="primary-button" type="submit" disabled={p.busy || !p.query.trim()}><Search size={15} aria-hidden="true" />检索引用</button>
                </form>
                {p.citations.length > 0 && <ol className="knowledge-search-results" aria-label="检索结果">
                  {p.citations.map((citation, index) => (
                    <li key={`${citation.chunk_id || citation.document_id}-${index}`}>
                      <button type="button" aria-pressed={citation === currentCitation} onClick={() => {
                        setCitationIndex(index);
                      }}>
                        <strong>{citation.document_name || "文档片段"}</strong>
                        {citation.text && <span>{citation.text}</span>}
                      </button>
                    </li>
                  ))}
                </ol>}
                {p.searched && !p.citations.length && !p.busy && <p role="status" className="detail-hint">未找到符合此次查询的证据。</p>}
              </section>
              {currentCitation && <EvidencePane title="检索证据">
                <CitationEvidence citation={currentCitation} knowledgeBaseId={scope.id} showScore />
              </EvidencePane>}
            </div>}
            {mode === "documents" && <div className={`knowledge-mode-grid${p.source ? "" : " single"}`}>
              <section className="knowledge-section">
                <div className="knowledge-document-header">
                  <h3>文档</h3>
                  {canManage && !scope.is_archived && <details className="knowledge-disclosure">
                    <summary><FilePlus size={15} aria-hidden="true" />上传文档</summary>
                    <UploadForm key={scope.id} scope={scope} busy={p.busy} onUpload={p.onUpload} />
                  </details>}
                </div>
                <DocumentTaskList documents={p.documents} knowledgeBaseId={scope.id} organizationRole={p.role}
                  onSource={p.onSource} onRetry={p.onRetry} onCancel={p.onCancel} onArchive={p.onArchiveDocument}
                  onDelete={p.onDeleteDocument} onReplace={p.onReplace} onMetadata={p.onMetadata} />
                {canManage && <details className="knowledge-disclosure knowledge-settings" key={scope.id}>
                  <summary>知识库设置</summary>
                  <form className="knowledge-edit-form" onSubmit={p.onUpdate}>
                    <label>知识库名称<input name="name" defaultValue={scope.name} maxLength={160} required /></label>
                    <label>用途说明<input name="description" defaultValue={scope.description} /></label>
                    <button className="secondary-button" disabled={p.busy}>保存信息</button>
                  </form>
                  <div className="row-actions">
                    <button type="button" className="text-button" onClick={scope.is_archived ? p.onToggleArchive : p.onRequestArchive}>
                      {scope.is_archived ? "恢复知识库" : "归档知识库"}
                    </button>
                    {scope.is_archived && !p.documents.length && <button type="button" className="text-button danger-action"
                      onClick={p.onRequestDelete}>永久删除空知识库</button>}
                  </div>
                </details>}
              </section>
              {p.source && <EvidencePane title="文档原文">
                <DocumentSourcePanel source={p.source} versions={p.sourceVersions} busy={p.busy}
                  onVersion={p.onSourceVersion} onClose={p.onCloseSource}
                  onReindex={!scope.is_archived && canManage ? p.onReindex : undefined} />
              </EvidencePane>}
            </div>}
          </div>
        </>}
      </div>
    </div>
  </section>;
}

export function KnowledgeCreateForm({ onCreate, busy }: { onCreate: (event: FormEvent<HTMLFormElement>) => void; busy: boolean }) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="primary-button knowledge-create-trigger" onClick={() => setOpen(true)}>
      <Plus size={15} aria-hidden="true" />创建知识库
    </button>
    <Dialog open={open} onOpenChange={setOpen} title="创建知识库" description="创建后即可上传文档、构建图谱并用于分析。">
      <form className="knowledge-create-inline" onSubmit={(event) => { onCreate(event); setOpen(false); }}>
        <label>知识库名称<input name="name" maxLength={160} required /></label>
        <label>用途说明<input name="description" aria-label="知识库描述" /></label>
        <div className="knowledge-create-actions">
          <button className="primary-button" type="submit" disabled={busy}>创建</button>
          <button type="button" className="text-button" onClick={() => setOpen(false)}>取消</button>
        </div>
      </form>
    </Dialog>
  </>;
}
