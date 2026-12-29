import asyncio
import logging
import secrets
from datetime import UTC, datetime
from pathlib import Path

from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    HTTPException,
    Query,
    Response,
    UploadFile,
    status,
)
from fastapi.responses import FileResponse
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.db import get_session
from app.dependencies import get_principal, require_role
from app.models import Chunk, Document, DocumentVersion, IngestionTask, KnowledgeBase, Organization
from app.modules.knowledge.repository import document_visible_to_role
from app.modules.knowledge.service import get_tenant_knowledge_base, search_tenant_knowledge
from app.modules.knowledge_graph.access import GRAPH_READ_ROLES
from app.modules.media.assets import asset_response, clean_filename, store_source
from app.modules.media.extraction import inspect_upload, use_media_worker
from app.schemas import (
    DocumentMetadataUpdate,
    DocumentVersionView,
    DocumentView,
    IngestionTaskView,
    KnowledgeBaseCreate,
    KnowledgeBaseUpdate,
    KnowledgeBaseView,
    KnowledgeSearchRequest,
    Principal,
)
from app.services.audit import audit
from app.services.events import create_background_task_event
from app.services.ingestion import (
    MEDIA_INGESTION_REQUESTED,
    TEXT_INGESTION_REQUESTED,
    process_ingestion,
)
from app.services.knowledge import SOURCE_UNAVAILABLE, KnowledgeError, document_source_path, sha256
from app.services.llm import ModelConfigurationError, ModelResponseError

router = APIRouter()
logger = logging.getLogger(__name__)


async def _knowledge_base_views(
    session: AsyncSession, tenant_id: str, bases: list[KnowledgeBase]
) -> list[KnowledgeBaseView]:
    if not bases:
        return []
    rows = await session.execute(
        select(Document.knowledge_base_id, func.count(Document.id))
        .where(
            Document.tenant_id == tenant_id,
            Document.knowledge_base_id.in_([base.id for base in bases]),
            Document.is_archived.is_(False),
        )
        .group_by(Document.knowledge_base_id)
    )
    counts = {base_id: count for base_id, count in rows}
    return [
        KnowledgeBaseView.model_validate(base, from_attributes=True).model_copy(
            update={"document_count": counts.get(base.id, 0)}
        )
        for base in bases
    ]


@router.get("/knowledge-bases", response_model=list[KnowledgeBaseView])
async def list_knowledge_bases(
    response: Response,
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=10, ge=10, le=100),
    status_filter: str | None = Query(default=None, alias="status"),
    name: str | None = Query(default=None, min_length=1, max_length=160),
    principal: Principal = Depends(get_principal),
    session: AsyncSession = Depends(get_session),
) -> list[KnowledgeBaseView]:
    query = select(KnowledgeBase).where(KnowledgeBase.tenant_id == principal.tenant_id)
    if status_filter == "archived":
        query = query.where(KnowledgeBase.is_archived.is_(True))
    else:
        # Active is the safe default: archived knowledge bases must not return
        # to normal pickers after a successful delete/archive operation.
        query = query.where(KnowledgeBase.is_archived.is_(False))
    if name:
        query = query.where(KnowledgeBase.name.ilike(f"%{name}%"))
    total_query = query.with_only_columns(func.count(KnowledgeBase.id))
    response.headers["X-Total-Count"] = str(int(await session.scalar(total_query) or 0))
    response.headers["X-Page"] = str(page)
    response.headers["X-Page-Size"] = str(page_size)
    result = await session.scalars(
        query.order_by(KnowledgeBase.created_at.desc())
        .offset((page - 1) * page_size)
        .limit(page_size)
    )
    return await _knowledge_base_views(session, principal.tenant_id, list(result))


@router.get("/knowledge-bases/{knowledge_base_id}", response_model=KnowledgeBaseView)
async def get_knowledge_base(
    knowledge_base_id: str,
    principal: Principal = Depends(get_principal),
    session: AsyncSession = Depends(get_session),
) -> KnowledgeBaseView:
    base = await get_tenant_knowledge_base(session, knowledge_base_id, principal.tenant_id)
    return (await _knowledge_base_views(session, principal.tenant_id, [base]))[0]


