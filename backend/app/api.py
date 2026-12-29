"""Public HTTP router and compatibility imports used by scripts and extensions."""

from fastapi import APIRouter

from app.api_routes import ai_ops, analyses, auth, datasources, identity, knowledge, reports, system
from app.api_routes.analyses import _queue_analysis, a2a_router
from app.api_routes.knowledge import _new_ingestion_task, _version_snapshot

router = APIRouter(prefix="/api/v1")
for domain in (system, ai_ops, auth, identity, datasources, knowledge, reports, analyses):
    router.include_router(domain.router)

__all__ = ["router", "a2a_router", "_new_ingestion_task", "_version_snapshot", "_queue_analysis"]
