import asyncio
from collections import defaultdict
from datetime import UTC, datetime

from botocore.exceptions import BotoCoreError, ClientError
from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from fastapi.responses import FileResponse
from sqlalchemy import func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.api_routes.analyses import _delete_report_exports, _visible_analysis_for_user
from app.core.config import get_settings
from app.db import get_session
from app.dependencies import get_principal, require_role
from app.models import AnalysisRun, Report, ReportExport, User
from app.modules.knowledge_graph.access import (
    filter_graph_citation_groups,
    filter_graph_citations,
    visible_analysis_result,
)
from app.modules.media.access import visible_attachment_run
from app.modules.reports.export import render_eager_export
from app.modules.reports.service import get_tenant_report, render_markdown
from app.modules.simulations.access import visible_simulation_explanation
from app.schemas import Principal, ReportCreate, ReportExportView, ReportView
from app.services.audit import audit
from app.services.events import create_background_task_event
from app.services.storage import delete_report_export_assets, export_asset_available, get_file

router = APIRouter()


async def _export_available(export: ReportExport) -> bool:
    try:
        return await asyncio.to_thread(
            export_asset_available, export.storage_backend, export.file_path, export.object_key,
        )
    except (BotoCoreError, ClientError, OSError, RuntimeError) as exc:
        raise HTTPException(503, "PDF object storage unavailable") from exc