@router.post(
    "/knowledge-bases", response_model=KnowledgeBaseView, status_code=status.HTTP_201_CREATED
)
async def create_knowledge_base(
    payload: KnowledgeBaseCreate,
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> KnowledgeBase:
    knowledge_base = KnowledgeBase(
        tenant_id=principal.tenant_id,
        name=payload.name,
        description=payload.description,
        created_by=principal.user_id,
    )
    session.add(knowledge_base)
    await session.flush()
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "knowledge_base.created",
        "knowledge_base",
        knowledge_base.id,
    )
    await session.commit()
    await session.refresh(knowledge_base)
    return knowledge_base


@router.patch("/knowledge-bases/{knowledge_base_id}", response_model=KnowledgeBaseView)
async def update_knowledge_base(
    knowledge_base_id: str,
    payload: KnowledgeBaseUpdate,
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> KnowledgeBaseView:
    knowledge_base = await get_tenant_knowledge_base(
        session, knowledge_base_id, principal.tenant_id
    )
    knowledge_base.name = payload.name
    knowledge_base.description = payload.description
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "knowledge_base.updated",
        "knowledge_base",
        knowledge_base.id,
    )
    (view,) = await _knowledge_base_views(session, principal.tenant_id, [knowledge_base])
    await session.commit()
    return view


@router.post("/knowledge-bases/{knowledge_base_id}/archive", response_model=KnowledgeBaseView)
async def archive_knowledge_base(
    knowledge_base_id: str,
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> KnowledgeBaseView:
    knowledge_base = await get_tenant_knowledge_base(
        session, knowledge_base_id, principal.tenant_id
    )
    knowledge_base.is_archived = not knowledge_base.is_archived
    knowledge_base.archived_at = datetime.now(UTC) if knowledge_base.is_archived else None
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "knowledge_base.archived" if knowledge_base.is_archived else "knowledge_base.restored",
        "knowledge_base",
        knowledge_base.id,
    )
    (view,) = await _knowledge_base_views(session, principal.tenant_id, [knowledge_base])
    await session.commit()
    return view


@router.delete("/knowledge-bases/{knowledge_base_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_knowledge_base(
    knowledge_base_id: str,
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> Response:
    knowledge_base = await get_tenant_knowledge_base(
        session, knowledge_base_id, principal.tenant_id
    )
    document_count = (
        await session.scalar(
            select(func.count(Document.id)).where(Document.knowledge_base_id == knowledge_base.id)
        )
        or 0
    )
    if not knowledge_base.is_archived:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="知识库必须先归档；归档后仅空知识库可以永久删除",
        )
    if document_count:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="知识库包含文档，无法永久删除；请保留归档记录",
        )
    # Only archived, truly empty bases may be physically removed.
    await session.delete(knowledge_base)
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "knowledge_base.deleted",
        "knowledge_base",
        knowledge_base.id,
    )
    await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


async def _document_view(session: AsyncSession, document: Document, **extra) -> DocumentView:
    chunk_count = (
        await session.scalar(
            select(func.count(Chunk.id)).where(
                Chunk.document_id == document.id,
                Chunk.document_version == (document.indexed_version or document.version),
                Chunk.is_current.is_(True),
                Chunk.level == "child",
            )
        )
        or 0
    )
    return DocumentView.model_validate({**document.__dict__, "chunk_count": chunk_count, **extra})


def _new_ingestion_task(document: Document) -> IngestionTask:
    now = datetime.now(UTC)
    return IngestionTask(
        tenant_id=document.tenant_id,
        document_id=document.id,
        document_version=document.version,
        queue="media" if use_media_worker(document.filename, document.content_type) else "analysis",
        task_key=f"{document.id}:{document.version}:{secrets.token_urlsafe(16)}",
        created_at=now,
        updated_at=now,
    )


