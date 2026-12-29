import asyncio
import secrets
from datetime import UTC, datetime, timedelta
from urllib.parse import urlencode

import httpx
import jwt
from fastapi import APIRouter, Depends, HTTPException, Response, status
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.security import (
    create_access_token,
    create_refresh_token,
    hash_oidc_state,
    hash_password,
    hash_refresh_token,
    verify_password,
)
from app.db import get_session, set_tenant_context
from app.dependencies import get_principal
from app.models import Membership, OIDCLoginState, Organization, RefreshToken, User
from app.schemas import (
    LoginRequest,
    OrganizationAccessView,
    OrganizationSwitchRequest,
    Principal,
    RefreshRequest,
    TokenResponse,
)
from app.services.audit import audit

router = APIRouter()
_DUMMY_PASSWORD_HASH = hash_password("supplymind-timing-guard-placeholder")


@router.get("/auth/providers")
async def auth_providers() -> dict[str, bool]:
    settings = get_settings()
    return {
        "password_enabled": True,
        "oidc_enabled": bool(settings.oidc_issuer and settings.oidc_client_id),
        "oidc_auto_provision": bool(settings.oidc_auto_provision),
    }


@router.post("/auth/login", response_model=TokenResponse)
async def login(
    payload: LoginRequest, session: AsyncSession = Depends(get_session)
) -> TokenResponse:
    organization = await session.scalar(
        select(Organization).where(Organization.slug == payload.organization_slug)
    )
    user = await session.scalar(select(User).where(User.email == payload.email.lower()))
    password_ok = await asyncio.to_thread(
        verify_password, payload.password, user.password_hash if user else _DUMMY_PASSWORD_HASH
    )
    if not organization or not organization.is_active or not user or not password_ok:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="邮箱、密码或组织标识不正确，请核对后重试",
        )
    membership = await session.scalar(
        select(Membership).where(
            Membership.organization_id == organization.id,
            Membership.user_id == user.id,
            Membership.is_active.is_(True),
        )
    )
    if not membership:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="当前账号未加入该组织或已被停用，请联系组织管理员",
        )
    await set_tenant_context(session, organization.id)
    await audit(session, organization.id, user.id, "auth.login", "user", user.id)
    raw_refresh = create_refresh_token()
    session.add(
        RefreshToken(
            token_hash=hash_refresh_token(raw_refresh),
            user_id=user.id,
            organization_id=organization.id,
            expires_at=datetime.now(UTC) + timedelta(days=get_settings().refresh_token_days),
        )
    )
    await session.commit()
    return TokenResponse(
        access_token=create_access_token(user.id, organization.id, membership.role),
        refresh_token=raw_refresh,
    )


@router.post("/auth/refresh", response_model=TokenResponse)
async def refresh(
    payload: RefreshRequest, session: AsyncSession = Depends(get_session)
) -> TokenResponse:
    now = datetime.now(UTC)
    stored = await session.scalar(
        update(RefreshToken)
        .where(
            RefreshToken.token_hash == hash_refresh_token(payload.refresh_token),
            RefreshToken.revoked_at.is_(None),
            RefreshToken.expires_at > now,
        )
        .values(revoked_at=now)
        .returning(RefreshToken)
    )
    if not stored:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="登录会话已过期，请重新登录",
        )
    membership = await session.scalar(
        select(Membership)
        .join(Organization, Organization.id == Membership.organization_id)
        .where(
            Organization.is_active.is_(True),
            Membership.organization_id == stored.organization_id,
            Membership.user_id == stored.user_id,
            Membership.is_active.is_(True),
        )
    )
    if not membership:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="无权访问该组织工作区",
        )
    replacement = create_refresh_token()
    replacement_row = RefreshToken(
        token_hash=hash_refresh_token(replacement),
        user_id=stored.user_id,
        organization_id=stored.organization_id,
        expires_at=now + timedelta(days=get_settings().refresh_token_days),
    )
    session.add(replacement_row)
    await session.flush()
    stored.replaced_by = replacement_row.id
    await set_tenant_context(session, stored.organization_id)
    await audit(
        session, stored.organization_id, stored.user_id, "auth.refresh", "refresh_token", stored.id
    )
    await session.commit()
    return TokenResponse(
        access_token=create_access_token(stored.user_id, stored.organization_id, membership.role),
        refresh_token=replacement,
    )


