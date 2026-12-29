import logging
from collections import defaultdict
from datetime import UTC, datetime

from fastapi import HTTPException
from sqlalchemy import delete, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import SessionLocal, set_tenant_context
from app.models import DataSource, KnowledgeBase
from app.modules.knowledge_graph.documents import (
    current_evidence_chunks,
    extract_document_evidence,
    live_document_proof,
)
from app.modules.knowledge_graph.extract import extract_graph
from app.modules.knowledge_graph.models import GraphBuild, GraphRecord
from app.modules.knowledge_graph.query import expand_graph
from app.modules.knowledge_graph.source import eligible_source, read_source
from app.services.datasource import DataSourceError
from app.services.events import create_background_task_event

logger = logging.getLogger(__name__)


def _kb_query(tenant_id: str, kb_id: str):
    return select(KnowledgeBase).where(
        KnowledgeBase.id == kb_id,
        KnowledgeBase.tenant_id == tenant_id,
        KnowledgeBase.is_archived.is_(False),
    )


def build_view(build: GraphBuild | None) -> dict | None:
    if build is None:
        return None
    return {
        "id": build.id,
        "source_id": build.source_id,
        "status": build.status,
        "error_message": build.error_message,
        "created_at": build.created_at,
        "finished_at": build.finished_at,
    }


async def queue_build(
    session: AsyncSession, tenant_id: str, kb_id: str, source_id: str
) -> GraphBuild:
    if not await session.scalar(_kb_query(tenant_id, kb_id).with_for_update()):
        raise HTTPException(404, "Active knowledge base not found")
    source = await session.scalar(
        select(DataSource).where(DataSource.tenant_id == tenant_id, DataSource.id == source_id)
    )
    if not source:
        raise HTTPException(404, "Data source not found")
    if not eligible_source(source):
        raise HTTPException(409, "Choose an active PostgreSQL supply-chain source")
    pending = await session.scalar(
        select(GraphBuild).where(
            GraphBuild.tenant_id == tenant_id,
            GraphBuild.knowledge_base_id == kb_id,
            GraphBuild.source_id == source_id,
            GraphBuild.status == "queued",
        )
    )
    if pending:
        return pending
    build = GraphBuild(
        tenant_id=tenant_id,
        knowledge_base_id=kb_id,
        source_id=source_id,
        created_at=datetime.now(UTC),
    )
    session.add(build)
    await session.flush()
    session.add(
        create_background_task_event(
            tenant_id=tenant_id,
            aggregate_type="knowledge_graph_build",
            aggregate_id=build.id,
            event_type="knowledge_graph.rebuild_requested",
            payload={"source_id": source_id},
        )
    )
    return build


async def rebuild_graph(build_id: str, tenant_id: str) -> None:
    async with SessionLocal() as session:
        await set_tenant_context(session, tenant_id)
        build = await session.scalar(
            select(GraphBuild)
            .where(
                GraphBuild.id == build_id,
                GraphBuild.tenant_id == tenant_id,
                GraphBuild.status == "queued",
            )
            .with_for_update()
        )
        if build is None:
            return
        try:
            async with session.begin_nested():
                await _publish(session, build)
        except DataSourceError as exc:
            build.status = "failed"
            build.error_message = str(exc)
        except Exception:
            logger.exception("Knowledge graph build %s failed", build_id)
            build.status = "failed"
            build.error_message = (
                "Graph construction failed. Check the source connection and schema."
            )
        build.finished_at = datetime.now(UTC)
        await session.commit()


async def _publish(session: AsyncSession, build: GraphBuild) -> None:
    source_query = select(DataSource).where(
        DataSource.id == build.source_id,
        DataSource.tenant_id == build.tenant_id,
    )
    source = await session.scalar(source_query)
    kb_query = _kb_query(build.tenant_id, build.knowledge_base_id)
    if not source or not eligible_source(source) or not await session.scalar(kb_query):
        raise DataSourceError("Knowledge base or graph source is unavailable")
    allowed = set(source.allowed_tables or [])
    rows, foreign_keys = await read_source(source)
    nodes, edges = extract_graph(rows, foreign_keys)
    evidence = await extract_document_evidence(
        session,
        build.tenant_id,
        build.knowledge_base_id,
        nodes,
        edges,
    )
    current = await session.scalar(
        source_query.execution_options(populate_existing=True).with_for_update(read=True)
    )
    if not current or not eligible_source(current) or set(current.allowed_tables or []) != allowed:
        raise DataSourceError("Graph source permissions changed during construction")
    if not await session.scalar(kb_query.with_for_update(read=True)):
        raise DataSourceError("Knowledge base was archived during construction")
    old = select(GraphBuild.id).where(
        GraphBuild.knowledge_base_id == build.knowledge_base_id,
        GraphBuild.source_id == build.source_id,
        GraphBuild.tenant_id == build.tenant_id,
        GraphBuild.status == "completed",
    )
    await session.execute(
        delete(GraphRecord).where(
            GraphRecord.tenant_id == build.tenant_id,
            GraphRecord.build_id.in_(old),
        )
    )
    await session.execute(
        update(GraphBuild).where(GraphBuild.id.in_(old)).values(status="superseded")
    )
    session.add_all(
        GraphRecord(tenant_id=build.tenant_id, build_id=build.id, kind=kind, payload=payload)
        for kind, records in (("node", nodes), ("edge", edges), ("document", evidence))
        for payload in records
    )
    build.status = "completed"
    await session.flush()