async def _prepare_ingestion(
    session: AsyncSession, document: Document, task: IngestionTask, reason: str
) -> None:
    media = task.queue == "media"
    if get_settings().ingestion_mode == "broker" or (media and get_settings().media_broker_enabled):
        session.add(
            create_background_task_event(
                tenant_id=document.tenant_id,
                aggregate_type="ingestion_task",
                aggregate_id=task.id,
                event_type=MEDIA_INGESTION_REQUESTED if media else TEXT_INGESTION_REQUESTED,
                payload={"task_id": task.id, "reason": reason},
            )
        )
    else:
        try:
            await process_ingestion(session, task, document)
        except Exception as exc:
            logger.warning("Ingestion task %s failed (%s)", task.id, type(exc).__name__)


def _version_snapshot(document: Document, owner_id: str) -> DocumentVersion:
    return DocumentVersion(
        tenant_id=document.tenant_id,
        document_id=document.id,
        version=document.version,
        content_sha256=document.content_sha256,
        filename=document.filename,
        content_type=document.content_type,
        media_metadata=document.media_metadata,
        source_path=document.source_path,
        file_size_bytes=document.file_size_bytes,
        created_by=owner_id,
    )


@router.post(
    "/knowledge-bases/{knowledge_base_id}/documents",
    response_model=DocumentView,
    status_code=status.HTTP_201_CREATED,
)
async def upload_document(
    knowledge_base_id: str,
    file: UploadFile = File(...),
    metric_name: str | None = Form(default=None, max_length=160),
    metric_definition: str | None = Form(default=None, max_length=10000),
    metric_formula: str | None = Form(default=None, max_length=2000),
    metric_unit: str | None = Form(default=None, max_length=40),
    applicable_factories: str = Form(default=""),
    applicable_product_lines: str = Form(default=""),
    sensitivity_level: str = Form(default="internal"),
    allowed_roles: str = Form(default=""),
    allowed_departments: str = Form(default=""),
    effective_from: datetime | None = Form(default=None),
    replace_document_id: str | None = Form(default=None),
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> DocumentView:
    if sensitivity_level not in {"public", "internal", "confidential", "restricted"}:
        raise HTTPException(status_code=422, detail="不支持的文档密级")
    knowledge_base = await get_tenant_knowledge_base(
        session, knowledge_base_id, principal.tenant_id
    )
    if knowledge_base.is_archived:
        raise HTTPException(status_code=409, detail="归档知识库不能上传新文档")
    organization = await session.get(Organization, principal.tenant_id)
    max_document_size = int(
        ((organization.quota_config if organization else {}) or {}).get("max_document_size_mb", 10)
    )
    max_bytes = max_document_size * 1024 * 1024
    payload = await file.read(max_bytes + 1)
    if len(payload) > max_bytes:
        raise HTTPException(status_code=413, detail=f"文档超过组织限制（{max_document_size} MB）")
    filename = clean_filename(file.filename, "document.txt")
    try:
        content_type, metadata = await asyncio.to_thread(
            inspect_upload, filename, file.content_type or "application/octet-stream", payload
        )
    except KnowledgeError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    digest = sha256(payload)

    if replace_document_id:
        document = await session.scalar(
            select(Document)
            .where(
                Document.id == replace_document_id,
                Document.tenant_id == principal.tenant_id,
                Document.knowledge_base_id == knowledge_base.id,
            )
            .with_for_update()
        )
        if not document:
            raise HTTPException(status_code=404, detail="待替换文档不存在")
        if document.is_archived or document.status in {"queued", "processing"}:
            raise HTTPException(status_code=409, detail="待替换文档已归档或正在摄取")
        latest_version = await session.scalar(
            select(func.max(DocumentVersion.version)).where(
                DocumentVersion.document_id == document.id,
                DocumentVersion.tenant_id == principal.tenant_id,
            )
        )
        if latest_version is None:
            session.add(_version_snapshot(document, document.created_by))
        document.version = max(document.version, latest_version or 0) + 1
    else:
        # Serialize duplicate detection within this knowledge base, including first uploads.
        await session.execute(
            select(KnowledgeBase.id).where(KnowledgeBase.id == knowledge_base.id).with_for_update()
        )
        duplicate = await session.scalar(
            select(Document)
            .where(
                Document.tenant_id == principal.tenant_id,
                Document.knowledge_base_id == knowledge_base.id,
                Document.content_sha256 == digest,
                Document.is_archived.is_(False),
            )
            .order_by(Document.created_at.desc(), Document.id)
            .limit(1)
        )
        if duplicate:
            # An identical re-upload can restore a missing original for an existing version.
            await asyncio.to_thread(store_source, Path(get_settings().document_directory), digest, payload)
            existing_task_id = await session.scalar(
                select(IngestionTask.id)
                .where(IngestionTask.document_id == duplicate.id)
                .order_by(IngestionTask.created_at.desc(), IngestionTask.id)
                .limit(1)
            )
            return await _document_view(
                session, duplicate, duplicate=True, ingestion_task_id=existing_task_id
            )
        document = Document(
            tenant_id=principal.tenant_id,
            knowledge_base_id=knowledge_base.id,
            created_by=principal.user_id,
            version=1,
        )
        session.add(document)

    source = await asyncio.to_thread(
        store_source, Path(get_settings().document_directory), digest, payload
    )
    document.filename = filename
    document.content_type = content_type
    document.content_sha256 = digest
    document.file_size_bytes = len(payload)
    document.source_path = str(source)
    document.media_metadata = metadata
    if metadata["kind"] == "text":
        document.language = (
            "zh" if any("\u4e00" <= char <= "\u9fff" for char in payload.decode("utf-8")) else "en"
        )
    else:
        document.language = "unknown"
    document.status = "queued"
    document.error_message = None
    document.metric_name = metric_name or document.metric_name
    document.metric_definition = metric_definition or document.metric_definition
    document.metric_formula = metric_formula or document.metric_formula
    document.metric_unit = metric_unit or document.metric_unit
    document.applicable_factories = (
        [item.strip() for item in applicable_factories.split(",") if item.strip()]
        or document.applicable_factories
        or []
    )
    document.applicable_product_lines = (
        [item.strip() for item in applicable_product_lines.split(",") if item.strip()]
        or document.applicable_product_lines
        or []
    )
    document.sensitivity_level = sensitivity_level
    if allowed_roles.strip():
        document.allowed_roles = [item.strip() for item in allowed_roles.split(",") if item.strip()]
    elif not replace_document_id:
        document.allowed_roles = []
    if allowed_departments.strip():
        document.allowed_departments = [
            item.strip() for item in allowed_departments.split(",") if item.strip()
        ]
    elif not replace_document_id:
        document.allowed_departments = []
    document.effective_from = effective_from or document.effective_from
    await session.flush()
    session.add(_version_snapshot(document, principal.user_id))
    task = _new_ingestion_task(document)
    session.add(task)
    await session.flush()
    await _prepare_ingestion(session, document, task, "upload")
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "document.uploaded",
        "document",
        document.id,
        {"filename": document.filename, "task_id": task.id},
    )
    ingestion_action = {
        "queued": "document.ingestion_queued",
        "failed": "document.ingestion_failed",
    }.get(task.status)
    if ingestion_action:
        await audit(
            session,
            principal.tenant_id,
            principal.user_id,
            ingestion_action,
            "document",
            document.id,
            {"task_id": task.id, "reason": task.error_message},
        )
    await session.commit()
    return await _document_view(session, document, ingestion_task_id=task.id)


