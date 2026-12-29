from datetime import UTC, datetime

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.api_routes.reports import _visible_report_citations
from app.core.config import get_settings
from app.core.security import decrypt_secret, encrypt_secret
from app.db import get_session
from app.dependencies import get_principal, require_role
from app.evals.service import example_snapshot, snapshot_digest
from app.mcp.tools import (
    ChartRenderInput,
    KnowledgeSearchInput,
    ReportExportInput,
    SchemaLookupInput,
    SQLQueryInput,
)
from app.mcp_runtime.client import MCPClientManager, stdio_catalog, validate_mcp_endpoint
from app.memory.service import MemoryPolicyError, MemoryService
from app.models import (
    AgentApproval,
    AnalysisRun,
    Conversation,
    ConversationMessage,
    DatasetVersion,
    EvaluationRun,
    FineTuneJob,
    MCPServer,
    ModelVersion,
    ReportExport,
    TrainingDataset,
    TrainingExample,
    UserMemory,
)
from app.modules.evolution.router import evolution_view
from app.modules.media.access import visible_attachment_run
from app.modules.reports.service import get_tenant_report
from app.modules.simulations.access import (
    visible_simulation_conversation,
    visible_simulation_explanation,
)
from app.schemas import (
    AgentApprovalView,
    ApprovalDecision,
    ConversationMessageView,
    DatasetVersionView,
    EvaluationRunCreate,
    EvaluationRunView,
    FineTuneJobCreate,
    FineTuneJobView,
    HermesEvolutionCandidate,
    HermesEvolutionSignal,
    HermesRuntimeView,
    MCPServerCreate,
    MCPServerUpdate,
    MCPServerView,
    MemorySettingUpdate,
    MemorySettingView,
    ModelVersionCreate,
    ModelVersionView,
    Principal,
    TrainingDatasetCreate,
    TrainingDatasetView,
    TrainingExampleCreate,
    TrainingExampleView,
    UserMemoryCreate,
    UserMemoryUpdate,
    UserMemoryView,
)
from app.services.audit import audit
from app.services.events import append_event, create_background_task_event, notify_event

router = APIRouter()


def _catalog_input_fields(model: type) -> list[dict]:
    """Expose only the public input contract of a built-in tool."""
    return [
        {
            "name": name,
            "type": str(field.annotation).replace("typing.", ""),
            "required": field.is_required(),
            "description": field.description or "",
        }
        for name, field in model.model_fields.items()
    ]


def _builtin_mcp_tools() -> list[dict]:
    analyst_roles = ["analyst", "org_admin", "platform_admin"]
    return [
        {
            "name": "schema.lookup",
            "title": "数据源结构查询",
            "category": "data",
            "description": "读取已批准数据源的表结构。",
            "side_effect": "read",
            "allowed_roles": analyst_roles,
            "timeout_seconds": 15,
            "input_fields": _catalog_input_fields(SchemaLookupInput),
        },
        {
            "name": "sql.query",
            "title": "只读 SQL 查询",
            "category": "data",
            "description": "执行经过只读 SQL Guard 校验的查询。",
            "side_effect": "read",
            "allowed_roles": analyst_roles,
            "timeout_seconds": get_settings().sql_timeout_seconds,
            "input_fields": _catalog_input_fields(SQLQueryInput),
        },
        {
            "name": "knowledge.search",
            "title": "知识库检索",
            "category": "knowledge",
            "description": "在当前租户知识库中检索可追溯证据。",
            "side_effect": "read",
            "allowed_roles": analyst_roles,
            "timeout_seconds": 30,
            "input_fields": _catalog_input_fields(KnowledgeSearchInput),
        },
        {
            "name": "chart.render",
            "title": "图表渲染",
            "category": "visualization",
            "description": "由查询结果生成安全图表规格。",
            "side_effect": "read",
            "allowed_roles": analyst_roles,
            "timeout_seconds": 10,
            "input_fields": _catalog_input_fields(ChartRenderInput),
        },
        {
            "name": "report.export",
            "title": "报告导出",
            "category": "report",
            "description": "发起需要人工审批的报告导出。",
            "side_effect": "controlled_export",
            "allowed_roles": analyst_roles,
            "timeout_seconds": 15,
            "input_fields": _catalog_input_fields(ReportExportInput),
        },
        {
            "name": "ontology.describe",
            "title": "本体语义说明",
            "category": "ontology",
            "description": "说明供应链词汇与验证约束。",
            "side_effect": "read",
            "allowed_roles": analyst_roles,
            "timeout_seconds": 15,
            "input_fields": [],
        },
        {
            "name": "ontology.validate",
            "title": "本体验证",
            "category": "ontology",
            "description": "校验已批准数据表是否符合本体约束。",
            "side_effect": "read",
            "allowed_roles": analyst_roles,
            "timeout_seconds": 30,
            "input_fields": [
                {
                    "name": "source_id",
                    "type": "str",
                    "required": True,
                    "description": "数据源 ID",
                }
            ],
        },
    ]


