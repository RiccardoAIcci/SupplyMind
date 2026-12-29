import { BookOpen, Boxes, ChartNoAxesColumn, ChevronRight, Database, Paperclip, Play, ShieldCheck, Sparkles, Truck, X } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button, Select } from "../../design-system/primitives";
import "./composer.css";

export type AnalysisResource = { id: string; name: string; status?: string; allowed_tables?: string[]; document_count?: number };
export const isQueryable = (source: AnalysisResource) =>
  source.status === "active" && Boolean(source.allowed_tables?.length);

export function selectedResource(requested: string | null, options: AnalysisResource[]) {
  if (requested !== null) return options.some(option => option.id === requested) ? requested : "";
  return options.length === 1 ? options[0].id : "";
}

export function questionIssue(text: string) {
  const length = Array.from(text.trim()).length;
  if (!length) return "请输入分析问题。";
  if (length < 5) return "问题至少需要 5 个字符。";
  if (length > 4000) return "问题最多可输入 4,000 个字符。";
  return "";
}

export type AnalysisComposerProps = {
  question: string;
  setQuestion: (value: string) => void;
  loading: boolean;
  onSubmit: (event: FormEvent) => void;
  sources?: AnalysisResource[];
  knowledgeBases?: AnalysisResource[];
  sourceId?: string;
  knowledgeBaseId?: string;
  setSourceId?: (value: string) => void;
  setKnowledgeBaseId?: (value: string) => void;
  sourceLoading?: boolean;
  libraryLoading?: boolean;
  sourceError?: string;
  libraryError?: string;
  scopeChanged?: boolean;
  retryResources?: () => void;
  attachment?: File | null;
  setAttachment?: (file: File | null) => void;
  attachmentStatus?: string;
};

const prompts = [
  { icon: Truck, label: "供应商交付", question: "哪些供应商的准时交付率最低？" },
  { icon: ChartNoAxesColumn, label: "生产达成", question: "近 30 天各工厂的生产达成率如何？" },
  { icon: Boxes, label: "库存风险", question: "哪些物料当前存在缺货风险？" },
] as const;