@router.patch("/documents/{document_id}/metadata", response_model=DocumentView)
async def update_document_metadata(
    document_id: str,
    payload: DocumentMetadataUpdate,
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> DocumentView:
    document = await session.scalar(
        select(Document).where(
            Document.id == document_id, Document.tenant_id == principal.tenant_id
        )
    )
    if not document:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Document not found")
    for key, value in payload.model_dump(exclude_none=True).items():
        setattr(document, key, value)
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "document.metadata_updated",
        "document",
        document.id,
        {"fields": list(payload.model_dump(exclude_unset=True))},
    )
    await session.commit()
    return await _document_view(session, document)


@router.get("/documents/{document_id}", response_model=DocumentView)
async def get_document(
    document_id: str,
    principal: Principal = Depends(get_principal),
    session: AsyncSession = Depends(get_session),
) -> DocumentView:
    document = await session.scalar(
        select(Document).where(
            Document.id == document_id, Document.tenant_id == principal.tenant_id
        )
    )
    if not document or not document_visible_to_role(document, principal.role):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Document not found")
    return await _document_view(session, document)


@router.get("/documents/{document_id}/versions", response_model=list[DocumentVersionView])
async def list_document_versions(
    document_id: str,
    principal: Principal = Depends(get_principal),
    session: AsyncSession = Depends(get_session),
) -> list[DocumentVersion]:
    document = await session.scalar(
        select(Document).where(
            Document.id == document_id,
            Document.tenant_id == principal.tenant_id,
        )
    )
    if not document or not document_visible_to_role(document, principal.role):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Document not found")
    return list(
        await session.scalars(
            select(DocumentVersion)
            .where(
                DocumentVersion.document_id == document_id,
                DocumentVersion.tenant_id == principal.tenant_id,
            )
            .order_by(DocumentVersion.version.desc())
        )
    )


