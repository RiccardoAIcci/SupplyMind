from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import and_, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import defer

from app.api import _queue_analysis
from app.db import get_session
from app.dependencies import get_principal, require_role
from app.models import AnalysisRun, DataSource, KnowledgeBase
from app.modules.knowledge_graph.access import visible_analysis_result
from app.modules.simulations.access import (
    INVENTORY_TABLES,
    SIMULATION_TABLES,
    visible_simulation_source,
)
from app.modules.simulations.models import SimulationRun
from app.modules.simulations.schemas import (
    ExplanationAccepted,
    ExplanationRequest,
    InventoryOptions,
    InventoryRequest,
    SimulationCreateRequest,
    SimulationDetail,
    SimulationOptions,
    SimulationSourceOption,
    SimulationView,
)
from app.modules.simulations.service import (
    build_inventory,
    build_simulation,
    confirm_source,
    get_options,
    inventory_options,
    is_demo_source,
    list_sources,
    select_source,
)
from app.schemas import AnalysisRequest, Principal
from app.services.audit import audit

router = APIRouter(prefix="/api/v1/simulations", tags=["情景推演"])
can_simulate = require_role("analyst", "org_admin", "platform_admin")


def run_view(run: SimulationRun, explanation_status: str | None = None) -> SimulationView:
    return SimulationView(
        id=run.id,
        kind=run.kind,
        created_at=run.created_at,
        data_source_id=run.data_source_id,
        data_source_name=run.data_source_name,
        metric_version=run.metric_version,
        snapshot_id=run.snapshot_id,
        parameters=run.parameters,
        result=run.result,
        explanation_run_id=run.explanation_run_id,
        explanation_status=explanation_status,
    )


def joined_explanation():
    return and_(
        SimulationRun.explanation_run_id == AnalysisRun.id,
        SimulationRun.tenant_id == AnalysisRun.tenant_id,
    )


@router.get("/options", response_model=SimulationOptions)
async def simulation_options(
    source_id: str | None = Query(default=None, min_length=1, max_length=36),
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(get_principal),
) -> SimulationOptions:
    source = await select_source(session, principal.tenant_id, source_id)
    options = await get_options(source)
    await confirm_source(session, source)
    return options


@router.get("/sources", response_model=list[SimulationSourceOption])
async def simulation_sources(
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(get_principal),
) -> list[SimulationSourceOption]:
    sources = await list_sources(session, principal.tenant_id)
    return source_options(sources)


def source_options(sources: list[DataSource]) -> list[SimulationSourceOption]:
    return [
        SimulationSourceOption(id=source.id, name=source.name, is_demo=is_demo_source(source))
        for source in sources
    ]


@router.post("", response_model=SimulationView, status_code=201)
async def create_simulation(
    payload: SimulationCreateRequest,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(can_simulate),
) -> SimulationView:
    source = await select_source(session, principal.tenant_id, payload.data_source_id)
    run = await build_simulation(source, payload, principal.user_id)
    await confirm_source(session, source)
    return await save_simulation(session, principal, run)


@router.get("/inventory/sources", response_model=list[SimulationSourceOption])
async def inventory_sources(
    session: AsyncSession = Depends(get_session), principal: Principal = Depends(get_principal),
):
    return source_options(await list_sources(session, principal.tenant_id, INVENTORY_TABLES))


@router.get("/inventory/options", response_model=InventoryOptions)
async def get_inventory_options(
    source_id: str = Query(min_length=1, max_length=36),
    factory: str | None = Query(default=None, min_length=1, max_length=160),
    session: AsyncSession = Depends(get_session), principal: Principal = Depends(get_principal),
):
    source = await select_source(session, principal.tenant_id, source_id, INVENTORY_TABLES)
    options = await inventory_options(source, factory)
    await confirm_source(session, source, INVENTORY_TABLES)
    return options


@router.post("/inventory", response_model=SimulationView, status_code=201)
async def create_inventory(
    payload: InventoryRequest, session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(can_simulate),
):
    source = await select_source(session, principal.tenant_id, payload.data_source_id, INVENTORY_TABLES)
    run = await build_inventory(source, payload, principal.user_id)
    await confirm_source(session, source, INVENTORY_TABLES)
    return await save_simulation(session, principal, run)


async def save_simulation(
    session: AsyncSession, principal: Principal, run: SimulationRun
) -> SimulationView:
    session.add(run)
    await session.flush()
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "simulation.created",
        "simulation_run",
        run.id,
        {"snapshot_id": run.snapshot_id, "metric_version": run.metric_version},
    )
    await session.commit()
    return run_view(run)


@router.get("", response_model=list[SimulationView])
async def list_simulations(
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=50),
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(get_principal),
) -> list[SimulationView]:
    rows = await session.execute(
        select(SimulationRun, AnalysisRun.status)
        .outerjoin(AnalysisRun, joined_explanation())
        .where(
            SimulationRun.tenant_id == principal.tenant_id,
            visible_simulation_source(session, principal.tenant_id, SimulationRun.data_source_id),
        )
        .options(defer(SimulationRun.snapshot_orders), defer(SimulationRun.inventory_snapshot))
        .order_by(SimulationRun.created_at.desc(), SimulationRun.id.desc())
        .offset((page - 1) * page_size)
        .limit(page_size)
    )
    return [run_view(run, explanation_status) for run, explanation_status in rows]


