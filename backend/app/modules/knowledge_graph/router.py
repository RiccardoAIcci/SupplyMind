from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_session
from app.dependencies import require_role
from app.modules.knowledge.service import get_tenant_knowledge_base
from app.modules.knowledge_graph.service import build_view, queue_build, read_graph
from app.schemas import Principal
from app.services.audit import audit

router = APIRouter(prefix="/api/v1", tags=["knowledge"])
Domain = Literal["procurement", "inventory", "production", "quality", "delivery", "sales"]


class RebuildRequest(BaseModel):
    source_id: str = Field(min_length=1, max_length=36)


@router.get("/knowledge-bases/{knowledge_base_id}/graph")
async def query_knowledge_graph(
    knowledge_base_id: str,
    q: str = Query(default="", max_length=240),
    source_id: str | None = Query(default=None, max_length=36),
    domain: Domain | None = None,
    node_id: str | None = Query(default=None, max_length=200),
    hops: int = Query(default=2, ge=0, le=2),
    limit: int = Query(default=40, ge=1, le=100),
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("analyst", "org_admin", "platform_admin")),
) -> dict:
    kb = await get_tenant_knowledge_base(session, knowledge_base_id, principal.tenant_id)
    if kb.is_archived:
        raise HTTPException(404, "Active knowledge base not found")
    graph = await read_graph(
        session,
        principal.tenant_id,
        kb.id,
        source_id=source_id,
        query=q,
        domain=domain,
        node_id=node_id,
        hops=hops,
        limit=limit,
    )
    if source_id and graph["source_id"] != source_id:
        raise HTTPException(404, "Active graph source not found")
    return graph


@router.post("/knowledge-bases/{knowledge_base_id}/graph/rebuild", status_code=202)
async def rebuild_knowledge_graph(
    knowledge_base_id: str,
    payload: RebuildRequest,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
) -> dict:
    build = await queue_build(
        session,
        principal.tenant_id,
        knowledge_base_id,
        payload.source_id,
    )
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "knowledge_graph.rebuild_queued",
        "knowledge_base",
        knowledge_base_id,
        {"graph_build_id": build.id, "source_id": payload.source_id},
    )
    await session.commit()
    return {"build": build_view(build)}
