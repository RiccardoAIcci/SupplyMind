"""Organization member roles, invitation redemption and account authentication."""

import asyncio
from datetime import UTC, datetime, timedelta
from typing import get_args

from fastapi import HTTPException, status
from sqlalchemy import func, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.security import (
    create_access_token,
    create_refresh_token,
    hash_password,
    hash_refresh_token,
    verify_password,
)
from app.db import set_tenant_context
from app.models import MemberInvitation, Membership, Organization, RefreshToken, User
from app.schemas import (
    MemberInvitationAccept,
    MemberInvitationCreate,
    MemberInvitationView,
    MemberRoleUpdate,
    MemberView,
    OrgRole,
    Principal,
    TokenResponse,
)
from app.services.audit import audit


def require_org_role(role: str) -> None:
    if role not in get_args(OrgRole):
        raise HTTPException(status_code=403, detail="Only organization roles can be assigned")


def invitation_status(invitation: MemberInvitation) -> str:
    if invitation.revoked_at:
        return "revoked"
    if invitation.accepted_at:
        return "accepted"
    expires_at = invitation.expires_at
    if expires_at.tzinfo is None:
        expires_at = expires_at.replace(tzinfo=UTC)
    if expires_at <= datetime.now(UTC):
        return "expired"
    return "pending"


async def ensure_not_last_active_org_admin(
    session: AsyncSession, organization_id: str, membership: Membership
) -> None:
    """Keep every organization recoverable by retaining one active org admin."""
    if membership.role != "org_admin" or not membership.is_active:
        return
    active_admins = int(
        await session.scalar(
            select(func.count())
            .select_from(Membership)
            .where(
                Membership.organization_id == organization_id,
                Membership.role == "org_admin",
                Membership.is_active.is_(True),
            )
        )
        or 0
    )
    if active_admins <= 1:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="组织至少需要保留一名启用的组织管理员",
        )


async def invite_member(
    payload: MemberInvitationCreate,
    principal: Principal,
    session: AsyncSession,
) -> MemberInvitationView:
    require_org_role(payload.role)
    email = payload.email.strip().lower()
    existing = await session.scalar(
        select(Membership)
        .join(User, User.id == Membership.user_id)
        .where(
            Membership.organization_id == principal.tenant_id,
            User.email == email,
        )
    )
    if existing:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="该邮箱已是组织成员")
    raw_token = create_refresh_token()
    invitation = MemberInvitation(
        organization_id=principal.tenant_id,
        email=email,
        role=payload.role,
        token_hash=hash_refresh_token(raw_token),
        expires_at=datetime.now(UTC) + timedelta(days=payload.expires_in_days),
        created_by=principal.user_id,
    )
    session.add(invitation)
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "member.invitation_created",
        "invitation",
        invitation.id,
        {"email": email, "role": payload.role},
    )
    await session.commit()
    return MemberInvitationView(
        id=invitation.id,
        email=email,
        role=invitation.role,
        status="pending",
        expires_at=invitation.expires_at,
        created_at=invitation.created_at,
        token=raw_token,
    )


async def renew_invitation(
    invitation_id: str,
    principal: Principal,
    session: AsyncSession,
) -> MemberInvitationView:
    invitation = await session.scalar(
        select(MemberInvitation).where(
            MemberInvitation.id == invitation_id,
            MemberInvitation.organization_id == principal.tenant_id,
        )
    )
    if not invitation:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="邀请不存在")
    require_org_role(invitation.role)
    if invitation.accepted_at:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="邀请已使用")
    raw_token = create_refresh_token()
    invitation.token_hash = hash_refresh_token(raw_token)
    invitation.expires_at = datetime.now(UTC) + timedelta(days=7)
    invitation.revoked_at = None
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "member.invitation_resent",
        "invitation",
        invitation.id,
    )
    await session.commit()
    return MemberInvitationView(
        id=invitation.id,
        email=invitation.email,
        role=invitation.role,
        status="pending",
        expires_at=invitation.expires_at,
        created_at=invitation.created_at,
        token=raw_token,
    )


