from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import AnalysisRun, DataSource, KnowledgeBase
from app.modules.knowledge_graph.documents import current_evidence_chunks, live_document_proof
from app.modules.knowledge_graph.source import eligible_source

GRAPH_READ_ROLES = frozenset({"analyst", "org_admin", "platform_admin"})


def _proofs(graph: dict):
    for node in graph.get("nodes", []):
        yield from node.get("provenance", [])
    for edge in graph.get("edges", []):
        yield edge["provenance"]
    if graph.get("document_evidence"):
        yield graph["document_evidence"]


async def filter_graph_citations(
    session: AsyncSession,
    tenant_id: str,
    kb_id: str | None,
    source_id: str | None,
    role: str,
    citations: list,
) -> list:
    return (await filter_graph_citation_groups(session, tenant_id, kb_id, source_id, role, [citations]))[0]


async def filter_graph_citation_groups(
    session: AsyncSession, tenant_id: str, kb_id: str | None, source_id: str | None,
    role: str, groups: list[list],
) -> list[list]:
    """Resolve live evidence once for reports sharing the same KB and data source."""
    graphs = [
        item["graph_proof"]
        for group in groups for item in group
        if isinstance(item, dict) and item.get("graph_proof")
    ]
    if not graphs:
        return groups

    active = kb_id and await session.scalar(
        select(KnowledgeBase.id).where(
            KnowledgeBase.id == kb_id,
            KnowledgeBase.tenant_id == tenant_id,
            KnowledgeBase.is_archived.is_(False),
        )
    )
    allowed = set()
    if active and source_id and role in GRAPH_READ_ROLES:
        source = await session.scalar(
            select(DataSource)
            .where(
                DataSource.tenant_id == tenant_id,
                DataSource.id == source_id,
            )
            .execution_options(populate_existing=True)
        )
        if source and eligible_source(source):
            allowed = set(source.allowed_tables or [])
    chunk_ids = {
        proof["chunk_id"]
        for graph in graphs
        for proof in _proofs(graph)
        if proof.get("kind") == "document"
    }
    chunks = await current_evidence_chunks(session, tenant_id, kb_id, chunk_ids) if active else {}

    def permitted(proof: dict) -> dict | None:
        if proof.get("kind") == "document":
            if live := live_document_proof(proof, chunks):
                return {**proof, "document_name": live["document_name"]}
            return None
        return proof if proof.get("table") in allowed else None

    def verify(item):
        graph = item.get("graph_proof") if isinstance(item, dict) else None
        if not graph:
            return item
        document_proof = graph.get("document_evidence")
        if document_proof:
            document_proof = permitted(document_proof)
            if not document_proof:
                return None
            graph = {**graph, "document_evidence": document_proof}
            item = {**item, "document_name": document_proof["document_name"]}
        nodes = [
            {
                **node,
                "provenance": [
                    live for proof in node.get("provenance", []) if (live := permitted(proof))
                ],
            }
            for node in graph.get("nodes", [])
        ]
        saved_edges = graph.get("edges", [])
        edges = [
            {**edge, "provenance": live}
            for edge in saved_edges
            if (live := permitted(edge["provenance"]))
        ]
        visible = (
            bool(allowed)
            and graph.get("source_id") == source_id
            and bool(nodes)
            and all(node["provenance"] for node in nodes)
            and len(edges) == len(saved_edges)
        )
        if visible:
            return {**item, "graph_proof": {**graph, "nodes": nodes, "edges": edges}}
        if document_proof:
            return {key: value for key, value in item.items() if key != "graph_proof"}
        return None

    return [[visible for item in group if (visible := verify(item)) is not None] for group in groups]


async def visible_analysis_result(
    session: AsyncSession,
    run: AnalysisRun,
    role: str,
    *,
    historical_result: dict | None = None,
) -> dict | None:
    result = historical_result if historical_result is not None else run.result
    if not result or not result.get("citations"):
        return result
    citations = await filter_graph_citations(
        session, run.tenant_id, run.knowledge_base_id, run.data_source_id, role, result["citations"]
    )
    return {**result, "citations": citations}