@router.get("/mcp/tools")
async def list_mcp_tools(
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("analyst", "org_admin", "platform_admin")),
) -> dict:
    servers = list(
        await session.scalars(select(MCPServer).where(MCPServer.tenant_id == principal.tenant_id))
    )
    external_tools = [
        {
            "server_id": server.id,
            "server_name": server.name,
            "name": item.get("name", "") if isinstance(item, dict) else str(item),
        }
        for server in servers
        if server.enabled
        for item in (server.discovered_tools or [])
    ]
    catalog = stdio_catalog()
    return {
        "builtin_tools": _builtin_mcp_tools(),
        "stdio_catalog": [{"key": key, "summary": "预定义受控 stdio 工具"} for key in catalog],
        "gateway_status": "configured" if get_settings().mcp_internal_url else "degraded",
        "external_servers_count": len(servers),
        "external_tools": external_tools,
    }


@router.get("/conversations")
async def list_conversations(
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(get_principal),
) -> list[dict]:
    rows = list(
        await session.scalars(
            select(Conversation)
            .where(
                Conversation.tenant_id == principal.tenant_id,
                Conversation.created_by == principal.user_id,
                visible_simulation_conversation(session),
            )
            .order_by(Conversation.created_at.desc())
            .limit(100)
        )
    )
    return [{"id": item.id, "title": item.title, "created_at": item.created_at} for item in rows]


@router.post("/conversations", status_code=status.HTTP_201_CREATED)
async def create_conversation(
    title: str = Query(default="新分析会话", min_length=1, max_length=240),
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("analyst", "org_admin", "platform_admin")),
) -> dict:
    conversation = Conversation(
        tenant_id=principal.tenant_id,
        title=title,
        created_by=principal.user_id,
    )
    session.add(conversation)
    await session.commit()
    await session.refresh(conversation)
    return {
        "id": conversation.id,
        "title": conversation.title,
        "created_at": conversation.created_at,
    }


@router.get("/me/memory/settings", response_model=MemorySettingView)
async def get_memory_settings(
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(get_principal),
) -> MemorySettingView:
    enabled = await MemoryService().enabled(session, principal.tenant_id, principal.user_id)
    return MemorySettingView(enabled=enabled)


@router.patch("/me/memory/settings", response_model=MemorySettingView)
async def update_memory_settings(
    payload: MemorySettingUpdate,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(get_principal),
) -> MemorySettingView:
    setting = await MemoryService().set_enabled(
        session, principal.tenant_id, principal.user_id, payload.enabled
    )
    await session.commit()
    return MemorySettingView(enabled=setting.enabled)


@router.get("/me/memories", response_model=list[UserMemoryView])
async def list_user_memories(
    category: str | None = Query(default=None, max_length=40),
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(get_principal),
) -> list[UserMemoryView]:
    rows = await MemoryService().list(session, principal.tenant_id, principal.user_id, category)
    return [UserMemoryView.model_validate(item, from_attributes=True) for item in rows]


@router.post("/me/memories", response_model=UserMemoryView, status_code=status.HTTP_201_CREATED)
async def create_user_memory(
    payload: UserMemoryCreate,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(get_principal),
) -> UserMemoryView:
    try:
        item = await MemoryService().upsert(
            session,
            principal.tenant_id,
            principal.user_id,
            **payload.model_dump(),
        )
    except MemoryPolicyError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    await session.commit()
    await session.refresh(item)
    return UserMemoryView.model_validate(item, from_attributes=True)