@router.post("/reports", response_model=ReportView, status_code=status.HTTP_201_CREATED)
async def create_report(
    payload: ReportCreate,
    principal: Principal = Depends(require_role("analyst", "org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> ReportView:
    run = await _visible_analysis_for_user(session, payload.analysis_run_id, principal, lock=True)
    if not run:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Analysis run not found")
    markdown, citations = render_markdown(run, payload.title)
    report = Report(
        tenant_id=principal.tenant_id,
        analysis_run_id=run.id,
        title=payload.title or f"供应链分析报告 · {run.question[:80]}",
        markdown=markdown,
        citations=citations,
        created_by=principal.user_id,
    )
    session.add(report)
    await session.flush()
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "report.created",
        "report",
        report.id,
        {"analysis_run_id": run.id},
    )
    await session.commit()
    await session.refresh(report)
    return report


async def _visible_report_citations(
    session: AsyncSession,
    principal: Principal,
    run: AnalysisRun | None,
    citations: list,
) -> list:
    return await filter_graph_citations(
        session,
        principal.tenant_id,
        run.knowledge_base_id if run else None,
        run.data_source_id if run else None,
        principal.role,
        citations,
    )


@router.get("/reports", response_model=list[ReportView])
async def list_reports(
    title: str | None = Query(default=None, min_length=1, max_length=240),
    status_filter: str | None = Query(default=None, alias="status"),
    created_by: str | None = Query(default=None),
    run_id: str | None = Query(default=None),
    created_from: datetime | None = Query(default=None),
    created_to: datetime | None = Query(default=None),
    principal: Principal = Depends(get_principal),
    session: AsyncSession = Depends(get_session),
) -> list[ReportView]:
    query = (
        select(Report, AnalysisRun.knowledge_base_id, AnalysisRun.data_source_id)
        .join(AnalysisRun, Report.analysis_run_id == AnalysisRun.id)
        .outerjoin(User, Report.created_by == User.id)
        .where(
            Report.tenant_id == principal.tenant_id,
            AnalysisRun.tenant_id == principal.tenant_id,
            visible_attachment_run(principal.user_id),
            visible_simulation_explanation(session),
        )
    )
    if title:
        query = query.where(Report.title.ilike(f"%{title}%"))
    if status_filter:
        query = query.where(Report.status == status_filter)
    if created_by:
        pattern = f"%{created_by.strip()}%"
        query = query.where(
            or_(
                Report.created_by == created_by.strip(),
                User.display_name.ilike(pattern),
                User.email.ilike(pattern),
            )
        )
    if run_id:
        query = query.where(Report.analysis_run_id == run_id)
    if created_from:
        query = query.where(Report.created_at >= created_from)
    if created_to:
        query = query.where(Report.created_at <= created_to)
    rows = (await session.execute(query.order_by(Report.created_at.desc(), Report.id))).all()
    by_scope = defaultdict(list)
    for report, kb_id, source_id in rows:
        by_scope[(kb_id, source_id)].append(report)
    visible_by_id = {}
    for (kb_id, source_id), reports in by_scope.items():
        groups = await filter_graph_citation_groups(
            session, principal.tenant_id, kb_id, source_id, principal.role,
            [report.citations for report in reports],
        )
        visible_by_id.update((report.id, group) for report, group in zip(reports, groups, strict=True))
    return [
        ReportView.model_validate(report, from_attributes=True).model_copy(
            update={"citations": visible_by_id[report.id]},
        )
        for report, _, _ in rows
    ]


@router.get("/reports/{report_id}", response_model=ReportView)
async def get_report(
    report_id: str,
    principal: Principal = Depends(get_principal),
    session: AsyncSession = Depends(get_session),
) -> ReportView:
    report = await get_tenant_report(session, report_id, principal.tenant_id, principal.user_id)
    run = await session.scalar(
        select(AnalysisRun).where(
            AnalysisRun.id == report.analysis_run_id,
            AnalysisRun.tenant_id == principal.tenant_id,
        )
    )
    return ReportView.model_validate(
        {
            **report.__dict__,
            "analysis_status": run.status if run else None,
            "analysis_sql": run.sql if run else None,
            "analysis_sql_draft": run.sql_draft if run else None,
            "analysis_result": await visible_analysis_result(session, run, principal.role)
            if run
            else None,
            "citations": await _visible_report_citations(session, principal, run, report.citations),
            "data_source_id": run.data_source_id if run else None,
            "knowledge_base_id": run.knowledge_base_id if run else None,
        }
    )


@router.delete("/reports/{report_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_report(
    report_id: str,
    principal: Principal = Depends(require_role("analyst", "org_admin", "platform_admin")),
    session: AsyncSession = Depends(get_session),
) -> None:
    tenant_id = principal.tenant_id
    report = await get_tenant_report(session, report_id, tenant_id, principal.user_id)
    # Analysis deletion locks the run before the reports and their exports.
    run = await _visible_analysis_for_user(session, report.analysis_run_id, principal, lock=True)
    if run is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Report not found")
    report = await session.scalar(
        select(Report)
        .where(Report.id == report_id, Report.tenant_id == tenant_id)
        .with_for_update()
    )
    if report is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Report not found")
    if principal.role == "analyst" and report.created_by not in (None, principal.user_id):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "仅报告创建人或组织管理员可删除该报告")

    export_assets = await _delete_report_exports(
        session, tenant_id, [report.id], "该报告正在导出 PDF，请稍候再删除"
    )
    if isinstance(run.result, dict) and run.result.get("report_id") == report.id:
        run.result = {key: value for key, value in run.result.items() if key != "report_id"}
    await session.delete(report)
    await audit(
        session, tenant_id, principal.user_id, "report.deleted", "report", report.id,
        {"title": report.title, "analysis_run_id": report.analysis_run_id},
    )
    await session.commit()
    if export_assets:
        await asyncio.to_thread(delete_report_export_assets, export_assets)


async def _mark_artifact_missing(session: AsyncSession, export: ReportExport) -> bool:
    return bool(
        await session.scalar(
            update(ReportExport)
            .where(
                ReportExport.id == export.id,
                ReportExport.tenant_id == export.tenant_id,
                ReportExport.status == "completed",
                ReportExport.attempts == export.attempts,
            )
            .values(
                status="failed",
                error_message="Export artifact is no longer available",
                finished_at=datetime.now(UTC),
            )
            .returning(ReportExport.id)
        )
    )


@router.post(
    "/reports/{report_id}/exports/pdf",
    response_model=ReportExportView,
    status_code=status.HTTP_202_ACCEPTED,
)
async def export_report_pdf(
    report_id: str,
    force: bool = Query(default=False),
    principal: Principal = Depends(
        require_role("viewer", "analyst", "org_admin", "platform_admin")
    ),
    session: AsyncSession = Depends(get_session),
) -> ReportExport:
    report = await get_tenant_report(session, report_id, principal.tenant_id, principal.user_id)
    # Serialize requests for this report, including its first export.
    locked_report_id = await session.scalar(
        update(Report)
        .where(Report.id == report.id, Report.tenant_id == principal.tenant_id)
        .values(id=Report.id)
        .returning(Report.id)
    )
    if locked_report_id is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Report not found")
    existing = await session.scalar(
        select(ReportExport)
        .where(
            ReportExport.report_id == report.id,
            ReportExport.tenant_id == principal.tenant_id,
            ReportExport.format == "pdf",
            ReportExport.status.in_(["queued", "running", "completed"]),
        )
        .order_by(ReportExport.created_at.desc())
    )
    if existing and not force:
        if existing.status != "completed" or await _export_available(existing):
            return existing
        # A completed database row must not strand a report when its artifact
        # was removed by local cleanup or object-storage retention.
        if not await _mark_artifact_missing(session, existing):
            await session.refresh(existing)
            return existing
    export = ReportExport(
        tenant_id=principal.tenant_id, report_id=report.id, created_by=principal.user_id
    )
    session.add(export)
    await session.flush()
    if get_settings().ingestion_mode == "broker":
        session.add(
            create_background_task_event(
                tenant_id=principal.tenant_id,
                aggregate_type="report_export",
                aggregate_id=export.id,
                event_type="report.pdf_export_requested",
                payload={"export_id": export.id},
            )
        )
    else:
        await render_eager_export(report, export)
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "report.export_queued",
        "report",
        report.id,
        {"export_id": export.id, "format": "pdf"},
    )
    await session.commit()
    await session.refresh(export)
    return export