export function AnalysisComposer(p: AnalysisComposerProps) {
  const input = useRef<HTMLTextAreaElement>(null);
  const [preview, setPreview] = useState("");
  const fileError = p.attachment && (!/\.(png|jpe?g)$/i.test(p.attachment.name) || p.attachment.size > 20 * 1024 * 1024)
    ? "请选择 20 MiB 以内的 PNG 或 JPEG 图片。" : "";
  useEffect(() => {
    if (!p.attachment || fileError) { setPreview(""); return; }
    const url = URL.createObjectURL(p.attachment);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [p.attachment, fileError]);

  const sources = (p.sources || []).filter(isQueryable);
  const libraries = p.knowledgeBases || [];
  const hasSource = sources.some(source => source.id === p.sourceId);
  const hasLibrary = libraries.some(library => library.id === p.knowledgeBaseId);
  const missing = [!hasSource && "数据源", !hasLibrary && "知识库"].filter(Boolean).join("和");
  const textIssue = questionIssue(p.question);
  let reason = textIssue;
  if (missing) reason = `请先选择${missing}。`;
  if (!sources.length || !libraries.length) reason = "当前分析范围尚未就绪。";
  if (p.scopeChanged && missing) reason = "原选资源已不可用，请重新选择。";
  if (p.sourceError || p.libraryError) reason = "请重新加载分析范围。";
  if (p.sourceLoading || p.libraryLoading) reason = "正在读取分析范围…";
  if (fileError) reason = fileError;
  const canSubmit = !reason && !p.loading;
  const fieldIssue = Boolean(p.question.trim() && textIssue && reason !== textIssue);

  return <div className="analysis-draft">
    <header className="draft-header">
      <div className="draft-headline">
        <span className="draft-emblem" aria-hidden="true">
          <svg viewBox="0 0 40 40" width="40" height="40" focusable="false">
            <rect width="40" height="40" rx="11" fill="#0f172a" />
            <g fill="none" stroke="#fff" strokeOpacity=".42" strokeWidth="1.3" strokeLinecap="round">
              <path d="M11.4 26.6 19.5 15.4M19.5 15.4 27.6 21.4M11.4 26.6 27.6 21.4" />
            </g>
            <g fill="#fff">
              <circle cx="11.4" cy="26.6" r="2.5" fillOpacity=".95" />
              <circle cx="19.5" cy="15.4" r="2.1" fillOpacity=".82" />
              <circle cx="27.6" cy="21.4" r="2.1" fillOpacity=".82" />
            </g>
            <path d="m27.8 8.8.86 2.12 2.12.86-2.12.86-.86 2.12-.86-2.12-2.12-.86 2.12-.86Z" fill="#fff" fillOpacity=".92" />
          </svg>
        </span>
        <div className="draft-heading-copy">
          <h2>新建分析</h2>
          <p className="draft-subtitle">多源查数 · 知识溯源</p>
        </div>
      </div>
      <ol className="draft-steps" aria-label="分析步骤">
        <li><Database size={12} aria-hidden="true" /><span>选库</span></li>
        <li><Sparkles size={12} aria-hidden="true" /><span>提问</span></li>
        <li><ShieldCheck size={12} aria-hidden="true" /><span>溯源</span></li>
      </ol>
    </header>
    <form className="draft-form" onSubmit={event => {
      if (canSubmit) p.onSubmit(event);
      else event.preventDefault();
    }}>
      <fieldset className="draft-scope">
        <legend className="sr-only">分析范围</legend>
        <div className="draft-pickers">
          <div className="draft-field">
            <label htmlFor="analysis-source"><span className="draft-field-icon"><Database size={13} aria-hidden="true" /></span>数据源</label>
            <Select aria-label="数据源" id="analysis-source" required value={hasSource ? p.sourceId : ""}
              disabled={p.loading || p.sourceLoading || !sources.length || Boolean(p.sourceError)}
              onChange={event => p.setSourceId?.(event.target.value)}>
              <option value="">{p.sourceLoading ? "正在读取…" : p.sourceError ? "读取失败" : sources.length ? "选择可查询的数据源" : "暂无可查询的数据源"}</option>
              {sources.map(source => <option key={source.id} value={source.id}>{source.name}</option>)}
            </Select>
            {p.sourceError && <p className="draft-resource-error" role="alert">数据源读取失败：{p.sourceError}</p>}
            {!p.sourceLoading && !p.sourceError && !sources.length && <p className="draft-resource-note">需要已启用且有可查询表的数据源。<a href="/data-sources">查看数据源</a></p>}
          </div>
          <div className="draft-field">
            <label htmlFor="analysis-knowledge-base"><span className="draft-field-icon"><BookOpen size={13} aria-hidden="true" /></span>知识库</label>
            <Select aria-label="知识库" id="analysis-knowledge-base" required value={hasLibrary ? p.knowledgeBaseId : ""}
              disabled={p.loading || p.libraryLoading || !libraries.length || Boolean(p.libraryError)}
              onChange={event => p.setKnowledgeBaseId?.(event.target.value)}>
              <option value="">{p.libraryLoading ? "正在读取…" : p.libraryError ? "读取失败" : libraries.length ? "选择用于检索原文的知识库" : "暂无可用知识库"}</option>
              {libraries.map(base => <option key={base.id} value={base.id}>{base.name}{base.document_count != null && `（${base.document_count} 篇文档）`}</option>)}
            </Select>
            {p.libraryError && <p className="draft-resource-error" role="alert">知识库读取失败：{p.libraryError}</p>}
            {!p.libraryLoading && !p.libraryError && !libraries.length && <p className="draft-resource-note">组织内尚无可用知识库。<a href="/knowledge">查看知识库</a></p>}
          </div>
        </div>
        {(p.sourceError || p.libraryError) && p.retryResources && <Button type="button" tone="secondary" className="draft-retry" onClick={p.retryResources}>重新加载分析范围</Button>}
      </fieldset>
      <div className="draft-question">
        <label htmlFor="analysis-question"><Sparkles size={14} aria-hidden="true" />分析问题</label>
        <textarea ref={input} id="analysis-question" name="question" rows={3} required value={p.question}
          disabled={p.loading} aria-invalid={p.question.trim() && textIssue ? true : undefined} aria-describedby={fieldIssue ? "draft-question-issue" : "draft-submit-help"}
          placeholder="输入要核实的问题，可注明工厂、指标和时间范围…"
          onChange={event => p.setQuestion(event.target.value)} onKeyDown={event => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
              event.preventDefault();
              if (canSubmit && !event.repeat) event.currentTarget.form?.requestSubmit();
              else if (!hasSource && sources.length && !p.sourceLoading) document.getElementById("analysis-source")?.focus();
              else if (!hasLibrary && libraries.length && !p.libraryLoading) document.getElementById("analysis-knowledge-base")?.focus();
            }
          }} />
        <div className="draft-input-tools">
          {p.setAttachment && <label className="draft-attach"><Paperclip size={14} aria-hidden="true" /><span>附图提问</span>
            <input type="file" aria-label="附图提问" accept=".png,.jpg,.jpeg" disabled={p.loading}
              onChange={event => {
                const file = event.target.files?.[0];
                if (file) p.setAttachment?.(file);
                event.currentTarget.value = "";
              }} />
          </label>}
          <div className="draft-keys">
            <span><kbd>Enter</kbd> 发送</span>
            <span className="draft-keys-dot" aria-hidden="true">·</span>
            <span><kbd>Shift+Enter</kbd> 换行</span>
          </div>
        </div>
        {fieldIssue && <p className="draft-resource-error" id="draft-question-issue">{textIssue}</p>}
      </div>
      {p.attachment && <div className="draft-file-row">
        {!fileError && preview && <img src={preview} alt="所选提问图片预览" />}
        <span>{p.attachment.name}</span>
        <Button type="button" tone="secondary" aria-label="移除图片" title="移除图片" disabled={p.loading} onClick={() => p.setAttachment?.(null)}><X size={16} aria-hidden="true" /></Button>
      </div>}
      <div className="draft-actions">
        <span id="draft-submit-help" role="status">{p.attachmentStatus || (p.loading ? "正在提交问题…" : reason)}</span>
        <Button type="submit" disabled={!canSubmit} aria-describedby="draft-submit-help">
          <Play size={15} aria-hidden="true" />{p.loading ? "分析中…" : "开始分析"}
        </Button>
      </div>
    </form>
    {!p.loading && <section className="draft-examples" aria-label="问题示例">
      <h3>常用提问</h3>
      <div>{prompts.map(({ icon: Icon, label, question }) => <Button type="button" tone="secondary" key={label} title={question} className="draft-example"
        onClick={() => { p.setQuestion(question); input.current?.focus(); }}>
        <span className="draft-example-icon"><Icon size={18} aria-hidden="true" /></span>
        <span className="draft-example-copy"><strong>{label}</strong><small>{question}</small></span>
        <ChevronRight className="draft-example-chevron" size={15} aria-hidden="true" />
      </Button>)}</div>
    </section>}
  </div>;
}
