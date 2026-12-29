import asyncio
import secrets
from datetime import UTC, datetime

from fastapi import APIRouter, Body, Depends, Header, HTTPException, Query, Response, status
from fastapi.responses import StreamingResponse
from kombu.exceptions import OperationalError as BrokerOperationalError
from sqlalchemy import delete, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.distributed_lock import acquire_distributed_lock
from app.db import get_session
from app.dependencies import get_principal, require_role
from app.models import (
    A2ATask,
    AgentApproval,
    AgentStep,
    AnalysisEvent,
    AnalysisRun,
    AuditEvent,
    Conversation,
    ConversationMessage,
    DataSource,
    KnowledgeBase,
    Organization,
    Report,
    ReportExport,
    UserMemory,
)
from app.modules.evolution.models import EvolutionSignal
from app.modules.evolution.service import active_prompt_versions
from app.modules.knowledge_graph.access import visible_analysis_result
from app.modules.media.access import visible_attachment_run
from app.modules.media.assets import owned_attachment
from app.modules.simulations.access import (
    EXPLANATION_GRAPH_VERSION,
    source_supports_simulations,
    visible_simulation_conversation,
    visible_simulation_explanation,
)
from app.modules.simulations.models import SimulationRun
from app.schemas import AgentStepView, AnalysisAccepted, AnalysisRequest, AnalysisView, Principal
from app.services.audit import audit
from app.services.events import append_event, create_outbox_event, stream_events
from app.services.llm import analysis_model_configuration
from app.services.storage import ReportExportAsset, delete_report_export_assets

router = APIRouter()
a2a_router = APIRouter()


async def _visible_analysis_for_user(
    session: AsyncSession, run_id: str, principal: Principal, *, lock: bool = False
) -> AnalysisRun | None:
    scope = (
        AnalysisRun.id == run_id,
        AnalysisRun.tenant_id == principal.tenant_id,
        visible_attachment_run(principal.user_id),
        visible_simulation_explanation(session),
    )
    query = select(AnalysisRun).where(*scope)
    if lock:
        if session.get_bind().dialect.name == "sqlite":
            # Start a SQLite write transaction before checking state for mutation.
            await session.execute(update(AnalysisRun).where(*scope).values(id=AnalysisRun.id))
        else:
            query = query.with_for_update()
    return await session.scalar(query)


