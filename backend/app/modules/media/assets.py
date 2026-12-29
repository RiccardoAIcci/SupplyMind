import os
from pathlib import Path
from tempfile import NamedTemporaryFile

from fastapi import HTTPException
from fastapi.responses import FileResponse
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import set_tenant_context
from app.models import AnalysisAttachment
from app.modules.media.extraction import MEDIA_TYPES, extract_media
from app.schemas import Principal

ATTACHMENT_TASK = "supplymind.media.describe_attachment"
ATTACHMENT_REQUESTED = "analysis.attachment_requested"
ATTACHMENT_AGGREGATE = "analysis_attachment"
ATTACHMENT_MAX_ATTEMPTS = 3


def clean_filename(filename: str | None, fallback: str) -> str:
    name = Path((filename or fallback).replace("\\", "/")).name
    name = "".join(character for character in name if character.isprintable())
    if not name or name in {".", ".."}:
        return fallback
    if len(name) > 255:
        suffix = Path(name).suffix[:10]
        name = name[: 255 - len(suffix)] + suffix
    return name


def store_source(directory: Path, key: str, payload: bytes) -> Path:
    directory = directory.resolve()
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / key
    if path.is_file():
        return path
    temporary = None
    try:
        with NamedTemporaryFile(dir=directory, delete=False) as handle:
            temporary = Path(handle.name)
            handle.write(payload)
        os.replace(temporary, path)
    finally:
        if temporary:
            temporary.unlink(missing_ok=True)
    return path


def asset_response(source_path: str | None, filename: str, content_type: str) -> FileResponse:
    path = Path(source_path) if source_path else None
    if path is None or not path.is_file():
        raise HTTPException(404, "原始文件不可用")
    inline = content_type in {item[0] for item in MEDIA_TYPES.values()}
    return FileResponse(
        path,
        filename=filename,
        media_type=content_type if inline else "application/octet-stream",
        content_disposition_type="inline" if inline else "attachment",
        headers={
            "Cache-Control": "private, no-store",
            "Content-Security-Policy": "sandbox",
            "X-Content-Type-Options": "nosniff",
        },
    )


async def owned_attachment(
    session: AsyncSession, attachment_id: str, principal: Principal
) -> AnalysisAttachment:
    attachment = await session.scalar(
        select(AnalysisAttachment).where(
            AnalysisAttachment.id == attachment_id,
            AnalysisAttachment.tenant_id == principal.tenant_id,
            AnalysisAttachment.created_by == principal.user_id,
        )
    )
    if attachment is None:
        raise HTTPException(404, "图片附件不存在")
    return attachment


async def _lock_attachment_claim(
    session: AsyncSession, attachment: AnalysisAttachment, attempt: int
) -> bool:
    await set_tenant_context(session, attachment.tenant_id)
    result = await session.scalar(
        select(AnalysisAttachment)
        .where(
            AnalysisAttachment.id == attachment.id,
            AnalysisAttachment.tenant_id == attachment.tenant_id,
        )
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    return bool(result and result.status == "processing" and result.attempts == attempt)


async def describe_attachment(
    attachment: AnalysisAttachment, *, worker_session: AsyncSession | None = None
) -> None:
    attachment.attempts = (attachment.attempts or 0) + 1
    attachment.status = "processing"
    attempt = attachment.attempts
    if worker_session is not None:
        await worker_session.commit()
    error = None
    observations = None
    try:
        result = await extract_media(
            Path(attachment.source_path), attachment.filename, attachment.content_type
        )
        observations = "\n".join(
            ("OCR 文字：" if part.location["source"] == "ocr" else "视觉描述：")
            + part.text[: 3500 if part.location["source"] == "ocr" else 2400]
            for part in result.parts
        )[:6000]
        if not observations:
            raise ValueError("图片没有可用的识别内容")
    except (OSError, RuntimeError, ValueError) as exc:
        error = str(exc)[:500]
    if worker_session is not None and not await _lock_attachment_claim(
        worker_session, attachment, attempt
    ):
        return
    attachment.observations = observations
    attachment.status = "failed" if error else "completed"
    attachment.error_message = error


def attachment_citation(attachment: AnalysisAttachment) -> dict:
    return {
        "source": "analysis_attachment",
        "attachment_id": attachment.id,
        "document_name": attachment.filename,
        "text": attachment.observations,
        "location": {"kind": "image", "source": "vision"},
    }
