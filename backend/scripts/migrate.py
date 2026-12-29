"""Upgrade the configured PostgreSQL application database to Alembic head."""

import logging
import os
import secrets
from pathlib import Path
from tempfile import NamedTemporaryFile

from alembic.config import Config
from alembic.runtime.migration import MigrationContext
from sqlalchemy import (
    Column,
    Connection,
    MetaData,
    PrimaryKeyConstraint,
    String,
    Table,
    create_engine,
    inspect,
    make_url,
)
from sqlalchemy.pool import NullPool

from alembic import command
from app.core.config import get_settings


def prepare_version_table(connection: Connection) -> None:
    inspector = inspect(connection)
    if not MigrationContext.configure(connection).get_current_heads():
        tables = set(inspector.get_table_names()) - {"alembic_version"}
        if tables:
            raise SystemExit(
                "Refusing to migrate an unversioned, nonempty PostgreSQL schema. "
                "Restore the original Alembic history or use a dedicated empty database."
            )

    if not inspector.has_table("alembic_version"):
        Table(
            "alembic_version",
            MetaData(),
            Column("version_num", String(64), nullable=False),
            PrimaryKeyConstraint("version_num", name="alembic_version_pkc"),
        ).create(connection)
        return

    # Alembic's original VARCHAR(32) cannot hold some published revision IDs.
    columns = inspector.get_columns("alembic_version")
    version_type = next(column["type"] for column in columns if column["name"] == "version_num")
    if isinstance(version_type, String) and version_type.length and version_type.length < 64:
        connection.exec_driver_sql(
            "ALTER TABLE alembic_version ALTER COLUMN version_num TYPE VARCHAR(64)"
        )


def provision_runtime(url, password_file: Path) -> None:
    """Prepare LangGraph DDL as the owner and provision libpq credentials once."""
    import psycopg
    from langgraph.checkpoint.postgres import PostgresSaver
    from langgraph.store.postgres import PostgresStore
    from psycopg import sql

    dsn = url.set(drivername="postgresql").render_as_string(hide_password=False)
    with psycopg.connect(dsn, autocommit=True) as connection:
        # LangGraph uses concurrent index DDL, outside the Alembic transaction.
        connection.execute("SELECT pg_advisory_lock(hashtext('supplymind:runtime'))")
        with PostgresSaver.from_conn_string(dsn) as saver:
            saver.setup()
        with PostgresStore.from_conn_string(dsn) as store:
            store.setup()
        password_file.parent.mkdir(parents=True, exist_ok=True)
        if password_file.exists():
            password = password_file.read_text().rstrip().rsplit(":", 1)[-1]
        else:
            password = secrets.token_urlsafe(48)
            with NamedTemporaryFile("w", dir=password_file.parent, delete=False) as credential:
                credential.write(f"*:*:*:supplymind_app:{password}\n")
            os.replace(credential.name, password_file)
        with connection.transaction():
            verifier = connection.pgconn.encrypt_password(
                password.encode(), b"supplymind_app", b"scram-sha-256"
            ).decode()
            connection.execute(
                sql.SQL("ALTER ROLE supplymind_app LOGIN PASSWORD {}").format(sql.Literal(verifier))
            )
            connection.execute(
                "GRANT SELECT, INSERT, UPDATE, DELETE ON public.checkpoints, "
                "public.checkpoint_blobs, public.checkpoint_writes, public.store TO supplymind_app"
            )


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s %(message)s")
    settings = get_settings()
    settings.validate_trial_runtime()
    url = make_url(settings.database_url)
    if url.get_backend_name() != "postgresql":
        raise SystemExit("Set SUPPLYMIND_DATABASE_URL to the PostgreSQL application database.")

    config = Config(Path(__file__).resolve().parents[1] / "alembic.ini")
    engine = create_engine(url.set(drivername="postgresql+psycopg"), poolclass=NullPool)
    with engine.begin() as connection:
        connection.exec_driver_sql("SELECT pg_advisory_xact_lock(hashtext('supplymind:alembic'))")
        prepare_version_table(connection)
        config.attributes["connection"] = connection
        command.upgrade(config, "head")
    if password_file := os.environ.get("SUPPLYMIND_RUNTIME_PASSFILE"):
        provision_runtime(url, Path(password_file))


if __name__ == "__main__":
    main()