@router.get("/reports/{report_id}/exports/pdf", response_model=ReportExportView)
async def report_pdf_status(
    report_id: str,
    principal: Principal = Depends(get_principal),
    session: AsyncSession = Depends(get_session),
) -> ReportExport:
    await get_tenant_report(session, report_id, principal.tenant_id, principal.user_id)
    export = await session.scalar(
        select(ReportExport)
        .where(
            ReportExport.report_id == report_id,
            ReportExport.tenant_id == principal.tenant_id,
            ReportExport.format == "pdf",
        )
        .order_by(ReportExport.created_at.desc())
    )
    if not export:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="PDF export not found")
    if export.status in {"queued", "running"} and export.celery_task_id:
        try:
            from scripts.worker import celery_app

            state = await asyncio.to_thread(
                lambda: celery_app.AsyncResult(export.celery_task_id).state
            )
            if state in {"SUCCESS", "FAILURE", "REVOKED"}:
                message = (
                    "PDF export task finished without a verified artifact"
                    if state == "SUCCESS"
                    else "PDF export task failed"
                )
                await session.execute(
                    update(ReportExport)
                    .where(
                        ReportExport.id == export.id,
                        ReportExport.status.in_(["queued", "running"]),
                        ReportExport.celery_task_id == export.celery_task_id,
                    )
                    .values(status="failed", error_message=message, finished_at=datetime.now(UTC))
                )
                await session.commit()
                await session.refresh(export)
        except Exception:
            pass
    return export