async def _document_version(
    session: AsyncSession, document: Document, version: int
) -> DocumentVersion | Document:
    target = await session.scalar(
        select(DocumentVersion)
        .where(
            DocumentVersion.document_id == document.id,
            DocumentVersion.tenant_id == document.tenant_id,
            DocumentVersion.version == version,
        )
        .order_by(DocumentVersion.created_at.desc(), DocumentVersion.id)
        .limit(1)
    )
    if target:
        return target
    if version == document.version:
        return document  # Original records created before version history existed.
    raise HTTPException(404, "文档版本不存在")


def _version_file_fields(target: DocumentVersion | Document) -> tuple[str, str]:
    if target.filename and target.content_type:
        return target.filename, target.content_type
    # Legacy historical rows stored only a digest and path. Infer their format without
    # attributing the current filename to a historical upload.
    if path := document_source_path(target.source_path, target.content_sha256):
        with path.open("rb") as source:
            if b"%PDF-" in source.read(1024):
                return f"version-{target.version}.pdf", "application/pdf"
        return f"version-{target.version}.txt", "text/plain"
    return f"version-{target.version}", "application/octet-stream"


@router.get("/documents/{document_id}/versions/{version}/file")
async def get_document_version_file(
    document_id: str,
    version: int,
    principal: Principal = Depends(get_principal),
    session: AsyncSession = Depends(get_session),
) -> FileResponse:
    document = await session.scalar(
        select(Document).where(
            Document.id == document_id,
            Document.tenant_id == principal.tenant_id,
        )
    )
    if not document or not document_visible_to_role(document, principal.role):
        raise HTTPException(404, "文档不存在")
    target = await _document_version(session, document, version)
    filename, content_type = await asyncio.to_thread(_version_file_fields, target)
    path = await asyncio.to_thread(document_source_path, target.source_path, target.content_sha256)
    return await asyncio.to_thread(asset_response, str(path) if path else None, filename, content_type)


async def _queue_document_reprocessing(
    session: AsyncSession, document: Document, principal: Principal, reason: str
) -> DocumentView:
    if not await asyncio.to_thread(document_source_path, document.source_path, document.content_sha256):
        raise HTTPException(409, SOURCE_UNAVAILABLE)
    document.status = "queued"
    document.error_message = None
    task = _new_ingestion_task(document)
    session.add(task)
    await session.flush()
    await _prepare_ingestion(session, document, task, reason)
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        f"document.{reason}",
        "document",
        document.id,
        {"version": document.version, "task_id": task.id},
    )
    await session.commit()
    return await _document_view(session, document, ingestion_task_id=task.id)


async def _reprocess_target(
    session: AsyncSession, document_id: str, principal: Principal
) -> Document:
    document = await session.scalar(
        select(Document)
        .where(
            Document.id == document_id,
            Document.tenant_id == principal.tenant_id,
        )
        .with_for_update()
    )
    if not document or not document_visible_to_role(document, principal.role):
        raise HTTPException(404, "文档不存在")
    if document.is_archived or document.status in {"queued", "processing"}:
        raise HTTPException(409, "文档已归档或正在摄取")
    return document


