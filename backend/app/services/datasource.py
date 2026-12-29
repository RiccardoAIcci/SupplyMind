from __future__ import annotations

import asyncio
import hashlib
import ipaddress
import ssl
from collections.abc import AsyncIterator, Collection
from contextlib import asynccontextmanager
from dataclasses import dataclass
from functools import partial
from time import perf_counter

from aiomysql import OperationalError
from aiomysql.connection import Connection as MySQLConnection
from pymysql.constants import CLIENT
from sqlalchemy import inspect, text
from sqlalchemy.engine import URL
from sqlalchemy.ext.asyncio import AsyncEngine, create_async_engine

from app.core.config import get_settings
from app.core.distributed_lock import get_redis_client, singleflight_cached_json
from app.core.security import decrypt_secret
from app.core.sql_guard import GuardedSQL, validate_read_only_sql
from app.models import DataSource


class DataSourceError(ValueError):
    pass


class _TLSRequiredMySQLConnection(MySQLConnection):
    async def _request_authentication(self) -> None:
        # aiomysql negotiates TLS only if the server advertises it. Refuse before sending credentials.
        if not self.server_capabilities & CLIENT.SSL:
            raise OperationalError(2026, "MySQL server does not support required TLS")
        await super()._request_authentication()


async def _connect_mysql_with_tls(url: URL, context: ssl.SSLContext) -> MySQLConnection:
    connection = _TLSRequiredMySQLConnection(
        **url.translate_connect_args(database="db", username="user"),
        charset=url.query["charset"],
        ssl=context,
    )
    await connection._connect()
    return connection


@dataclass(frozen=True)
class SourceSchema:
    tables: list[dict]


def validate_source_host(host: str) -> None:
    settings = get_settings()
    normalized = host.strip().lower()
    if normalized in settings.datasource_host_list:
        return
    try:
        address = ipaddress.ip_address(normalized)
    except ValueError as exc:
        raise DataSourceError("Host is not in the deployment allowlist") from exc
    networks = [
        ipaddress.ip_network(item.strip())
        for item in settings.datasource_allowed_cidrs.split(",")
        if item.strip()
    ]
    if not any(address in network for network in networks):
        raise DataSourceError("IP address is not in an allowed CIDR")


def source_url(source: DataSource) -> URL:
    driver = {"postgresql": "postgresql+asyncpg", "mysql": "mysql+aiomysql"}.get(source.engine)
    if driver is None:
        raise DataSourceError("Unsupported database engine")
    return URL.create(
        driver,
        username=source.username,
        password=decrypt_secret(source.encrypted_password),
        host=source.host,
        port=source.port,
        database=source.database_name,
        query={"charset": "utf8mb4"} if source.engine == "mysql" else {},
    )


_POOLED_SOURCE_ENGINES: dict[tuple, AsyncEngine] = {}
_SOURCE_SEMAPHORES: dict[tuple[int, str], asyncio.Semaphore] = {}
_POOL_REGISTRY_LOCK = asyncio.Lock()
_MAX_SOURCE_POOL_ENTRIES = 64


def _build_source_engine(source: DataSource, *, pooled: bool = False) -> AsyncEngine:
    validate_source_host(source.host)
    url = source_url(source)
    options: dict = {"pool_pre_ping": True, "pool_recycle": 1800}
    if pooled:
        options.update({"pool_size": 10, "max_overflow": 15, "pool_timeout": 10})
    if source.tls_required:
        context = ssl.create_default_context()
        if source.engine == "mysql":
            return create_async_engine(url, async_creator=partial(_connect_mysql_with_tls, url, context), **options)
        return create_async_engine(url, connect_args={"ssl": context}, **options)
    return create_async_engine(url, **options)


def source_engine(source: DataSource) -> AsyncEngine:
    return _build_source_engine(source, pooled=False)


_DEFAULT_SOURCE_ENGINE_FN = source_engine


def _source_pool_key(source: DataSource) -> tuple:
    try:
        loop_id = id(asyncio.get_running_loop())
    except RuntimeError:
        loop_id = 0
    secret_digest = hashlib.sha256((source.encrypted_password or "").encode("utf-8")).hexdigest()[:12]
    return (
        loop_id,
        str(getattr(source, "id", "") or ""),
        source.engine,
        source.host,
        int(source.port),
        source.database_name,
        source.username,
        secret_digest,
        bool(source.tls_required),
    )


def _source_semaphore(source: DataSource) -> asyncio.Semaphore:
    try:
        loop_id = id(asyncio.get_running_loop())
    except RuntimeError:
        loop_id = 0
    key = (loop_id, str(getattr(source, "id", None) or f"{source.host}:{source.port}:{source.database_name}"))
    sem = _SOURCE_SEMAPHORES.get(key)
    if sem is None:
        sem = asyncio.Semaphore(24)
        _SOURCE_SEMAPHORES[key] = sem
    return sem


