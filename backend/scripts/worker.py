"""Celery entry point. Long-running parsing, embedding and report tasks belong here."""

import asyncio
from datetime import UTC, datetime, timedelta

from celery import Celery
from celery.signals import worker_process_shutdown
from sqlalchemy import literal_column, select, text, update

from app.core.config import get_settings
from app.db import SessionLocal, set_task_context, set_tenant_context
from app.models import (
    AnalysisAttachment,
    DashboardRefreshTask,
    DataSource,
    DataSourceSyncTask,
    Document,
    EvaluationRun,
    IngestionTask,
    Organization,
    OutboxEvent,
    Report,
    ReportExport,
    SchemaSnapshot,
)
from app.modules.dashboards.service import refresh_supply_chain_dashboard
from app.modules.media.assets import (
    ATTACHMENT_AGGREGATE,
    ATTACHMENT_REQUESTED,
    ATTACHMENT_TASK,
    describe_attachment,
)
from app.modules.reports.export import render_export
from app.services.datasource import synchronize_schema
from app.services.ingestion import (
    MEDIA_INGESTION_REQUESTED,
    MEDIA_INGESTION_TASK,
    TEXT_INGESTION_REQUESTED,
    TEXT_INGESTION_TASK,
    process_ingestion,
)
from app.services.task_watchdog import RetryRequest, reconcile_stalled_tasks

celery_app = Celery("supplymind", broker=get_settings().redis_url, backend=get_settings().redis_url)
celery_app.conf.task_routes = {
    "supplymind.media.*": {"queue": "media"},
    "supplymind.*": {"queue": "analysis"},
}
celery_app.conf.beat_schedule = {
    "reconcile-stalled-tasks": {
        "task": "supplymind.tasks.reconcile_stalled",
        "schedule": 60.0,
    },
    "dispatch-analysis-outbox": {
        "task": "supplymind.outbox.dispatch",
        "schedule": 2.0,
    },
}


@worker_process_shutdown.connect
def flush_worker_traces(**kwargs):
    from app.observability import flush_langfuse

    flush_langfuse()


@celery_app.task(
    bind=True,
    name="supplymind.analysis.execute",
    autoretry_for=(Exception,),
    retry_backoff=True,
    max_retries=2,
)
def execute_analysis(self, run_id: str, tenant_id: str | None = None) -> str:
    from app.agents.executor import EnterpriseAnalysisExecutor

    asyncio.run(EnterpriseAnalysisExecutor().execute(run_id, tenant_id=tenant_id))
    return run_id


@celery_app.task(
    bind=True,
    name="supplymind.evaluations.run",
    autoretry_for=(Exception,),
    retry_backoff=True,
    max_retries=2,
)
def execute_evaluation(self, evaluation_id: str, tenant_id: str | None = None) -> str:
    async def run() -> None:
        from app.evals.service import run_evaluation

        async with SessionLocal() as session:
            scope = await set_task_context(session, tenant_id, EvaluationRun, evaluation_id)
            query = select(EvaluationRun).where(EvaluationRun.id == evaluation_id)
            if scope:
                query = query.where(EvaluationRun.tenant_id == scope)
            evaluation = await session.scalar(query)
            if not evaluation:
                return
            try:
                await run_evaluation(session, evaluation)
            except Exception as exc:
                await session.rollback()
                evaluation = await session.scalar(query)
                if evaluation:
                    evaluation.status = "failed"
                    evaluation.failure_reason = str(exc)[:1000]
                    await session.commit()
                raise

    asyncio.run(run())
    return evaluation_id


@celery_app.task(name="supplymind.evolution.evaluate", acks_late=True, reject_on_worker_lost=True)
def execute_evolution_evaluation(evaluation_id: str, tenant_id: str) -> str:
    from app.modules.evolution.runner import evaluate_candidate

    asyncio.run(evaluate_candidate(evaluation_id, tenant_id))
    return evaluation_id


@celery_app.task(name="supplymind.knowledge_graph.rebuild", acks_late=True, reject_on_worker_lost=True)
def execute_graph_build(build_id: str, tenant_id: str) -> str:
    from app.modules.knowledge_graph.service import rebuild_graph

    asyncio.run(rebuild_graph(build_id, tenant_id))
    return build_id


@celery_app.task(name="supplymind.evolution.generate", acks_late=True, reject_on_worker_lost=True)
def execute_evolution_generation(generation_id: str, tenant_id: str) -> str:
    from app.modules.evolution.runner import generate_candidate

    asyncio.run(generate_candidate(generation_id, tenant_id))
    return generation_id