async def _queue_analysis(
    payload: AnalysisRequest,
    principal: Principal,
    session: AsyncSession,
    idempotency_key: str | None,
    *,
    simulation_run: SimulationRun | None = None,
) -> AnalysisRun:
    if payload.image_attachment_id:
        attachment = await owned_attachment(session, payload.image_attachment_id, principal)
        if attachment.status != "completed":
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "image_attachment_unavailable",
                    "message": "图片附件尚未成功完成识别",
                    "status": attachment.status,
                },
            )
    if not payload.knowledge_base_id:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail={
                "code": "knowledge_base_required",
                "message": "必须选择知识库后才能发起真实分析",
                "hint": "请先选择一个未归档且已完成摄取的知识库。",
            },
        )
    source = await session.scalar(
        select(DataSource).where(
            DataSource.id == payload.data_source_id,
            DataSource.tenant_id == principal.tenant_id,
        )
    )
    if not source:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail={
                "code": "data_source_not_found",
                "message": "所选数据源不存在或不属于当前组织",
            },
        )
    if source.status != "active" and simulation_run is None:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail={
                "code": "data_source_unavailable",
                "message": "所选数据源当前不可用于分析",
                "status": source.status,
                "hint": "请先测试连接并完成 Schema 同步，或启用该数据源。",
            },
        )
    if simulation_run is not None and not source_supports_simulations(source):
        raise HTTPException(403, "数据源已停用或未授权访问采购订单和供应商表")
    knowledge_base = await session.scalar(
        select(KnowledgeBase).where(
            KnowledgeBase.id == payload.knowledge_base_id,
            KnowledgeBase.tenant_id == principal.tenant_id,
        )
    )
    if not knowledge_base:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail={
                "code": "knowledge_base_not_found",
                "message": "所选知识库不存在或不属于当前组织",
            },
        )
    if knowledge_base.is_archived:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail={
                "code": "knowledge_base_archived",
                "message": "归档知识库不能用于新的分析",
            },
        )
    if not source.allowed_tables and simulation_run is None:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail={
                "code": "schema_allowlist_required",
                "message": "数据源尚未配置可查询表白名单",
                "hint": "完成 Schema 同步后选择至少一张允许查询的业务表。",
            },
        )
    async with acquire_distributed_lock(
        f"analysis:submit:{principal.tenant_id}", ttl_ms=5_000, wait_timeout=5.0
    ):
        if idempotency_key:
            existing = await session.scalar(
                select(AnalysisRun)
                .where(
                    AnalysisRun.tenant_id == principal.tenant_id,
                    AnalysisRun.idempotency_key == idempotency_key,
                )
                .order_by(AnalysisRun.created_at.desc())
            )
            if existing:
                if not await _visible_analysis_for_user(session, existing.id, principal):
                    raise HTTPException(status_code=409, detail="分析幂等键已使用")
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail={
                        "message": "分析幂等键已使用",
                        "run_id": existing.id,
                        "status": existing.status,
                    },
                )
        organization = await session.scalar(
            select(Organization).where(Organization.id == principal.tenant_id)
        )
        quota = (organization.quota_config if organization else {}) or {}
        concurrent = int(
            await session.scalar(
                select(func.count())
                .select_from(AnalysisRun)
                .where(
                    AnalysisRun.tenant_id == principal.tenant_id,
                    AnalysisRun.status.in_(["queued", "running"]),
                )
            )
            or 0
        )
        if concurrent >= int(quota.get("max_concurrent_analyses", 4)):
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail="已达到组织并发分析配额，请稍后重试",
            )
        daily_runs = int(
            await session.scalar(
                select(func.count())
                .select_from(AnalysisRun)
                .where(
                    AnalysisRun.tenant_id == principal.tenant_id,
                    func.date(AnalysisRun.created_at) == datetime.now(UTC).date(),
                )
            )
            or 0
        )
        if daily_runs >= int(quota.get("daily_analysis_runs", 100)):
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail="已达到组织每日分析配额，请明日再试",
            )
        conversation = None
        if payload.conversation_id:
            scope = (
                Conversation.id == payload.conversation_id,
                Conversation.tenant_id == principal.tenant_id,
                Conversation.created_by == principal.user_id,
                visible_simulation_conversation(session),
            )
            if session.get_bind().dialect.name == "sqlite":
                await session.execute(
                    update(Conversation).where(*scope).values(title=Conversation.title)
                )
            conversation = await session.scalar(select(Conversation).where(*scope).with_for_update())
        if conversation is None:
            conversation = Conversation(
                tenant_id=principal.tenant_id,
                title=payload.question[:80],
                created_by=principal.user_id,
            )
            session.add(conversation)
            await session.flush()
        run = AnalysisRun(
            tenant_id=principal.tenant_id,
            conversation_id=conversation.id,
            data_source_id=payload.data_source_id,
            knowledge_base_id=payload.knowledge_base_id,
            image_attachment_id=payload.image_attachment_id,
            question=payload.question,
            status="queued",
            attempts=0,
            idempotency_key=idempotency_key,
            prompt_versions=await active_prompt_versions(session, principal.tenant_id),
            model_configuration=analysis_model_configuration(),
            graph_version=EXPLANATION_GRAPH_VERSION if simulation_run else "enterprise-v2",
        )
        session.add(run)
        await session.flush()
        session.add(
            ConversationMessage(
                tenant_id=principal.tenant_id,
                conversation_id=conversation.id,
                role="user",
                content=payload.question,
                metadata_json={
                    "analysis_run_id": run.id,
                    "data_source_id": payload.data_source_id,
                    "knowledge_base_id": payload.knowledge_base_id,
                    **(
                        {"image_attachment_id": payload.image_attachment_id}
                        if payload.image_attachment_id
                        else {}
                    ),
                },
            )
        )
        run.checkpoint_thread_id = f"{principal.tenant_id}:{principal.user_id}:{run.id}"
        if simulation_run is not None:
            simulation_run.explanation_run_id = run.id
            await audit(
                session,
                principal.tenant_id,
                principal.user_id,
                "simulation.explanation_requested",
                "simulation_run",
                simulation_run.id,
                {"analysis_run_id": run.id, "knowledge_base_id": run.knowledge_base_id},
            )
        session.add(
            create_outbox_event(
                run,
                "analysis.requested",
                {"run_id": run.id, "conversation_id": conversation.id},
            )
        )
        await append_event(
            session,
            run,
            "queued",
            {"run_id": run.id, "conversation_id": conversation.id},
            commit=False,
        )
        await session.commit()
    try:
        from scripts.worker import celery_app

        await asyncio.to_thread(
            celery_app.send_task, "supplymind.outbox.dispatch", queue="analysis"
        )
    except (BrokerOperationalError, OSError, RuntimeError):
        # The committed Outbox row is retried by Celery Beat when the broker recovers.
        pass
    return run