async def read_graph(
    session: AsyncSession,
    tenant_id: str,
    kb_id: str,
    *,
    source_id: str | None = None,
    query: str = "",
    domain: str | None = None,
    node_id: str | None = None,
    hops: int = 2,
    limit: int = 40,
    explicit: bool = False,
) -> dict:
    empty = {
        "sources": [],
        "source_id": None,
        "source_name": None,
        "build": None,
        "published_build_id": None,
        "nodes": [],
        "edges": [],
        "paths": [],
        "evidence": [],
    }
    if not await session.scalar(_kb_query(tenant_id, kb_id)):
        return empty
    sources = [
        source
        for source in await session.scalars(
            select(DataSource)
            .where(
                DataSource.tenant_id == tenant_id,
                DataSource.status == "active",
                DataSource.engine == "postgresql",
            )
            .order_by(DataSource.name, DataSource.id)
            .execution_options(populate_existing=True)
        )
        if eligible_source(source)
    ]
    if not sources:
        return empty
    status_rows = await session.scalars(
        select(GraphBuild)
        .where(
            GraphBuild.tenant_id == tenant_id,
            GraphBuild.knowledge_base_id == kb_id,
            GraphBuild.source_id.in_([item.id for item in sources]),
            GraphBuild.status != "superseded",
        )
        .order_by(GraphBuild.created_at.desc(), GraphBuild.id.desc())
        .execution_options(populate_existing=True)
    )
    latest = {}
    published = set()
    for build in status_rows:
        latest.setdefault(build.source_id, build)
        if build.status == "completed":
            published.add(build.source_id)
    source_list = [{"id": item.id, "name": item.name} for item in sources]
    selected = (
        next((source for source in sources if source.id == source_id), None)
        if source_id
        else next((source for source in sources if source.id in published), sources[0])
    )
    if not selected:
        return {**empty, "sources": source_list}
    result = {
        **empty,
        "sources": source_list,
        "source_id": selected.id,
        "source_name": selected.name,
        "build": build_view(latest.get(selected.id)),
    }

    # A single statement reads the published generation and its records. An
    # in-flight rebuild can only switch the complete generation at commit.
    records = await session.execute(
        select(GraphBuild.id, GraphRecord.kind, GraphRecord.payload)
        .outerjoin(
            GraphRecord,
            (GraphRecord.build_id == GraphBuild.id) & (GraphRecord.tenant_id == tenant_id),
        )
        .where(
            GraphBuild.tenant_id == tenant_id,
            GraphBuild.knowledge_base_id == kb_id,
            GraphBuild.source_id == selected.id,
            GraphBuild.status == "completed",
        )
    )
    graph = defaultdict(list)
    for published_build_id, kind, payload in records:
        result["published_build_id"] = published_build_id
        if kind:
            graph[kind].append(payload)
    if not graph:
        return result
    nodes, edges, raw_evidence = graph["node"], graph["edge"], graph["document"]
    chunk_ids = {proof["chunk_id"] for proof in raw_evidence}
    chunks = await current_evidence_chunks(session, tenant_id, kb_id, chunk_ids)
    document_proofs = [proof for raw in raw_evidence if (proof := live_document_proof(raw, chunks))]
    proof_by_node = defaultdict(list)
    for proof in document_proofs:
        proof_by_node[proof["node_id"]].append(proof)
    allowed = set(selected.allowed_tables or [])
    visible = []
    for node in nodes:
        provenance = (
            proof_by_node[node["id"]]
            if node["type"] == "metric"
            else [proof for proof in node["provenance"] if proof["table"] in allowed]
        )
        if provenance:
            domains = list(
                dict.fromkeys(proof["domain"] for proof in provenance if "domain" in proof)
            )
            visible.append({**node, "provenance": provenance[:8], "domains": domains})
    visible_edges = []
    for relation in edges:
        provenance = relation["provenance"]
        if provenance.get("kind") == "document":
            if proof := live_document_proof(provenance, chunks):
                visible_edges.append({**relation, "provenance": proof})
        elif provenance["table"] in allowed:
            visible_edges.append(relation)
    expanded = expand_graph(
        visible,
        visible_edges,
        query=query,
        domain=domain,
        node_id=node_id,
        hops=hops,
        limit=limit,
        explicit=explicit,
    )
    node_ids = {node["id"] for node in expanded["nodes"]}
    result["evidence"] = [proof for proof in document_proofs if proof["node_id"] in node_ids][:30]
    return {**result, **expanded}