@router.patch("/me/memories/{memory_id}", response_model=UserMemoryView)
async def update_user_memory(
    memory_id: str,
    payload: UserMemoryUpdate,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(get_principal),
) -> UserMemoryView:
    existing = await session.scalar(
        select(UserMemory).where(
            UserMemory.id == memory_id,
            UserMemory.tenant_id == principal.tenant_id,
            UserMemory.user_id == principal.user_id,
        )
    )
    if not existing:
        raise HTTPException(status_code=404, detail="Memory not found")
    try:
        item = await MemoryService().upsert(
            session,
            principal.tenant_id,
            principal.user_id,
            category=existing.category,
            memory_key=existing.memory_key,
            **payload.model_dump(),
            source_run_id=existing.source_run_id,
        )
    except MemoryPolicyError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    await session.commit()
    await session.refresh(item)
    return UserMemoryView.model_validate(item, from_attributes=True)


@router.delete("/me/memories/{memory_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_user_memory(
    memory_id: str,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(get_principal),
) -> Response:
    removed = await MemoryService().delete(
        session, principal.tenant_id, principal.user_id, memory_id
    )
    if not removed:
        raise HTTPException(status_code=404, detail="Memory not found")
    await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.delete("/me/memories", status_code=status.HTTP_204_NO_CONTENT)
async def clear_user_memories(
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(get_principal),
) -> Response:
    await MemoryService().delete(session, principal.tenant_id, principal.user_id)
    await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


def _validate_mcp_connection(
    transport: str, endpoint: str | None, stdio_catalog_key: str | None
) -> None:
    if transport == "streamable_http":
        if not endpoint:
            raise HTTPException(status_code=422, detail="HTTP MCP server requires an endpoint")
        try:
            validate_mcp_endpoint(endpoint)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
    elif stdio_catalog_key not in stdio_catalog():
        raise HTTPException(status_code=422, detail="Unknown MCP stdio catalog entry")


@router.get("/mcp/servers", response_model=list[MCPServerView])
async def list_mcp_servers(
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
) -> list[MCPServerView]:
    rows = list(
        await session.scalars(
            select(MCPServer)
            .where(MCPServer.tenant_id == principal.tenant_id)
            .order_by(MCPServer.created_at.desc())
        )
    )
    return [MCPServerView.model_validate(item, from_attributes=True) for item in rows]


@router.post("/mcp/servers", response_model=MCPServerView, status_code=status.HTTP_201_CREATED)
async def create_mcp_server(
    payload: MCPServerCreate,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
) -> MCPServerView:
    _validate_mcp_connection(payload.transport, payload.endpoint, payload.stdio_catalog_key)
    item = MCPServer(
        tenant_id=principal.tenant_id,
        name=payload.name,
        transport=payload.transport,
        endpoint=payload.endpoint,
        stdio_catalog_key=payload.stdio_catalog_key,
        encrypted_auth_token=encrypt_secret(payload.auth_token) if payload.auth_token else None,
        created_by=principal.user_id,
    )
    session.add(item)
    await session.commit()
    await session.refresh(item)
    return MCPServerView.model_validate(item, from_attributes=True)


@router.patch("/mcp/servers/{server_id}", response_model=MCPServerView)
async def update_mcp_server(
    server_id: str,
    payload: MCPServerUpdate,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
) -> MCPServerView:
    item = await session.scalar(
        select(MCPServer).where(
            MCPServer.id == server_id,
            MCPServer.tenant_id == principal.tenant_id,
        )
    )
    if not item:
        raise HTTPException(status_code=404, detail="MCP server not found")
    values = payload.model_dump(exclude_unset=True)
    token = values.pop("auth_token", None)
    for key, value in values.items():
        setattr(item, key, value)
    if token is not None:
        item.encrypted_auth_token = encrypt_secret(token) if token else None
    _validate_mcp_connection(item.transport, item.endpoint, item.stdio_catalog_key)
    await session.commit()
    await session.refresh(item)
    return MCPServerView.model_validate(item, from_attributes=True)


