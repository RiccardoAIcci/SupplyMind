import asyncio
import json
import re
from collections import defaultdict
from datetime import UTC, datetime
from statistics import mean
from time import perf_counter

from fastapi import APIRouter, Depends, HTTPException, Response, status
from pydantic import BaseModel, Field
from redis.asyncio import Redis
from sqlalchemy import func, select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.agents.harness import ANALYSIS_ROLES, harness_overview
from app.core.config import get_settings
from app.core.distributed_lock import (
    acquire_distributed_lock,
    get_redis_client,
    optimistic_cas_increment,
)
from app.core.sql_guard import SQLGuardError
from app.db import get_session, set_tenant_context
from app.dependencies import get_principal, require_role
from app.models import (
    AgentStep,
    AnalysisRun,
    AuditEvent,
    Dashboard,
    DashboardRefreshTask,
    DataSource,
    DataSourceSyncTask,
    IngestionTask,
    Organization,
    ReportExport,
)
from app.modules.datasources.service import DataSourceError, execute_guarded_query
from app.observability import get_langfuse_status
from app.schemas import Principal
from app.services.audit import audit
from app.services.storage import configured as storage_configured

router = APIRouter()


@router.get("/agent-harness/overview")
async def agent_harness_overview(principal: Principal = Depends(require_role(*ANALYSIS_ROLES))):
    return harness_overview()


def _percentile(ordered, fraction):
    if not ordered:
        return None
    position = (len(ordered) - 1) * fraction
    lower = int(position)
    upper = min(lower + 1, len(ordered) - 1)
    return round(ordered[lower] + (ordered[upper] - ordered[lower]) * (position - lower), 2)


@router.get("/observability/performance")
async def observability_performance(
    session: AsyncSession = Depends(get_session), principal: Principal = Depends(get_principal)
):
    tenant = principal.tenant_id
    runs = await session.stream(
        select(
            AnalysisRun.status,
            AnalysisRun.started_at,
            AnalysisRun.finished_at,
            AnalysisRun.token_usage,
            AnalysisRun.estimated_cost_usd,
        ).where(AnalysisRun.tenant_id == tenant)
    )
    counts = defaultdict(int)
    durations = []
    usage = defaultdict(int)
    cost = 0.0
    async for status_value, start, finish, tokens, usd in runs:
        counts[status_value] += 1
        if start and finish:
            durations.append(max(0, (finish - start).total_seconds() * 1000))
        tokens = tokens or {}
        for key in (
            "input_tokens",
            "output_tokens",
            "estimated_input_tokens",
            "estimated_output_tokens",
        ):
            usage[key] += tokens.get(key, 0) or 0
        usage["total_tokens"] += tokens.get(
            "total_tokens",
            sum(
                tokens.get(key, 0) or 0
                for key in (
                    "input_tokens",
                    "output_tokens",
                    "estimated_input_tokens",
                    "estimated_output_tokens",
                )
            ),
        )
        cost += usd or 0
    durations.sort()
    nodes = defaultdict(list)
    first = {}
    steps = await session.stream(
        select(
            AgentStep.analysis_run_id,
            AgentStep.name,
            AgentStep.elapsed_ms,
            AgentStep.output["since_start_ms"].as_integer(),
        )
        .join(AnalysisRun, AnalysisRun.id == AgentStep.analysis_run_id)
        .where(
            AgentStep.tenant_id == tenant,
            AnalysisRun.tenant_id == tenant,
            AgentStep.elapsed_ms.is_not(None),
        )
        .order_by(AgentStep.analysis_run_id, AgentStep.created_at, AgentStep.id)
    )
    async for run_id, node, elapsed, since_start in steps:
        nodes[node].append(elapsed)
        # Older workers persisted all steps together at completion. Prefer a measured
        # offset, then the context loader's duration, then the first recorded node.
        if since_start is not None:
            candidate = (0, since_start)
        elif node == "context_loader":
            candidate = (1, elapsed)
        else:
            candidate = (2, elapsed)
        if (
            run_id not in first
            or candidate[0] < first[run_id][0]
            or (candidate[0] == 0 and candidate[1] < first[run_id][1])
        ):
            first[run_id] = candidate
    slow = [
        {
            "name": name,
            "count": len(times),
            "avg_ms": round(mean(times), 2),
            "p95_ms": _percentile(sorted(times), 0.95),
        }
        for name, times in nodes.items()
    ]
    total = sum(counts.values())
    return {
        "total_runs": total,
        "completed_runs": counts["completed"],
        "failed_runs": counts["failed"],
        "failure_rate": counts["failed"] / total if total else 0,
        "avg_duration_ms": round(mean(durations), 2) if durations else None,
        "p50_duration_ms": _percentile(durations, 0.5),
        "p95_duration_ms": _percentile(durations, 0.95),
        "avg_first_step_ms": round(mean(ms for _, ms in first.values()), 2) if first else None,
        "slowest_nodes": sorted(slow, key=lambda row: (-row["p95_ms"], row["name"]))[:10],
        "token_usage": {"total_tokens": 0, **usage, "estimated_cost_usd": round(cost, 6)},
        "langfuse": get_langfuse_status(),
    }


