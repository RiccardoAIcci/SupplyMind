import { AnalysisFailure } from "./AnalysisFailure";
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type FormEvent, type SetStateAction } from "react";
import { Link, UNSAFE_NavigationContext, useLocation, useNavigate, useSearchParams, type Location } from "react-router-dom";
import { ArrowUpRight, ChevronDown, FileText, History, MessagesSquare, Plus } from "lucide-react";
import { NAV_ITEMS, NAV_PATHS } from "../../app/navigation";
import { canAccessNav } from "../../app/route-registry";
import { AppShell } from "../../components/AppShell";
import { ConfirmDialog } from "../../design-system/primitives";
import { API_BASE, ApiError, apiRequest, clearStoredSession } from "../../services/api";
import { readCachedOrganization, writeCachedOrganization } from "../../services/session-cache";
import { readSseResponse, type SseEvent } from "../../services/sse";
import type {
  AgentStep,
  AnalysisResult,
  AnalysisRun,
  ImageAttachment,
  KnowledgeBase,
  OrganizationSummary,
  Source,
} from "../../app/domain-types";
import { AnalysisPanel } from "./AnalysisPanel";
import { isQueryable, questionIssue, selectedResource } from "./AnalysisComposer";
import { AnalysisHistory, isRunDeletionBlocked, type AnalysisHistoryRow } from "./AnalysisHistory";
import { AnalysisRunDetail } from "./AnalysisRunDetail";
import { freshSnapshot, isActiveStatus, isTerminalStatus, mergeAnalysisEvent, type StreamSnapshot } from "./analysis-stream";
import "./analysis-workspace.css";

type ResourceList<T> = { items: T[]; loading: boolean; error: string };
type TurnMessage = { role: string; content: string; metadata?: { analysis_run_id?: string } };
type StreamRequest = { run: AnalysisRun } | {
  retryOf: string;
  controller: AbortController;
  onAccepted: (id: string) => void;
  onRejected: (cause: unknown) => void;
};

const historyPageSize = 10;
const writerRoles = ["analyst", "org_admin", "platform_admin"];

function keepTerminalRun(previous: AnalysisRun | undefined, next: AnalysisRun) {
  return previous && isTerminalStatus(previous.status) && !isTerminalStatus(next.status) ? previous : next;
}

function resolveRun(detail: AnalysisRun | undefined, listed: AnalysisRun | undefined, stream?: StreamSnapshot) {
  // A terminal observation wins over an older running response for the same run.
  const run = detail ? keepTerminalRun(listed, detail) : listed;
  if (!run || !stream) return run;
  if (isTerminalStatus(run.status)) {
    return run.status === stream.status && !run.error_message && stream.error ? { ...run, error_message: stream.error } : run;
  }
  return { ...run, status: stream.status, error_message: stream.error };
}

function reconcileSnapshots(current: Record<string, StreamSnapshot>, runs: AnalysisRun[]) {
  let next = current;
  for (const run of runs) {
    const snapshot = current[run.id];
    if (!snapshot || isTerminalStatus(snapshot.status)) continue;
    if (isTerminalStatus(run.status)) {
      const terminal = mergeAnalysisEvent(snapshot, { event: run.status, data: {
        run_id: run.id, message: run.error_message, sql: run.sql, result: run.result, report_id: run.result?.report_id,
      } });
      next = { ...next, [run.id]: terminal };
    } else if ((run.status === "running" && snapshot.status === "queued") ||
      (run.status === "waiting_approval" && isActiveStatus(snapshot.status))) {
      next = { ...next, [run.id]: { ...snapshot, status: run.status } };
    }
  }
  return next;
}

