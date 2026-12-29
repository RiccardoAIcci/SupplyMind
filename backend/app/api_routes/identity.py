from datetime import UTC, datetime

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from sqlalchemy import delete, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_session
from app.dependencies import get_principal, require_role
from app.models import (
    AnalysisRun,
    Dashboard,
    DataSource,
    Document,
    KnowledgeBase,
    MemberInvitation,
    Membership,
    Organization,
    Report,
    ReportExport,
    User,
)
from app.modules.identity import service as members
from app.schemas import (
    MemberInvitationAccept,
    MemberInvitationCreate,
    MemberInvitationView,
    MemberRoleUpdate,
    MemberStatusUpdate,
    MemberView,
    OrganizationSettingsUpdate,
    OrganizationSummary,
    PermissionMatrixView,
    PlatformOrganizationCreate,
    PlatformOrganizationStatusUpdate,
    PlatformOrganizationUpdate,
    PlatformOrganizationView,
    Principal,
    QuotaUpdate,
    TokenResponse,
)
from app.services.audit import audit

router = APIRouter()


@router.get("/me")
async def me(principal: Principal = Depends(get_principal)) -> Principal:
    return principal


@router.get("/organization", response_model=OrganizationSummary)
async def organization_summary(
    principal: Principal = Depends(get_principal),
    session: AsyncSession = Depends(get_session),
) -> OrganizationSummary:
    organization = await session.scalar(
        select(Organization).where(Organization.id == principal.tenant_id)
    )
    if not organization:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Organization not found")
    counts = {}
    for key, model in (
        ("member_count", Membership),
        ("data_source_count", DataSource),
        ("knowledge_base_count", KnowledgeBase),
        ("report_count", Report),
    ):
        column = Membership.organization_id if model is Membership else model.tenant_id
        counts[key] = int(
            await session.scalar(
                select(func.count()).select_from(model).where(column == principal.tenant_id)
            )
            or 0
        )
    counts["active_member_count"] = int(
        await session.scalar(
            select(func.count())
            .select_from(Membership)
            .where(
                Membership.organization_id == principal.tenant_id, Membership.is_active.is_(True)
            )
        )
        or 0
    )
    counts["dashboard_count"] = int(
        await session.scalar(
            select(func.count())
            .select_from(Dashboard)
            .where(Dashboard.tenant_id == principal.tenant_id)
        )
        or 0
    )
    quota = organization.quota_config or {}
    today = datetime.now(UTC).date()
    daily_runs = int(
        await session.scalar(
            select(func.count())
            .select_from(AnalysisRun)
            .where(
                AnalysisRun.tenant_id == principal.tenant_id,
                func.date(AnalysisRun.created_at) == today,
            )
        )
        or 0
    )
    concurrent_runs = int(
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
    document_storage = int(
        await session.scalar(
            select(func.coalesce(func.sum(Document.file_size_bytes), 0)).where(
                Document.tenant_id == principal.tenant_id,
            )
        )
        or 0
    )
    report_storage = int(
        await session.scalar(
            select(func.count())
            .select_from(ReportExport)
            .where(
                ReportExport.tenant_id == principal.tenant_id,
                ReportExport.status == "completed",
            )
        )
        or 0
    )
    owner = (
        await session.scalar(select(User).where(User.id == organization.owner_user_id))
        if organization.owner_user_id
        else None
    )
    current_user = await session.scalar(select(User).where(User.id == principal.user_id))
    return OrganizationSummary(
        id=organization.id,
        slug=organization.slug,
        name=organization.name,
        owner_user_id=organization.owner_user_id,
        owner_name=owner.display_name if owner else None,
        role=principal.role,
        user_email=current_user.email if current_user else None,
        user_display_name=current_user.display_name if current_user else None,
        quota=quota,
        quota_usage={
            "concurrent_analyses": concurrent_runs,
            "daily_analysis_runs": daily_runs,
            "document_storage_bytes": document_storage,
            "report_storage_files": report_storage,
        },
        **counts,
    )


def _platform_org_view(
    organization: Organization, owner: User | None, counts: dict[str, int]
) -> PlatformOrganizationView:
    return PlatformOrganizationView(
        id=organization.id,
        slug=organization.slug,
        name=organization.name,
        owner_user_id=organization.owner_user_id,
        owner_name=owner.display_name if owner else None,
        created_at=organization.created_at,
        is_active=organization.is_active,
        quota=organization.quota_config or {},
        **counts,
    )


@router.get("/platform/organizations", response_model=list[PlatformOrganizationView])
async def list_platform_organizations(
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=10, ge=10, le=100),
    search: str = Query(default="", max_length=160),
    principal: Principal = Depends(require_role("platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> list[PlatformOrganizationView]:
    query = (
        select(Organization, User)
        .outerjoin(User, Organization.owner_user_id == User.id)
        .order_by(Organization.created_at.desc(), Organization.id)
        .offset((page - 1) * page_size)
        .limit(page_size)
    )
    if search.strip():
        term = f"%{search.strip()}%"
        query = query.where(Organization.name.ilike(term) | Organization.slug.ilike(term))
    organizations = (await session.execute(query)).all()
    counts = await _platform_counts(session, [org.id for org, _ in organizations])
    return [_platform_org_view(org, owner, counts[org.id]) for org, owner in organizations]


async def _platform_counts(session: AsyncSession, organization_ids: list[str]) -> dict:
    if not organization_ids:
        return {}

    def count(model, column, *conditions):
        return (
            select(func.count())
            .select_from(model)
            .where(
                column == Organization.id,
                *conditions,
            )
            .correlate(Organization)
            .scalar_subquery()
        )

    columns = [
        count(Membership, Membership.organization_id).label("member_count"),
        count(Membership, Membership.organization_id, Membership.is_active.is_(True)).label(
            "active_member_count"
        ),
    ]
    if session.get_bind().dialect.name == "postgresql":
        # This view exposes aggregate counts only, including other tenants for the platform UI.
        from sqlalchemy import column, table

        totals = table(
            "platform_resource_counts",
            *(
                column(key)
                for key in (
                    "organization_id",
                    "data_source_count",
                    "knowledge_base_count",
                    "report_count",
                )
            ),
        )
        query = select(
            Organization.id,
            *columns,
            totals.c.data_source_count,
            totals.c.knowledge_base_count,
            totals.c.report_count,
        ).join_from(Organization, totals, totals.c.organization_id == Organization.id)
    else:
        query = select(
            Organization.id,
            *columns,
            *(
                count(model, model.tenant_id).label(key)
                for key, model in (
                    ("data_source_count", DataSource),
                    ("knowledge_base_count", KnowledgeBase),
                    ("report_count", Report),
                )
            ),
        )
    rows = (await session.execute(query.where(Organization.id.in_(organization_ids)))).mappings()
    return {row["id"]: {key: value for key, value in row.items() if key != "id"} for row in rows}


@router.post(
    "/platform/organizations",
    response_model=PlatformOrganizationView,
    status_code=status.HTTP_201_CREATED,
)
async def create_platform_organization(
    payload: PlatformOrganizationCreate,
    principal: Principal = Depends(require_role("platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> PlatformOrganizationView:
    if await session.scalar(select(Organization).where(Organization.slug == payload.slug)):
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="企业标识已存在")
    owner = None
    if payload.owner_user_id:
        owner = await session.scalar(select(User).where(User.id == payload.owner_user_id))
        if not owner:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="负责人不存在")
    organization = Organization(
        slug=payload.slug,
        name=payload.name,
        owner_user_id=payload.owner_user_id,
        quota_config=(payload.quota.model_dump() if payload.quota else None) or {},
    )
    if not organization.quota_config:
        organization.quota_config = {
            "max_concurrent_analyses": 4,
            "daily_analysis_runs": 100,
            "max_document_size_mb": 10,
            "retention_days": 90,
        }
    session.add(organization)
    try:
        await session.flush()
    except IntegrityError:
        await session.rollback()
        if await session.scalar(select(Organization.id).where(Organization.slug == payload.slug)):
            raise HTTPException(409, "企业标识已存在") from None
        raise
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "platform.organization_created",
        "organization",
        organization.id,
        {"slug": organization.slug},
    )
    await session.commit()
    return _platform_org_view(
        organization,
        owner,
        {
            "member_count": 0,
            "active_member_count": 0,
            "data_source_count": 0,
            "knowledge_base_count": 0,
            "report_count": 0,
        },
    )


@router.patch("/platform/organizations/{organization_id}", response_model=PlatformOrganizationView)
async def update_platform_organization(
    organization_id: str,
    payload: PlatformOrganizationUpdate,
    principal: Principal = Depends(require_role("platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> PlatformOrganizationView:
    organization = await session.scalar(
        select(Organization).where(Organization.id == organization_id)
    )
    if not organization:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="企业不存在")
    owner = None
    if payload.name is not None:
        organization.name = payload.name
    if payload.owner_user_id is not None:
        owner = await session.scalar(select(User).where(User.id == payload.owner_user_id))
        if not owner:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="负责人不存在")
        organization.owner_user_id = owner.id
    if payload.quota is not None:
        organization.quota_config = payload.quota.model_dump()
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "platform.organization_updated",
        "organization",
        organization.id,
        payload.model_dump(exclude_none=True),
    )
    await session.commit()
    counts = (await _platform_counts(session, [organization.id]))[organization.id]
    owner = owner or (
        await session.scalar(select(User).where(User.id == organization.owner_user_id))
        if organization.owner_user_id
        else None
    )
    return _platform_org_view(organization, owner, counts)


@router.post(
    "/platform/organizations/{organization_id}/status", response_model=PlatformOrganizationView
)
async def update_platform_organization_status(
    organization_id: str,
    payload: PlatformOrganizationStatusUpdate,
    principal: Principal = Depends(require_role("platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> PlatformOrganizationView:
    organization = await session.scalar(
        select(Organization).where(Organization.id == organization_id)
    )
    if not organization:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="企业不存在")
    organization.is_active = payload.is_active
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "platform.organization_status_updated",
        "organization",
        organization.id,
        {"is_active": payload.is_active},
    )
    await session.commit()
    counts = (await _platform_counts(session, [organization.id]))[organization.id]
    owner = (
        await session.scalar(select(User).where(User.id == organization.owner_user_id))
        if organization.owner_user_id
        else None
    )
    return _platform_org_view(organization, owner, counts)


@router.patch("/organization/settings", response_model=OrganizationSummary)
async def update_organization_settings(
    payload: OrganizationSettingsUpdate,
    principal: Principal = Depends(require_role("platform_admin", "org_admin")),
    session: AsyncSession = Depends(get_session),
) -> OrganizationSummary:
    organization = await session.scalar(
        select(Organization).where(Organization.id == principal.tenant_id)
    )
    owner_membership = await session.scalar(
        select(Membership).where(
            Membership.organization_id == principal.tenant_id,
            Membership.user_id == payload.owner_user_id,
            Membership.is_active.is_(True),
        )
    )
    owner = await session.scalar(select(User).where(User.id == payload.owner_user_id))
    if not organization or not owner_membership or not owner:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="负责人必须是当前组织的启用成员"
        )
    organization.owner_user_id = owner.id
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "organization.owner_updated",
        "organization",
        organization.id,
        {"owner_user_id": owner.id},
    )
    await session.commit()
    return await organization_summary(principal=principal, session=session)


@router.get("/organization/quotas", response_model=dict[str, int])
async def get_organization_quotas(
    principal: Principal = Depends(get_principal), session: AsyncSession = Depends(get_session)
) -> dict[str, int]:
    organization = await session.scalar(
        select(Organization).where(Organization.id == principal.tenant_id)
    )
    if not organization:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Organization not found")
    return organization.quota_config or {}


@router.patch("/organization/quotas", response_model=dict[str, int])
async def update_organization_quotas(
    payload: QuotaUpdate,
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> dict[str, int]:
    organization = await session.scalar(
        select(Organization).where(Organization.id == principal.tenant_id)
    )
    if not organization:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Organization not found")
    organization.quota_config = payload.model_dump()
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "organization.quota_updated",
        "organization",
        organization.id,
        payload.model_dump(),
    )
    await session.commit()
    return organization.quota_config


@router.get("/organization/permissions", response_model=PermissionMatrixView)
async def permission_matrix(principal: Principal = Depends(get_principal)) -> PermissionMatrixView:
    return PermissionMatrixView(
        roles={
            "platform_admin": {
                "manage_members": True,
                "manage_data_sources": True,
                "manage_knowledge": True,
                "run_analysis": True,
                "view_audit": True,
            },
            "org_admin": {
                "manage_members": True,
                "manage_data_sources": True,
                "manage_knowledge": True,
                "run_analysis": True,
                "view_audit": True,
            },
            "analyst": {
                "manage_members": False,
                "manage_data_sources": False,
                "manage_knowledge": False,
                "run_analysis": True,
                "view_audit": False,
            },
            "viewer": {
                "manage_members": False,
                "manage_data_sources": False,
                "manage_knowledge": False,
                "run_analysis": False,
                "view_audit": False,
            },
        }
    )


@router.get("/members", response_model=list[MemberView])
async def list_members(
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> list[MemberView]:
    rows = await session.execute(
        select(Membership, User)
        .join(User, User.id == Membership.user_id)
        .where(Membership.organization_id == principal.tenant_id)
        .order_by(User.email)
    )
    return [
        MemberView(
            user_id=m.user_id,
            email=u.email,
            display_name=u.display_name,
            role=m.role,
            is_active=m.is_active,
        )
        for m, u in rows
    ]


@router.get("/members/invitations", response_model=list[MemberInvitationView])
async def list_invitations(
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> list[MemberInvitationView]:
    invitations = await session.scalars(
        select(MemberInvitation)
        .where(
            MemberInvitation.organization_id == principal.tenant_id,
        )
        .order_by(MemberInvitation.created_at.desc())
    )
    return [
        MemberInvitationView(
            id=i.id,
            email=i.email,
            role=i.role,
            status=members.invitation_status(i),
            expires_at=i.expires_at,
            created_at=i.created_at,
        )
        for i in invitations
    ]


@router.post(
    "/members/invitations", response_model=MemberInvitationView, status_code=status.HTTP_201_CREATED
)
async def create_invitation(
    payload: MemberInvitationCreate,
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> MemberInvitationView:
    return await members.invite_member(payload, principal, session)


@router.post("/members/invitations/{invitation_id}/resend", response_model=MemberInvitationView)
async def resend_invitation(
    invitation_id: str,
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> MemberInvitationView:
    return await members.renew_invitation(invitation_id, principal, session)


@router.post("/members/invitations/{invitation_id}/revoke", response_model=MemberInvitationView)
async def revoke_invitation(
    invitation_id: str,
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> MemberInvitationView:
    invitation = await session.scalar(
        select(MemberInvitation).where(
            MemberInvitation.id == invitation_id,
            MemberInvitation.organization_id == principal.tenant_id,
        )
    )
    if not invitation:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="邀请不存在")
    current_status = members.invitation_status(invitation)
    if current_status == "accepted":
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="邀请已使用，不能撤销")
    if current_status == "revoked":
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="邀请已撤销")
    invitation.revoked_at = datetime.now(UTC)
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "member.invitation_revoked",
        "invitation",
        invitation.id,
    )
    await session.commit()
    return MemberInvitationView(
        id=invitation.id,
        email=invitation.email,
        role=invitation.role,
        status="revoked",
        expires_at=invitation.expires_at,
        created_at=invitation.created_at,
    )


@router.post("/members/invitations/accept", response_model=TokenResponse)
async def accept_invitation(
    payload: MemberInvitationAccept, session: AsyncSession = Depends(get_session)
) -> TokenResponse:
    return await members.redeem_invitation(payload, session)


@router.delete("/members/invitations/{invitation_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_invitation(
    invitation_id: str,
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> None:
    scope = (
        MemberInvitation.id == invitation_id,
        MemberInvitation.organization_id == principal.tenant_id,
    )
    invitation = await session.scalar(
        delete(MemberInvitation)
        .where(*scope, MemberInvitation.accepted_at.is_(None))
        .returning(MemberInvitation)
    )
    if invitation is None:
        if await session.scalar(select(MemberInvitation.id).where(*scope)) is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "邀请不存在")
        raise HTTPException(
            status.HTTP_409_CONFLICT, "已接受的成员邀请不可删除，请在成员列表中管理该成员"
        )
    await audit(
        session, principal.tenant_id, principal.user_id, "member.invitation_deleted",
        "invitation", invitation.id,
        {"email": invitation.email, "status": members.invitation_status(invitation)},
    )
    await session.commit()


@router.patch("/members/{user_id}", response_model=MemberView)
async def update_member(
    user_id: str,
    payload: MemberRoleUpdate,
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> MemberView:
    return await members.change_member_role(user_id, payload, principal, session)


@router.patch("/members/{user_id}/status", response_model=MemberView)
async def update_member_status(
    user_id: str,
    payload: MemberStatusUpdate,
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> MemberView:
    membership = await session.scalar(
        select(Membership).where(
            Membership.organization_id == principal.tenant_id,
            Membership.user_id == user_id,
        )
    )
    user = await session.scalar(select(User).where(User.id == user_id))
    if not membership or not user:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Member not found")
    if principal.role == "org_admin":
        members.require_org_role(membership.role)
    if user_id == principal.user_id and not payload.is_active:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="Cannot disable yourself"
        )
    if not payload.is_active:
        await members.ensure_not_last_active_org_admin(session, principal.tenant_id, membership)
    membership.is_active = payload.is_active
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "member.enabled" if payload.is_active else "member.disabled",
        "membership",
        membership.id,
        {"user_id": user_id},
    )
    await session.commit()
    return MemberView(
        user_id=user.id,
        email=user.email,
        display_name=user.display_name,
        role=membership.role,
        is_active=membership.is_active,
    )


@router.delete("/members/{user_id}", status_code=status.HTTP_204_NO_CONTENT)
async def disable_member(
    user_id: str,
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> Response:
    membership = await session.scalar(
        select(Membership).where(
            Membership.organization_id == principal.tenant_id, Membership.user_id == user_id
        )
    )
    if not membership:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Member not found")
    if principal.role == "org_admin":
        members.require_org_role(membership.role)
    if user_id == principal.user_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="Cannot disable yourself"
        )
    await members.ensure_not_last_active_org_admin(session, principal.tenant_id, membership)
    membership.is_active = False
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "member.disabled",
        "membership",
        membership.id,
        {"user_id": user_id},
    )
    await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)