@router.post("/mcp/servers/{server_id}/test", response_model=MCPServerView)
async def test_mcp_server(
    server_id: str,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
) -> MCPServerView:
    item = await session.scalar(
        select(MCPServer).where(
            MCPServer.id == server_id,
            MCPServer.tenant_id == principal.tenant_id,
        )
    )
    if not item:
        raise HTTPException(status_code=404, detail="MCP server not found")
    try:
        tools = await MCPClientManager().discover(
            transport=item.transport,
            endpoint=item.endpoint,
            stdio_catalog_key=item.stdio_catalog_key,
            auth_token=(
                decrypt_secret(item.encrypted_auth_token) if item.encrypted_auth_token else None
            ),
        )
        item.discovered_tools = tools
        item.status = "healthy"
        item.error_message = None
    except (OSError, RuntimeError, ValueError) as exc:
        item.status = "failed"
        item.error_message = str(exc)[:500]
    item.last_checked_at = datetime.now(UTC)
    await session.commit()
    await session.refresh(item)
    return MCPServerView.model_validate(item, from_attributes=True)


@router.delete("/mcp/servers/{server_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_mcp_server(
    server_id: str,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
) -> Response:
    item = await session.scalar(
        select(MCPServer).where(
            MCPServer.id == server_id,
            MCPServer.tenant_id == principal.tenant_id,
        )
    )
    if not item:
        raise HTTPException(status_code=404, detail="MCP server not found")
    await session.delete(item)
    await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/agent-approvals", response_model=list[AgentApprovalView])
async def list_agent_approvals(
    approval_status: str = Query(default="pending", alias="status", max_length=24),
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("analyst", "org_admin", "platform_admin")),
) -> list[AgentApprovalView]:
    query = (
        select(AgentApproval)
        .join(AnalysisRun, AgentApproval.analysis_run_id == AnalysisRun.id)
        .where(
            AgentApproval.tenant_id == principal.tenant_id,
            AgentApproval.status == approval_status,
            AnalysisRun.tenant_id == principal.tenant_id,
            visible_attachment_run(principal.user_id),
            visible_simulation_explanation(session),
        )
    )
    if principal.role == "analyst":
        query = query.where(AgentApproval.requested_by == principal.user_id)
    rows = list(await session.scalars(query.order_by(AgentApproval.created_at.desc())))
    return [AgentApprovalView.model_validate(item, from_attributes=True) for item in rows]


async def _decide_approval(
    approval_id: str,
    approved: bool,
    payload: ApprovalDecision,
    session: AsyncSession,
    principal: Principal,
) -> AgentApproval:
    approval = await session.scalar(
        select(AgentApproval)
        .join(AnalysisRun, AgentApproval.analysis_run_id == AnalysisRun.id)
        .where(
            AgentApproval.id == approval_id,
            AgentApproval.tenant_id == principal.tenant_id,
            AnalysisRun.tenant_id == principal.tenant_id,
            visible_attachment_run(principal.user_id),
            visible_simulation_explanation(session),
        )
    )
    if not approval:
        raise HTTPException(status_code=404, detail="Approval not found")
    if principal.role == "analyst" and approval.requested_by != principal.user_id:
        raise HTTPException(status_code=404, detail="Approval not found")
    if approval.status != "pending":
        raise HTTPException(status_code=409, detail="Approval has already been decided")
    now = datetime.now(UTC)
    deadline = approval.expires_at
    expired = deadline is not None and deadline.replace(tzinfo=deadline.tzinfo or UTC) <= now
    claimed = await session.scalar(
        update(AgentApproval)
        .where(
            AgentApproval.id == approval.id,
            AgentApproval.tenant_id == principal.tenant_id,
            AgentApproval.status == "pending",
        )
        .values(
            status="expired" if expired else ("approved" if approved else "rejected"),
            decided_by=principal.user_id,
            decision_reason=payload.reason,
            decided_at=now,
        )
        .returning(AgentApproval.id)
    )
    if not claimed:
        raise HTTPException(status_code=409, detail="Approval has already been decided")
    if expired:
        await session.commit()
        raise HTTPException(status_code=409, detail="Approval has expired")
    if approved and approval.tool_name == "report.export":
        report_id = approval.request_payload.get("report_id")
        try:
            report = await get_tenant_report(
                session, report_id, principal.tenant_id, principal.user_id
            )
        except HTTPException as exc:
            raise HTTPException(status_code=422, detail="Approved report no longer exists") from exc
        export = ReportExport(
            tenant_id=principal.tenant_id,
            report_id=report.id,
            format="pdf",
            status="queued",
            created_by=principal.user_id,
        )
        session.add(export)
        await session.flush()
        session.add(
            create_background_task_event(
                tenant_id=principal.tenant_id,
                aggregate_type="report_export",
                aggregate_id=export.id,
                event_type="report.pdf_export_requested",
                payload={"export_id": export.id},
            )
        )
    run = await session.scalar(
        select(AnalysisRun).where(
            AnalysisRun.id == approval.analysis_run_id,
            AnalysisRun.tenant_id == principal.tenant_id,
        )
    )
    if run:
        event = await append_event(
            session,
            run,
            "approval_decided",
            {
                "approval_id": approval.id,
                "approved": approved,
                "tool": approval.tool_name,
            },
            commit=False,
        )
    await session.commit()
    if run:
        await notify_event(run.id, event.sequence, "approval_decided")
    return approval


