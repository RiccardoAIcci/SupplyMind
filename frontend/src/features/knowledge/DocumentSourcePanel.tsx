import type { DocumentSource, DocumentVersion } from "../../app/domain-types";
import { CitationEvidence } from "../analysis/AnalysisCitations";
import { DocumentPreview } from "./DocumentPreview";

type Props = {
  source: DocumentSource;
  versions: DocumentVersion[];
  busy: boolean;
  onVersion: (version: number) => void;
  onClose: () => void;
  onReindex?: () => void;
};

export function DocumentSourcePanel({ source, versions, busy, onVersion, onClose, onReindex }: Props) {
  return <section className="detail-panel document-source-panel">
    <div className="panel-heading">
      <div>
        <h3>{source.filename} · v{source.version}</h3>
        <p>{source.chunks.length} 个分块</p>
      </div>
      <button className="text-button" onClick={onClose}>关闭</button>
    </div>
    <div className="row-actions">
      {versions.length > 1 && <label>文档版本
        <select value={source.version} onChange={(event) => onVersion(Number(event.currentTarget.value))} disabled={busy}>
          {versions.map((version) => <option key={version.id} value={version.version}>v{version.version}{version.filename ? ` · ${version.filename}` : ""}</option>)}
        </select>
      </label>}
      {source.source_available !== false && <DocumentPreview documentId={source.document_id} filename={source.filename} version={source.version} />}
      {onReindex && <button className="secondary-button" onClick={onReindex} disabled={busy}>重建当前版本索引</button>}
    </div>
    {source.chunks_available === false && <p className="detail-hint">该版本未保留可定位的原始片段。</p>}
    {source.media_metadata?.warnings?.map((text, index) => <p key={index} className="detail-hint">{text}</p>)}
    <div className="citation-list">
      {source.chunks.map((chunk) => <CitationEvidence key={chunk.id} citation={{
        chunk_id: chunk.id,
        document_id: source.source_available === false ? undefined : source.document_id,
        document_version: source.version,
        document_name: source.filename,
        location: chunk.location,
        text: chunk.text,
      }} />)}
    </div>
  </section>;
}