class BenchmarkRequest(BaseModel):
    concurrency: int = Field(default=2, ge=1, le=5)
    iterations: int = Field(default=5, ge=1, le=20)


_BENCH_ADMIN = require_role("org_admin", "platform_admin")


_BENCH_GUIDE = {
    "script_path": "backend/loadtest/locustfile.py",
    "locust_command": "locust -f backend/loadtest/locustfile.py --host http://localhost:8000 --headless -u 3 -r 1 -t 2m",
    "setup": "Install locust in the load generator. Set SUPPLYMIND_LOAD_EMAIL, SUPPLYMIND_LOAD_PASSWORD and SUPPLYMIND_LOAD_ORG.",
    "limits": {"concurrency": [1, 5], "iterations": [1, 20]},
}


@router.get("/system/load-benchmark")
async def load_benchmark(
    session: AsyncSession = Depends(get_session), principal: Principal = Depends(_BENCH_ADMIN)
):
    record = await session.scalar(
        select(AuditEvent.details)
        .where(
            AuditEvent.tenant_id == principal.tenant_id, AuditEvent.action == "system.benchmarked"
        )
        .order_by(AuditEvent.details["result"]["ran_at"].as_string().desc(), AuditEvent.id.desc())
        .limit(1)
    )
    return {**_BENCH_GUIDE, "latest_run": record["result"] if record else None}


class ConcurrencyStressRequest(BaseModel):
    concurrency: int = Field(default=16, ge=1, le=32)
    iterations: int = Field(default=32, ge=1, le=100)


async def _run_concurrency_probe(tenant: str, contenders: int) -> dict:
    """Exercise distributed mutual exclusion and optimistic CAS under active contention."""
    tag = f"{tenant}:{int(perf_counter() * 1_000_000)}"
    in_critical = 0
    violations = 0
    fencing_tokens: list[int] = []
    lock_latencies: list[float] = []

    async def lock_contender() -> None:
        nonlocal in_critical, violations
        t0 = perf_counter()
        async with acquire_distributed_lock(
            f"probe:mutex:{tag}", ttl_ms=5_000, wait_timeout=8.0
        ) as lease:
            lock_latencies.append(round((perf_counter() - t0) * 1000, 3))
            in_critical += 1
            if in_critical != 1:
                violations += 1
            fencing_tokens.append(lease.fencing_token)
            await asyncio.sleep(0)
            in_critical -= 1

    cas_key = f"supplymind:probe:cas:{tag}"
    cas_results = await asyncio.gather(
        *(lock_contender() for _ in range(contenders)),
        *(optimistic_cas_increment(cas_key, 1, max_retries=max(16, contenders * 2)) for _ in range(contenders)),
    )
    cas_outcomes = cas_results[contenders:]
    succeeded = sum(1 for ok, _, _ in cas_outcomes if ok)
    conflicts = sum(c for _, _, c in cas_outcomes)
    final_val = max((val for _, val, _ in cas_outcomes), default=0)
    try:
        client = await get_redis_client()
        redis_final = await client.get(cas_key)
        if redis_final is not None:
            final_val = int(redis_final)
        await client.delete(cas_key, f"supplymind:fence:probe:mutex:{tag}")
    except Exception:
        pass
    sorted_locks = sorted(lock_latencies)
    return {
        "contenders": contenders,
        "exclusive_violations": violations,
        "fencing_monotonic": fencing_tokens == sorted(fencing_tokens) and len(set(fencing_tokens)) == contenders,
        "lock_p50_ms": _percentile(sorted_locks, 0.5) if sorted_locks else 0.0,
        "lock_p95_ms": _percentile(sorted_locks, 0.95) if sorted_locks else 0.0,
        "cas_conflicts": conflicts,
        "cas_succeeded": succeeded,
        "cas_expected": contenders,
        "cas_final_value": final_val,
        "cas_consistent": succeeded == contenders and final_val == contenders,
    }


