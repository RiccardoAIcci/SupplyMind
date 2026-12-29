from collections.abc import Callable

from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.runtime_context import bind_tenant_runtime, set_tenant_actor_role
from app.core.security import decode_access_token
from app.db import get_session, set_tenant_context
from app.models import Membership, Organization, User
from app.schemas import Principal

bearer = HTTPBearer(auto_error=False)


async def get_principal(
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer),
    session: AsyncSession = Depends(get_session),
) -> Principal:
    if not credentials:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Missing bearer token")
    claims = decode_access_token(credentials.credentials)
    membership = await session.scalar(
        select(Membership)
        .join(Organization, Organization.id == Membership.organization_id)
        .where(
            Organization.is_active.is_(True),
            Membership.user_id == claims["sub"],
            Membership.organization_id == claims["org"],
            Membership.is_active.is_(True),
        )
    )
    if membership and membership.role == "platform_admin":
        # Reject stale organization grants issued before the invitation role ceiling.
        if not await session.scalar(
            select(User.is_platform_admin).where(User.id == membership.user_id)
        ):
            raise HTTPException(status_code=403, detail="Organization access denied")
    if not membership:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="Organization access denied"
        )
    await set_tenant_context(session, claims["org"])
    await bind_tenant_runtime(session, claims["org"])
    set_tenant_actor_role(membership.role)
    return Principal(user_id=claims["sub"], tenant_id=claims["org"], role=membership.role)  # type: ignore[arg-type]


def require_role(*roles: str) -> Callable:
    async def check(principal: Principal = Depends(get_principal)) -> Principal:
        if principal.role not in roles:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Insufficient role")
        return principal

    return check