@router.post("/agent-approvals/{approval_id}/approve", response_model=AgentApprovalView)
async def approve_agent_action(
    approval_id: str,
    payload: ApprovalDecision,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("analyst", "org_admin", "platform_admin")),
) -> AgentApprovalView:
    approval = await _decide_approval(approval_id, True, payload, session, principal)
    return AgentApprovalView.model_validate(approval, from_attributes=True)


@router.post("/agent-approvals/{approval_id}/reject", response_model=AgentApprovalView)
async def reject_agent_action(
    approval_id: str,
    payload: ApprovalDecision,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("analyst", "org_admin", "platform_admin")),
) -> AgentApprovalView:
    approval = await _decide_approval(approval_id, False, payload, session, principal)
    return AgentApprovalView.model_validate(approval, from_attributes=True)


@router.get(
    "/conversations/{conversation_id}/messages", response_model=list[ConversationMessageView]
)
async def list_conversation_messages(
    conversation_id: str,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(get_principal),
) -> list[ConversationMessageView]:
    conversation = await session.scalar(
        select(Conversation).where(
            Conversation.id == conversation_id,
            Conversation.tenant_id == principal.tenant_id,
            Conversation.created_by == principal.user_id,
            visible_simulation_conversation(session),
        )
    )
    if not conversation:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Conversation not found")
    messages = list(
        await session.scalars(
            select(ConversationMessage)
            .where(
                ConversationMessage.conversation_id == conversation_id,
                ConversationMessage.tenant_id == principal.tenant_id,
            )
            .order_by(ConversationMessage.created_at.asc())
        )
    )
    run_ids = {
        metadata["analysis_run_id"]
        for item in messages
        if (metadata := item.metadata_json)
        and metadata.get("analysis_run_id")
        and metadata.get("citations")
    }
    runs = (
        {
            run.id: run
            for run in await session.scalars(
                select(AnalysisRun).where(
                    AnalysisRun.id.in_(run_ids),
                    AnalysisRun.tenant_id == principal.tenant_id,
                )
            )
        }
        if run_ids
        else {}
    )
    views = []
    for item in messages:
        metadata = item.metadata_json or {}
        if metadata.get("citations"):
            run = runs.get(metadata.get("analysis_run_id"))
            metadata = {
                **metadata,
                "citations": await _visible_report_citations(
                    session,
                    principal,
                    run,
                    metadata["citations"],
                ),
            }
        views.append(
            ConversationMessageView(
                id=item.id,
                conversation_id=item.conversation_id,
                role=item.role,
                content=item.content,
                metadata=metadata,
                created_at=item.created_at,
            )
        )
    return views


@router.post(
    "/ai/training/datasets", response_model=TrainingDatasetView, status_code=status.HTTP_201_CREATED
)
async def create_training_dataset(
    payload: TrainingDatasetCreate,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("platform_admin", "org_admin")),
) -> TrainingDatasetView:
    dataset = TrainingDataset(
        tenant_id=principal.tenant_id,
        name=payload.name,
        description=payload.description,
        source=payload.source,
        consent_scope=payload.consent_scope,
        created_by=principal.user_id,
    )
    session.add(dataset)
    await session.commit()
    await session.refresh(dataset)
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "ai.training_dataset.created",
        "training_dataset",
        dataset.id,
        {"name": dataset.name},
    )
    return TrainingDatasetView.model_validate(dataset, from_attributes=True)