@router.post("/documents/{document_id}/versions/{version}/rollback", response_model=DocumentView)
async def rollback_document_version(
    document_id: str,
    version: int,
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> DocumentView:
    document = await _reprocess_target(session, document_id, principal)
    target = await _document_version(session, document, version)
    filename, content_type = await asyncio.to_thread(_version_file_fields, target)
    document.version = target.version
    document.filename = filename
    document.content_type = content_type
    document.content_sha256 = target.content_sha256
    document.source_path = target.source_path
    document.file_size_bytes = target.file_size_bytes
    document.media_metadata = target.media_metadata
    return await _queue_document_reprocessing(session, document, principal, "version_rolled_back")


@router.post("/documents/{document_id}/reindex", response_model=DocumentView, status_code=202)
async def reindex_document(
    document_id: str,
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> DocumentView:
    document = await _reprocess_target(session, document_id, principal)
    if document.status != "completed":
        raise HTTPException(409, "仅可重建已完成的文档索引")
    return await _queue_document_reprocessing(session, document, principal, "reindex_requested")


@router.get("/knowledge-bases/{knowledge_base_id}/documents/{document_id}/source")
async def get_document_source(
    knowledge_base_id: str,
    document_id: str,
    version: int | None = Query(default=None, ge=1),
    chunk_id: str | None = Query(default=None, max_length=36),
    principal: Principal = Depends(get_principal),
    session: AsyncSession = Depends(get_session),
) -> dict:
    document = await session.scalar(
        select(Document).where(
            Document.id == document_id,
            Document.knowledge_base_id == knowledge_base_id,
            Document.tenant_id == principal.tenant_id,
        )
    )
    if not document or not document_visible_to_role(document, principal.role):
        raise HTTPException(404, "Document not found")
    query = select(Chunk).where(
        Chunk.document_id == document.id,
        Chunk.tenant_id == principal.tenant_id,
    )
    if chunk_id:
        query = query.where(Chunk.id == chunk_id)
        if version is not None:
            query = query.where(Chunk.document_version == version)
        chunks = list(await session.scalars(query))
        if version is None and chunks:
            version = chunks[0].document_version
    else:
        query = query.where(
            Chunk.document_version == (version or document.version),
            Chunk.is_current.is_(True),
        )
        chunks = list(await session.scalars(query.order_by(Chunk.ordinal, Chunk.level)))
    version = version or document.version
    target = await _document_version(session, document, version)
    filename, content_type = await asyncio.to_thread(_version_file_fields, target)
    return {
        "document_id": document.id,
        "knowledge_base_id": knowledge_base_id,
        "filename": filename,
        "content_type": content_type,
        "version": version,
        "category": document.category,
        "status": document.status,
        "media_metadata": target.media_metadata,
        "source_available": bool(
            await asyncio.to_thread(document_source_path, target.source_path, target.content_sha256)
        ),
        "chunks_available": bool(chunks),
        "chunks": [
            {
                "id": chunk.id,
                "ordinal": chunk.ordinal,
                "text": chunk.text,
                "location": {**chunk.location, "version": chunk.document_version},
            }
            for chunk in chunks
        ],
    }


@router.delete("/documents/{document_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_document(
    document_id: str,
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> Response:
    document = await session.scalar(
        select(Document).where(
            Document.id == document_id, Document.tenant_id == principal.tenant_id
        )
    )
    if not document:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Document not found")
    if document.status in {"processing", "queued"}:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="请先取消摄取任务")
    task = await session.scalar(
        select(IngestionTask).where(
            IngestionTask.document_id == document.id, IngestionTask.tenant_id == principal.tenant_id
        )
    )
    if task and task.celery_task_id:
        try:
            from scripts.worker import celery_app

            await asyncio.to_thread(celery_app.control.revoke, task.celery_task_id, terminate=False)
        except Exception:
            pass
    await audit(
        session, principal.tenant_id, principal.user_id, "document.deleted", "document", document.id
    )
    await session.delete(document)
    await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/documents/{document_id}/archive", response_model=DocumentView)
async def archive_document(
    document_id: str,
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> DocumentView:
    document = await session.scalar(
        select(Document).where(
            Document.id == document_id, Document.tenant_id == principal.tenant_id
        )
    )
    if not document:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Document not found")
    document.is_archived = not document.is_archived
    document.archived_at = datetime.now(UTC) if document.is_archived else None
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "document.archived" if document.is_archived else "document.restored",
        "document",
        document.id,
    )
    await session.commit()
    return await _document_view(session, document)


async def _ingestion_for_update(
    session: AsyncSession, task_id: str, principal: Principal
) -> IngestionTask:
    scope = (IngestionTask.id == task_id, IngestionTask.tenant_id == principal.tenant_id)
    if session.get_bind().dialect.name == "sqlite":
        await session.execute(
            update(IngestionTask)
            .where(*scope)
            .values(id=IngestionTask.id, updated_at=IngestionTask.updated_at)
        )
    task = await session.scalar(
        select(IngestionTask).where(*scope).with_for_update()
    )
    if not task:
        raise HTTPException(404, "Ingestion task not found")
    return task


async def _retry_ingestion_task(
    session: AsyncSession, task: IngestionTask, principal: Principal, *, dead_letter: bool = False
) -> IngestionTaskView:
    if task.status not in {"failed", "cancelled"}:
        raise HTTPException(409, "任务当前不可重试")
    if task.dead_letter and not dead_letter:
        raise HTTPException(409, "请从死信队列重新入队")
    document = await session.scalar(
        select(Document)
        .where(
            Document.id == task.document_id,
            Document.tenant_id == principal.tenant_id,
        )
        .with_for_update()
    )
    if not document or document.is_archived:
        raise HTTPException(409, "Document is archived or unavailable")
    latest_task_id = await session.scalar(
        select(IngestionTask.id)
        .where(
            IngestionTask.document_id == document.id, IngestionTask.tenant_id == principal.tenant_id
        )
        .order_by(IngestionTask.created_at.desc(), IngestionTask.id)
        .limit(1)
    )
    if task.id != latest_task_id or (
        task.document_version is not None and task.document_version != document.version
    ):
        raise HTTPException(409, "文档版本或摄取任务已变更")
    if not await asyncio.to_thread(document_source_path, document.source_path, document.content_sha256):
        raise HTTPException(409, SOURCE_UNAVAILABLE)
    task.status = "queued"
    task.document_version = document.version
    task.queue = (
        "media" if use_media_worker(document.filename, document.content_type) else "analysis"
    )
    task.dead_letter = False
    task.error_message = None
    task.next_retry_at = None
    task.celery_task_id = None
    if dead_letter:
        task.attempts = 0
    document.status = "queued"
    document.error_message = None
    await _prepare_ingestion(
        session, document, task, "dead_letter_retry" if dead_letter else "manual_retry"
    )
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "document.dead_letter_requeued" if dead_letter else "document.ingestion_retried",
        "ingestion_task",
        task.id,
        {"document_id": document.id},
    )
    await session.flush()
    await session.refresh(task)
    result = IngestionTaskView.model_validate(task, from_attributes=True)
    await session.commit()
    return result


@router.post("/ingestion-tasks/{task_id}/retry", response_model=IngestionTaskView)
async def retry_ingestion(
    task_id: str,
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> IngestionTaskView:
    task = await _ingestion_for_update(session, task_id, principal)
    return await _retry_ingestion_task(session, task, principal)


@router.post("/ingestion-tasks/{task_id}/cancel", response_model=IngestionTaskView)
async def cancel_ingestion(
    task_id: str,
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> IngestionTaskView:
    task = await _ingestion_for_update(session, task_id, principal)
    if task.status not in {"queued", "processing"}:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="任务当前不可取消")
    if task.celery_task_id:
        try:
            from scripts.worker import celery_app

            await asyncio.to_thread(celery_app.control.revoke, task.celery_task_id, terminate=False)
        except Exception:
            pass
    task.status = "cancelled"
    task.error_message = "Cancelled by organization administrator"
    task.finished_at = datetime.now(UTC)
    document = await session.scalar(
        select(Document)
        .where(Document.id == task.document_id, Document.tenant_id == principal.tenant_id)
        .with_for_update()
    )
    if document and (task.document_version is None or document.version == task.document_version):
        document.status = "cancelled"
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "document.ingestion_cancelled",
        "ingestion_task",
        task.id,
    )
    await session.flush()
    await session.refresh(task)
    result = IngestionTaskView.model_validate(task, from_attributes=True)
    await session.commit()
    return result


@router.delete("/ingestion-tasks/{task_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_ingestion_task(
    task_id: str,
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> None:
    task = await _ingestion_for_update(session, task_id, principal)
    if task.status in {"queued", "running", "processing"} and not task.dead_letter:
        raise HTTPException(status.HTTP_409_CONFLICT, "正在排队或执行中的摄取任务不可直接删除")
    await session.delete(task)
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "ingestion_task.deleted",
        "ingestion_task",
        task.id,
        {"document_id": task.document_id, "dead_letter": task.dead_letter},
    )
    await session.commit()


@router.get("/ingestion-tasks/{task_id}", response_model=IngestionTaskView)
async def get_ingestion_task(
    task_id: str,
    principal: Principal = Depends(get_principal),
    session: AsyncSession = Depends(get_session),
) -> IngestionTask:
    task = await session.scalar(
        select(IngestionTask).where(
            IngestionTask.id == task_id, IngestionTask.tenant_id == principal.tenant_id
        )
    )
    if not task:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Ingestion task not found"
        )
    return task