@router.post(
    "/reports/{report_id}/exports/{export_id}/retry",
    response_model=ReportExportView,
    status_code=status.HTTP_202_ACCEPTED,
)
async def retry_report_export(
    report_id: str,
    export_id: str,
    principal: Principal = Depends(
        require_role("viewer", "analyst", "org_admin", "platform_admin")
    ),
    session: AsyncSession = Depends(get_session),
) -> ReportExport:
    report = await get_tenant_report(session, report_id, principal.tenant_id, principal.user_id)
    export = await session.scalar(
        select(ReportExport).where(
            ReportExport.id == export_id,
            ReportExport.report_id == report_id,
            ReportExport.tenant_id == principal.tenant_id,
        )
    )
    if not export:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="PDF export not found")
    claimed = await session.scalar(
        update(ReportExport)
        .where(
            ReportExport.id == export.id,
            ReportExport.tenant_id == principal.tenant_id,
            ReportExport.status == "failed",
        )
        .values(status="queued", celery_task_id=None)
        .returning(ReportExport.id)
    )
    if not claimed:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="当前导出任务不可重试")
    export.status = "queued"
    export.finished_at = None
    export.error_message = None
    export.file_path = None
    export.object_key = None
    if get_settings().ingestion_mode == "broker":
        session.add(
            create_background_task_event(
                tenant_id=principal.tenant_id,
                aggregate_type="report_export",
                aggregate_id=export.id,
                event_type="report.pdf_export_requested",
                payload={"export_id": export.id, "reason": "manual_retry"},
            )
        )
    else:
        await render_eager_export(report, export)
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "report.export_retried",
        "report",
        report_id,
        {"export_id": export.id},
    )
    await session.commit()
    await session.refresh(export)
    return export


@router.get("/reports/{report_id}/exports", response_model=list[ReportExportView])
async def list_report_exports(
    report_id: str,
    response: Response,
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=10, ge=10, le=100),
    principal: Principal = Depends(get_principal),
    session: AsyncSession = Depends(get_session),
) -> list[ReportExport]:
    await get_tenant_report(session, report_id, principal.tenant_id, principal.user_id)
    query = select(ReportExport).where(
        ReportExport.report_id == report_id, ReportExport.tenant_id == principal.tenant_id
    )
    response.headers["X-Total-Count"] = str(
        int(await session.scalar(query.with_only_columns(func.count(ReportExport.id))) or 0)
    )
    response.headers["X-Page"] = str(page)
    response.headers["X-Page-Size"] = str(page_size)
    return list(
        await session.scalars(
            query.order_by(ReportExport.created_at.desc())
            .offset((page - 1) * page_size)
            .limit(page_size)
        )
    )


@router.get("/reports/{report_id}/exports/pdf/download")
async def download_report_pdf(
    report_id: str,
    principal: Principal = Depends(
        require_role("viewer", "analyst", "org_admin", "platform_admin")
    ),
    session: AsyncSession = Depends(get_session),
):
    await get_tenant_report(session, report_id, principal.tenant_id, principal.user_id)
    export = await session.scalar(
        select(ReportExport)
        .where(
            ReportExport.report_id == report_id,
            ReportExport.tenant_id == principal.tenant_id,
            ReportExport.format == "pdf",
            ReportExport.status == "completed",
        )
        .order_by(ReportExport.created_at.desc())
    )
    if not export:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="PDF is not ready")
    if not await _export_available(export):
        await _mark_artifact_missing(session, export)
        await audit(
            session,
            principal.tenant_id,
            principal.user_id,
            "report.download_failed",
            "report",
            report_id,
            {"reason": "export artifact is missing", "export_id": export.id},
        )
        await session.commit()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="PDF export artifact is missing; retry the export",
        )
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "report.downloaded",
        "report",
        report_id,
        {"format": "pdf"},
    )
    await session.commit()
    if export.storage_backend == "s3":
        try:
            content = await asyncio.to_thread(get_file, export.object_key or "")
        except (BotoCoreError, ClientError, OSError, RuntimeError, ValueError) as exc:
            export.error_message = "Object storage download failed"
            await audit(
                session,
                principal.tenant_id,
                principal.user_id,
                "report.download_failed",
                "report",
                report_id,
                {"reason": type(exc).__name__, "export_id": export.id},
            )
            await session.commit()
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY, detail="PDF object storage unavailable"
            ) from exc
        return Response(
            content,
            media_type="application/pdf",
            headers={"Content-Disposition": f'attachment; filename="{report_id}.pdf"'},
        )
    return FileResponse(export.file_path, media_type="application/pdf", filename=f"{report_id}.pdf")