@router.get("/ai/training/datasets", response_model=list[TrainingDatasetView])
async def list_training_datasets(
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("platform_admin", "org_admin")),
) -> list[TrainingDatasetView]:
    datasets = list(
        await session.scalars(
            select(TrainingDataset)
            .where(
                TrainingDataset.tenant_id == principal.tenant_id,
            )
            .order_by(TrainingDataset.created_at.desc())
            .limit(100)
        )
    )
    return [TrainingDatasetView.model_validate(item, from_attributes=True) for item in datasets]


@router.post(
    "/ai/training/datasets/{dataset_id}/examples",
    response_model=TrainingExampleView,
    status_code=status.HTTP_201_CREATED,
)
async def create_training_example(
    dataset_id: str,
    payload: TrainingExampleCreate,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("platform_admin", "org_admin")),
) -> TrainingExampleView:
    dataset = await session.scalar(
        select(TrainingDataset).where(
            TrainingDataset.id == dataset_id,
            TrainingDataset.tenant_id == principal.tenant_id,
        )
    )
    if not dataset:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Training dataset not found"
        )
    if dataset.redaction_status != "approved":
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Training dataset requires redaction approval",
        )
    example = TrainingExample(
        tenant_id=principal.tenant_id,
        dataset_id=dataset_id,
        kind=payload.kind,
        input_payload=payload.input_payload,
        target_payload=payload.target_payload,
        created_by=principal.user_id,
    )
    session.add(example)
    await session.commit()
    await session.refresh(example)
    return TrainingExampleView.model_validate(example, from_attributes=True)


@router.post("/ai/training/examples/{example_id}/approve", response_model=TrainingExampleView)
async def approve_training_example(
    example_id: str,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("platform_admin", "org_admin")),
) -> TrainingExampleView:
    example = await session.scalar(
        select(TrainingExample).where(
            TrainingExample.id == example_id,
            TrainingExample.tenant_id == principal.tenant_id,
        )
    )
    if not example:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Training example not found"
        )
    example.status = "approved"
    await session.commit()
    await session.refresh(example)
    return TrainingExampleView.model_validate(example, from_attributes=True)


@router.post(
    "/ai/training/datasets/{dataset_id}/approve-redaction", response_model=TrainingDatasetView
)
async def approve_training_redaction(
    dataset_id: str,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("platform_admin", "org_admin")),
) -> TrainingDatasetView:
    dataset = await session.scalar(
        select(TrainingDataset).where(
            TrainingDataset.id == dataset_id,
            TrainingDataset.tenant_id == principal.tenant_id,
        )
    )
    if not dataset:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Training dataset not found"
        )
    dataset.redaction_status = "approved"
    await session.commit()
    await session.refresh(dataset)
    return TrainingDatasetView.model_validate(dataset, from_attributes=True)


@router.post(
    "/ai/training/datasets/{dataset_id}/publish",
    response_model=DatasetVersionView,
    status_code=status.HTTP_201_CREATED,
)
async def publish_training_dataset(
    dataset_id: str,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("platform_admin", "org_admin")),
) -> DatasetVersionView:
    dataset = await session.scalar(
        select(TrainingDataset)
        .where(
            TrainingDataset.id == dataset_id,
            TrainingDataset.tenant_id == principal.tenant_id,
        )
        .with_for_update()
    )
    if not dataset:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Training dataset not found"
        )
    if dataset.redaction_status != "approved":
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Redaction approval is required before publishing",
        )
    examples = list(
        await session.scalars(
            select(TrainingExample)
            .where(
                TrainingExample.dataset_id == dataset_id,
                TrainingExample.tenant_id == principal.tenant_id,
                TrainingExample.status == "approved",
            )
            .order_by(TrainingExample.created_at.asc(), TrainingExample.id)
        )
    )
    if not examples:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="At least one approved training example is required",
        )
    snapshot = example_snapshot(examples)
    current_version = (
        int(
            await session.scalar(
                select(func.max(DatasetVersion.version)).where(
                    DatasetVersion.dataset_id == dataset_id
                )
            )
            or 0
        )
        + 1
    )
    version = DatasetVersion(
        tenant_id=principal.tenant_id,
        dataset_id=dataset_id,
        version=current_version,
        examples=snapshot,
        checksum_sha256=snapshot_digest(snapshot),
        example_count=len(examples),
        status="approved",
        created_by=principal.user_id,
    )
    dataset.status = "ready"
    dataset.version = current_version
    session.add(version)
    await session.commit()
    await session.refresh(version)
    return DatasetVersionView.model_validate(version, from_attributes=True)