@router.post("/analyses", response_model=AnalysisAccepted, status_code=status.HTTP_202_ACCEPTED)
async def create_analysis(
    payload: AnalysisRequest,
    principal: Principal = Depends(require_role("analyst", "org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
    idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
) -> AnalysisAccepted:
    run = await _queue_analysis(payload, principal, session, idempotency_key)
    return AnalysisAccepted(
        run_id=run.id,
        conversation_id=run.conversation_id,
        stream_url=f"/api/v1/analyses/{run.id}/stream",
    )


@router.post("/analyses/stream")
async def stream_analysis(
    payload: AnalysisRequest,
    principal: Principal = Depends(require_role("analyst", "org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
    idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
) -> StreamingResponse:
    run = await _queue_analysis(payload, principal, session, idempotency_key)
    return StreamingResponse(
        stream_events(run.id, principal.tenant_id, role=principal.role, user_id=principal.user_id),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@a2a_router.get("/.well-known/agent-card.json")
async def a2a_agent_card() -> dict:
    base = get_settings().a2a_public_base_url.rstrip("/")
    return {
        "name": "SupplyMind Supply Chain Analyst",
        "description": "Tenant-scoped, evidence-grounded, read-only supply-chain analysis agent",
        "url": f"{base}/a2a",
        "protocolVersion": "1.0",
        "version": "2.0.0",
        "capabilities": {"streaming": True, "pushNotifications": False},
        "securitySchemes": {"bearer": {"type": "http", "scheme": "bearer", "format": "JWT"}},
        "security": [{"bearer": []}],
        "defaultInputModes": ["text/plain", "application/json"],
        "defaultOutputModes": ["text/plain", "application/json"],
        "skills": [
            {
                "id": "supply-chain-analysis",
                "name": "Read-only supply-chain analysis",
                "description": "Analyze approved business data with guarded SQL and evidence citations",
                "tags": ["supply-chain", "analytics", "sql", "read-only"],
            },
            {
                "id": "knowledge-research",
                "name": "Advanced RAG knowledge research",
                "description": "Retrieve tenant knowledge using hybrid BM25 and vector search",
                "tags": ["rag", "knowledge", "citations"],
            },
        ],
    }


def _a2a_error(request_id, code: int, message: str) -> dict:
    return {"jsonrpc": "2.0", "id": request_id, "error": {"code": code, "message": message}}


@a2a_router.post("/a2a")
async def a2a_jsonrpc(
    payload: dict = Body(...),
    principal: Principal = Depends(require_role("analyst", "org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> dict:
    request_id = payload.get("id")
    method = payload.get("method")
    params = payload.get("params") or {}
    if method == "message/send":
        message = params.get("message") or {}
        parts = message.get("parts") or []
        question = "\n".join(
            str(part.get("text", "")) for part in parts if isinstance(part, dict)
        ).strip()
        metadata = {**(message.get("metadata") or {}), **(params.get("metadata") or {})}
        if (
            not question
            or not metadata.get("data_source_id")
            or not metadata.get("knowledge_base_id")
        ):
            return _a2a_error(
                request_id,
                -32602,
                "text, data_source_id and knowledge_base_id are required",
            )
        request = AnalysisRequest(
            question=question,
            data_source_id=metadata["data_source_id"],
            knowledge_base_id=metadata["knowledge_base_id"],
            conversation_id=metadata.get("conversation_id"),
        )
        run = await _queue_analysis(
            request,
            principal,
            session,
            f"a2a:{message.get('messageId') or secrets.token_urlsafe(16)}",
        )
        task = A2ATask(
            tenant_id=principal.tenant_id,
            analysis_run_id=run.id,
            context_id=message.get("contextId") or run.conversation_id,
            status="submitted",
            created_by=principal.user_id,
        )
        session.add(task)
        await session.commit()
        return {
            "jsonrpc": "2.0",
            "id": request_id,
            "result": {
                "id": task.id,
                "contextId": task.context_id,
                "status": {"state": "submitted"},
                "metadata": {
                    "analysis_run_id": run.id,
                    "stream_url": f"/a2a/tasks/{task.id}/stream",
                },
            },
        }
    if method in {"tasks/get", "tasks/cancel"}:
        task = await session.scalar(
            select(A2ATask)
            .join(AnalysisRun, A2ATask.analysis_run_id == AnalysisRun.id)
            .where(
                A2ATask.id == params.get("id"),
                A2ATask.tenant_id == principal.tenant_id,
                AnalysisRun.tenant_id == principal.tenant_id,
                visible_attachment_run(principal.user_id),
                visible_simulation_explanation(session),
            )
        )
        if not task:
            return _a2a_error(request_id, -32001, "Task not found")
        run = await session.scalar(
            select(AnalysisRun).where(
                AnalysisRun.id == task.analysis_run_id,
                AnalysisRun.tenant_id == principal.tenant_id,
            )
        )
        if method == "tasks/cancel" and run and run.status in {"queued", "running"}:
            run.status = "cancelled"
            run.finished_at = datetime.now(UTC)
            task.status = "cancelled"
            await session.commit()
            await append_event(session, run, "cancelled", {"run_id": run.id, "source": "a2a"})
        state_map = {
            "queued": "submitted",
            "running": "working",
            "completed": "completed",
            "failed": "failed",
            "cancelled": "canceled",
        }
        return {
            "jsonrpc": "2.0",
            "id": request_id,
            "result": {
                "id": task.id,
                "contextId": task.context_id,
                "status": {"state": state_map.get(run.status if run else "failed", "failed")},
                "artifacts": (
                    [
                        {
                            "artifactId": run.id,
                            "parts": [
                                {
                                    "data": await visible_analysis_result(
                                        session, run, principal.role
                                    )
                                    or {},
                                }
                            ],
                        }
                    ]
                    if run and run.status == "completed"
                    else []
                ),
            },
        }
    return _a2a_error(request_id, -32601, "Method not found")


@a2a_router.get("/a2a/tasks/{task_id}/stream")
async def a2a_task_stream(
    task_id: str,
    last_event_id: int = Header(default=0, alias="Last-Event-ID", ge=0),
    principal: Principal = Depends(get_principal),
    session: AsyncSession = Depends(get_session),
) -> StreamingResponse:
    task = await session.scalar(
        select(A2ATask)
        .join(AnalysisRun, A2ATask.analysis_run_id == AnalysisRun.id)
        .where(
            A2ATask.id == task_id,
            A2ATask.tenant_id == principal.tenant_id,
            AnalysisRun.tenant_id == principal.tenant_id,
            visible_attachment_run(principal.user_id),
            visible_simulation_explanation(session),
        )
    )
    if not task:
        raise HTTPException(status_code=404, detail="A2A task not found")
    return StreamingResponse(
        stream_events(
            task.analysis_run_id,
            principal.tenant_id,
            last_event_id,
            role=principal.role,
            user_id=principal.user_id,
        ),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.get("/analyses", response_model=list[AnalysisView])
async def list_analyses(
    response: Response,
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=10, ge=10, le=100),
    principal: Principal = Depends(get_principal),
    session: AsyncSession = Depends(get_session),
) -> list[AnalysisView]:
    query = select(AnalysisRun).where(
        AnalysisRun.tenant_id == principal.tenant_id,
        visible_attachment_run(principal.user_id),
        visible_simulation_explanation(session),
    )
    total = int(await session.scalar(select(func.count()).select_from(query.subquery())) or 0)
    response.headers["X-Total-Count"] = str(total)
    response.headers["X-Page"] = str(page)
    response.headers["X-Page-Size"] = str(page_size)
    result = await session.scalars(
        query.order_by(AnalysisRun.created_at.desc())
        .offset((page - 1) * page_size)
        .limit(page_size)
    )
    return [
        AnalysisView.model_validate(run, from_attributes=True).model_copy(
            update={
                "result": await visible_analysis_result(session, run, principal.role),
            }
        )
        for run in result
    ]


@router.get("/analyses/{analysis_id}", response_model=AnalysisView)
async def get_analysis(
    analysis_id: str,
    principal: Principal = Depends(get_principal),
    session: AsyncSession = Depends(get_session),
) -> AnalysisView:
    run = await _visible_analysis_for_user(session, analysis_id, principal)
    if not run:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Analysis run not found")
    return AnalysisView.model_validate(run, from_attributes=True).model_copy(
        update={
            "result": await visible_analysis_result(session, run, principal.role),
        }
    )


async def _delete_report_exports(
    session: AsyncSession, tenant_id: str, report_ids: list[str], conflict_detail: str
) -> list[ReportExportAsset]:
    if not report_ids:
        return []
    scope = (ReportExport.report_id.in_(report_ids), ReportExport.tenant_id == tenant_id)
    exports = (
        await session.execute(
            select(
                ReportExport.status,
                ReportExport.storage_backend,
                ReportExport.file_path,
                ReportExport.object_key,
            )
            .where(*scope)
            .order_by(ReportExport.id)
            .with_for_update()
        )
    ).all()
    if any(export.status in {"queued", "running"} for export in exports):
        raise HTTPException(status.HTTP_409_CONFLICT, conflict_detail)
    await session.execute(delete(ReportExport).where(*scope))
    return [(export.storage_backend, export.file_path, export.object_key) for export in exports]


@router.delete("/analyses/{run_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_analysis(
    run_id: str,
    principal: Principal = Depends(require_role("analyst", "org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> None:
    tenant_id = principal.tenant_id
    run = await _visible_analysis_for_user(session, run_id, principal, lock=True)
    if run is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Analysis run not found")
    if run.status in {"queued", "running", "waiting_approval"}:
        raise HTTPException(status.HTTP_409_CONFLICT, "分析正在运行或等待审批，请先取消后再删除")

    conversation_scope = (
        Conversation.id == run.conversation_id,
        Conversation.tenant_id == tenant_id,
    )
    if principal.role == "analyst":
        owner_id = await session.scalar(select(Conversation.created_by).where(*conversation_scope))
        if owner_id not in (None, principal.user_id):
            raise HTTPException(status.HTTP_403_FORBIDDEN, "仅创建人或组织管理员可删除该分析记录")

    # Lock simulations before conversations to match explain_simulation.
    await session.execute(
        update(SimulationRun)
        .where(SimulationRun.explanation_run_id == run.id, SimulationRun.tenant_id == tenant_id)
        .values(explanation_run_id=None)
    )
    conversation = await session.scalar(
        select(Conversation).where(*conversation_scope).with_for_update()
    )

    reports = (Report.analysis_run_id == run.id, Report.tenant_id == tenant_id)
    report_ids = list(
        await session.scalars(select(Report.id).where(*reports).order_by(Report.id).with_for_update())
    )
    export_assets = await _delete_report_exports(
        session, tenant_id, report_ids, "关联报告正在导出 PDF，请稍候再删除"
    )
    if report_ids:
        await session.execute(delete(Report).where(*reports))

    for model in (AnalysisEvent, AgentApproval, AgentStep, A2ATask):
        await session.execute(
            delete(model).where(model.analysis_run_id == run.id, model.tenant_id == tenant_id)
        )
    await session.execute(
        delete(EvolutionSignal)
        .where(EvolutionSignal.run_id == run.id, EvolutionSignal.tenant_id == tenant_id)
    )
    await session.execute(
        update(UserMemory)
        .where(UserMemory.source_run_id == run.id, UserMemory.tenant_id == tenant_id)
        .values(source_run_id=None)
    )

    other_run_count = await session.scalar(
        select(func.count()).select_from(AnalysisRun).where(
            AnalysisRun.conversation_id == run.conversation_id,
            AnalysisRun.tenant_id == tenant_id,
            AnalysisRun.id != run.id,
        )
    )
    messages = delete(ConversationMessage).where(
        ConversationMessage.conversation_id == run.conversation_id,
        ConversationMessage.tenant_id == tenant_id,
    )
    if other_run_count:
        messages = messages.where(
            ConversationMessage.metadata_json["analysis_run_id"].as_string() == run.id
        )
    await session.execute(messages)
    await session.delete(run)
    if not other_run_count and conversation:
        await session.flush()
        await session.delete(conversation)
    await audit(
        session,
        tenant_id,
        principal.user_id,
        "analysis.deleted",
        "analysis_run",
        run.id,
        {"question": run.question[:120], "status": run.status},
    )
    await session.commit()
    if export_assets:
        await asyncio.to_thread(delete_report_export_assets, export_assets)


async def _analysis_step_views(session: AsyncSession, run: AnalysisRun) -> list[AgentStepView]:
    steps = list(
        await session.scalars(
            select(AgentStep)
            .where(AgentStep.analysis_run_id == run.id, AgentStep.tenant_id == run.tenant_id)
            .order_by(AgentStep.created_at)
        )
    )
    fallback = None
    if any(not (step.output or {}).get("trace_id") for step in steps):
        audit_trace_id = AuditEvent.details["trace_id"].as_string()
        fallback = await session.scalar(
            select(audit_trace_id)
            .where(
                AuditEvent.tenant_id == run.tenant_id,
                AuditEvent.resource_id == run.id,
                audit_trace_id != "",
            )
            .order_by(AuditEvent.occurred_at.desc(), AuditEvent.id.desc())
            .limit(1)
        )
    return [
        AgentStepView.model_validate(step, from_attributes=True).model_copy(
            update={"trace_id": (step.output or {}).get("trace_id") or fallback}
        )
        for step in steps
    ]


@router.get("/analyses/{analysis_id}/steps", response_model=list[AgentStepView])
async def get_analysis_steps(
    analysis_id: str,
    principal: Principal = Depends(get_principal),
    session: AsyncSession = Depends(get_session),
) -> list[AgentStepView]:
    run = await _visible_analysis_for_user(session, analysis_id, principal)
    if not run:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Analysis run not found")
    return await _analysis_step_views(session, run)


@router.get("/analyses/{analysis_id}/events")
async def get_analysis_events(
    analysis_id: str,
    principal: Principal = Depends(get_principal),
    session: AsyncSession = Depends(get_session),
) -> dict:
    run = await _visible_analysis_for_user(session, analysis_id, principal)
    if not run:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Analysis run not found")
    steps = await _analysis_step_views(session, run)
    return {
        "run_id": run.id,
        "status": run.status,
        "conversation_id": run.conversation_id,
        "sql": run.sql,
        "sql_draft": run.sql_draft,
        "guard_error": run.guard_error,
        "result": await visible_analysis_result(session, run, principal.role),
        "steps": [step.model_dump(mode="json") for step in steps],
        "last_event_sequence": run.last_event_sequence,
        "route": run.route,
    }


@router.get("/analyses/{analysis_id}/stream")
async def resume_analysis_stream(
    analysis_id: str,
    last_event_id: int = Header(default=0, alias="Last-Event-ID", ge=0),
    principal: Principal = Depends(get_principal),
    session: AsyncSession = Depends(get_session),
) -> StreamingResponse:
    run = await _visible_analysis_for_user(session, analysis_id, principal)
    if not run:
        raise HTTPException(status_code=404, detail="Analysis run not found")
    return StreamingResponse(
        stream_events(
            run.id,
            principal.tenant_id,
            last_event_id,
            role=principal.role,
            user_id=principal.user_id,
        ),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.post("/analyses/{analysis_id}/retry")
async def retry_analysis(
    analysis_id: str,
    principal: Principal = Depends(require_role("analyst", "org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> StreamingResponse:
    run = await _visible_analysis_for_user(session, analysis_id, principal)
    if not run:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Analysis run not found")
    if run.graph_version == EXPLANATION_GRAPH_VERSION:
        raise HTTPException(status_code=409, detail="请从原情景推演记录重新发起解读")
    if run.status not in {"failed", "cancelled"}:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="当前运行不可重试")
    request = AnalysisRequest(
        data_source_id=run.data_source_id,
        knowledge_base_id=run.knowledge_base_id,
        question=run.question,
        conversation_id=run.conversation_id,
        image_attachment_id=run.image_attachment_id,
    )
    retry_key = f"retry:{run.id}:{secrets.token_urlsafe(12)}"
    await audit(
        session, principal.tenant_id, principal.user_id, "analysis.retried", "analysis_run", run.id
    )
    retried = await _queue_analysis(request, principal, session, retry_key)
    retried.retry_of_id = run.id
    await session.commit()
    return StreamingResponse(
        stream_events(
            retried.id, principal.tenant_id, role=principal.role, user_id=principal.user_id
        ),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.post("/analyses/{analysis_id}/cancel", response_model=AnalysisView)
async def cancel_analysis(
    analysis_id: str,
    principal: Principal = Depends(require_role("analyst", "org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> AnalysisRun:
    run = await _visible_analysis_for_user(session, analysis_id, principal, lock=True)
    if not run:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Analysis run not found")
    if run.status not in {"queued", "running"}:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="当前运行不可取消")
    run.status = "cancelled"
    run.finished_at = datetime.now(UTC)
    run.error_message = "分析已由用户取消"
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "analysis.cancelled",
        "analysis_run",
        run.id,
    )
    await append_event(
        session,
        run,
        "cancelled",
        {"run_id": run.id, "message": "分析已由用户取消"},
    )
    return run