async def evict_source_engines(source_id: str) -> None:
    """Dispose cached pools and schema cache when a data source is updated or removed."""
    to_dispose: list[AsyncEngine] = []
    async with _POOL_REGISTRY_LOCK:
        for key in [k for k in _POOLED_SOURCE_ENGINES if k[1] == source_id]:
            to_dispose.append(_POOLED_SOURCE_ENGINES.pop(key))
    for eng in to_dispose:
        try:
            await eng.dispose()
        except Exception:
            pass
    try:
        client = await get_redis_client()
        await client.delete(f"supplymind:schema:{source_id}")
    except Exception:
        pass


async def dispose_all_source_engines() -> None:
    async with _POOL_REGISTRY_LOCK:
        engines = list(_POOLED_SOURCE_ENGINES.values())
        _POOLED_SOURCE_ENGINES.clear()
        _SOURCE_SEMAPHORES.clear()
    for eng in engines:
        try:
            await eng.dispose()
        except Exception:
            pass


@asynccontextmanager
async def _acquire_source_engine(source: DataSource) -> AsyncIterator[AsyncEngine]:
    # Preserve monkeypatching of datasource.source_engine in unit tests while giving
    # live requests a persistent per-source connection pool and semaphore gate.
    if source_engine is not _DEFAULT_SOURCE_ENGINE_FN:
        eng = source_engine(source)
        try:
            yield eng
        finally:
            await eng.dispose()
        return

    key = _source_pool_key(source)
    evicted: list[AsyncEngine] = []
    async with _POOL_REGISTRY_LOCK:
        eng = _POOLED_SOURCE_ENGINES.get(key)
        if eng is None:
            while len(_POOLED_SOURCE_ENGINES) >= _MAX_SOURCE_POOL_ENTRIES:
                oldest_key = next(iter(_POOLED_SOURCE_ENGINES))
                evicted.append(_POOLED_SOURCE_ENGINES.pop(oldest_key))
            eng = _build_source_engine(source, pooled=True)
            _POOLED_SOURCE_ENGINES[key] = eng
    for stale in evicted:
        try:
            await stale.dispose()
        except Exception:
            pass

    async with _source_semaphore(source):
        yield eng


async def test_connection(source: DataSource) -> dict:
    started = perf_counter()
    async with _acquire_source_engine(source) as engine:
        async with engine.connect() as connection:
            value = (await connection.execute(text("SELECT 1"))).scalar_one()
            return {
                "connected": value == 1,
                "engine": source.engine,
                "latency_ms": round((perf_counter() - started) * 1000, 1),
            }


def visible_schema_tables(tables: list[dict], allowed_tables: Collection[str]) -> list[dict]:
    allowed = set(allowed_tables or [])
    return [
        {
            **table,
            "foreign_keys": [
                key for key in table.get("foreign_keys") or [] if key.get("referred_table") in allowed
            ],
        }
        for table in tables
        if str(table.get("name", table.get("table_name", ""))) in allowed
    ]


async def _introspect_schema_tables(source: DataSource) -> list[dict]:
    async with _acquire_source_engine(source) as engine:
        async with engine.connect() as connection:

            def collect(sync_connection) -> list[dict]:
                inspector = inspect(sync_connection)
                tables: list[dict] = []
                for table_name in inspector.get_table_names():
                    columns = []
                    for column in inspector.get_columns(table_name):
                        columns.append(
                            {
                                "name": column["name"],
                                "type": str(column["type"]),
                                "nullable": column["nullable"],
                                "comment": column.get("comment"),
                            }
                        )
                    try:
                        table_comment = inspector.get_table_comment(table_name).get("text")
                    except (NotImplementedError, AttributeError):
                        table_comment = None
                    tables.append(
                        {
                            "name": table_name,
                            "columns": columns,
                            "primary_key": inspector.get_pk_constraint(table_name).get(
                                "constrained_columns", []
                            ),
                            "foreign_keys": inspector.get_foreign_keys(table_name),
                            "indexes": inspector.get_indexes(table_name),
                            "comment": table_comment,
                            "sample_limit": 100,
                        }
                    )
                return tables

            return await connection.run_sync(collect)