@router.post("/system/concurrency-stress")
async def run_concurrency_stress(
    payload: ConcurrencyStressRequest = ConcurrencyStressRequest(),
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(_BENCH_ADMIN),
):
    tenant = principal.tenant_id
    sources = list(
        await session.scalars(
            select(DataSource)
            .where(DataSource.tenant_id == tenant, DataSource.status == "active")
            .order_by(DataSource.id)
        )
    )
    target_source = next(
        (s for s in sources if s.database_name == "enterprise_erp"),
        sources[0] if sources else None,
    )
    slots = asyncio.Semaphore(payload.concurrency)
    latencies: list[float] = []
    errors = 0

    async def read_probe() -> None:
        nonlocal errors
        async with slots:
            started = perf_counter()
            try:
                if target_source and target_source.allowed_tables:
                    table = (
                        "sales_orders"
                        if "sales_orders" in target_source.allowed_tables
                        else next(
                            (t for t in target_source.allowed_tables if re.fullmatch(r"[A-Za-z_]\w*", t)),
                            target_source.allowed_tables[0],
                        )
                    )
                    await execute_guarded_query(
                        target_source, f"SELECT COUNT(*) AS row_count FROM {table}"
                    )
                else:
                    await session.scalar(select(1))
            except Exception:
                errors += 1
            finally:
                latencies.append(round((perf_counter() - started) * 1000, 3))

    started = perf_counter()
    concurrency_probe, _ = await asyncio.gather(
        _run_concurrency_probe(tenant, min(payload.concurrency, 32)),
        asyncio.gather(*(read_probe() for _ in range(payload.iterations))),
    )
    elapsed = max(perf_counter() - started, 0.001)
    sorted_lat = sorted(latencies)
    return {
        **payload.model_dump(),
        "source_name": target_source.name if target_source else "platform-db",
        "total_requests": len(latencies),
        "qps": round(len(latencies) / elapsed, 2),
        "avg_ms": round(mean(sorted_lat), 2) if sorted_lat else 0.0,
        "p50_ms": _percentile(sorted_lat, 0.5) if sorted_lat else 0.0,
        "p95_ms": _percentile(sorted_lat, 0.95) if sorted_lat else 0.0,
        "p99_ms": _percentile(sorted_lat, 0.99) if sorted_lat else 0.0,
        "error_rate": errors / max(len(latencies), 1),
        "concurrency_probe": concurrency_probe,
    }


@router.post("/system/load-benchmark/run")
async def run_load_benchmark(
    payload: BenchmarkRequest = BenchmarkRequest(),
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(_BENCH_ADMIN),
):
    tenant = principal.tenant_id
    sessions = async_sessionmaker(session.bind, expire_on_commit=False)
    slots = asyncio.Semaphore(payload.concurrency)

    async def probe(kind):
        async with slots:
            started = perf_counter()
            status_code = 200
            try:
                async with asyncio.timeout(5), sessions() as db:
                    await set_tenant_context(db, tenant)
                    if kind == "db.health":
                        await db.scalar(select(1))
                    elif kind == "dashboard.read":
                        await db.execute(
                            select(Dashboard.slug, Dashboard.cached_at)
                            .where(Dashboard.tenant_id == tenant, Dashboard.slug == "supply-chain")
                            .limit(1)
                        )
                    else:
                        sources = list(
                            await db.scalars(
                                select(DataSource)
                                .where(DataSource.tenant_id == tenant, DataSource.status == "active")
                                .order_by(DataSource.id)
                            )
                        )
                        source = next(
                            (s for s in sources if s.database_name == "enterprise_erp"),
                            sources[0] if sources else None,
                        )
                        table = (
                            (
                                "sales_orders"
                                if source.database_name == "enterprise_erp"
                                and "sales_orders" in (source.allowed_tables or [])
                                else next(
                                    (
                                        t
                                        for t in source.allowed_tables or []
                                        if re.fullmatch(r"[A-Za-z_]\w*", t)
                                    ),
                                    None,
                                )
                            )
                            if source
                            else None
                        )
                        if table:
                            await execute_guarded_query(
                                source, f"SELECT 1 AS sample FROM {table} LIMIT 1"
                            )
                        else:
                            status_code = 404
            except TimeoutError:
                status_code = 504
            except (DataSourceError, SQLGuardError, SQLAlchemyError, OSError, ValueError):
                status_code = 503
            return {
                "endpoint": kind,
                "status": status_code,
                "elapsed_ms": round((perf_counter() - started) * 1000, 3),
            }

    started = perf_counter()
    samples = await asyncio.gather(
        *(
            probe(kind)
            for _ in range(payload.iterations)
            for kind in ("db.health", "dashboard.read", "sql.read")
        )
    )
    elapsed = perf_counter() - started
    concurrency_probe = await _run_concurrency_probe(tenant, min(max(payload.concurrency * 4, 8), 20))
    times = sorted(sample["elapsed_ms"] for sample in samples)
    result = {
        **payload.model_dump(),
        "ran_at": datetime.now(UTC).isoformat(),
        "total_requests": len(samples),
        "qps": round(len(samples) / elapsed, 2),
        "avg_ms": round(mean(times), 2),
        "p50_ms": _percentile(times, 0.5),
        "p95_ms": _percentile(times, 0.95),
        "p99_ms": _percentile(times, 0.99),
        "error_rate": sum(s["status"] >= 400 for s in samples) / len(samples),
        "concurrency_probe": concurrency_probe,
        "samples": samples,
    }
    await audit(
        session,
        tenant,
        principal.user_id,
        "system.benchmarked",
        "system",
        details={"result": result},
    )
    await session.commit()
    return {**_BENCH_GUIDE, **result, "latest_run": result}


