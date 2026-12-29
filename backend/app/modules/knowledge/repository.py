from sqlalchemy import case, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Chunk, Document, DocumentVersion, KnowledgeBase


async def get_for_tenant(
    session: AsyncSession, knowledge_base_id: str, tenant_id: str
) -> KnowledgeBase | None:
    return await session.scalar(
        select(KnowledgeBase).where(
            KnowledgeBase.id == knowledge_base_id,
            KnowledgeBase.tenant_id == tenant_id,
        )
    )


def active_chunk_conditions():
    return (
        Chunk.is_current.is_(True),
        Chunk.document_version == func.coalesce(Document.indexed_version, Document.version),
        or_(Document.indexed_version.is_not(None), Document.status == "completed"),
        Document.is_archived.is_(False),
    )


def document_visible_to_role(document: Document, role: str | None) -> bool:
    """Enforce document-level ACL based on sensitivity classification and allowed roles."""
    if role in (None, "org_admin", "platform_admin"):
        return True
    allowed_roles = [
        str(item).strip()
        for item in (getattr(document, "allowed_roles", None) or [])
        if str(item).strip()
    ]
    if allowed_roles:
        return role in allowed_roles
    level = getattr(document, "sensitivity_level", "internal") or "internal"
    if level == "restricted":
        return False
    if level == "confidential" and role == "viewer":
        return False
    return True


def chunk_filename():
    version_filename = (
        select(DocumentVersion.filename)
        .where(
            DocumentVersion.document_id == Chunk.document_id,
            DocumentVersion.version == Chunk.document_version,
            DocumentVersion.tenant_id == Chunk.tenant_id,
        )
        .order_by(DocumentVersion.created_at.desc(), DocumentVersion.id)
        .limit(1)
        .scalar_subquery()
    )
    return func.coalesce(
        version_filename,
        case((Chunk.document_version == Document.version, Document.filename), else_="文档片段"),
    )