async def synchronize_schema(source: DataSource, *, discover: bool = False) -> SourceSchema:
    allowed = set(source.allowed_tables or [])
    if not discover and not allowed:
        return SourceSchema(tables=[])
    source_id = str(getattr(source, "id", "") or "")
    if source_id and not discover and source_engine is _DEFAULT_SOURCE_ENGINE_FN:
        payload, _ = await singleflight_cached_json(
            f"supplymind:schema:{source_id}",
            lambda: _load_schema_doc(source),
            ttl_seconds=300,
        )
        tables = list(payload.get("tables") or [])
        return SourceSchema(tables=visible_schema_tables(tables, allowed))

    tables = await _introspect_schema_tables(source)
    if source_id and source_engine is _DEFAULT_SOURCE_ENGINE_FN:
        try:
            client = await get_redis_client()
            import json

            await client.set(
                f"supplymind:schema:{source_id}",
                json.dumps({"tables": tables}, ensure_ascii=False, default=str),
                ex=300,
            )
        except Exception:
            pass
    return SourceSchema(tables=tables if discover else visible_schema_tables(tables, allowed))


async def _load_schema_doc(source: DataSource) -> dict:
    return {"tables": await _introspect_schema_tables(source)}


async def _prepare_read_only_connection(connection) -> None:
    timeout_ms = max(1, int(get_settings().sql_timeout_seconds * 1000))
    if connection.dialect.name == "postgresql":
        await connection.execute(text("SET TRANSACTION READ ONLY"))
        await connection.execute(text(f"SET LOCAL statement_timeout = {timeout_ms}"))
        await connection.execute(text("SET LOCAL search_path = pg_catalog, public"))
    elif connection.dialect.name == "mysql":
        await connection.execute(text(f"SET SESSION MAX_EXECUTION_TIME = {timeout_ms}"))
        await connection.execute(text("START TRANSACTION READ ONLY"))


async def execute_guarded_queries_batch(
    source: DataSource,
    specs: list[tuple[str, dict[str, object] | None]],
    *,
    postgres_read_only: bool = False,
) -> list[tuple[GuardedSQL, list[dict]]]:
    """Validate and run multiple read-only queries over a single pooled connection."""
    if not specs:
        return []
    if postgres_read_only and source.engine != "postgresql":
        raise DataSourceError("A read-only PostgreSQL transaction requires a PostgreSQL source")
    row_limit = get_settings().sql_max_rows
    dialect = "postgres" if source.engine == "postgresql" else "mysql"
    allowed_tables = set(source.allowed_tables)
    allowed_schema = "public" if dialect == "postgres" else source.database_name
    validated = [
        (
            validate_read_only_sql(
                sql, allowed_tables, row_limit, dialect=dialect, allowed_schema=allowed_schema
            ),
            params,
        )
        for sql, params in specs
    ]
    async with _acquire_source_engine(source) as engine:
        async with engine.connect() as connection:
            await _prepare_read_only_connection(connection)
            results: list[tuple[GuardedSQL, list[dict]]] = []
            for guarded, params in validated:
                result = await connection.execute(text(guarded.sql), params or {})
                rows = [dict(row) for row in result.mappings().fetchmany(row_limit)]
                results.append((guarded, rows))
            return results


async def execute_guarded_query(
    source: DataSource,
    sql: str,
    params: dict[str, object] | None = None,
    *,
    postgres_read_only: bool = False,
    include_overflow_row: bool = False,
) -> tuple[GuardedSQL, list[dict]]:
    if postgres_read_only and source.engine != "postgresql":
        raise DataSourceError("A read-only PostgreSQL transaction requires a PostgreSQL source")
    row_limit = get_settings().sql_max_rows + int(include_overflow_row)
    dialect = "postgres" if source.engine == "postgresql" else "mysql"
    guarded = validate_read_only_sql(
        sql, set(source.allowed_tables), row_limit, dialect=dialect,
        allowed_schema="public" if dialect == "postgres" else source.database_name,
    )
    async with _acquire_source_engine(source) as engine:
        async with engine.connect() as connection:
            await _prepare_read_only_connection(connection)
            result = await connection.execute(text(guarded.sql), params or {})
            rows = [dict(row) for row in result.mappings().fetchmany(row_limit)]
            return guarded, rows


async def execute_redacted_query(
    source: DataSource,
    sql: str,
    params: dict[str, object] | None = None,
    *,
    postgres_read_only: bool = False,
    include_overflow_row: bool = False,
    pseudonymize: bool = False,
) -> tuple[GuardedSQL, list[dict], dict[str, int], bool]:
    from app.services.redaction import redact_rows, resolve_redaction_policy

    guarded, rows = await execute_guarded_query(
        source,
        sql,
        params,
        postgres_read_only=postgres_read_only,
        include_overflow_row=include_overflow_row,
    )
    policy = resolve_redaction_policy()
    active = bool(policy["enabled"] and policy["mask_sql_results"])
    if not active:
        return guarded, rows, {}, False
    clean_rows, summary = redact_rows(
        rows,
        policy=policy,
        tables=guarded.tables,
        column_classifications=getattr(source, "column_classifications", None) or {},
        pseudonymize=pseudonymize,
    )
    return guarded, clean_rows, summary, True
