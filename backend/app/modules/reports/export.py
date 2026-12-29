"""Render and verify one PDF artifact outside the async event loop."""

import asyncio
from datetime import UTC, datetime
from hashlib import sha256
from pathlib import Path

from app.core.config import get_settings
from app.services.reports import render_pdf
from app.services.storage import configured, export_asset_available, put_file


def _render(markdown: str, tenant_id: str, report_id: str, export_id: str, attempt: int):
    directory = Path(get_settings().report_directory)
    directory.mkdir(parents=True, exist_ok=True)
    filename = f"{report_id}-{export_id}-{attempt}.pdf"
    path = directory / filename
    render_pdf(markdown, str(path))
    checksum = sha256(path.read_bytes()).hexdigest()
    key = f"{tenant_id}/reports/{report_id}/{export_id}-{attempt}.pdf"
    put_file(str(path), key)
    backend = "s3" if configured() else "local"
    local_path = str(path) if backend == "local" else None
    if not export_asset_available(backend, local_path, key):
        raise RuntimeError("PDF export artifact could not be verified")
    return dict(
        status="completed",
        storage_backend=backend,
        file_path=local_path,
        object_key=key,
        checksum_sha256=checksum,
        error_message=None,
    )


async def render_export(report, export) -> dict:
    try:
        if report is None:
            raise ValueError("Report not found")
        result = await asyncio.to_thread(
            _render, report.markdown, export.tenant_id, report.id, export.id, export.attempts
        )
    except Exception as exc:
        result = {"status": "failed", "error_message": f"PDF 导出失败：{str(exc)[:500]}"}
    return {**result, "finished_at": datetime.now(UTC)}


async def render_eager_export(report, export) -> None:
    export.attempts += 1
    export.started_at = datetime.now(UTC)
    for key, value in (await render_export(report, export)).items():
        setattr(export, key, value)
