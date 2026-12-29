from sqlalchemy import or_, select
from sqlalchemy.sql.elements import ColumnElement

from app.models import AnalysisAttachment, AnalysisRun


def visible_attachment_run(user_id: str | None) -> ColumnElement[bool]:
    """Private observations and their derived run artifacts share the attachment owner."""
    public_run = AnalysisRun.image_attachment_id.is_(None)
    if user_id is None:
        return public_run
    owner = (
        select(AnalysisAttachment.id)
        .where(
            AnalysisAttachment.id == AnalysisRun.image_attachment_id,
            AnalysisAttachment.tenant_id == AnalysisRun.tenant_id,
            AnalysisAttachment.created_by == user_id,
        )
        .exists()
    )
    return or_(public_run, owner)
