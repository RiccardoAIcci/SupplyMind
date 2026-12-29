import asyncio
import logging
from pathlib import Path
from uuid import uuid4

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from fastapi.responses import FileResponse
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.db import get_session
from app.dependencies import get_principal, require_role
from app.models import AnalysisAttachment
from app.modules.media.assets import (
    ATTACHMENT_AGGREGATE,
    ATTACHMENT_REQUESTED,
    asset_response,
    clean_filename,
    describe_attachment,
    owned_attachment,
    store_source,
)
from app.modules.media.extraction import MAX_IMAGE_BYTES, inspect_upload
from app.schemas import AnalysisAttachmentView, Principal
from app.services.events import create_background_task_event
from app.services.knowledge import KnowledgeError

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/v1/analyses/attachments", tags=["分析附件"])


@router.post("", response_model=AnalysisAttachmentView, status_code=201)
async def upload_attachment(
    file: UploadFile = File(...),
    principal: Principal = Depends(require_role("analyst", "org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> AnalysisAttachment:
    payload = await file.read(MAX_IMAGE_BYTES + 1)
    if len(payload) > MAX_IMAGE_BYTES:
        raise HTTPException(413, "图片不能超过 20 MiB")
    filename = clean_filename(file.filename, "attachment")
    try:
        content_type, metadata = await asyncio.to_thread(
            inspect_upload,
            filename, file.content_type or "application/octet-stream", payload
        )
        if metadata["kind"] != "image":
            raise KnowledgeError("分析附件仅支持 PNG 和 JPEG 图片")
    except KnowledgeError as exc:
        raise HTTPException(422, str(exc)) from exc
    settings = get_settings()
    identifier = str(uuid4())
    directory = Path(settings.document_directory) / "analysis-attachments" / principal.tenant_id
    source = await asyncio.to_thread(store_source, directory, identifier, payload)
    attachment = AnalysisAttachment(
        id=identifier,
        tenant_id=principal.tenant_id,
        created_by=principal.user_id,
        filename=filename,
        content_type=content_type,
        source_path=str(source),
        width=metadata["width"],
        height=metadata["height"],
        status="queued",
    )
    session.add(attachment)
    if settings.media_broker_enabled or settings.ingestion_mode == "broker":
        session.add(
            create_background_task_event(
                tenant_id=principal.tenant_id,
                aggregate_type=ATTACHMENT_AGGREGATE,
                aggregate_id=attachment.id,
                event_type=ATTACHMENT_REQUESTED,
                payload={"attachment_id": attachment.id},
            )
        )
    else:
        try:
            await describe_attachment(attachment)
        except (OSError, RuntimeError, ValueError) as exc:
            logger.warning("Attachment %s processing failed (%s)", attachment.id, type(exc).__name__)
    await session.commit()
    return attachment


@router.get("/{attachment_id}", response_model=AnalysisAttachmentView)
async def get_attachment(
    attachment_id: str,
    principal: Principal = Depends(get_principal),
    session: AsyncSession = Depends(get_session),
) -> AnalysisAttachment:
    return await owned_attachment(session, attachment_id, principal)


@router.get("/{attachment_id}/file")
async def get_attachment_file(
    attachment_id: str,
    principal: Principal = Depends(get_principal),
    session: AsyncSession = Depends(get_session),
) -> FileResponse:
    attachment = await owned_attachment(session, attachment_id, principal)
    return await asyncio.to_thread(asset_response, attachment.source_path, attachment.filename, attachment.content_type)
