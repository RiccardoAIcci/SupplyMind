import asyncio
import secrets
from datetime import UTC, datetime
from time import perf_counter

from fastapi import APIRouter, Depends, HTTPException, Response, status
from kombu.exceptions import OperationalError as BrokerOperationalError
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.security import encrypt_secret
from app.core.sql_guard import SQLGuardError
from app.db import get_session, set_tenant_context
from app.dependencies import get_principal, require_role
from app.models import AnalysisRun, DataSource, DataSourceSyncTask, SchemaSnapshot
from app.modules.datasources.service import (
    DataSourceError,
    ensure_source_enabled,
    get_tenant_source,
    synchronize_schema,
    test_connection,
    visible_schema_tables,
)
from app.schemas import (
    DataSourceAllowlistUpdate,
    DataSourceColumnClassificationsUpdate,
    DataSourceCreate,
    DataSourceSyncTaskView,
    DataSourceTlsUpdate,
    DataSourceView,
    Principal,
    QueryRequest,
    SchemaSnapshotView,
)
from app.services.audit import audit
from app.services.datasource import evict_source_engines, execute_redacted_query

router = APIRouter()


@router.get("/data-sources", response_model=list[DataSourceView])
async def list_data_sources(
    principal: Principal = Depends(get_principal), session: AsyncSession = Depends(get_session)
) -> list[DataSource]:
    result = await session.scalars(
        select(DataSource).where(DataSource.tenant_id == principal.tenant_id)
    )
    return list(result)


@router.post("/data-sources/import-demo", response_model=list[DataSourceView])
async def import_demo_data_sources(
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> list[DataSource]:
    existing = list(
        await session.scalars(select(DataSource).where(DataSource.tenant_id == principal.tenant_id))
    )
    existing_hosts = {
        (source.engine, source.host, source.port, source.database_name) for source in existing
    }
    demo_definitions = (
        ("postgresql", "Compose Demo PostgreSQL", "demo-postgres", 5432, "supplychain"),
        ("mysql", "Compose Demo MySQL", "demo-mysql", 3306, "supplychain"),
    )
    created: list[DataSource] = []
    for engine, name, host, port, database_name in demo_definitions:
        if (engine, host, port, database_name) in existing_hosts:
            continue
        source = DataSource(
            tenant_id=principal.tenant_id,
            name=name,
            engine=engine,
            host=host,
            port=port,
            database_name=database_name,
            username="supplymind_ro",
            encrypted_password=encrypt_secret("supplymind-demo-ro"),
            allowed_tables=[],
        )
        session.add(source)
        created.append(source)
    await session.flush()
    # Demo import is a real onboarding workflow: verify connectivity, take a
    # schema snapshot, and approve the discovered tables before analysis can
    # select the source. Existing demo sources are repaired as well.
    demo_sources = [
        source for source in existing + created if source.host in {"demo-postgres", "demo-mysql"}
    ]
    for source in demo_sources:
        try:
            await test_connection(source)
            schema = await synchronize_schema(source)
            source.status = "active"
            source.last_tested_at = datetime.now(UTC)
            source.last_synced_at = datetime.now(UTC)
            source.allowed_tables = [
                str(table.get("name"))
                for table in schema.tables
                if isinstance(table, dict) and table.get("name")
            ]
            session.add(
                SchemaSnapshot(
                    tenant_id=principal.tenant_id,
                    data_source_id=source.id,
                    tables=schema.tables,
                    table_count=len(schema.tables),
                )
            )
            await audit(
                session,
                principal.tenant_id,
                principal.user_id,
                "data_source.demo_ready",
                "data_source",
                source.id,
                {"table_count": len(source.allowed_tables)},
            )
        except Exception as exc:
            source.status = "failed"
            await audit(
                session,
                principal.tenant_id,
                principal.user_id,
                "data_source.demo_failed",
                "data_source",
                source.id,
                {"reason": str(exc)[:200]},
            )
    for source in created:
        await audit(
            session,
            principal.tenant_id,
            principal.user_id,
            "data_source.demo_imported",
            "data_source",
            source.id,
            {"engine": source.engine, "host": source.host},
        )
    await session.commit()
    return existing + created


@router.post("/data-sources", response_model=DataSourceView, status_code=status.HTTP_201_CREATED)
async def create_data_source(
    payload: DataSourceCreate,
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> DataSource:
    source = DataSource(
        tenant_id=principal.tenant_id,
        name=payload.name,
        engine=payload.engine,
        host=payload.host,
        port=payload.port,
        database_name=payload.database_name,
        username=payload.username,
        encrypted_password=encrypt_secret(payload.password),
        allowed_tables=payload.allowed_tables,
        tls_required=payload.tls_required,
    )
    session.add(source)
    await session.flush()
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "datasource.created",
        "data_source",
        source.id,
    )
    await session.commit()
    await session.refresh(source)
    return source


@router.post("/data-sources/{source_id}/test")
async def test_data_source(
    source_id: str,
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> dict:
    try:
        source = await get_tenant_source(session, source_id, principal.tenant_id)
        ensure_source_enabled(source)
    except DataSourceError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    try:
        result = await test_connection(source)
    except DataSourceError as exc:
        source.status = "failed"
        await audit(
            session,
            principal.tenant_id,
            principal.user_id,
            "datasource.test_failed",
            "data_source",
            source.id,
            {"reason": str(exc)[:200]},
        )
        await session.commit()
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)
        ) from exc
    except Exception as exc:
        source.status = "failed"
        await audit(
            session,
            principal.tenant_id,
            principal.user_id,
            "datasource.test_failed",
            "data_source",
            source.id,
            {"reason": str(exc)[:200]},
        )
        await session.commit()
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail={
                "code": "data_source_connection_failed",
                "message": "无法连接到数据源",
                "hint": "请检查主机、端口、只读账号密码和 TLS 配置后重试。",
            },
        ) from exc
    source.status = "active"
    source.last_tested_at = datetime.now(UTC)
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "datasource.tested",
        "data_source",
        source.id,
    )
    await session.commit()
    return result


