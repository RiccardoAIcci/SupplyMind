from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.agents.harness import ANALYSIS_ROLES
from app.db import get_session
from app.dependencies import require_role
from app.modules.ontology import engine
from app.schemas import Principal

router = APIRouter(prefix="/api/v1/ontology")
_reader = require_role(*ANALYSIS_ROLES)


class SparqlRequest(BaseModel):
    query: str = Field(min_length=1, max_length=8000)
    knowledge_base_id: str | None = None
    source_id: str | None = None
    limit: int = Field(default=50, ge=1, le=500)


class SourceRequest(BaseModel):
    source_id: str = Field(min_length=1, max_length=36)


@router.get("/overview")
async def overview(
    session: AsyncSession = Depends(get_session), principal: Principal = Depends(_reader)
):
    return await engine.get_ontology_overview(session, principal.tenant_id)


@router.post("/sparql")
async def sparql(
    payload: SparqlRequest,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(_reader),
):
    return await engine.execute_sparql(session, principal.tenant_id, **payload.model_dump())


@router.post("/validate")
async def validate(
    payload: SourceRequest,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(_reader),
):
    return await engine.validate_shacl(session, principal.tenant_id, payload.source_id)


@router.get("/actions/availability")
async def action_availability(
    source_id: str = Query(min_length=1, max_length=36),
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(_reader),
):
    return await engine.get_action_availability(session, principal.tenant_id, source_id)


@router.post("/actions/{action_id}/execute")
async def execute(
    action_id: str,
    payload: SourceRequest,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(_reader),
):
    return await engine.execute_action(session, principal, action_id, payload.source_id)