@celery_app.task(name="supplymind.outbox.dispatch")
def dispatch_outbox() -> int:
    lease_seconds = 30
    dispatches = {
        "evaluation.requested": ("supplymind.evaluations.run", "evaluation_run"),
        "analysis.requested": ("supplymind.analysis.execute", "analysis_run"),
        TEXT_INGESTION_REQUESTED: (TEXT_INGESTION_TASK, "ingestion_task"),
        MEDIA_INGESTION_REQUESTED: (MEDIA_INGESTION_TASK, "ingestion_task"),
        ATTACHMENT_REQUESTED: (ATTACHMENT_TASK, ATTACHMENT_AGGREGATE),
        "report.pdf_export_requested": ("supplymind.reports.export_pdf", "report_export"),
        "dashboard.refresh_requested": ("supplymind.dashboards.refresh", "dashboard_refresh_task"),
        "evolution.evaluation_requested": ("supplymind.evolution.evaluate", "evolution_evaluation"),
        "evolution.generation_requested": ("supplymind.evolution.generate", "evolution_generation"),
        "knowledge_graph.rebuild_requested": ("supplymind.knowledge_graph.rebuild", "knowledge_graph_build"),
    }

    async def claim() -> list[tuple[str, str, str, str, str]]:
        async with SessionLocal() as session:
            dialect = session.get_bind().dialect.name
            # SQLite's server timestamp resolves to seconds. Preserve enqueue order within a second.
            tie_breaker = literal_column("rowid") if dialect == "sqlite" else OutboxEvent.id
            query = (
                select(OutboxEvent)
                .where(
                    OutboxEvent.status.in_(["pending", "processing"]),
                    OutboxEvent.available_at <= datetime.now(UTC),
                )
                .order_by(OutboxEvent.created_at, tie_breaker)
                .limit(50)
            )
            tenant_ids = [None]
            if dialect == "postgresql":
                query = query.with_for_update(skip_locked=True)
                tenant_ids = await session.scalars(text("SELECT * FROM public.ready_outbox_tenants()"))
            claimed = []
            for tenant_id in tenant_ids:
                if len(claimed) >= 50:
                    break
                tenant_query = query.limit(50 - len(claimed))
                if tenant_id:
                    await set_tenant_context(session, tenant_id)
                    tenant_query = tenant_query.where(OutboxEvent.tenant_id == tenant_id)
                for event in await session.scalars(tenant_query):
                    event.status = "processing"
                    event.attempts += 1
                    event.available_at = datetime.now(UTC) + timedelta(seconds=lease_seconds)
                    claimed.append((event.id, event.event_type, event.aggregate_type, event.aggregate_id, event.tenant_id))
                await session.flush()
            await session.commit()
            return claimed

    async def finish(
        event_id: str, tenant_id: str, error: str | None = None, celery_task_id: str | None = None
    ) -> None:
        async with SessionLocal() as session:
            await set_tenant_context(session, tenant_id)
            event = await session.scalar(select(OutboxEvent).where(OutboxEvent.id == event_id))
            if not event:
                return
            event.status = "pending" if error else "completed"
            event.error_message = error
            event.processed_at = datetime.now(UTC) if not error else None
            if error:
                event.available_at = datetime.now(UTC) + timedelta(
                    seconds=min(5 * max(event.attempts, 1), 60)
                )
            if celery_task_id and event.aggregate_type == "ingestion_task":
                task = await session.scalar(
                    select(IngestionTask).where(IngestionTask.id == event.aggregate_id)
                )
                if task:
                    task.celery_task_id = celery_task_id
            if celery_task_id and event.aggregate_type == "report_export":
                export = await session.scalar(
                    select(ReportExport).where(ReportExport.id == event.aggregate_id)
                )
                if export and export.status == "queued" and export.celery_task_id is None:
                    await session.execute(update(ReportExport).where(
                        ReportExport.id == export.id, ReportExport.status == "queued",
                        ReportExport.celery_task_id.is_(None),
                    ).values(celery_task_id=celery_task_id))
            await session.commit()

    claimed = asyncio.run(claim())
    for event_id, event_type, aggregate_type, aggregate_id, tenant_id in claimed:
        try:
            task_name, expected_aggregate_type = dispatches[event_type]
            if aggregate_type != expected_aggregate_type:
                raise ValueError(f"Outbox aggregate type does not match {event_type}")
            media_queue = task_name.startswith("supplymind.media.")
            task_args = [aggregate_id, tenant_id]
            delivery = {}
            if aggregate_type == "dashboard_refresh_task":
                task_args = [tenant_id, None, aggregate_id]
                delivery["task_id"] = aggregate_id
            dispatched = celery_app.send_task(
                task_name, args=task_args, queue="media" if media_queue else "analysis", **delivery
            )
            asyncio.run(finish(event_id, tenant_id, celery_task_id=dispatched.id))
        except Exception as exc:
            asyncio.run(finish(event_id, tenant_id, str(exc)[:500]))
    return len(claimed)


