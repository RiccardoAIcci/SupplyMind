import math

from pgvector.sqlalchemy import Vector
from sqlalchemy import cast, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.runtime_context import get_tenant_actor_role
from app.models import Chunk, Document
from app.modules.knowledge.repository import (
    active_chunk_conditions,
    chunk_filename,
    document_visible_to_role,
)
from app.services.llm import OpenAICompatibleClient


class RetrievalError(RuntimeError):
    pass


def cosine_similarity(left: list[float], right: list[float]) -> float:
    if len(left) != len(right) or not left or not right:
        return 0.0
    dot = sum(a * b for a, b in zip(left, right, strict=True))
    left_norm = math.sqrt(sum(value * value for value in left))
    right_norm = math.sqrt(sum(value * value for value in right))
    return dot / (left_norm * right_norm) if left_norm and right_norm else 0.0


async def search_knowledge(
    session: AsyncSession, tenant_id: str, knowledge_base_id: str, query: str, limit: int = 5,
    *, include_graph: bool = True,
) -> list[dict]:
    from app.rag.retrieval import AdvancedRetriever

    advanced = await AdvancedRetriever().search(
        session, tenant_id, knowledge_base_id, query, limit, include_graph=include_graph,
    )
    return advanced.results


async def search_knowledge_dense_legacy(
    session: AsyncSession, tenant_id: str, knowledge_base_id: str, query: str, limit: int = 5
) -> list[dict]:
    vector = (await OpenAICompatibleClient().embed([query]))[0]
    query = (
        select(Chunk, Document, chunk_filename().label("document_name"))
        .join(Document, Chunk.document_id == Document.id)
        .where(
            Chunk.tenant_id == tenant_id,
            Document.tenant_id == tenant_id,
            Document.knowledge_base_id == knowledge_base_id,
            *active_chunk_conditions(),
        )
    )
    viewer_role = get_tenant_actor_role()
    bind = session.get_bind()
    fetch_limit = limit * 3 if viewer_role not in (None, "org_admin", "platform_admin") else limit
    if bind is not None and bind.dialect.name == "postgresql":
        dimensions = get_settings().embedding_dimension
        distance = cast(Chunk.embedding, Vector(dimensions)).cosine_distance(vector)
        rows = await session.execute(
            query.add_columns((1 - distance).label("score"))
            .where(Chunk.embedding.is_not(None))
            .order_by(distance)
            .limit(fetch_limit)
        )
        return [
            {
                "text": chunk.text,
                "score": round(float(score), 6),
                "document_id": document.id,
                "document_name": filename,
                "document_version": chunk.document_version,
                "location": {**chunk.location, "version": chunk.document_version},
                "chunk_id": chunk.id,
            }
            for chunk, document, filename, score in rows.all()
            if document_visible_to_role(document, viewer_role)
        ][:limit]
    rows = await session.execute(query)
    ranked = [
        (cosine_similarity(vector, chunk.embedding), chunk, document, filename)
        for chunk, document, filename in rows.all()
        if chunk.embedding and document_visible_to_role(document, viewer_role)
    ]
    ranked.sort(key=lambda item: item[0], reverse=True)
    return [
        {
            "text": chunk.text,
            "score": round(score, 6),
            "document_id": document.id,
            "document_name": filename,
            "document_version": chunk.document_version,
            "location": {**chunk.location, "version": chunk.document_version},
            "chunk_id": chunk.id,
        }
        for score, chunk, document, filename in ranked[:limit]
    ]