@router.post("/data-sources/{source_id}/sync")
async def sync_data_source(
    source_id: str,
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> dict:
    try:
        source = await get_tenant_source(session, source_id, principal.tenant_id)
        ensure_source_enabled(source)
    except DataSourceError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    broker = get_settings().ingestion_mode == "broker"
    task = DataSourceSyncTask(
        tenant_id=principal.tenant_id,
        data_source_id=source.id,
        created_by=principal.user_id,
        status="queued" if broker else "running",
        attempts=0 if broker else 1,
        started_at=None if broker else datetime.now(UTC),
        celery_task_id=secrets.token_hex(16) if broker else None,
    )
    session.add(task)
    await session.flush()
    source.status = "syncing"
    await session.commit()
    if broker:
        from scripts.worker import celery_app

        try:
            await asyncio.to_thread(
                celery_app.send_task,
                "supplymind.datasource.sync_schema",
                args=[task.id, principal.tenant_id],
                task_id=task.celery_task_id,
            )
        except BrokerOperationalError as exc:
            await set_tenant_context(session, principal.tenant_id)
            await session.refresh(task, with_for_update=True)
            if task.status == "queued":
                task.status = "failed"
                task.error_message = "Schema synchronization queue is unavailable"
                task.finished_at = datetime.now(UTC)
                source.status = "active"
                await session.commit()
            raise HTTPException(503, "Schema 同步队列不可用，请稍后重试") from exc
        return {"task_id": task.id, "celery_task_id": task.celery_task_id, "status": task.status}
    try:
        schema = await synchronize_schema(source, discover=True)
    except DataSourceError as exc:
        task.status = "failed"
        task.error_message = str(exc)
        task.finished_at = datetime.now(UTC)
        source.status = "failed"
        await session.commit()
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)
        ) from exc
    except Exception as exc:
        task.status = "failed"
        task.error_message = "Schema synchronization failed"
        task.finished_at = datetime.now(UTC)
        source.status = "failed"
        await session.commit()
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY, detail="Schema synchronization failed"
        ) from exc
    source.last_synced_at = datetime.now(UTC)
    snapshot = SchemaSnapshot(
        tenant_id=principal.tenant_id,
        data_source_id=source.id,
        tables=schema.tables,
        table_count=len(schema.tables),
    )
    session.add(snapshot)
    await session.flush()
    task.status = "completed"
    task.finished_at = datetime.now(UTC)
    task.snapshot_id = snapshot.id
    source.status = "active"
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "datasource.schema_synced",
        "data_source",
        source.id,
        {"table_count": len(schema.tables), "snapshot_id": snapshot.id},
    )
    await session.commit()
    return {"tables": schema.tables, "snapshot_id": snapshot.id, "synced_at": source.last_synced_at}


@router.get("/data-sources/{source_id}/sync-tasks", response_model=list[DataSourceSyncTaskView])
async def list_data_source_sync_tasks(
    source_id: str,
    principal: Principal = Depends(get_principal),
    session: AsyncSession = Depends(get_session),
) -> list[DataSourceSyncTask]:
    try:
        source = await get_tenant_source(session, source_id, principal.tenant_id)
    except DataSourceError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    result = await session.scalars(
        select(DataSourceSyncTask)
        .where(
            DataSourceSyncTask.data_source_id == source.id,
            DataSourceSyncTask.tenant_id == principal.tenant_id,
        )
        .order_by(DataSourceSyncTask.created_at.desc())
        .limit(20)
    )
    return list(result)