export function AnalysisRoute() {
  const navigate = useNavigate();
  const location = useLocation();
  const { key: locationKey } = location;
  const { navigator } = useContext(UNSAFE_NavigationContext);
  const history = navigator as typeof navigator & { readonly location?: Location };
  const viewKey = useRef(locationKey);
  useLayoutEffect(() => { viewKey.current = locationKey; }, [locationKey]);
  const [searchParams, setSearchParams] = useSearchParams();
  const urlRunId = searchParams.get("run");
  const deletedRunIds = useRef(new Set<string>());
  const runId = urlRunId && !deletedRunIds.current.has(urlRunId) ? urlRunId : null;
  const presetQuestion = searchParams.get("question");
  const presetLibrary = searchParams.get("kb");
  const [token, setToken] = useState(
    () => localStorage.getItem("supplymind_token") || "",
  );
  const [sourceList, setSourceList] = useState<ResourceList<Source>>({ items: [], loading: true, error: "" });
  const [libraryList, setLibraryList] = useState<ResourceList<KnowledgeBase>>({ items: [], loading: true, error: "" });
  const sources = sourceList.items;
  const knowledgeBases = libraryList.items;
  const [sourceChoice, setSourceId] = useState<string | null>(null);
  const [libraryChoice, setKnowledgeBaseId] = useState<string | null>(presetLibrary);
  const [resourcesRevision, setResourcesRevision] = useState(0);
  const [historyError, setHistoryError] = useState("");
  const [historyLoading, setHistoryLoading] = useState(true);
  const historyRequest = useRef<AbortController | null>(null);
  const runRequest = useRef<{ id: string; abort: () => void } | null>(null);
  const streamControllers = useRef(new Map<string, AbortController>());
  const streamCursors = useRef(new Map<string, number>());
  const submissionRequest = useRef<AbortController | null>(null);
  const cancellationRequests = useRef(new Map<string, AbortController>());
  const pendingRequest = useRef<{ body: string; key: string } | null>(null);
  const uploadedImage = useRef<{ file: File; id: string } | null>(null);
  const sourceId = selectedResource(sourceChoice, sources.filter(isQueryable));
  const knowledgeBaseId = selectedResource(libraryChoice, knowledgeBases);
  useEffect(() => {
    // Keep the initially selected resource if the available list changes during editing.
    if (sourceChoice === null && sourceId) setSourceId(sourceId);
    if (libraryChoice === null && knowledgeBaseId) setKnowledgeBaseId(knowledgeBaseId);
  }, [sourceChoice, sourceId, libraryChoice, knowledgeBaseId]);
  const [question, setQuestion] = useState(presetQuestion || "");
  const [followup, setFollowup] = useState("");
  const [previous, setPrevious] = useState<{ runId: string; messages: TurnMessage[] } | null>(null);
  const [attachment, setAttachment] = useState<File | null>(null);
  const [attachmentStatus, setAttachmentStatus] = useState("");
  const [streamsByRun, setStreamsByRun] = useState<Record<string, StreamSnapshot>>({});
  const [submitting, setSubmitting] = useState(false);
  const [retryingId, setRetryingId] = useState<string>();
  const [cancellingIds, setCancellingIds] = useState<Record<string, boolean>>({});
  const [submitError, setSubmitError] = useState<{ runId: string | null; message: string } | null>(null);
  const [errorsByRun, setErrorsByRun] = useState<Record<string, string>>({});
  const [runs, setRuns] = useState<AnalysisRun[]>([]);
  const [recordedRunsById, setRecordedRunsById] = useState<Record<string, AnalysisRun>>({});
  const [trace, setTrace] = useState<{ runId: string; steps: AgentStep[] } | null>(null);
  const steps = trace?.runId === runId ? trace.steps : undefined;
  const [runLoading, setRunLoading] = useState(false);
  const [runError, setRunError] = useState<{ runId: string; message: string } | null>(null);
  const [runRevision, setRunRevision] = useState(0);
  const [organization, setOrganization] = useState<OrganizationSummary | null>(() => readCachedOrganization(token));
  const [verifiedRole, setVerifiedRole] = useState<{ token: string; role: string } | null>(null);
  const [historyExpanded, setHistoryExpanded] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; question: string } | null>(null);
  const deleting = useRef(new Set<string>());
  const [deletingIds, setDeletingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [deleteError, setDeleteError] = useState("");
  const [retryDeletedDetail, setRetryDeletedDetail] = useState<{ id: string } | null>(null);
  const detailRetry = retryDeletedDetail?.id === runId ? retryDeletedDetail : null;
  const mainHeading = useRef<HTMLHeadingElement>(null);
  const stream = runId ? streamsByRun[runId] : undefined;
  const listedRuns = new Map(runs.map(run => [run.id, run]));
  const visibleRuns = [...new Set([...listedRuns.keys(), ...Object.keys(recordedRunsById)])]
    .filter(id => !deletedRunIds.current.has(id))
    .flatMap(id => resolveRun(recordedRunsById[id], listedRuns.get(id), streamsByRun[id]) ?? [])
    .sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at))
    .filter((run, index) => index < historyPageSize || run.id === runId || isActiveStatus(run.status));
  const retrying = Boolean(runId && runId === retryingId);
  const historyRun = retrying ? undefined : visibleRuns.find(run => run.id === runId);
  const hasActiveStreams = Object.values(streamsByRun).some(snapshot => isActiveStatus(snapshot.status));
  const hasActiveRuns = hasActiveStreams || visibleRuns.some(run => isActiveStatus(run.status));
  const streamStopped = Boolean(stream && !isActiveStatus(stream.status));
  const canDelete = verifiedRole?.token === token && writerRoles.includes(verifiedRole.role);
  useEffect(() => () => {
    submissionRequest.current?.abort();
    submissionRequest.current = null;
    for (const requests of [streamControllers.current, cancellationRequests.current]) {
      requests.forEach(controller => controller.abort());
      requests.clear();
    }
  }, []);
  useEffect(() => {
    for (const [id, controller] of streamControllers.current) {
      if (!isTerminalStatus(streamsByRun[id]?.status)) continue;
      controller.abort();
      streamControllers.current.delete(id);
    }
  }, [streamsByRun]);
  const api = useCallback(
    <T,>(path: string, init?: RequestInit, read?: (response: Response) => Promise<T>) =>
      apiRequest<T>(
        API_BASE,
        token,
        path,
        init,
        localStorage.getItem("supplymind_refresh") || undefined,
        (access, refresh) => {
          setToken(access);
          localStorage.setItem("supplymind_token", access);
          localStorage.setItem("supplymind_refresh", refresh);
        },
        read,
      ),
    [token],
  );
  useEffect(() => {
    if (presetQuestion) setQuestion(presetQuestion);
    if (presetLibrary) setKnowledgeBaseId(presetLibrary);
  }, [presetQuestion, presetLibrary]);
  useEffect(() => {
    setFollowup("");
  }, [runId]);
  const conversationId = historyRun?.conversation_id;
  useEffect(() => {
    if (!runId || !conversationId) return;
    const controller = new AbortController();
    void api<TurnMessage[]>(`/conversations/${conversationId}/messages`, { signal: controller.signal }).then(messages => {
      const current = messages.findIndex(message => message.metadata?.analysis_run_id === runId);
      const preceding = current < 1 ? [] : messages.slice(0, current - 1);
      if (!controller.signal.aborted) setPrevious({
        runId, messages: preceding.filter(message => message.role === "user" || message.role === "assistant").slice(-8),
      });
    }).catch(() => undefined);
    return () => controller.abort();
  }, [api, conversationId, runId, streamStopped]);
  const refreshRuns = useCallback(async (silent = false) => {
    historyRequest.current?.abort();
    const controller = new AbortController();
    historyRequest.current = controller;
    if (!silent) setHistoryLoading(true);
    try {
      const response = await api<AnalysisRun[]>("/analyses?page=1&page_size=10", { signal: controller.signal });
      if (controller.signal.aborted) return;
      const next = response.filter(run => !deletedRunIds.current.has(run.id));
      setRuns(previous => next.map(run => keepTerminalRun(previous.find(saved => saved.id === run.id), run)));
      setStreamsByRun(current => reconcileSnapshots(current, next));
      setHistoryError("");
    } catch (cause) {
      if (!controller.signal.aborted && !silent) setHistoryError(cause instanceof Error ? cause.message : "无法读取会话历史");
    } finally {
      if (!controller.signal.aborted) {
        historyRequest.current = null;
        setHistoryLoading(false);
      }
    }
  }, [api]);
  useEffect(() => {
    if (!token) {
      navigate("/");
      return;
    }
    const controller = new AbortController();
    void api<OrganizationSummary>("/organization", { signal: controller.signal })
      .then(org => {
        if (controller.signal.aborted) return;
        setOrganization(org);
        setVerifiedRole({ token, role: org.role });
        writeCachedOrganization(org, token);
      })
      .catch(() => { if (!controller.signal.aborted) setVerifiedRole(null); });
    void refreshRuns();
    return () => { controller.abort(); historyRequest.current?.abort(); };
  }, [api, navigate, refreshRuns, token]);
  useEffect(() => {
    if (!token || !hasActiveRuns) return;
    const timer = window.setInterval(() => {
      if (!historyRequest.current) void refreshRuns(true);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [hasActiveRuns, refreshRuns, token]);
  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    const options = { signal: controller.signal };
    async function load<T>(request: Promise<T[]>, updateList: Dispatch<SetStateAction<ResourceList<T>>>) {
      updateList(previous => ({ ...previous, loading: true, error: "" }));
      try {
        const items = await request;
        if (!controller.signal.aborted) updateList({ items, loading: false, error: "" });
      } catch (cause) {
        if (!controller.signal.aborted) updateList({ items: [], loading: false, error: cause instanceof Error ? cause.message : "请稍后重试" });
      }
    }
    const loadLibraries = async () => {
      const all: KnowledgeBase[] = [];
      for (let page = 1; ; page++) {
        const batch = await api<KnowledgeBase[]>(`/knowledge-bases?page=${page}&page_size=100`, options);
        all.push(...batch);
        if (batch.length < 100) return all;
      }
    };
    void load(api<Source[]>("/data-sources", options), setSourceList);
    void load(loadLibraries(), setLibraryList);
    return () => controller.abort();
  }, [api, resourcesRevision, token]);
  const recordRun = useCallback((run: AnalysisRun) => {
    if (deletedRunIds.current.has(run.id)) return;
    setRecordedRunsById(current => ({ ...current, [run.id]: keepTerminalRun(current[run.id], run) }));
    setStreamsByRun(current => reconcileSnapshots(current, [run]));
  }, []);
  const setOperationError = useCallback((id: string, message: string) => {
    setErrorsByRun(current => (current[id] || "") === message ? current : { ...current, [id]: message });
  }, []);
  const resumeRunStream = useCallback(async (request: StreamRequest) => {
    let id = "run" in request ? request.run.id : undefined;
    if (id && (deletedRunIds.current.has(id) || deleting.current.has(id) ||
      streamControllers.current.has(id) || cancellationRequests.current.has(id))) return;
    const controller = "retryOf" in request ? request.controller : new AbortController();
    const { signal } = controller;
    let lastEventId = id ? streamCursors.current.get(id) ?? 0 : 0;
    let status = "run" in request && request.run.status === "running" ? "running" : "queued";

    function attach(runId: string) {
      streamControllers.current.set(runId, controller);
      setOperationError(runId, "");
      const initialStatus = status === "running" ? "running" : "queued";
      setStreamsByRun(current => {
        const saved = current[runId];
        if (saved && saved.status !== "waiting_approval") return current;
        return { ...current, [runId]: { ...(saved ?? freshSnapshot()), runId, status: initialStatus } };
      });
    }

    function receive(event: SseEvent) {
      if (signal.aborted || (event.id != null && event.id <= lastEventId)) return;
      const eventRunId = typeof event.data.run_id === "string" ? event.data.run_id : undefined;
      if (id && eventRunId && eventRunId !== id) return;
      if (!id && "retryOf" in request && eventRunId) {
        id = eventRunId;
        attach(id);
        request.onAccepted(id);
      }
      if (!id) return;
      const runId = id;
      if (event.id != null) {
        lastEventId = event.id;
        streamCursors.current.set(runId, lastEventId);
      }
      setStreamsByRun(current => {
        const snapshot = current[runId];
        const next = mergeAnalysisEvent(snapshot, event);
        return next === snapshot ? current : {
          ...current, [runId]: snapshot.status === "running" && next.status === "queued" ? { ...next, status: "running" } : next,
        };
      });
      if (isTerminalStatus(event.event) || event.event === "approval_required") {
        status = event.event;
        controller.abort();
      } else if (event.event !== "queued") {
        status = "running";
      }
    }

    const read = (response: Response) => readSseResponse(response, events => {
      const previousStatus = status;
      events.forEach(receive);
      if (status !== previousStatus) void refreshRuns(true);
    });
    if (id) attach(id);
    try {
      for (let attempt = 0; attempt < 4 && !signal.aborted; attempt += 1) {
        try {
          if (id) {
            await api(`/analyses/${encodeURIComponent(id)}/stream`, { signal, headers: { "Last-Event-ID": String(lastEventId) } }, read);
          } else if ("retryOf" in request) {
            await api(`/analyses/${encodeURIComponent(request.retryOf)}/retry`, { method: "POST", signal }, read);
          }
        } catch (cause) {
          if (!id) throw cause;
        }
        if (signal.aborted) return;
        if (!id) throw new Error("未收到重试任务编号，请刷新会话历史。");
        const run = await api<AnalysisRun>(`/analyses/${encodeURIComponent(id)}`, { signal });
        if (signal.aborted) return;
        recordRun(run);
        if (!isActiveStatus(run.status)) {
          void refreshRuns(true);
          return;
        }
        if (attempt < 3) await new Promise(resolve => window.setTimeout(resolve, 700 * (attempt + 1)));
      }
      if (!signal.aborted) throw new Error("实时连接多次中断，请从会话历史重新打开这项分析。");
    } catch (cause) {
      if (signal.aborted) return;
      if (id) {
        setOperationError(id, cause instanceof Error ? cause.message : "无法读取实时分析进度");
        void refreshRuns(true);
      } else if ("retryOf" in request) {
        request.onRejected(cause);
      }
    } finally {
      if (id && streamControllers.current.get(id) === controller) streamControllers.current.delete(id);
    }
  }, [api, recordRun, refreshRuns, setOperationError]);
  const streamTerminal = isTerminalStatus(stream?.status);
  useEffect(() => {
    if (!token || !runId || deleting.current.has(runId) || deletedRunIds.current.has(runId)) return;
    const controller = new AbortController();
    const { signal } = controller;
    const path = `/analyses/${encodeURIComponent(runId)}`;
    let timer: number | undefined;
    let stepsRequest: AbortController | undefined;
    const request = {
      id: runId,
      abort: () => {
        controller.abort();
        stepsRequest?.abort();
        window.clearTimeout(timer);
      },
    };
    runRequest.current = request;
    const load = async (first: boolean) => {
      if (signal.aborted) return;
      if (first) setRunLoading(true);
      setRunError(null);
      try {
        const run = await api<AnalysisRun>(path, { signal });
        if (signal.aborted) return;
        recordRun(run);
        if (isActiveStatus(run.status) && !streamTerminal) {
          if (first) void resumeRunStream({ run });
          timer = window.setTimeout(() => void load(false), 2000);
        } else if (!first) void refreshRuns(true);
      } catch (cause) {
        if (!signal.aborted) setRunError({ runId, message: cause instanceof Error ? cause.message : "无法恢复分析运行" });
        return;
      } finally {
        if (!signal.aborted) setRunLoading(false);
      }
      stepsRequest?.abort();
      const traceRequest = new AbortController();
      stepsRequest = traceRequest;
      try {
        const nextSteps = await api<AgentStep[]>(path + "/steps", { signal: traceRequest.signal });
        if (!traceRequest.signal.aborted) setTrace({ runId, steps: nextSteps });
      } catch (cause) {
        if (!traceRequest.signal.aborted) setRunError({ runId, message: cause instanceof Error ? cause.message : "无法读取运行步骤" });
      }
    };
    void load(true);
    return () => {
      request.abort();
      if (runRequest.current === request) runRequest.current = null;
    };
  }, [api, detailRetry, recordRun, refreshRuns, resumeRunStream, runId, runRevision, streamStopped, streamTerminal, token]);
  function beginSubmission() {
    const controller = new AbortController();
    submissionRequest.current = controller;
    setSubmitting(true);
    setSubmitError(null);
    return controller;
  }
  function finishSubmission(controller: AbortController) {
    if (submissionRequest.current !== controller) return;
    submissionRequest.current = null;
    setSubmitting(false);
    setRetryingId(undefined);
    setAttachmentStatus("");
  }
  function acceptRun(id: string, text: string, scope: Pick<AnalysisRun, "data_source_id" | "knowledge_base_id" | "conversation_id">, replace: boolean) {
    const run: AnalysisRun = {
      id, question: text, status: "queued", created_at: new Date().toISOString(),
      data_source_id: scope.data_source_id, knowledge_base_id: scope.knowledge_base_id, conversation_id: scope.conversation_id,
    };
    recordRun(run);
    // Keep the user's current selection if they moved while the request was pending.
    if (viewKey.current === locationKey) {
      setQuestion(text);
      setFollowup("");
      setSearchParams({ run: id }, { replace });
    }
    return run;
  }
  const submit = async (event: FormEvent, parent?: AnalysisRun) => {
    event.preventDefault();
    const source = parent ? parent.data_source_id : sourceId;
    const library = parent ? parent.knowledge_base_id : knowledgeBaseId;
    const text = (parent ? followup : question).trim();
    if (submissionRequest.current) return;
    const issue = questionIssue(text);
    if (issue || !source || !library) {
      setSubmitError({ runId, message: issue || (parent ? "该会话缺少原始分析范围，请新建分析。" : "请选择数据源和知识库。") });
      return;
    }
    const controller = beginSubmission();
    const { signal } = controller;
    try {
      let attachmentId: string | undefined;
      if (!parent && attachment) {
        setAttachmentStatus("正在上传并识别图片…");
        let uploaded: ImageAttachment;
        if (uploadedImage.current?.file === attachment) {
          uploaded = await api<ImageAttachment>(`/analyses/attachments/${uploadedImage.current.id}`, { signal });
        } else {
          const body = new FormData();
          body.set("file", attachment);
          uploaded = await api<ImageAttachment>("/analyses/attachments", { method: "POST", body, signal });
          if (signal.aborted) return;
          uploadedImage.current = { file: attachment, id: uploaded.id };
        }
        const deadline = Date.now() + 120_000;
        while (["queued", "processing"].includes(uploaded.status) && Date.now() < deadline) {
          await new Promise((resolve) => window.setTimeout(resolve, 1250));
          if (signal.aborted) return;
          uploaded = await api<ImageAttachment>(`/analyses/attachments/${uploaded.id}`, { signal });
        }
        if (signal.aborted) return;
        if (uploaded.status !== "completed") {
          if (uploaded.status === "failed") uploadedImage.current = null;
          throw new Error(uploaded.error_message || "图片识别未完成，请稍后重试。");
        }
        attachmentId = uploaded.id;
        setAttachmentStatus("");
      }
      const body = JSON.stringify({
        data_source_id: source,
        knowledge_base_id: library,
        question: text,
        conversation_id: parent?.conversation_id,
        image_attachment_id: attachmentId,
      });
      if (pendingRequest.current?.body !== body) {
        pendingRequest.current = { body, key: crypto.randomUUID() };
      }
      const accepted = await api<{ run_id: string }>("/analyses", {
        method: "POST", headers: { "Idempotency-Key": pendingRequest.current.key }, body, signal,
      });
      if (signal.aborted) return;
      pendingRequest.current = null;
      uploadedImage.current = null;
      const run = acceptRun(accepted.run_id, text, {
        data_source_id: source, knowledge_base_id: library, conversation_id: parent?.conversation_id,
      }, true);
      void resumeRunStream({ run });
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 404) uploadedImage.current = null;
      setSubmitError({ runId, message: cause instanceof Error ? cause.message : "分析提交失败" });
    } finally {
      finishSubmission(controller);
    }
  };
  const cancel = async (id: string) => {
    if (cancellationRequests.current.has(id)) return;
    const controller = new AbortController();
    const { signal } = controller;
    cancellationRequests.current.set(id, controller);
    streamControllers.current.get(id)?.abort();
    streamControllers.current.delete(id);
    setCancellingIds(current => ({ ...current, [id]: true }));
    setOperationError(id, "");
    try {
      const run = await api<AnalysisRun>(`/analyses/${encodeURIComponent(id)}/cancel`, { method: "POST", signal });
      if (signal.aborted) return;
      if (run.id === id) recordRun(run);
      else if (viewKey.current === locationKey) setRunRevision(revision => revision + 1);
    } catch (cause) {
      if (!signal.aborted) setOperationError(id, cause instanceof Error ? cause.message : "取消分析失败");
    } finally {
      if (!signal.aborted) {
        cancellationRequests.current.delete(id);
        setCancellingIds(current => ({ ...current, [id]: false }));
        void refreshRuns(true);
      }
    }
  };
  const retry = (id: string) => {
    if (submissionRequest.current || historyRun?.id !== id) return;
    const controller = beginSubmission();
    setRetryingId(id);
    void resumeRunStream({
      retryOf: id, controller,
      onAccepted: acceptedId => {
        acceptRun(acceptedId, historyRun.question, historyRun, false);
        finishSubmission(controller);
      },
      onRejected: cause => {
        setSubmitError({ runId: id, message: cause instanceof Error ? cause.message : "分析重试失败" });
        finishSubmission(controller);
      },
    });
  };
  const resetDraft = useCallback(() => {
    pendingRequest.current = null;
    uploadedImage.current = null;
    setSubmitError(null);
    setQuestion("");
    setAttachment(null);
  }, []);
  const startNewSession = useCallback(() => {
    if (submissionRequest.current) return;
    resetDraft();
    setSearchParams({});
    window.setTimeout(
      () => document.getElementById("analysis-question")?.focus(),
      0,
    );
  }, [resetDraft, setSearchParams]);
  const replacementRunId = urlRunId && !runId
    ? visibleRuns.find(run => !deleting.current.has(run.id))?.id
    : undefined;
  useEffect(() => {
    if (!urlRunId || runId) return;
    // A history navigation may already have a different target while React commits this entry.
    const liveLocation = history.location;
    if (liveLocation && liveLocation.key !== locationKey) return;
    if (!replacementRunId && !submissionRequest.current) resetDraft();
    setSearchParams(replacementRunId ? { run: replacementRunId } : {}, { replace: true });
  }, [history, locationKey, replacementRunId, resetDraft, runId, setSearchParams, urlRunId]);
  const openFromHistory = (id: string) => {
    if (deletedRunIds.current.has(id)) return;
    setHistoryExpanded(false);
    const run = visibleRuns.find(run => run.id === id);
    if (run && isActiveStatus(run.status)) void resumeRunStream({ run });
    setSearchParams({ run: id });
    if (id === runId) setRunRevision((revision) => revision + 1);
  };
  const askToDeleteRun = (run: AnalysisHistoryRow) => setDeleteTarget({ id: run.id, question: run.question });
  const removeAnalysisRun = async (target: { id: string; question: string }) => {
    const run = visibleRuns.find(item => item.id === target.id);
    if (!canDelete || !run || isRunDeletionBlocked(run.status) || deleting.current.has(target.id)) return;
    deleting.current.add(target.id);
    setDeletingIds(new Set(deleting.current));
    setDeleteError("");
    if (runRequest.current?.id === target.id) {
      runRequest.current.abort();
      setRunLoading(false);
    }
    streamControllers.current.get(target.id)?.abort();
    streamControllers.current.delete(target.id);
    try {
      await api(`/analyses/${encodeURIComponent(target.id)}`, { method: "DELETE" });
      deletedRunIds.current.add(target.id);
      setRuns(current => current.filter(run => run.id !== target.id));
      setRecordedRunsById(current => {
        if (!(target.id in current)) return current;
        const next = { ...current };
        delete next[target.id];
        return next;
      });
      setStreamsByRun(current => {
        if (!(target.id in current)) return current;
        const next = { ...current };
        delete next[target.id];
        return next;
      });
      setErrorsByRun(current => {
        if (!(target.id in current)) return current;
        const next = { ...current };
        delete next[target.id];
        return next;
      });
      setTrace(current => current?.runId === target.id ? null : current);
      streamCursors.current.delete(target.id);
      cancellationRequests.current.get(target.id)?.abort();
      cancellationRequests.current.delete(target.id);
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : "请稍后重试";
      setDeleteError(`删除“${target.question}”失败：${reason}`);
      setRetryDeletedDetail({ id: target.id });
    } finally {
      deleting.current.delete(target.id);
      setDeletingIds(new Set(deleting.current));
    }
  };
  const streamedResult = stream?.result;
  const payload = historyRun?.result ?? streamedResult?.result;
  const result: AnalysisResult | null = historyRun?.status === "completed" && payload ? {
    run_id: historyRun.id, sql: historyRun.sql ?? streamedResult?.sql,
    sql_draft: historyRun.sql_draft ?? stream?.sqlDraft, guard_error: historyRun.guard_error,
    result: payload, report_id: payload.report_id ?? streamedResult?.report_id,
  } : null;
  const runLibrary = historyRun?.knowledge_base_id || knowledgeBaseId;
  const showComposer = !runId;
  const error = (submitError?.runId === runId ? submitError.message : "") || (runId ? errorsByRun[runId] : "");
  const previousTurns = previous?.runId === runId ? previous.messages : [];
  const followupIssue = questionIssue(followup);
  return (
    <AppShell
      nav="分析会话"
      items={NAV_ITEMS.filter((item) => canAccessNav(item, organization?.role, null))}
      organizationName={organization?.name}
      busy={submitting || hasActiveStreams}
      onNavigate={(item) => navigate(NAV_PATHS[item])}
      onRefresh={() => {
        void refreshRuns();
        setResourcesRevision(revision => revision + 1);
        if (runId) setRunRevision((revision) => revision + 1);
      }}
      onLogout={() => {
        clearStoredSession();
        navigate("/");
      }}
    >
      <section className="analysis-session">
        <header className="analysis-session-heading">
          <h1 ref={mainHeading} tabIndex={-1}>分析会话</h1>
          <button
            className="primary-button hermes-new-session"
            onClick={startNewSession}
            type="button"
            disabled={submitting}
          >
            <Plus size={15} aria-hidden="true" />
            新建会话
          </button>
        </header>
        <div className="analysis-session-grid">
          <aside className="analysis-history-pane" data-expanded={historyExpanded}>
            <h2><History size={17} aria-hidden="true" />会话历史</h2>
            <button type="button" className="history-mobile-toggle" aria-expanded={historyExpanded} aria-controls="analysis-history-items" onClick={() => setHistoryExpanded(!historyExpanded)}>
              <History size={16} aria-hidden="true" />会话历史<ChevronDown size={15} aria-hidden="true" />
            </button>
            <div id="analysis-history-items">
            {historyError && <div className="draft-history-notice" role="alert"><p>会话历史读取失败：{historyError}</p>
              <button type="button" className="draft-retry" onClick={() => void refreshRuns()}>重试会话历史</button></div>}
            {historyLoading && !visibleRuns.length && <p className="draft-history-notice" role="status">正在读取会话历史…</p>}
            {(visibleRuns.length > 0 || (!historyLoading && !historyError)) && <AnalysisHistory runs={visibleRuns} selectedId={runId || undefined} onOpen={openFromHistory}
              onDelete={canDelete ? askToDeleteRun : undefined} deletingIds={deletingIds} />}
            </div>
          </aside>
          <div className="analysis-workspace-main">
            {deleteError && <p className="analysis-failure" role="alert">{deleteError}</p>}
            {runError && runError.runId === runId && <div className="analysis-run-header">
              <AnalysisFailure message={runError.message} />
              <button type="button" className="secondary-button" onClick={() => setRunRevision((revision) => revision + 1)}>重试加载</button>
            </div>}
            {retrying && <p role="status">正在提交重试…</p>}
            {runId && runLoading && !historyRun && !retrying && <p role="status">正在读取分析运行…</p>}
            {historyRun && <AnalysisRunDetail run={historyRun} sources={sources} knowledgeBases={knowledgeBases}
              submitting={submitting} cancelling={cancellingIds[historyRun.id]} onCancel={id => void cancel(id)} onRetry={retry}
              onDelete={canDelete ? askToDeleteRun : undefined}
              deleting={deletingIds.has(historyRun.id)} />}
            {(showComposer || historyRun || error) && <AnalysisPanel
              resultOnly={!showComposer}
              key={runId || "draft"}
              run={historyRun ?? undefined}
              runId={historyRun?.id}
              question={question}
              setQuestion={setQuestion}
              attachment={attachment}
              setAttachment={setAttachment}
              attachmentStatus={attachmentStatus}
              loading={historyRun ? isActiveStatus(historyRun.status) : showComposer && submitting}
              recordedSteps={historyRun ? steps : undefined}
              attachmentStatusText={showComposer && submitting ? attachmentStatus : undefined}
              onSubmit={submit}
              sources={sources}
              knowledgeBases={knowledgeBases}
              sourceLoading={sourceList.loading}
              libraryLoading={libraryList.loading}
              sourceError={sourceList.error}
              libraryError={libraryList.error}
              scopeChanged={Boolean((sourceChoice && !sourceId) || (libraryChoice && !knowledgeBaseId))}
              retryResources={() => setResourcesRevision(revision => revision + 1)}
              sourceId={sourceId}
              knowledgeBaseId={runLibrary}
              setSourceId={setSourceId}
              setKnowledgeBaseId={setKnowledgeBaseId}
              stages={stream?.stages}
              activity={stream?.activity}
              todos={stream?.todos}
              contextBudget={stream?.contextBudget}
              skills={stream?.skills}
              tokenPreview={stream?.tokenPreview}
              sqlDraft={stream?.sqlDraft}
              citationCount={stream?.citationCount}
              rowCount={stream?.rowCount}
              error={error}
              result={result}
            />}
            {historyRun && !historyRun.result && historyRun.guard_error && historyRun.guard_error !== historyRun.error_message && <AnalysisFailure message={historyRun.guard_error} />}
            {!!previousTurns.length && historyRun && <details className="previous-turns" key={historyRun.id}><summary><MessagesSquare size={15} aria-hidden="true" />前文对话</summary>{previousTurns.map((message, i) =>
              <p key={i}><strong>{message.role === "user" ? "提问" : "回答"}</strong>{message.content}</p>)}</details>}
            {(result?.report_id || result?.result?.report_id) && runId && <div className="answer-actions">
              <Link to={`/reports?run_id=${encodeURIComponent(runId)}`}><FileText size={15} aria-hidden="true" />打开关联报告</Link>
            </div>}
            {historyRun?.conversation_id && ["completed","failed","cancelled"].includes(historyRun.status) && <form className="followup-composer" onSubmit={event => void submit(event, historyRun)}>
              <label htmlFor="analysis-followup">继续追问</label>
              <textarea id="analysis-followup" name="followup" autoComplete="off" rows={2} value={followup} disabled={submitting} aria-describedby={followup.trim() && followupIssue ? "followup-issue" : undefined} placeholder="接着上面的结果提问（至少 5 个字，支持多会话并行）…" onChange={event => setFollowup(event.target.value)} onKeyDown={event => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
                  event.preventDefault(); if (!followupIssue && !submitting && !event.repeat) event.currentTarget.form?.requestSubmit();
                }
              }} /><button type="submit" className="primary-button" disabled={submitting || Boolean(followupIssue)}><ArrowUpRight size={15} aria-hidden="true" />发送追问</button>
              {followup.trim() && followupIssue && <small id="followup-issue" role="status">{followupIssue}</small>}
            </form>}
          </div>
        </div>
      </section>
      <ConfirmDialog open={Boolean(deleteTarget)} onOpenChange={(open) => { if (!open) setDeleteTarget(null); }}
        fallbackFocusRef={mainHeading}
        title="删除这条分析记录？"
        description={deleteTarget ? `“${deleteTarget.question}”的步骤轨迹与关联报告将一并清理，此操作不可撤销。` : ""}
        confirmLabel="删除记录" onConfirm={() => { const target = deleteTarget; setDeleteTarget(null); if (target) void removeAnalysisRun(target); }} />
    </AppShell>
  );
}