@router.post("/auth/logout", status_code=status.HTTP_204_NO_CONTENT)
async def logout(payload: RefreshRequest, session: AsyncSession = Depends(get_session)) -> Response:
    stored = await session.scalar(
        select(RefreshToken).where(
            RefreshToken.token_hash == hash_refresh_token(payload.refresh_token)
        )
    )
    if stored and not stored.revoked_at:
        stored.revoked_at = datetime.now(UTC)
        await set_tenant_context(session, stored.organization_id)
        await audit(
            session,
            stored.organization_id,
            stored.user_id,
            "auth.logout",
            "refresh_token",
            stored.id,
        )
        await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/auth/organizations", response_model=list[OrganizationAccessView])
async def auth_organizations(
    principal: Principal = Depends(get_principal), session: AsyncSession = Depends(get_session)
) -> list[OrganizationAccessView]:
    rows = await session.execute(
        select(Organization, Membership.role)
        .join(Membership, Membership.organization_id == Organization.id)
        .where(
            Membership.user_id == principal.user_id,
            Membership.is_active.is_(True),
            Organization.is_active.is_(True),
        )
        .order_by(Organization.name)
    )
    return [
        OrganizationAccessView(
            id=organization.id, slug=organization.slug, name=organization.name, role=role
        )
        for organization, role in rows
    ]


@router.post("/auth/switch-organization", response_model=TokenResponse)
async def switch_organization(
    payload: OrganizationSwitchRequest,
    principal: Principal = Depends(get_principal),
    session: AsyncSession = Depends(get_session),
) -> TokenResponse:
    membership = await session.scalar(
        select(Membership).where(
            Membership.organization_id == payload.organization_id,
            Membership.user_id == principal.user_id,
            Membership.is_active.is_(True),
        )
    )
    organization = await session.scalar(
        select(Organization).where(Organization.id == payload.organization_id)
    )
    if not membership or not organization or not organization.is_active:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="无权访问该组织工作区",
        )
    raw_refresh = create_refresh_token()
    session.add(
        RefreshToken(
            token_hash=hash_refresh_token(raw_refresh),
            user_id=principal.user_id,
            organization_id=organization.id,
            expires_at=datetime.now(UTC) + timedelta(days=get_settings().refresh_token_days),
        )
    )
    await set_tenant_context(session, organization.id)
    await audit(
        session,
        organization.id,
        principal.user_id,
        "auth.organization_switched",
        "organization",
        organization.id,
        {"from_organization_id": principal.tenant_id},
    )
    await session.commit()
    return TokenResponse(
        access_token=create_access_token(principal.user_id, organization.id, membership.role),
        refresh_token=raw_refresh,
    )


async def oidc_discovery() -> dict:
    issuer = get_settings().oidc_issuer
    if not issuer or not get_settings().oidc_client_id:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="当前环境未配置企业单点登录（OIDC）",
        )
    try:
        async with httpx.AsyncClient(timeout=5) as client:
            response = await client.get(f"{issuer.rstrip('/')}/.well-known/openid-configuration")
            response.raise_for_status()
            return response.json()
    except (httpx.HTTPError, ValueError) as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="企业身份认证服务暂不可用，请稍后重试",
        ) from exc


@router.get("/auth/oidc/start")
async def oidc_start(
    organization_slug: str, session: AsyncSession = Depends(get_session)
) -> Response:
    organization = await session.scalar(
        select(Organization).where(
            Organization.slug == organization_slug, Organization.is_active.is_(True)
        )
    )
    if not organization:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="未找到对应的组织标识，请核对后重试",
        )
    metadata = await oidc_discovery()
    state, nonce = secrets.token_urlsafe(32), secrets.token_urlsafe(24)
    session.add(
        OIDCLoginState(
            state_hash=hash_oidc_state(state),
            nonce=nonce,
            organization_id=organization.id,
            expires_at=datetime.now(UTC) + timedelta(seconds=get_settings().oidc_state_ttl_seconds),
        )
    )
    await session.commit()
    params = {
        "client_id": get_settings().oidc_client_id,
        "response_type": "code",
        "scope": "openid email profile",
        "redirect_uri": get_settings().oidc_redirect_uri,
        "state": state,
        "nonce": nonce,
    }
    return Response(
        status_code=status.HTTP_307_TEMPORARY_REDIRECT,
        headers={"location": f"{metadata['authorization_endpoint']}?{urlencode(params)}"},
    )


