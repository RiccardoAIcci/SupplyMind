import { useEffect, useState, type SyntheticEvent } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import type { DocumentSource } from "../../app/domain-types";
import { API_BASE, apiRequest } from "../../services/api";
import "./document-preview.css";

type Props = {
  filename: string;
  location?: Record<string, unknown>;
  knowledgeBaseId?: string;
  chunkId?: string;
  label?: string;
} & ({ documentId: string; version: number; attachmentId?: never } |
    { documentId?: never; version?: never; attachmentId: string });

type Preview = { url: string; type: string; text?: string };

export function DocumentPreview({ documentId, version, attachmentId, filename, location, knowledgeBaseId, chunkId, label = "查看原始文件" }: Props) {
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<Preview>();
  const [error, setError] = useState("");
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    let url: string | undefined;
    setFile(undefined);
    setError("");
    setUnavailable(false);
    const accessToken = localStorage.getItem("supplymind_token") || "";
    const refreshToken = localStorage.getItem("supplymind_refresh") || undefined;
    const updateTokens = (access: string, refresh: string) => {
      localStorage.setItem("supplymind_token", access);
      localStorage.setItem("supplymind_refresh", refresh);
    };
    if (knowledgeBaseId && chunkId && documentId) {
      const query = new URLSearchParams({ version: String(version), chunk_id: chunkId });
      void apiRequest<DocumentSource>(API_BASE, accessToken,
        `/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}/documents/${encodeURIComponent(documentId)}/source?${query}`,
        { signal: controller.signal }, refreshToken, updateTokens,
      ).then((source) => {
        if (!controller.signal.aborted) setUnavailable(source.chunks_available === false);
      }).catch(() => {
        if (!controller.signal.aborted) setUnavailable(true);
      });
    }
    void apiRequest<Blob>(
      API_BASE,
      accessToken,
      attachmentId ? `/analyses/attachments/${encodeURIComponent(attachmentId)}/file`
        : `/documents/${encodeURIComponent(documentId!)}/versions/${version}/file`,
      { signal: controller.signal },
      refreshToken,
      updateTokens,
      (response) => response.blob(),
    ).then(async (blob) => {
      const plain = blob.type.startsWith("text/") ? await blob.text() : undefined;
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setFile({ url, type: blob.type, text: plain });
    }).catch(() => {
      if (!controller.signal.aborted) setError("原始文件不可用。请确认该版本仍存在且有访问权限。");
    });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [attachmentId, chunkId, documentId, knowledgeBaseId, open, version]);

  const page = typeof location?.page === "number" && location.page > 0 ? location.page : 1;
  const seek = (event: SyntheticEvent<HTMLMediaElement>) => {
    if (typeof location?.start_seconds === "number") {
      event.currentTarget.currentTime = location.start_seconds;
    }
  };

  return <Dialog.Root open={open} onOpenChange={setOpen}>
    <Dialog.Trigger asChild><button type="button" className="text-button document-preview-trigger">{label}</button></Dialog.Trigger>
    <Dialog.Portal>
      <Dialog.Overlay className="analysis-session-overlay" />
      <Dialog.Content className="analysis-session-window document-preview-window" aria-describedby={undefined}>
        <div className="panel-heading">
          <Dialog.Title>{filename}{version === undefined ? "" : ` · v${version}`}</Dialog.Title>
          <Dialog.Close asChild><button type="button" className="text-button">关闭</button></Dialog.Close>
        </div>
        <div className="document-preview-body">
        {error && <p className="form-error" role="alert">{error}</p>}
        {unavailable && !error && <p className="detail-hint">该引用的原始片段不可定位。</p>}
        {!file && !error && <p role="status">正在加载原始文件…</p>}
        {file && <>
          {file.type === "application/pdf" && <iframe src={`${file.url}#page=${page}`} title={`${filename} 第 ${page} 页`} />}
          {file.type.startsWith("image/") && <img src={file.url} alt={filename} />}
          {file.type.startsWith("audio/") && <audio controls src={file.url} onLoadedMetadata={seek} />}
          {file.type.startsWith("video/") && <video controls src={file.url} onLoadedMetadata={seek} />}
          {file.text !== undefined && <pre className="schema-preview">{file.text}</pre>}
        </>}
        </div>
        {file && <footer><a className="text-button" download={filename} href={file.url}>下载此版本</a></footer>}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