@router.get("/health/live")
async def live() -> dict[str, str]:
    return {"status": "ok"}


@router.get("/health/ready")
async def ready(session: AsyncSession = Depends(get_session)) -> dict[str, object]:
    settings = get_settings()
    dependencies: dict[str, str] = {}
    try:
        await session.execute(select(Organization.id).limit(1))
        dependencies["postgres"] = "ok"
    except Exception:
        dependencies["postgres"] = "error"

    redis_client = Redis.from_url(
        settings.redis_url,
        socket_connect_timeout=2,
        socket_timeout=2,
        health_check_interval=15,
    )
    try:
        await redis_client.ping()
        dependencies["redis"] = "ok"
    except Exception:
        dependencies["redis"] = "error"
    finally:
        await redis_client.aclose()

    if any(value != "ok" for value in dependencies.values()):
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail={"status": "not_ready", "dependencies": dependencies},
        )
    return {"status": "ready", "dependencies": dependencies}


@router.get("/system/status")
async def system_status(
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(get_principal),
) -> dict[str, object]:
    settings = get_settings()
    dependencies: dict[str, dict[str, str]] = {}
    try:
        await session.execute(select(Organization.id).limit(1))
        dependencies["postgres"] = {"status": "ok"}
    except Exception as exc:
        dependencies["postgres"] = {"status": "error", "error": type(exc).__name__}
    redis_client = Redis.from_url(settings.redis_url, socket_connect_timeout=1, socket_timeout=1)
    try:
        await redis_client.ping()
        dependencies["redis"] = {"status": "ok"}
        dependencies["worker"] = {
            "status": "configured" if settings.ingestion_mode == "broker" else "inline"
        }
    except Exception as exc:
        dependencies["redis"] = {"status": "error", "error": type(exc).__name__}
        dependencies["worker"] = {"status": "unavailable"}
    finally:
        await redis_client.aclose()
    dependencies["chat_model"] = {
        "status": "configured"
        if settings.chat_base_url and settings.chat_model and settings.chat_api_key
        else "not_configured"
    }
    dependencies["embedding_model"] = {
        "status": "configured"
        if settings.embedding_base_url and settings.embedding_model and settings.embedding_api_key
        else "not_configured"
    }
    dependencies["object_storage"] = {
        "status": "configured" if storage_configured() else "local_fallback"
    }
    dependencies["mcp"] = {"status": "configured"}
    if settings.ingestion_mode == "broker":
        worker_probe = None
        probe_key = "supplymind:system:worker_probe"
        if dependencies.get("redis", {}).get("status") == "ok":
            probe_redis = Redis.from_url(settings.redis_url, socket_connect_timeout=0.3, socket_timeout=0.3)
            try:
                raw_probe = await probe_redis.get(probe_key)
                if raw_probe:
                    worker_probe = json.loads(raw_probe)
            except Exception:
                worker_probe = None
            finally:
                await probe_redis.aclose()
        if isinstance(worker_probe, dict):
            dependencies["worker"].update(worker_probe)
        else:
            try:
                from scripts.worker import celery_app

                inspector = celery_app.control.inspect(timeout=0.35)
                stats_res, active_res = await asyncio.gather(
                    asyncio.to_thread(inspector.stats),
                    asyncio.to_thread(inspector.active),
                )
                stats = stats_res or {}
                active = active_res or {}
                probe_data = {
                    "node_count": str(len(stats)),
                    "active_tasks": str(sum(len(items) for items in active.values())),
                    "status": "ok" if stats else "unavailable",
                }
                dependencies["worker"].update(probe_data)
                if dependencies.get("redis", {}).get("status") == "ok":
                    probe_redis = Redis.from_url(
                        settings.redis_url, socket_connect_timeout=0.3, socket_timeout=0.3
                    )
                    try:
                        await probe_redis.set(probe_key, json.dumps(probe_data), ex=15)
                    except Exception:
                        pass
                    finally:
                        await probe_redis.aclose()
            except Exception as exc:
                dependencies["worker"] = {"status": "unavailable", "error": type(exc).__name__}
    sources = list(
        await session.scalars(
            select(DataSource)
            .where(DataSource.tenant_id == principal.tenant_id)
            .order_by(DataSource.created_at)
        )
    )
    counts_row = (
        await session.execute(
            select(
                select(func.count(IngestionTask.id))
                .where(IngestionTask.tenant_id == principal.tenant_id, IngestionTask.status == "failed")
                .scalar_subquery(),
                select(func.count(IngestionTask.id))
                .where(IngestionTask.tenant_id == principal.tenant_id, IngestionTask.dead_letter.is_(True))
                .scalar_subquery(),
                select(func.count(DashboardRefreshTask.id))
                .where(
                    DashboardRefreshTask.tenant_id == principal.tenant_id,
                    DashboardRefreshTask.status == "failed",
                )
                .scalar_subquery(),
                select(func.count(DataSourceSyncTask.id))
                .where(
                    DataSourceSyncTask.tenant_id == principal.tenant_id,
                    DataSourceSyncTask.status == "failed",
                )
                .scalar_subquery(),
                select(func.count(ReportExport.id))
                .where(ReportExport.tenant_id == principal.tenant_id, ReportExport.status == "failed")
                .scalar_subquery(),
                select(func.count(AnalysisRun.id))
                .where(AnalysisRun.tenant_id == principal.tenant_id, AnalysisRun.status == "failed")
                .scalar_subquery(),
            )
        )
    ).one()
    (
        failed_ingestion,
        dead_letter,
        failed_refresh,
        failed_sync,
        failed_exports,
        failed_analyses,
    ) = (int(value or 0) for value in counts_row)
    recent_errors = list(
        await session.scalars(
            select(AuditEvent)
            .where(
                AuditEvent.tenant_id == principal.tenant_id,
                AuditEvent.action.ilike("%failed%"),
            )
            .order_by(AuditEvent.occurred_at.desc())
            .limit(10)
        )
    )
    failed_total = (
        failed_ingestion + failed_refresh + failed_sync + failed_exports + failed_analyses
    )
    dependencies["worker"]["failed_tasks"] = str(failed_total)
    dependencies["worker"]["dead_letter_tasks"] = str(dead_letter)
    dependencies["worker"]["recent_errors"] = [
        {
            "action": item.action,
            "resource_type": item.resource_type,
            "resource_id": item.resource_id,
            "occurred_at": item.occurred_at.isoformat() if item.occurred_at else None,
        }
        for item in recent_errors
    ]
    dependencies["api"] = {
        "status": "ok",
        "timeout_seconds": "2",
        "degradation_policy": "保留缓存并显示依赖异常",
    }
    degradation_policies = {
        "postgres": "拒绝写入并显示服务不可用",
        "redis": "降级为同步任务或显示刷新不可用",
        "worker": "保留 queued 状态并允许重试",
        "chat_model": "分析 fail-closed，不生成模拟结论",
        "embedding_model": "摄取失败，不进入可检索状态",
        "object_storage": "下载明确返回文件未就绪",
        "mcp": "阻断工具调用并记录审计",
    }
    for name, info in dependencies.items():
        info.setdefault("timeout_seconds", "2")
        info.setdefault("degradation_policy", degradation_policies.get(name, "显示依赖异常"))
    source_status = [
        {
            "id": source.id,
            "name": source.name,
            "host": source.host,
            "status": source.status,
            "last_tested_at": source.last_tested_at,
        }
        for source in sources
    ]
    degraded = any(item.get("status") in {"error", "unavailable"} for item in dependencies.values())
    return {
        "status": "degraded" if degraded else "ready",
        "dependencies": dependencies,
        "data_sources": source_status,
        "task_summary": {
            "failed": failed_total,
            "dead_letter": dead_letter,
            "ingestion_failed": failed_ingestion,
            "schema_sync_failed": failed_sync,
            "dashboard_refresh_failed": failed_refresh,
            "pdf_export_failed": failed_exports,
            "analysis_failed": failed_analyses,
        },
    }


@router.get("/metrics")
async def metrics() -> Response:
    from prometheus_client import CONTENT_TYPE_LATEST, generate_latest

    return Response(generate_latest(), media_type=CONTENT_TYPE_LATEST)