@router.get("/{simulation_id}", response_model=SimulationDetail)
async def get_simulation(
    simulation_id: str,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(get_principal),
) -> SimulationDetail:
    row = (
        await session.execute(
            select(SimulationRun, AnalysisRun, KnowledgeBase.name)
            .outerjoin(AnalysisRun, joined_explanation())
            .outerjoin(
                KnowledgeBase,
                and_(
                    KnowledgeBase.id == AnalysisRun.knowledge_base_id,
                    KnowledgeBase.tenant_id == AnalysisRun.tenant_id,
                ),
            )
            .where(
                SimulationRun.id == simulation_id,
                SimulationRun.tenant_id == principal.tenant_id,
                visible_simulation_source(session, principal.tenant_id, SimulationRun.data_source_id),
            )
            .options(defer(SimulationRun.snapshot_orders))
        )
    ).one_or_none()
    if row is None:
        raise HTTPException(status_code=404, detail="推演记录不存在")
    run, explanation, library_name = row
    view = run_view(run, explanation.status if explanation else None)
    return SimulationDetail(
        **view.model_dump(),
        inventory_snapshot=run.inventory_snapshot,
        explanation_error=explanation.error_message if explanation else None,
        explanation_knowledge_base_id=explanation.knowledge_base_id if explanation else None,
        explanation_knowledge_base_name=library_name,
        explanation_result=(
            await visible_analysis_result(session, explanation, principal.role)
            if explanation else None
        ),
    )


async def _simulation_for_update(
    session: AsyncSession, simulation_id: str, tenant_id: str
) -> SimulationRun:
    scope = (
        SimulationRun.id == simulation_id,
        SimulationRun.tenant_id == tenant_id,
        visible_simulation_source(session, tenant_id, SimulationRun.data_source_id),
    )
    if session.get_bind().dialect.name == "sqlite":
        await session.execute(update(SimulationRun).where(*scope).values(id=SimulationRun.id))
    run = await session.scalar(
        select(SimulationRun)
        .where(*scope)
        .options(defer(SimulationRun.snapshot_orders))
        .with_for_update()
    )
    if run is None:
        raise HTTPException(status_code=404, detail="推演记录不存在")
    return run


@router.delete("/{simulation_id}", status_code=204)
async def delete_simulation(
    simulation_id: str,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(can_simulate),
) -> None:
    run = await _simulation_for_update(session, simulation_id, principal.tenant_id)
    if principal.role == "analyst" and run.created_by not in (None, principal.user_id):
        raise HTTPException(403, "仅创建人或组织管理员可删除该推演记录")
    if run.explanation_run_id:
        explanation_status = await session.scalar(
            select(AnalysisRun.status).where(
                AnalysisRun.id == run.explanation_run_id, AnalysisRun.tenant_id == principal.tenant_id
            )
        )
        if explanation_status in {"queued", "running", "waiting_approval"}:
            raise HTTPException(409, "推演解读正在生成中，请稍候再删除")
    await session.delete(run)
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "simulation.deleted",
        "simulation",
        run.id,
        {"kind": run.kind, "data_source_id": run.data_source_id},
    )
    await session.commit()


@router.post("/{simulation_id}/explain", response_model=ExplanationAccepted, status_code=202)
async def explain_simulation(
    simulation_id: str,
    payload: ExplanationRequest,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(can_simulate),
) -> ExplanationAccepted:
    run = await _simulation_for_update(session, simulation_id, principal.tenant_id)
    required = INVENTORY_TABLES if run.kind == "inventory" else SIMULATION_TABLES
    source = await select_source(session, principal.tenant_id, run.data_source_id, required)
    await confirm_source(session, source, required)
    library = await session.scalar(
        select(KnowledgeBase).where(
            KnowledgeBase.id == payload.knowledge_base_id,
            KnowledgeBase.tenant_id == principal.tenant_id,
        )
    )
    if library is None:
        raise HTTPException(status_code=404, detail="知识库不存在")
    if library.is_archived:
        raise HTTPException(status_code=422, detail="归档知识库不能用于推演解读")

    previous = (
        await session.scalar(
            select(AnalysisRun).where(
                AnalysisRun.id == run.explanation_run_id,
                AnalysisRun.tenant_id == principal.tenant_id,
            )
        )
        if run.explanation_run_id
        else None
    )
    if previous and previous.status not in {"failed", "cancelled"}:
        if previous.knowledge_base_id != library.id:
            raise HTTPException(status_code=409, detail="此记录已关联其他知识库的解读")
        return ExplanationAccepted(run_id=previous.id, status=previous.status)

    request = AnalysisRequest(
        question=(f"库存需求情景推演解读 · {run.parameters['material_code']}" if run.kind == "inventory"
                  else f"采购交付准时率情景推演解读 · {run.parameters['supplier_code']}"),
        data_source_id=run.data_source_id,
        knowledge_base_id=library.id,
    )
    queued = await _queue_analysis(request, principal, session, None, simulation_run=run)
    return ExplanationAccepted(run_id=queued.id, status=queued.status)
