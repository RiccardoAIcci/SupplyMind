from collections import Counter, defaultdict
from hashlib import sha256
from json import dumps

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Chunk, Document
from app.modules.knowledge.repository import active_chunk_conditions, chunk_filename
from app.modules.knowledge_graph.extract import BUSINESS_CODE, CODED_NODE_TYPES, edge
from app.modules.knowledge_graph.query import explicit_mention


def _current_chunks(tenant_id: str, knowledge_base_id: str):
    return (
        select(Chunk, Document)
        .join(Document, Document.id == Chunk.document_id)
        .where(
            Document.tenant_id == tenant_id,
            Document.knowledge_base_id == knowledge_base_id,
            Chunk.tenant_id == tenant_id,
            Chunk.level == "child",
            *active_chunk_conditions(),
        )
        .execution_options(populate_existing=True)
    )


async def current_evidence_chunks(
    session: AsyncSession,
    tenant_id: str,
    knowledge_base_id: str,
    chunk_ids: set[str],
) -> dict[str, tuple[Chunk, Document, str]]:
    if not chunk_ids:
        return {}
    records = await session.execute(
        _current_chunks(tenant_id, knowledge_base_id)
        .add_columns(chunk_filename())
        .where(Chunk.id.in_(chunk_ids))
    )
    return {chunk.id: (chunk, document, filename) for chunk, document, filename in records}


def _metric_fields(document: Document) -> dict:
    return {
        "metric_name": document.metric_name,
        "metric_definition": document.metric_definition,
        "metric_formula": document.metric_formula,
        "metric_unit": document.metric_unit,
        "applicable_factories": document.applicable_factories,
        "applicable_product_lines": document.applicable_product_lines,
        "effective_from": document.effective_from,
    }


def _metric_signature(document: Document) -> str:
    return sha256(dumps(_metric_fields(document), default=str, sort_keys=True).encode()).hexdigest()


async def extract_document_evidence(
    session: AsyncSession, tenant_id: str, kb_id: str, nodes: list[dict], edges: list[dict]
) -> list[dict]:
    codes = Counter(
        node["code"].casefold()
        for node in nodes
        if node["type"] in CODED_NODE_TYPES and BUSINESS_CODE.fullmatch(node["code"])
    )
    code_nodes = {
        node["code"].casefold(): node["id"]
        for node in nodes
        if node["type"] in CODED_NODE_TYPES and codes[node["code"].casefold()] == 1
    }
    dimensions = {
        (node["type"], node["code"]): node
        for node in nodes
        if node["type"] in {"factory", "product_line"}
    }
    documents = defaultdict(list)
    chunks = await session.stream(
        _current_chunks(tenant_id, kb_id).order_by(Chunk.document_id, Chunk.ordinal, Chunk.id)
    )
    async for chunk, document in chunks:
        documents[document.id].append((chunk, document))

    evidence = []
    for chunks_for_document in documents.values():
        for chunk, document in chunks_for_document:
            for code in set(BUSINESS_CODE.findall(chunk.text)):
                node_id = code_nodes.get(code.casefold())
                if node_id and explicit_mention(chunk.text, code):
                    evidence.append(
                        _document_proof(node_id, chunk, document, "business_code", code)
                    )
        first_chunk, document = chunks_for_document[0]
        # Document metric fields belong to the uploaded version. An older
        # index may still serve explicit codes while its replacement runs.
        if (
            first_chunk.document_version != document.version
            or not (document.metric_name or "").strip()
        ):
            continue
        metric_name = document.metric_name.strip()
        representative = next(
            (
                chunk
                for chunk, _ in chunks_for_document
                if explicit_mention(chunk.text, metric_name)
            ),
            first_chunk,
        )
        metric_id = f"metric:{document.id}"
        signature = _metric_signature(document)
        provenance = _document_proof(
            metric_id, representative, document, "metric_name", metric_name
        )
        evidence.append({**provenance, "metadata_signature": signature})
        metric = {
            "id": metric_id,
            "type": "metric",
            "code": metric_name,
            "label": metric_name,
            "domains": [],
            "properties": {},
            "provenance": [provenance],
        }
        for kind, column in (
            ("factory", "applicable_factories"),
            ("product_line", "applicable_product_lines"),
        ):
            for value in dict.fromkeys(getattr(document, column) or []):
                target = dimensions.get((kind, value))
                if not target:
                    continue
                edges.append(
                    edge(
                        metric_id,
                        target["id"],
                        "metric_applies_to",
                        {
                            **_document_proof(metric_id, representative, document, column, value),
                            "metadata_signature": signature,
                        },
                    )
                )
        nodes.append(metric)
    return evidence


def _document_proof(
    node_id: str, chunk: Chunk, document: Document, column: str, value: str
) -> dict:
    return {
        "kind": "document",
        "node_id": node_id,
        "document_id": document.id,
        "chunk_id": chunk.id,
        "document_version": chunk.document_version,
        "column": column,
        "value": value,
    }


def live_document_proof(proof: dict, chunks: dict[str, tuple[Chunk, Document, str]]) -> dict | None:
    candidate = chunks.get(proof["chunk_id"])
    if not candidate:
        return None
    chunk, document, filename = candidate
    if proof["document_id"] != document.id or proof["document_version"] != chunk.document_version:
        return None
    column, value = proof["column"], proof["value"]
    if column == "business_code":
        if not explicit_mention(chunk.text, value):
            return None
    elif chunk.document_version != document.version:
        return None
    if proof.get("metadata_signature") and proof["metadata_signature"] != _metric_signature(
        document
    ):
        return None
    if column == "metric_name" and (document.metric_name or "").strip() != value:
        return None
    if column in {"applicable_factories", "applicable_product_lines"} and value not in (
        getattr(document, column) or []
    ):
        return None
    return {
        **{key: value for key, value in proof.items() if key != "metadata_signature"},
        "document_name": filename,
        "knowledge_base_id": document.knowledge_base_id,
        "location": chunk.location,
        "text": chunk.text[:500],
    }