@router.post(
    "/data-sources/{source_id}/sync-tasks/{task_id}/cancel",
    response_model=DataSourceSyncTaskView,
)
async def cancel_data_source_sync_task(
    source_id: str,
    task_id: str,
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> DataSourceSyncTask:
    """Cancel a queued schema scan without exposing another tenant's task."""
    try:
        source = await get_tenant_source(session, source_id, principal.tenant_id)
    except DataSourceError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    task = await session.scalar(
        select(DataSourceSyncTask).where(
            DataSourceSyncTask.id == task_id,
            DataSourceSyncTask.data_source_id == source.id,
            DataSourceSyncTask.tenant_id == principal.tenant_id,
        )
    )
    if not task:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Schema sync task not found"
        )
    if task.status not in {"queued", "running"}:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="当前同步任务不可取消")
    if task.celery_task_id:
        try:
            from scripts.worker import celery_app

            await asyncio.to_thread(celery_app.control.revoke, task.celery_task_id, terminate=False)
        except Exception:
            # The persisted cancellation remains authoritative if Redis is unavailable.
            pass
    task.status = "cancelled"
    task.error_message = "Schema 同步已由用户取消"
    task.finished_at = datetime.now(UTC)
    if source.status == "syncing":
        source.status = "active"
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "datasource.schema_sync_cancelled",
        "data_source_sync_task",
        task.id,
        {"data_source_id": source.id},
    )
    await session.commit()
    return task


@router.get("/data-sources/{source_id}/schema/tables/{table_name}")
async def get_schema_table(
    source_id: str,
    table_name: str,
    principal: Principal = Depends(get_principal),
    session: AsyncSession = Depends(get_session),
) -> dict:
    try:
        source = await get_tenant_source(session, source_id, principal.tenant_id)
    except DataSourceError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    snapshot = await session.scalar(
        select(SchemaSnapshot)
        .where(
            SchemaSnapshot.data_source_id == source.id,
            SchemaSnapshot.tenant_id == principal.tenant_id,
        )
        .order_by(SchemaSnapshot.created_at.desc())
    )
    if not snapshot:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Schema snapshot not found"
        )
    tables = snapshot.tables
    if principal.role not in {"org_admin", "platform_admin"}:
        tables = visible_schema_tables(tables, source.allowed_tables)
    table = next(
        (
            item
            for item in tables
            if str(item.get("name", item.get("table_name", ""))) == table_name
        ),
        None,
    )
    if table is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Table not found")
    return table


@router.get("/data-sources/{source_id}", response_model=DataSourceView)
async def get_data_source(
    source_id: str,
    principal: Principal = Depends(get_principal),
    session: AsyncSession = Depends(get_session),
) -> DataSource:
    try:
        return await get_tenant_source(session, source_id, principal.tenant_id)
    except DataSourceError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc


@router.patch("/data-sources/{source_id}/tls", response_model=DataSourceView)
async def update_data_source_tls(
    source_id: str,
    payload: DataSourceTlsUpdate,
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> DataSource:
    try:
        source = await get_tenant_source(session, source_id, principal.tenant_id)
    except DataSourceError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    source.tls_required = payload.tls_required
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "datasource.tls_updated",
        "data_source",
        source.id,
        {"tls_required": payload.tls_required},
    )
    await session.commit()
    await evict_source_engines(source.id)
    return source


@router.get("/data-sources/{source_id}/schema", response_model=SchemaSnapshotView | None)
async def get_data_source_schema(
    source_id: str,
    principal: Principal = Depends(get_principal),
    session: AsyncSession = Depends(get_session),
) -> SchemaSnapshotView | None:
    try:
        source = await get_tenant_source(session, source_id, principal.tenant_id)
    except DataSourceError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    snapshot = await session.scalar(
        select(SchemaSnapshot)
        .where(
            SchemaSnapshot.data_source_id == source.id,
            SchemaSnapshot.tenant_id == principal.tenant_id,
        )
        .order_by(SchemaSnapshot.created_at.desc())
    )
    if snapshot is None:
        if source.status != "active" or not source.allowed_tables:
            return None
        # Older demo sources may already have an allowlist but no schema snapshot.
        try:
            schema = await synchronize_schema(source)
        except Exception as exc:
            raise HTTPException(status_code=502, detail="无法读取数据源字段") from exc
        snapshot = SchemaSnapshot(
            tenant_id=principal.tenant_id,
            data_source_id=source.id,
            tables=schema.tables,
            table_count=len(schema.tables),
        )
        source.last_synced_at = datetime.now(UTC)
        session.add(snapshot)
        await session.commit()
        await set_tenant_context(session, principal.tenant_id)
        await session.refresh(snapshot)
    view = SchemaSnapshotView.model_validate(snapshot, from_attributes=True)
    if principal.role in {"org_admin", "platform_admin"}:
        return view
    tables = visible_schema_tables(view.tables, source.allowed_tables)
    return view.model_copy(update={"tables": tables, "table_count": len(tables)})


