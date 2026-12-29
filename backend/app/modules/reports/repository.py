from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import AnalysisRun, Report
from app.modules.media.access import visible_attachment_run
from app.modules.simulations.access import visible_simulation_explanation


async def get_for_tenant(
    session: AsyncSession,
    report_id: str,
    tenant_id: str,
    user_id: str | None = None,
) -> Report | None:
    return await session.scalar(
        select(Report)
        .join(AnalysisRun, Report.analysis_run_id == AnalysisRun.id)
        .where(
            Report.id == report_id,
            Report.tenant_id == tenant_id,
            AnalysisRun.tenant_id == tenant_id,
            visible_attachment_run(user_id),
            visible_simulation_explanation(session),
        )
    )
