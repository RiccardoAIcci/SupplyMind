from os import environ

from sqlalchemy import Connection, create_engine, pool

from alembic import context
from app.models import Base
from app.modules.evolution import models as evolution_models  # noqa: F401
from app.modules.knowledge_graph import models as graph_models  # noqa: F401
from app.modules.simulations import models as simulation_models  # noqa: F401
from scripts.schema_0001 import Base as InitialBase

target_metadata = Base.metadata


def database_url() -> str:
    return environ.get("SUPPLYMIND_DATABASE_URL") or context.config.get_main_option("sqlalchemy.url")


def run_migrations() -> None:
    # Revision 0001 imported live ORM metadata. Give that revision its original
    # schema while keeping current metadata available for Alembic autogeneration.
    initial_revision = context.script.get_revision("0001_initial_and_rls").module
    original_base = initial_revision.Base
    initial_revision.Base = InitialBase
    try:
        with context.begin_transaction():
            context.run_migrations()
    finally:
        initial_revision.Base = original_base


def run_migrations_offline() -> None:
    context.configure(
        url=database_url(),
        target_metadata=target_metadata,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
    )
    run_migrations()


def migrate_connection(connection: Connection) -> None:
    context.configure(connection=connection, target_metadata=target_metadata)
    run_migrations()


def run_migrations_online() -> None:
    connection = context.config.attributes.get("connection")
    if connection is not None:
        migrate_connection(connection)
        return

    engine = create_engine(database_url(), poolclass=pool.NullPool)
    with engine.connect() as connection:
        migrate_connection(connection)


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