@router.patch("/data-sources/{source_id}/allowlist", response_model=DataSourceView)
async def update_data_source_allowlist(
    source_id: str,
    payload: DataSourceAllowlistUpdate,
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> DataSource:
    try:
        source = await get_tenant_source(session, source_id, principal.tenant_id)
    except DataSourceError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    snapshot = await session.scalar(
        select(SchemaSnapshot)
        .where(
            SchemaSnapshot.data_source_id == source.id,
            SchemaSnapshot.tenant_id == principal.tenant_id,
        )
        .order_by(SchemaSnapshot.created_at.desc())
    )
    known_tables = {
        str(item.get("name", item.get("table_name", "")))
        for item in (snapshot.tables if snapshot else [])
    }
    if not known_tables or not set(payload.allowed_tables).issubset(known_tables):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="允许表必须来自最近一次 Schema 快照",
        )
    source.allowed_tables = sorted(set(payload.allowed_tables))
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "datasource.allowlist_updated",
        "data_source",
        source.id,
        {"allowed_tables": source.allowed_tables},
    )
    await session.commit()
    await evict_source_engines(source.id)
    return source


@router.put("/data-sources/{source_id}/column-classifications", response_model=DataSourceView)
async def update_data_source_column_classifications(
    source_id: str,
    payload: DataSourceColumnClassificationsUpdate,
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> DataSource:
    try:
        source = await get_tenant_source(session, source_id, principal.tenant_id)
    except DataSourceError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    cleaned = {
        key.strip(): level
        for key, level in payload.column_classifications.items()
        if key.strip() and level != "internal"
    }
    source.column_classifications = cleaned
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "datasource.column_classifications_updated",
        "data_source",
        source.id,
        {"classified_columns": len(cleaned), "classifications": cleaned},
    )
    await session.commit()
    return source


@router.post("/data-sources/{source_id}/disable", response_model=DataSourceView)
async def disable_data_source(
    source_id: str,
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> DataSource:
    try:
        source = await get_tenant_source(session, source_id, principal.tenant_id)
    except DataSourceError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    source.status = "disabled" if source.status == "active" else "active"
    source.disabled_at = datetime.now(UTC) if source.status == "disabled" else None
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "datasource.disabled" if source.status == "disabled" else "datasource.enabled",
        "data_source",
        source.id,
    )
    await session.commit()
    await evict_source_engines(source.id)
    return source


@router.delete("/data-sources/{source_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_data_source(
    source_id: str,
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> Response:
    try:
        source = await get_tenant_source(session, source_id, principal.tenant_id)
    except DataSourceError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    referenced = (
        await session.scalar(
            select(func.count(AnalysisRun.id)).where(
                AnalysisRun.data_source_id == source.id,
                AnalysisRun.tenant_id == principal.tenant_id,
            )
        )
        or 0
    )
    if referenced:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Data source is referenced by analysis runs; disable it instead",
        )
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "datasource.deleted",
        "data_source",
        source.id,
    )
    deleted_id = source.id
    await session.delete(source)
    await session.commit()
    await evict_source_engines(deleted_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/data-sources/{source_id}/query")
async def query_data_source(
    source_id: str,
    payload: QueryRequest,
    principal: Principal = Depends(require_role("analyst", "org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> dict:
    try:
        source = await get_tenant_source(session, source_id, principal.tenant_id)
        ensure_source_enabled(source)
    except DataSourceError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    started = perf_counter()
    try:
        guarded, rows, redaction_summary, redacted = await execute_redacted_query(
            source, payload.sql
        )
    except (DataSourceError, SQLGuardError) as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)
        ) from exc
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="Query execution failed"
        ) from exc
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "datasource.query_executed",
        "data_source",
        source.id,
        {
            "tables": guarded.tables,
            "row_count": len(rows),
            "redacted": redacted,
            "redaction_hits": sum(redaction_summary.values()),
            "redaction_rules": redaction_summary,
        },
    )
    await session.commit()
    elapsed_ms = int((perf_counter() - started) * 1000)
    return {
        "sql": guarded.sql,
        "tables": guarded.tables,
        "rows": rows,
        "row_count": len(rows),
        "max_rows": get_settings().sql_max_rows,
        "elapsed_ms": elapsed_ms,
        "timed_out": False,
        "redacted": redacted,
        "redaction_summary": redaction_summary,
    }