@router.get("/auth/oidc/callback", response_model=TokenResponse)
async def oidc_callback(
    code: str, state: str, session: AsyncSession = Depends(get_session)
) -> TokenResponse:
    login_state = await session.scalar(
        select(OIDCLoginState)
        .join(Organization, Organization.id == OIDCLoginState.organization_id)
        .where(
            Organization.is_active.is_(True), OIDCLoginState.state_hash == hash_oidc_state(state)
        )
    )
    now = datetime.now(UTC)
    expires_at = (
        login_state.expires_at.replace(tzinfo=UTC)
        if login_state and login_state.expires_at.tzinfo is None
        else (login_state.expires_at if login_state else now)
    )
    if not login_state or login_state.consumed_at or expires_at <= now:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="单点登录会话已过期，请重新发起登录",
        )
    metadata = await oidc_discovery()
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            token_response = await client.post(
                metadata["token_endpoint"],
                data={
                    "grant_type": "authorization_code",
                    "code": code,
                    "redirect_uri": get_settings().oidc_redirect_uri,
                    "client_id": get_settings().oidc_client_id,
                    "client_secret": get_settings().oidc_client_secret,
                },
            )
            token_response.raise_for_status()
            token_data = token_response.json()
            id_token = token_data["id_token"]
            header = jwt.get_unverified_header(id_token)
            jwks_response = await client.get(metadata["jwks_uri"])
            jwks_response.raise_for_status()
            jwk = next(
                (
                    key
                    for key in jwks_response.json().get("keys", [])
                    if key.get("kid") == header.get("kid")
                ),
                None,
            )
            if not jwk:
                raise ValueError("OIDC signing key not found")
            signing_key = jwt.algorithms.RSAAlgorithm.from_jwk(jwk)
            claims = jwt.decode(
                id_token,
                signing_key,
                algorithms=[header.get("alg", "RS256")],
                audience=get_settings().oidc_client_id,
                issuer=get_settings().oidc_issuer,
            )
            if (
                claims.get("iss") != get_settings().oidc_issuer
                or claims.get("nonce") != login_state.nonce
            ):
                raise ValueError("OIDC claims validation failed")
            profile = claims
            if not profile.get("email") and metadata.get("userinfo_endpoint"):
                userinfo = await client.get(
                    metadata["userinfo_endpoint"],
                    headers={"Authorization": f"Bearer {token_data['access_token']}"},
                )
                userinfo.raise_for_status()
                profile = userinfo.json()
    except (httpx.HTTPError, KeyError, ValueError, jwt.PyJWTError) as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="企业单点登录验证失败，请重试",
        ) from exc
    email = str(profile.get("email", "")).lower().strip()
    if not email:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="企业身份令牌缺少邮箱信息",
        )
    user = await session.scalar(select(User).where(User.email == email))
    if not user:
        user = User(
            email=email,
            display_name=str(profile.get("name") or email.split("@", 1)[0]),
            password_hash=await asyncio.to_thread(hash_password, secrets.token_urlsafe(32)),
        )
        session.add(user)
        await session.flush()
    membership = await session.scalar(
        select(Membership).where(
            Membership.organization_id == login_state.organization_id, Membership.user_id == user.id
        )
    )
    if not membership:
        membership = Membership(
            organization_id=login_state.organization_id,
            user_id=user.id,
            role="viewer",
            is_active=get_settings().oidc_auto_provision,
        )
        session.add(membership)
    await set_tenant_context(session, login_state.organization_id)
    if not membership.is_active:
        login_state.consumed_at = now
        await audit(
            session,
            login_state.organization_id,
            user.id,
            "auth.oidc_pending_approval",
            "membership",
            membership.id,
            {"email": email},
        )
        await session.commit()
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="企业单点登录账号正在等待组织管理员审批",
        )
    raw_refresh = create_refresh_token()
    session.add(
        RefreshToken(
            token_hash=hash_refresh_token(raw_refresh),
            user_id=user.id,
            organization_id=login_state.organization_id,
            expires_at=now + timedelta(days=get_settings().refresh_token_days),
        )
    )
    login_state.consumed_at = now
    await audit(session, login_state.organization_id, user.id, "auth.oidc_login", "user", user.id)
    await session.commit()
    return TokenResponse(
        access_token=create_access_token(user.id, login_state.organization_id, membership.role),
        refresh_token=raw_refresh,
    )