@router.get("/ingestion-tasks", response_model=list[IngestionTaskView])
async def list_ingestion_tasks(
    response: Response,
    task_status: str | None = Query(default=None, alias="status"),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=10, ge=10, le=100),
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> list[IngestionTask]:
    query = select(IngestionTask).where(IngestionTask.tenant_id == principal.tenant_id)
    if task_status:
        query = query.where(IngestionTask.status == task_status)
    total = int(await session.scalar(select(func.count()).select_from(query.subquery())) or 0)
    response.headers["X-Total-Count"] = str(total)
    return list(
        await session.scalars(
            query.order_by(IngestionTask.created_at.desc())
            .offset((page - 1) * page_size)
            .limit(page_size)
        )
    )


@router.post("/ingestion-tasks/{task_id}/dead-letter/retry", response_model=IngestionTaskView)
async def retry_dead_letter_task(
    task_id: str,
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> IngestionTaskView:
    task = await _ingestion_for_update(session, task_id, principal)
    if not task.dead_letter:
        raise HTTPException(409, "任务不是死信状态")
    return await _retry_ingestion_task(session, task, principal, dead_letter=True)


@router.post("/knowledge-bases/{knowledge_base_id}/search")
async def search_knowledge_base(
    knowledge_base_id: str,
    payload: KnowledgeSearchRequest,
    principal: Principal = Depends(get_principal),
    session: AsyncSession = Depends(get_session),
) -> dict:
    await get_tenant_knowledge_base(session, knowledge_base_id, principal.tenant_id)
    try:
        results = await search_tenant_knowledge(
            session,
            principal.tenant_id,
            knowledge_base_id,
            payload.query,
            payload.limit,
            include_graph=principal.role in GRAPH_READ_ROLES,
        )
    except ModelConfigurationError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=str(exc)
        ) from exc
    except ModelResponseError as exc:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "knowledge.searched",
        "knowledge_base",
        knowledge_base_id,
        {"result_count": len(results)},
    )
    await session.commit()
    return {"query": payload.query, "results": results}


@router.get("/knowledge-bases/{knowledge_base_id}/documents", response_model=list[DocumentView])
async def list_documents(
    response: Response,
    knowledge_base_id: str,
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=10, ge=10, le=200),
    principal: Principal = Depends(get_principal),
    session: AsyncSession = Depends(get_session),
) -> list[DocumentView]:
    await get_tenant_knowledge_base(session, knowledge_base_id, principal.tenant_id)
    query = select(Document).where(
        Document.knowledge_base_id == knowledge_base_id, Document.tenant_id == principal.tenant_id
    )
    all_docs = list(await session.scalars(query.order_by(Document.created_at.desc())))
    visible_docs = [doc for doc in all_docs if document_visible_to_role(doc, principal.role)]
    response.headers["X-Total-Count"] = str(len(visible_docs))
    response.headers["X-Page"] = str(page)
    response.headers["X-Page-Size"] = str(page_size)
    page_docs = visible_docs[(page - 1) * page_size : page * page_size]
    return [await _document_view(session, document) for document in page_docs]