async def redeem_invitation(
    payload: MemberInvitationAccept, session: AsyncSession
) -> TokenResponse:
    digest = hash_refresh_token(payload.token)
    if session.get_bind().dialect.name == "postgresql":
        # A bearer token identifies one invitation before a tenant is known.
        tenant = await session.scalar(
            text("SELECT public.invitation_organization(:digest)"), {"digest": digest}
        )
        if tenant:
            await set_tenant_context(session, tenant)
    now = datetime.now(UTC)
    invitation = await session.scalar(
        update(MemberInvitation)
        .where(
            MemberInvitation.token_hash == digest,
            MemberInvitation.accepted_at.is_(None),
            MemberInvitation.revoked_at.is_(None),
            MemberInvitation.expires_at > now,
            MemberInvitation.organization_id.in_(
                select(Organization.id).where(Organization.is_active.is_(True))
            ),
        )
        .values(accepted_at=now)
        .returning(MemberInvitation)
    )
    if not invitation:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="邀请无效、已过期或已使用"
        )
    require_org_role(invitation.role)
    user = await session.scalar(select(User).where(User.email == invitation.email))
    if user:
        if not payload.password or not await asyncio.to_thread(
            verify_password, payload.password, user.password_hash
        ):
            raise HTTPException(status_code=401, detail="Account authentication required")
    else:
        if len(payload.password) < 8:
            raise HTTPException(
                status_code=422, detail="Password must contain at least 8 characters"
            )
        user = User(
            email=invitation.email,
            display_name=payload.display_name.strip(),
            password_hash=await asyncio.to_thread(hash_password, payload.password),
        )
        session.add(user)
        await session.flush()
    membership = await session.scalar(
        select(Membership).where(
            Membership.organization_id == invitation.organization_id,
            Membership.user_id == user.id,
        )
    )
    if membership:
        raise HTTPException(status_code=409, detail="Account is already an organization member")
    else:
        membership = Membership(
            organization_id=invitation.organization_id,
            user_id=user.id,
            role=invitation.role,
            is_active=True,
        )
        session.add(membership)
    await set_tenant_context(session, invitation.organization_id)
    await audit(
        session,
        invitation.organization_id,
        user.id,
        "member.invitation_accepted",
        "invitation",
        invitation.id,
    )
    raw_refresh = create_refresh_token()
    session.add(
        RefreshToken(
            token_hash=hash_refresh_token(raw_refresh),
            user_id=user.id,
            organization_id=invitation.organization_id,
            expires_at=datetime.now(UTC) + timedelta(days=get_settings().refresh_token_days),
        )
    )
    await session.commit()
    return TokenResponse(
        access_token=create_access_token(user.id, invitation.organization_id, membership.role),
        refresh_token=raw_refresh,
    )


async def change_member_role(
    user_id: str,
    payload: MemberRoleUpdate,
    principal: Principal,
    session: AsyncSession,
) -> MemberView:
    require_org_role(payload.role)
    membership = await session.scalar(
        select(Membership).where(
            Membership.organization_id == principal.tenant_id, Membership.user_id == user_id
        )
    )
    user = await session.scalar(select(User).where(User.id == user_id))
    if not membership or not user:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Member not found")
    if principal.role == "org_admin":
        require_org_role(membership.role)
    if (
        user_id == principal.user_id
        and payload.role != "org_admin"
        and principal.role == "org_admin"
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="Cannot remove your own admin role"
        )
    if payload.role != "org_admin":
        await ensure_not_last_active_org_admin(session, principal.tenant_id, membership)
    membership.role = payload.role
    membership.is_active = True
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "member.role_updated",
        "membership",
        membership.id,
        {"user_id": user_id, "role": payload.role},
    )
    await session.commit()
    return MemberView(
        user_id=user.id,
        email=user.email,
        display_name=user.display_name,
        role=membership.role,
        is_active=membership.is_active,
    )
