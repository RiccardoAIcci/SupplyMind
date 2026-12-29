from collections.abc import AsyncGenerator

from sqlalchemy import event, select, text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.orm import Session

from app.core.config import get_settings

settings = get_settings()
engine_options: dict = {"pool_pre_ping": True}
if settings.database_url.startswith("postgresql"):
    engine_options.update(
        {
            "pool_size": 20,
            "max_overflow": 30,
            "pool_timeout": 15,
            "pool_recycle": 1800,
        }
    )

engine = create_async_engine(settings.database_url, **engine_options)
SessionLocal = async_sessionmaker(engine, expire_on_commit=False)


_TENANT_SETTING = text("SELECT set_config('app.tenant_id', :tenant_id, true)")


@event.listens_for(Session, "after_begin")
def _restore_transaction_tenant(session, transaction, connection):
    tenant = session.info.get("tenant_id")
    if tenant and connection.dialect.name == "postgresql":
        connection.execute(_TENANT_SETTING, {"tenant_id": tenant})


async def set_tenant_context(session: AsyncSession, tenant_id: str) -> None:
    if session.get_bind().dialect.name == "postgresql":
        if session.info.get("tenant_id") != tenant_id:
            # Persist any pending ORM objects while their original policy still applies.
            await session.flush()
        session.info["tenant_id"] = tenant_id
        await session.execute(_TENANT_SETTING, {"tenant_id": tenant_id})


async def set_task_context(session, tenant_id, model, task_id):
    """Old broker messages contain only a task ID. Resolve those under RLS."""
    if tenant_id:
        await set_tenant_context(session, tenant_id)
        return tenant_id
    if session.get_bind().dialect.name == "postgresql":
        from app.models import Organization

        for org_id in await session.scalars(select(Organization.id)):
            await set_tenant_context(session, org_id)
            if await session.scalar(
                select(model.id).where(model.id == task_id, model.tenant_id == org_id)
            ):
                return org_id
        raise LookupError("Queued task no longer exists")
    return None


async def get_session() -> AsyncGenerator[AsyncSession, None]:
    async with SessionLocal() as session:
        yield session