@router.post("/ai/models", response_model=ModelVersionView, status_code=status.HTTP_201_CREATED)
async def create_model_version(
    payload: ModelVersionCreate,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("platform_admin", "org_admin")),
) -> ModelVersionView:
    model = ModelVersion(
        tenant_id=principal.tenant_id,
        name=payload.name,
        provider=payload.provider,
        model_name=payload.model_name,
        version=payload.version,
        model_type=payload.model_type,
        dataset_version_id=payload.dataset_version_id,
        prompt_version=payload.prompt_version,
        created_by=principal.user_id,
    )
    session.add(model)
    await session.commit()
    await session.refresh(model)
    return ModelVersionView.model_validate(model, from_attributes=True)


@router.get("/ai/models", response_model=list[ModelVersionView])
async def list_model_versions(
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("platform_admin", "org_admin")),
) -> list[ModelVersionView]:
    models = list(
        await session.scalars(
            select(ModelVersion)
            .where(
                ModelVersion.tenant_id == principal.tenant_id,
            )
            .order_by(ModelVersion.created_at.desc())
            .limit(100)
        )
    )
    return [ModelVersionView.model_validate(item, from_attributes=True) for item in models]


@router.post(
    "/ai/evaluations", response_model=EvaluationRunView, status_code=status.HTTP_202_ACCEPTED
)
async def create_evaluation_run(
    payload: EvaluationRunCreate,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("platform_admin", "org_admin")),
) -> EvaluationRunView:
    version = await session.scalar(
        select(DatasetVersion).where(
            DatasetVersion.id == payload.dataset_version_id,
            DatasetVersion.tenant_id == principal.tenant_id,
            DatasetVersion.status == "approved",
        )
    )
    model = None
    if payload.model_version_id:
        model = await session.scalar(
            select(ModelVersion).where(
                ModelVersion.id == payload.model_version_id,
                ModelVersion.tenant_id == principal.tenant_id,
            )
        )
    if not version or (payload.model_version_id and not model):
        raise HTTPException(status_code=404, detail="Dataset version or model version not found")
    evaluation = EvaluationRun(
        tenant_id=principal.tenant_id,
        dataset_version_id=version.id,
        model_version_id=model.id if model else None,
        created_by=principal.user_id,
    )
    session.add(evaluation)
    await session.flush()
    session.add(
        create_background_task_event(
            tenant_id=principal.tenant_id,
            aggregate_type="evaluation_run",
            aggregate_id=evaluation.id,
            event_type="evaluation.requested",
            payload={"evaluation_id": evaluation.id},
        )
    )
    await session.commit()
    await session.refresh(evaluation)

    return EvaluationRunView.model_validate(evaluation, from_attributes=True)


@router.get("/ai/evaluations", response_model=list[EvaluationRunView])
async def list_evaluation_runs(
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("platform_admin", "org_admin")),
) -> list[EvaluationRunView]:
    rows = list(
        await session.scalars(
            select(EvaluationRun)
            .where(EvaluationRun.tenant_id == principal.tenant_id)
            .order_by(EvaluationRun.created_at.desc())
            .limit(100)
        )
    )
    return [EvaluationRunView.model_validate(item, from_attributes=True) for item in rows]


