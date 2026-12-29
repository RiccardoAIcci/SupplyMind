import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { BookOpen } from "lucide-react";
import { NAV_ITEMS, NAV_PATHS as paths } from "../../app/navigation";
import type { Citation, Document, DocumentSource, DocumentVersion, KnowledgeBase, KnowledgeDetail, OrganizationSummary } from "../../app/domain-types";
import { canAccessNav } from "../../app/route-registry";
import { AppShell } from "../../components/AppShell";
import { ConfirmDialog, ErrorState } from "../../design-system/primitives";
import { API_BASE, apiRequest, clearStoredSession } from "../../services/api";
import { readCachedOrganization, writeCachedOrganization } from "../../services/session-cache";
import { KnowledgeBasePage, KnowledgeCreateForm, type KnowledgeMode } from "./KnowledgeBasePage";
import { KnowledgeGraphPanel } from "./KnowledgeGraphPanel";
import { OntologyPanel } from "./OntologyPanel";
import type { DocumentTaskRow } from "./DocumentTaskList";

type Metadata = { metric_name: string; metric_definition: string; metric_formula: string; metric_unit: string; applicable_factories: string[]; applicable_product_lines: string[]; effective_from: string | null };

export function KnowledgeRoute() {
  const nav = useNavigate();
  const [params, setParams] = useSearchParams();
  const requestedLibraryId = params.get("kb");
  const requestedMode = params.get("tab");
  const mode: KnowledgeMode = requestedMode === "graph" || requestedMode === "search" || requestedMode === "ontology" ? requestedMode : "documents";
  const [token, setToken] = useState(() => localStorage.getItem("supplymind_token") || "");
  const [organization, setOrganization] = useState<OrganizationSummary | null>(() => readCachedOrganization(token));
  const [items, setItems] = useState<KnowledgeBase[]>([]);
  const [documents, setDocuments] = useState<Document[]>([]);
  const [filter, setFilter] = useState({ name: "", status: "" });
  const [nameInput, setNameInput] = useState("");
  const [page, setPage] = useState(1);
  const pageSize = 10;
  const [hasMore, setHasMore] = useState(false);
  const [detail, setSelected] = useState<KnowledgeDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [detailRevision, setDetailRevision] = useState(0);
  const [listLoading, setListLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [citations, setCitations] = useState<Citation[]>([]);
  const [searched, setSearched] = useState(false);
  const [query, setQuery] = useState("");
  const [source, setSource] = useState<DocumentSource | null>(null);
  const [sourceVersions, setSourceVersions] = useState<DocumentVersion[]>([]);
  const [activeAction, setActiveAction] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [archiveTarget, setArchiveTarget] = useState<KnowledgeDetail | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<KnowledgeDetail | null>(null);
  const [documentAction, setDocumentAction] = useState<{ document: DocumentTaskRow; kind: "archive" | "delete" } | null>(null);
  const api = useCallback(<T,>(path: string, init?: RequestInit) => apiRequest<T>(API_BASE, token, path, init, localStorage.getItem("supplymind_refresh") || undefined, (access, refresh) => { setToken(access); localStorage.setItem("supplymind_token", access); localStorage.setItem("supplymind_refresh", refresh); }), [token]);
  const selectedId = requestedLibraryId || items[0]?.id;
  const selected = detail?.id === selectedId ? detail : null;
  const scope = useRef(selectedId);
  const sourceRequest = useRef(0);
  scope.current = selectedId;
  const canManage = ["org_admin", "platform_admin"].includes(organization?.role ?? "");
  const allowed = canAccessNav("知识库", organization?.role, null);
  const load = useCallback(async (signal?: AbortSignal) => {
    setLoadError("");
    const query = new URLSearchParams({ page: String(page), page_size: String(pageSize) });
    if (filter.name) query.set("name", filter.name);
    if (filter.status) query.set("status", filter.status);
    // Read the role first so viewers never issue forbidden knowledge-base calls.
    const org = await api<OrganizationSummary>("/organization", { signal });
    if (signal?.aborted) return;
    setOrganization(org);
    writeCachedOrganization(org, token);
    if (!canAccessNav("知识库", org.role, null)) {
      setItems([]);
      setHasMore(false);
      return;
    }
    const knowledge = await api<KnowledgeBase[]>(`/knowledge-bases?${query}`, { signal });
    if (signal?.aborted) return;
    setItems(knowledge); setHasMore(knowledge.length === pageSize);
  }, [api, filter, page, pageSize]);
  useEffect(() => {
    setLoadError("");
    const timer = window.setTimeout(() => {
      setFilter((current) => current.name === nameInput ? current : { ...current, name: nameInput });
      setPage(1);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [nameInput]);
  useEffect(() => {
    if (!token) { nav("/"); return; }
    const controller = new AbortController();
    setListLoading(true);
    void load(controller.signal).catch((error) => {
      if (!controller.signal.aborted) setLoadError(error instanceof Error ? error.message : "知识库读取失败");
    }).finally(() => { if (!controller.signal.aborted) setListLoading(false); });
    return () => controller.abort();
  }, [load, nav, token]);
  useEffect(() => {
    sourceRequest.current += 1;
    setCitations([]);
    setSearched(false);
    setSource(null);
    setSourceVersions([]);
    setQuery("");
  }, [selectedId]);
  useEffect(() => {
    setDetailError("");
    if (!token || !selectedId || !allowed) {
      setDetailLoading(false);
      return;
    }
    const controller = new AbortController();
    const id = encodeURIComponent(selectedId);
    setDetailLoading(true);
    void Promise.all([
      api<KnowledgeDetail>(`/knowledge-bases/${id}`, { signal: controller.signal }),
      api<Document[]>(`/knowledge-bases/${id}/documents?page=1&page_size=200`, { signal: controller.signal }),
    ]).then(([next, listed]) => {
      if (controller.signal.aborted) return;
      setSelected(next);
      setDocuments(listed);
    }).catch((error) => {
      if (controller.signal.aborted) return;
      setSelected(null);
      setDocuments([]);
      setDetailError(error instanceof Error ? error.message : "知识库详情读取失败");
    }).finally(() => { if (!controller.signal.aborted) setDetailLoading(false); });
    return () => controller.abort();
  }, [api, allowed, detailRevision, selectedId, token]);
  const pendingIds = documents.filter((document) =>
    document.knowledge_base_id === selectedId && ["queued", "processing"].includes(document.status)
  ).map((document) => document.id).join(",");
  useEffect(() => {
    if (!token || !pendingIds) return;
    const controller = new AbortController();
    let timer: number | undefined;
    const refresh = async () => {
      try {
        const next = await Promise.all(pendingIds.split(",").map((id) => api<Document>(`/documents/${id}`, { signal: controller.signal })));
        if (!controller.signal.aborted) setDocuments((current) =>
          current.map((document) => next.find((item) => item.id === document.id) || document));
      } catch { /* Keep the last confirmed state and retry with the next poll. */ }
      if (!controller.signal.aborted) timer = window.setTimeout(() => void refresh(), 2500);
    };
    timer = window.setTimeout(() => void refresh(), 2500);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [api, pendingIds, token]);
  const refreshSelected = async () => {
    await load();
    setDetailRevision((revision) => revision + 1);
  };
  const switchLibrary = (id: string, tab = mode) => {
    setNotice("");
    setParams({ kb: id, ...(tab === "documents" ? {} : { tab }) });
  };
  const switchMode = (tab: KnowledgeMode) => {
    if (!selectedId) return;
    const updated = new URLSearchParams(params);
    updated.set("kb", selectedId);
    if (tab === "documents") updated.delete("tab");
    else updated.set("tab", tab);
    setParams(updated);
  };
  const openSource = async (document: DocumentTaskRow, version?: number) => {
    const request = ++sourceRequest.current;
    setActiveAction(`document:${document.id}:source`);
    try {
      const suffix = version === undefined ? "" : `?version=${version}`;
      const [next, versions] = await Promise.all([
        api<DocumentSource>(`/knowledge-bases/${document.knowledge_base_id}/documents/${document.id}/source${suffix}`),
        api<DocumentVersion[]>(`/documents/${document.id}/versions`),
      ]);
      if (request === sourceRequest.current && scope.current === document.knowledge_base_id) {
        setSource(next);
        setSourceVersions(versions);
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "文档原文读取失败");
    } finally {
      setActiveAction(null);
    }
  };
  const reindex = async (id: string) => {
    setActiveAction(`document:${id}:reindex`);
    try {
      const next = await api<Document>(`/documents/${id}/reindex`, { method: "POST" });
      setDocuments((current) => current.map((document) => document.id === id ? next : document));
      setSource(null);
      setNotice("索引重建请求已提交，可在文档列表查看状态。");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "无法提交索引重建");
    } finally {
      setActiveAction(null);
    }
  };
  const create = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    setActiveAction("knowledge:create");
    try {
      const created = await api<KnowledgeDetail>("/knowledge-bases", { method: "POST",
        body: JSON.stringify({ name: form.get("name"), description: form.get("description") || "" }) });
      formElement.reset();
      setNameInput("");
      setFilter({ name: "", status: "" });
      setPage(1);
      switchLibrary(created.id, "documents");
      setNotice("知识库已创建");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "创建失败");
    } finally {
      setActiveAction(null);
    }
  };
  const upload = async (event: FormEvent<HTMLFormElement>, id: string) => {
    event.preventDefault();
    const formElement = event.currentTarget;
    const file = new FormData(formElement).get("file");
    if (!(file instanceof File) || !file.name) {
      setNotice("请选择要入库的文档或媒体");
      return;
    }
    setActiveAction(`knowledge:${id}:upload`);
    try {
      const body = new FormData();
      body.append("file", file);
      const document = await api<Document>(`/knowledge-bases/${id}/documents`, { method: "POST", body });
      if (scope.current === id) setDocuments((current) => [document, ...current.filter((item) => item.id !== document.id)]);
      formElement.reset();
      setNotice("文档已进入摄取队列。");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "文档上传失败");
    } finally {
      setActiveAction(null);
    }
  };
  const replace = async (document: DocumentTaskRow, file: File) => { if (!document.knowledge_base_id) return; setActiveAction(`document:${document.id}:replace`); try { const body = new FormData(); body.append("file", file); body.append("replace_document_id", document.id); const updated = await api<Document>(`/knowledge-bases/${document.knowledge_base_id}/documents`, { method: "POST", body }); setDocuments((current) => [updated, ...current.filter((item) => item.id !== document.id)]); setNotice("新版本已进入摄取队列。"); } catch (error) { setNotice(error instanceof Error ? error.message : "文档替换失败"); throw error; } finally { setActiveAction(null); } };
  const update = async (event: FormEvent<HTMLFormElement>) => { event.preventDefault(); if (!selected) return; const form = new FormData(event.currentTarget); setActiveAction(`knowledge:${selected.id}:save`); try { const updated = await api<KnowledgeDetail>(`/knowledge-bases/${selected.id}`, { method: "PATCH", body: JSON.stringify({ name: form.get("name"), description: form.get("description") || "" }) }); setSelected(updated); await load(); setNotice("知识库信息已保存"); } catch (error) { setNotice(error instanceof Error ? error.message : "知识库更新失败"); } finally { setActiveAction(null); } };
  const toggleArchive = async (target: KnowledgeDetail) => { setActiveAction(`knowledge:${target.id}:archive`); try { const updated = await api<KnowledgeDetail>(`/knowledge-bases/${target.id}/archive`, { method: "POST" }); setSelected((current) => current?.id === target.id ? updated : current); setArchiveTarget(null); await load(); setNotice(updated.is_archived ? "知识库已归档，不能用于新的分析。" : "知识库已恢复。"); } catch (error) { setNotice(error instanceof Error ? error.message : "知识库状态更新失败"); } finally { setActiveAction(null); } };
  const removeKnowledge = async () => { if (!deleteTarget) return; const target = deleteTarget; setActiveAction(`knowledge:${target.id}:delete`); try { await api(`/knowledge-bases/${target.id}`, { method: "DELETE" }); setItems((current) => current.filter((item) => item.id !== target.id)); setDocuments([]); setSelected(null); setDeleteTarget(null); setParams({}); await load(); setNotice("知识库已永久删除。"); } catch (error) { setNotice(error instanceof Error ? error.message : "知识库删除失败"); } finally { setActiveAction(null); } };
  const search = async (event: FormEvent) => {
    event.preventDefault();
    if (!selected || !query.trim()) return;
    const id = selected.id;
    setNotice("");
    setCitations([]);
    setSearched(false);
    setActiveAction(`knowledge:${id}:search`);
    try {
      const result = await api<{ results: Citation[] }>(`/knowledge-bases/${id}/search`, {
        method: "POST", body: JSON.stringify({ query, limit: 5 }),
      });
      if (scope.current === id) {
        setCitations(result.results);
        setSearched(true);
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "检索失败");
    } finally {
      setActiveAction(null);
    }
  };
  const taskAction = async (taskId: string, action: "retry" | "cancel") => { setActiveAction(`task:${taskId}:${action}`); try { await api(`/ingestion-tasks/${taskId}/${action}`, { method: "POST" }); await refreshSelected(); setNotice(action === "retry" ? "摄取任务已重新排队。" : "摄取任务已取消。"); } catch (error) { setNotice(error instanceof Error ? error.message : "任务操作失败"); } finally { setActiveAction(null); } };
  const updateMetadata = async (document: DocumentTaskRow, metadata: Metadata) => { const updated = await api<Document>(`/documents/${document.id}/metadata`, { method: "PATCH", body: JSON.stringify(metadata) }); setDocuments((current) => current.map((item) => item.id === updated.id ? updated : item)); setNotice("指标口径已保存。"); };
  const executeDocumentAction = async () => { if (!documentAction) return; const { document, kind } = documentAction; setActiveAction(`document:${document.id}:${kind}`); try { if (kind === "archive") await api(`/documents/${document.id}/archive`, { method: "POST" }); else await api(`/documents/${document.id}`, { method: "DELETE" }); setDocumentAction(null); await refreshSelected(); setNotice(kind === "archive" ? (document.is_archived ? "文档已恢复。" : "文档已归档。") : "文档已删除。"); } catch (error) { setNotice(error instanceof Error ? error.message : "文档操作失败"); } finally { setActiveAction(null); } };
  const refresh = () => void refreshSelected().catch((error) => setNotice(error instanceof Error ? error.message : "知识库读取失败"));
  const retryLoad = () => {
    setLoadError("");
    setListLoading(true);
    void load().catch((error) => setLoadError(error instanceof Error ? error.message : "知识库读取失败"))
      .finally(() => setListLoading(false));
  };
  const roleKnown = organization !== null;
  const denied = roleKnown && !allowed;
  const visibleDocuments = documents.filter((document) => document.knowledge_base_id === selectedId);
  const graph = selected && !selected.is_archived && ["analyst", "org_admin", "platform_admin"].includes(organization?.role ?? "")
    ? <KnowledgeGraphPanel key={selected.id} api={api} knowledgeBaseId={selected.id} canRebuild={canManage} />
    : undefined;
  const ontology = selected
    ? <OntologyPanel key={selected.id} api={api} knowledgeBaseId={selected.id} />
    : undefined;
  const libraryControls = <>
        <div className="knowledge-library-filters">
          <input type="search" value={nameInput} placeholder="按名称筛选" aria-label="按知识库名称筛选"
            onChange={(event) => setNameInput(event.target.value)} />
          <select value={filter.status} aria-label="按知识库状态筛选"
            onChange={(event) => { setPage(1); setFilter({ ...filter, status: event.target.value }); }}>
            <option value="">启用</option><option value="archived">已归档</option>
          </select>
        </div>
        <div className="knowledge-library-list">
          {items.map((item) => <button key={item.id} type="button" aria-current={selectedId === item.id ? "true" : undefined}
            onClick={() => switchLibrary(item.id)}>
            <BookOpen size={15} aria-hidden="true" /><span>{item.name}</span>
          </button>)}
          {!items.length && !listLoading && <p className="detail-hint">当前范围没有知识库。</p>}
        </div>
        {(page > 1 || hasMore) && <div className="knowledge-library-paging" aria-label="知识库分页">
          <button type="button" className="text-button" disabled={page === 1 || listLoading} onClick={() => setPage(page - 1)}>上一页</button>
          <span>第 {page} 页</span>
          <button type="button" className="text-button" disabled={!hasMore || listLoading} onClick={() => setPage(page + 1)}>下一页</button>
        </div>}
        {canManage && <KnowledgeCreateForm onCreate={(event) => void create(event)} busy={Boolean(activeAction)} />}
  </>;
  return <AppShell nav="知识库" items={NAV_ITEMS.filter((item) => canAccessNav(item, organization?.role, null))} organizationName={organization?.name} busy={Boolean(activeAction)} onNavigate={(item) => nav(paths[item])} onRefresh={refresh} onLogout={() => { clearStoredSession(); nav("/"); }}>
    {notice && <p className="form-notice" role="status">{notice}</p>}
    {loadError
      ? <ErrorState title="无法读取知识库" description={loadError} retry={retryLoad} />
      : denied
        ? <section className="access-denied"><h1>无权限访问知识库</h1><p>仅分析师或组织管理员可查看知识库与文档。</p></section>
        : !roleKnown && listLoading
          ? <p className="detail-hint" role="status">正在读取知识库权限…</p>
          : <KnowledgeBasePage graph={graph} ontology={ontology} documents={visibleDocuments} busy={Boolean(activeAction)}
      loading={detailLoading || (!selectedId && listLoading)} error={detailError} onReload={refresh}
      libraries={<aside className="knowledge-libraries" aria-label="知识库切换" aria-busy={listLoading}>
        <h2>知识库列表</h2>{libraryControls}
      </aside>}
      onUpload={upload} onAnalyze={() => selected && nav(`/analysis?kb=${encodeURIComponent(selected.id)}`)}
      selected={selected} mode={mode} setMode={switchMode}
      onToggleArchive={() => selected && void toggleArchive(selected)} onRequestArchive={() => setArchiveTarget(selected)}
      onRequestDelete={() => setDeleteTarget(selected)} onUpdate={(event) => void update(event)}
      query={query} setQuery={setQuery} onSearch={(event) => void search(event)} searched={searched} citations={citations} role={organization?.role}
      onSource={(document) => void openSource(document)} onRetry={(id) => void taskAction(id, "retry")}
      onCancel={(id) => void taskAction(id, "cancel")} onArchiveDocument={(document) => setDocumentAction({ document, kind: "archive" })}
      onDeleteDocument={(document) => setDocumentAction({ document, kind: "delete" })} onReplace={replace} onMetadata={updateMetadata}
      source={source && visibleDocuments.some(({ id }) => id === source.document_id) ? source : null} sourceVersions={sourceVersions}
      onSourceVersion={(version) => { const document = visibleDocuments.find((item) => item.id === source?.document_id); if (document) void openSource(document, version); }}
      onReindex={() => { if (source) void reindex(source.document_id); }}
      onCloseSource={() => { sourceRequest.current += 1; setSource(null); }} />}
    <ConfirmDialog open={Boolean(archiveTarget)} onOpenChange={(open) => { if (!open) setArchiveTarget(null); }}
      title="归档这个知识库？" description={archiveTarget ? `“${archiveTarget.name}”归档后不能用于新的分析，已有文档与审计记录会保留，且可随时恢复。` : ""}
      confirmLabel="确认归档" onConfirm={() => { if (archiveTarget && !activeAction) void toggleArchive(archiveTarget); }} />
    <ConfirmDialog open={Boolean(deleteTarget)} onOpenChange={(open) => { if (!open) setDeleteTarget(null); }}
      title="永久删除这个空知识库？" description={deleteTarget ? `“${deleteTarget.name}”已归档且不包含任何文档。确认后将永久删除，无法恢复。` : ""}
      confirmLabel="确认永久删除" onConfirm={() => { if (deleteTarget && !activeAction) void removeKnowledge(); }} />
    <ConfirmDialog open={Boolean(documentAction)} onOpenChange={(open) => { if (!open) setDocumentAction(null); }}
      title={documentAction?.kind === "delete" ? "删除这个文档？" : documentAction?.document.is_archived ? "恢复这个文档？" : "归档这个文档？"}
      description={documentAction ? (documentAction.kind === "delete" ? `“${documentAction.document.filename}”将被永久删除，无法恢复。` : "归档文档不会删除原始版本，可在需要时恢复。") : ""}
      confirmLabel={documentAction?.kind === "delete" ? "确认删除" : documentAction?.document.is_archived ? "确认恢复" : "确认归档"}
      onConfirm={() => { if (documentAction && !activeAction) void executeDocumentAction(); }} />
  </AppShell>;
}