@celery_app.task(
    bind=True,
    name="supplymind.datasource.sync_schema",
    autoretry_for=(Exception,),
    retry_backoff=True,
    max_retries=3,
)
def sync_datasource_schema(self, task_id: str, tenant_id: str | None = None) -> str:
    async def run() -> None:
        async with SessionLocal() as session:
            scope = await set_task_context(session, tenant_id, DataSourceSyncTask, task_id)
            query = select(DataSourceSyncTask).where(DataSourceSyncTask.id == task_id)
            if scope:
                query = query.where(DataSourceSyncTask.tenant_id == scope)
            task = await session.scalar(query.with_for_update())
            if not task or task.status not in {"queued", "running"}:
                return
            scope_id = task.tenant_id
            source_query = select(DataSource).where(
                    DataSource.id == task.data_source_id, DataSource.tenant_id == task.tenant_id
            )
            source = await session.scalar(source_query)
            if not source:
                task.status = "failed"
                task.error_message = "Data source not found"
                task.finished_at = datetime.now(UTC)
                await session.commit()
                return
            task.status = "running"
            task.attempts += 1
            task.started_at = datetime.now(UTC)
            task.finished_at = None
            source.status = "syncing"
            await session.commit()
            try:
                schema = await synchronize_schema(source, discover=True)
                await set_tenant_context(session, scope_id)
                await session.refresh(task, with_for_update=True)
                if task.status != "running":
                    return
                snapshot = SchemaSnapshot(
                    tenant_id=task.tenant_id,
                    data_source_id=source.id,
                    tables=schema.tables,
                    table_count=len(schema.tables),
                )
                session.add(snapshot)
                await session.flush()
                task.status = "completed"
                task.snapshot_id = snapshot.id
                task.finished_at = datetime.now(UTC)
                source.status = "active"
                source.last_synced_at = task.finished_at
            except Exception:
                await session.rollback()
                await set_tenant_context(session, scope_id)
                task = await session.scalar(query.with_for_update())
                if not task or task.status != "running":
                    return
                task.status = "failed"
                task.error_message = "Schema synchronization failed"
                task.finished_at = datetime.now(UTC)
                if source := await session.scalar(source_query):
                    source.status = "failed"
            await session.commit()

    asyncio.run(run())
    return task_id


@celery_app.task(
    bind=True,
    name="supplymind.dashboards.refresh",
    autoretry_for=(Exception,),
    retry_backoff=True,
    max_retries=3,
)
def refresh_dashboard(
    self, tenant_id: str, filters: dict[str, str | None] | None = None, task_id: str | None = None
) -> str:
    async def run() -> None:
        async with SessionLocal() as session:
            await set_tenant_context(session, tenant_id)
            task = (
                await session.scalar(
                    select(DashboardRefreshTask).where(
                        DashboardRefreshTask.id == task_id,
                        DashboardRefreshTask.tenant_id == tenant_id,
                    ).with_for_update()
                )
                if task_id
                else None
            )
            if task_id and (not task or task.status != "queued"):
                return
            if task:
                task.status = "running"
                task.attempts += 1
                attempt = task.attempts
                max_attempts = task.max_attempts
                finish_task = update(DashboardRefreshTask).where(
                    DashboardRefreshTask.id == task_id, DashboardRefreshTask.tenant_id == tenant_id,
                    DashboardRefreshTask.status == "running", DashboardRefreshTask.attempts == attempt,
                )
                task.started_at = datetime.now(UTC)
                task.finished_at = None
                task.error_message = None
                task.celery_task_id = self.request.id
                await session.commit()
            try:
                await refresh_supply_chain_dashboard(session, tenant_id, task.filters if task else filters)
                if task:
                    await session.execute(finish_task.values(status="completed", finished_at=datetime.now(UTC)))
            except Exception as exc:
                if task:
                    await session.rollback()
                    retry = attempt < max_attempts and self.request.retries < self.max_retries
                    transition = await session.execute(finish_task.values(
                        status="queued" if retry else "failed", error_message=str(exc)[:500],
                        finished_at=None if retry else datetime.now(UTC),
                    ))
                    await session.commit()
                    if not retry or not transition.rowcount:
                        return
                raise
            await session.commit()

    asyncio.run(run())
    return tenant_id