@router.get("/hermes/runtime", response_model=HermesRuntimeView)
async def get_hermes_runtime(
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(get_principal),
) -> HermesRuntimeView:
    total_runs = int(
        await session.scalar(
            select(func.count(AnalysisRun.id)).where(
                AnalysisRun.tenant_id == principal.tenant_id,
            )
        )
        or 0
    )
    failed_runs = int(
        await session.scalar(
            select(func.count(AnalysisRun.id)).where(
                AnalysisRun.tenant_id == principal.tenant_id,
                AnalysisRun.status == "failed",
            )
        )
        or 0
    )
    pending_approvals = int(
        await session.scalar(
            select(func.count(AgentApproval.id)).where(
                AgentApproval.tenant_id == principal.tenant_id,
                AgentApproval.status == "pending",
            )
        )
        or 0
    )
    memories = int(
        await session.scalar(
            select(func.count(UserMemory.id)).where(
                UserMemory.tenant_id == principal.tenant_id,
                UserMemory.user_id == principal.user_id,
            )
        )
        or 0
    )
    evolution = await evolution_view(session, principal)
    evaluated = [item.evaluation for item in evolution.candidates if item.evaluation]
    eval_failed = any(item.status in {"failed", "failed_gate"} for item in evaluated)
    eval_pending = any(item.status in {"queued", "running"} for item in evaluated)
    eval_passed = sum(item.status == "passed" for item in evaluated)
    failed_rate = round(failed_runs / total_runs * 100, 1) if total_runs else 0.0
    signals = [
        HermesEvolutionSignal(
            id="analysis_failure_rate",
            label="分析失败率",
            value=failed_rate,
            unit="%",
            status="blocked" if failed_rate >= 25 else "watch" if failed_rate else "healthy",
        ),
        HermesEvolutionSignal(
            id="memory_signals",
            label="个人化记忆",
            value=float(memories),
            unit="条",
            status="healthy" if memories else "watch",
        ),
        HermesEvolutionSignal(
            id="evaluation_runs",
            label="评测门禁",
            value=float(eval_passed),
            unit="次",
            status="blocked"
            if eval_failed
            else "watch"
            if eval_pending or not eval_passed
            else "healthy",
        ),
        HermesEvolutionSignal(
            id="approval_queue",
            label="待审批改动",
            value=float(pending_approvals),
            unit="项",
            status="watch" if pending_approvals else "healthy",
        ),
    ]
    candidates = []
    for item in evolution.candidates:
        evaluation_status = item.evaluation.status if item.evaluation else None
        candidate_status = item.status
        if item.status == "candidate":
            candidate_status = {
                "queued": "evaluating",
                "running": "evaluating",
                "passed": "needs_approval",
                "failed": "failed",
                "failed_gate": "failed",
            }.get(evaluation_status, "candidate")
        rag = item.scope == "rag_rerank"
        candidates.append(
            HermesEvolutionCandidate(
                id=item.id,
                title="RAG 重排提示词" if rag else "SQL 生成提示词",
                target="retrieval" if rag else "prompt",
                reason=f"来自 {sum(item.signal_counts.values())} 条去重运行信号。",
                gate="成对评估通过后由组织管理员审批。",
                status=candidate_status,
            )
        )
    return HermesRuntimeView(
        status="blocked"
        if any(signal.status == "blocked" for signal in signals)
        else "learning"
        if any(signal.status == "watch" for signal in signals)
        else "watching",
        signals=signals,
        candidates=candidates,
        safeguards=[
            "候选改进默认不自动上线",
            "成对评估仅使用固定演示用例",
            "SQL 与工具调用继续走 RBAC、审批和审计",
            "评测门禁失败时保持当前生产配置",
        ],
        updated_at=datetime.now(UTC),
    )


@router.post(
    "/ai/fine-tune-jobs", response_model=FineTuneJobView, status_code=status.HTTP_202_ACCEPTED
)
async def create_fine_tune_job(
    payload: FineTuneJobCreate,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("platform_admin", "org_admin")),
) -> FineTuneJobView:
    dataset_version = await session.scalar(
        select(DatasetVersion).where(
            DatasetVersion.id == payload.dataset_version_id,
            DatasetVersion.tenant_id == principal.tenant_id,
        )
    )
    base_model = await session.scalar(
        select(ModelVersion).where(
            ModelVersion.id == payload.base_model_version_id,
            ModelVersion.tenant_id == principal.tenant_id,
        )
    )
    if not dataset_version or not base_model:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Training dataset version or model version not found",
        )
    if dataset_version.status != "approved":
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Training dataset version is not approved",
        )
    job = FineTuneJob(
        tenant_id=principal.tenant_id,
        dataset_version_id=dataset_version.id,
        base_model_version_id=base_model.id,
        method=payload.method,
        hyperparameters=payload.hyperparameters,
        status="blocked_no_provider",
        failure_reason="No fine-tuning provider is configured; review and configure a provider before execution.",
        created_by=principal.user_id,
    )
    session.add(job)
    await session.commit()
    await session.refresh(job)
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "ai.fine_tune.blocked",
        "fine_tune_job",
        job.id,
        {"reason": job.failure_reason},
    )
    return FineTuneJobView.model_validate(job, from_attributes=True)
