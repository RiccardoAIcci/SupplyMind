import "./analysis-workspace.css";
import { useState } from "react";
import { BookOpen } from "lucide-react";
import { Button, Dialog, Select } from "../../design-system/primitives";
import { Link } from "react-router-dom";
import type { Citation } from "../../app/domain-types";
import { DocumentPreview } from "../knowledge/DocumentPreview";
import { describeSourceLocation } from "../knowledge/source-location";

export function AnalysisCitations({ citations, knowledgeBaseId }: {
  citations?: Citation[];
  knowledgeBaseId?: string;
}) {
  const [open, setOpen] = useState(false);
  const [index, setIndex] = useState(0);
  if (!citations?.length) return null;
  const selected = Math.min(index, citations.length - 1);
  return <>
    <Button type="button" tone="secondary" aria-haspopup="dialog" aria-label={`引用原文，查看依据（${citations.length} 条）`} onClick={() => setOpen(true)}>
      <BookOpen size={16} aria-hidden="true" />引用原文<span>{citations.length}</span>
    </Button>
    <Dialog open={open} onOpenChange={setOpen} title="引用原文" size="lg">
      <div className="analysis-citations">
        <label>选择引用<Select value={selected} onChange={event => setIndex(Number(event.target.value))}>
          {citations.map((citation, i) => <option key={i} value={i}>{i + 1} · {citation.document_name || "来源片段"}</option>)}
        </Select></label>
        <CitationEvidence key={selected} citation={citations[selected]} knowledgeBaseId={knowledgeBaseId} />
      </div>
    </Dialog>
  </>;
}

/** Strip noisy markdown tokens that older RAG snippets carry into the UI. */
export function cleanCitationText(text?: string) {
  if (!text) return "";
  return text
    .replace(/^[ \t]*#{1,6}[ \t]*/gm, "")
    .replace(/[ \t]*#{2,6}[ \t]+/g, " ")
    .replace(/`+/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

export function CitationEvidence({ citation, knowledgeBaseId, showScore = false }: {
  citation: Citation;
  knowledgeBaseId?: string;
  showScore?: boolean;
}) {
  const version = citation.document_version ?? citation.location?.version;
  const filename = citation.document_name || "文档片段";
  const position = describeSourceLocation(citation.location);
  const proof = citation.graph_proof;
  const graphSourceId = proof?.source_id || (typeof citation.location?.source_id === "string" ? citation.location.source_id : undefined);
  const libraryId = citation.knowledge_base_id || knowledgeBaseId;
  const snippet = cleanCitationText(citation.text);
  return <article className="citation-item">
    <strong>{filename}</strong>
    {position && <small>{position}</small>}
    {showScore && typeof citation.score === "number" && <small>相似度 {citation.score.toFixed(3)}</small>}
    {snippet && <p>{snippet}</p>}
    {proof && <ul className="citation-provenance" aria-label="图谱关系证据">
      {proof.edges.map((edge) => {
        const from = proof.nodes.find((node) => node.id === edge.from_id);
        const to = proof.nodes.find((node) => node.id === edge.to_id);
        const origin = edge.provenance.table || edge.provenance.document_name;
        const locator = edge.provenance.row_key ?? edge.provenance.column;
        const graphLink = libraryId && graphSourceId && new URLSearchParams({
          kb: libraryId, tab: "graph", source: graphSourceId, node: edge.from_id, edge: edge.id,
          ...(proof.build_id ? { build: proof.build_id } : {}),
        });
        return <li key={edge.id}>
          <span>{from?.label || from?.code} · {edge.label || edge.relation} → {to?.label || to?.code}</span>
          {origin && <small>{origin}{locator == null ? "" : ` · ${typeof locator === "string" ? locator : JSON.stringify(locator)}`}</small>}
          {graphLink && <Link className="text-button citation-graph-link" to={`/knowledge?${graphLink}`}>在知识图谱中查看关系</Link>}
        </li>;
      })}
    </ul>}
    {citation.document_id && (typeof version === "number"
      ? <DocumentPreview filename={filename} documentId={citation.document_id} version={version} location={citation.location}
        knowledgeBaseId={libraryId} chunkId={citation.chunk_id} />
      : <small className="citation-provenance">该历史引用无原始版本定位。</small>)}
    {citation.attachment_id && <DocumentPreview filename={filename} attachmentId={citation.attachment_id} label="查看提问图片" />}
  </article>;
}