async def _ingest_document(
    task_id: str, tenant_id: str | None, celery_task_id: str | None,
) -> None:
    async with SessionLocal() as session:
        tenant_id = await set_task_context(session, tenant_id, IngestionTask, task_id)
        query = select(IngestionTask).where(
            IngestionTask.id == task_id, IngestionTask.status == "queued"
        )
        if tenant_id:
            query = query.where(IngestionTask.tenant_id == tenant_id)
        task = await session.scalar(query.with_for_update())
        if not task:
            return
        await set_tenant_context(session, task.tenant_id)
        document = await session.scalar(
            select(Document)
            .where(Document.id == task.document_id, Document.tenant_id == task.tenant_id)
            .with_for_update()
        )
        task.celery_task_id = celery_task_id
        if not document or document.is_archived:
            task.status = "failed"
            task.error_message = "Document not found or archived"
            task.finished_at = datetime.now(UTC)
            if document and (task.document_version is None or task.document_version == document.version):
                document.status = "failed"
                document.error_message = task.error_message
        else:
            try:
                await process_ingestion(session, task, document, durable_claim=True)
            except Exception:
                # The failed state and the previous published index remain available.
                await session.commit()
                return
        await session.commit()


@celery_app.task(bind=True, name=TEXT_INGESTION_TASK, acks_late=True, reject_on_worker_lost=True)
def ingest_document(self, task_id: str, tenant_id: str | None = None) -> str:
    asyncio.run(_ingest_document(task_id, tenant_id, self.request.id))
    return task_id


@celery_app.task(
    bind=True,
    name=MEDIA_INGESTION_TASK,
    acks_late=True,
    reject_on_worker_lost=True,
    soft_time_limit=4600,
    time_limit=4700,
)
def ingest_media(self, task_id: str, tenant_id: str) -> str:
    asyncio.run(_ingest_document(task_id, tenant_id, self.request.id))
    return task_id


@celery_app.task(
    name=ATTACHMENT_TASK,
    acks_late=True,
    reject_on_worker_lost=True,
    soft_time_limit=290,
    time_limit=300,
)
def process_analysis_attachment(attachment_id: str, tenant_id: str) -> str:
    async def run() -> None:
        async with SessionLocal() as session:
            await set_tenant_context(session, tenant_id)
            attachment = await session.scalar(
                select(AnalysisAttachment)
                .where(
                    AnalysisAttachment.id == attachment_id,
                    AnalysisAttachment.tenant_id == tenant_id,
                    AnalysisAttachment.status == "queued",
                )
                .with_for_update()
            )
            if attachment:
                await describe_attachment(attachment, worker_session=session)
                await session.commit()

    asyncio.run(run())
    return attachment_id


@celery_app.task(
    bind=True,
    name="supplymind.reports.export_pdf",
    autoretry_for=(Exception,),
    retry_backoff=True,
    max_retries=3,
)
def export_report_pdf(self, export_id: str, tenant_id: str | None = None) -> str:
    async def run() -> None:
        async with SessionLocal() as session:
            scope = await set_task_context(session, tenant_id, ReportExport, export_id)
            export = await session.scalar(
                update(ReportExport)
                .where(
                    ReportExport.id == export_id,
                    ReportExport.status == "queued",
                    *([ReportExport.tenant_id == scope] if scope else []),
                )
                .values(
                    status="running",
                    attempts=ReportExport.attempts + 1,
                    started_at=datetime.now(UTC),
                    finished_at=None,
                    celery_task_id=self.request.id,
                )
                .returning(ReportExport)
            )
            if not export:
                return
            attempt = export.attempts
            report = await session.scalar(
                select(Report).where(
                    Report.id == export.report_id,
                    Report.tenant_id == export.tenant_id,
                )
            )
            await session.commit()
            result = await render_export(report, export)
            await session.execute(
                update(ReportExport)
                .where(
                    ReportExport.id == export_id,
                    ReportExport.tenant_id == export.tenant_id,
                    ReportExport.status == "running",
                    ReportExport.attempts == attempt,
                )
                .values(**result)
            )
            await session.commit()

    asyncio.run(run())
    return export_id


@celery_app.task(name="supplymind.tasks.reconcile_stalled")
def reconcile_stalled() -> int:
    async def run() -> list[RetryRequest]:
        async with SessionLocal() as session:
            if session.get_bind().dialect.name != "postgresql":
                return await reconcile_stalled_tasks(session)
            retries = []
            for org_id in await session.scalars(select(Organization.id)):
                await set_tenant_context(session, org_id)
                retries.extend(await reconcile_stalled_tasks(session))
            return retries

    retries = asyncio.run(run())
    for retry in retries:
        celery_app.send_task(retry.task_name, args=retry.args)
    return len(retries)
