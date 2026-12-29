from datetime import datetime

from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import AuditEvent, Membership, User

_CATEGORY_PREFIXES = {
    "auth": ("auth.",),
    "analysis": ("analysis.",),
    "report": ("report.",),
    "simulation": ("simulation.",),
    "knowledge": ("knowledge", "document."),
    "member": ("member.",),
    "datasource": ("datasource.", "data_source."),
    "organization": ("organization.", "platform."),
    "evolution": ("evolution.", "agent_approval."),
}


async def list_events(
    session: AsyncSession,
    tenant_id: str,
    limit: int,
    offset: int = 0,
    action: str | None = None,
    resource_type: str | None = None,
    actor_id: str | None = None,
    occurred_from: datetime | None = None,
    occurred_to: datetime | None = None,
    run_id: str | None = None,
    q: str | None = None,
    category: str | None = None,
    label_actions: tuple[str, ...] = (),
) -> list[AuditEvent]:
    query = _filtered_query(
        tenant_id, action, resource_type, actor_id, occurred_from, occurred_to, run_id,
        q, category, label_actions,
    )
    result = await session.scalars(
        query.order_by(AuditEvent.occurred_at.desc(), AuditEvent.id.desc()).offset(offset).limit(limit)
    )
    return list(result)


def _filtered_query(
    tenant_id: str,
    action: str | None = None,
    resource_type: str | None = None,
    actor_id: str | None = None,
    occurred_from: datetime | None = None,
    occurred_to: datetime | None = None,
    run_id: str | None = None,
    q: str | None = None,
    category: str | None = None,
    label_actions: tuple[str, ...] = (),
):
    query = select(AuditEvent).where(AuditEvent.tenant_id == tenant_id)
    if action:
        query = query.where(AuditEvent.action.ilike(f"%{action}%"))
    if resource_type:
        query = query.where(AuditEvent.resource_type == resource_type)
    if actor_id:
        query = query.where(AuditEvent.actor_id == actor_id)
    if occurred_from:
        query = query.where(AuditEvent.occurred_at >= occurred_from)
    if occurred_to:
        query = query.where(AuditEvent.occurred_at <= occurred_to)
    if run_id:
        query = query.where(AuditEvent.details["run_id"].as_string() == run_id)
    if prefixes := _CATEGORY_PREFIXES.get(category or ""):
        # SQLite LIKE folds case. Compare literal prefixes to match the UI's startsWith.
        prefix_matches = [
            func.substr(AuditEvent.action, 1, len(prefix)) == prefix for prefix in prefixes
        ]
        query = query.where(or_(*prefix_matches))
    if q:
        # Scope actor lookups to this organization and keep one outer row per audit event.
        matching_actors = (
            select(Membership.user_id)
            .outerjoin(User, User.id == Membership.user_id)
            .where(
                Membership.organization_id == tenant_id,
                or_(
                    User.display_name.icontains(q, autoescape=True),
                    User.email.icontains(q, autoescape=True),
                    Membership.role.icontains(q, autoescape=True),
                ),
            )
        )
        query = query.where(or_(
            AuditEvent.action.icontains(q, autoescape=True),
            AuditEvent.resource_type.icontains(q, autoescape=True),
            AuditEvent.resource_id.icontains(q, autoescape=True),
            AuditEvent.actor_id.in_(matching_actors),
            AuditEvent.action.in_(label_actions),
        ))
    return query


async def count_events(
    session: AsyncSession,
    tenant_id: str,
    action: str | None = None,
    resource_type: str | None = None,
    actor_id: str | None = None,
    occurred_from: datetime | None = None,
    occurred_to: datetime | None = None,
    run_id: str | None = None,
    q: str | None = None,
    category: str | None = None,
    label_actions: tuple[str, ...] = (),
) -> int:
    query = _filtered_query(
        tenant_id, action, resource_type, actor_id, occurred_from, occurred_to, run_id,
        q, category, label_actions,
    ).with_only_columns(func.count(func.distinct(AuditEvent.id)))
    return int(await session.scalar(query) or 0)


async def get_event(session: AsyncSession, tenant_id: str, event_id: str) -> AuditEvent | None:
    return await session.scalar(
        select(AuditEvent).where(AuditEvent.tenant_id == tenant_id, AuditEvent.id == event_id)
    )
