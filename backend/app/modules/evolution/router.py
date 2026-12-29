from dataclasses import asdict
from datetime import datetime
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field, StringConstraints
from sqlalchemy import and_, delete, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from typing_extensions import Annotated

from app.agents.harness import ANALYSIS_ROLES
from app.db import get_session
from app.dependencies import get_principal, require_role
from app.models import AnalysisRun, AuditEvent, Organization
from app.modules.evolution import harness_eval
from app.modules.evolution.evaluation import RAG_CASES, SQL_CASES, EvaluationUnavailable
from app.modules.evolution.models import (
    EvolutionCandidate,
    EvolutionEvaluation,
    EvolutionGeneration,
    EvolutionSignal,
)
from app.modules.evolution.prompts import (
    BASELINE_VERSIONS,
    RAG_SCOPE,
    SIGNAL_SCOPES,
    Scope,
    generated_version,
)
from app.modules.evolution.service import (
    EvolutionConflict,
    _lock_tenant,
    active_prompt_versions,
    current_dataset,
    decide_candidate,
    enqueue_evaluation,
    enqueue_generation,
    evaluation_expired,
    latest_evaluation,
    publish_dataset,
    retry_generation,
    signal_counts,
)
from app.schemas import Principal
from app.services.audit import audit

harness_router = APIRouter(prefix="/api/v1/hermes/harness-evaluation")
_harness_reader = require_role(*ANALYSIS_ROLES)


class HarnessEvaluationRequest(BaseModel):
    use_llm_judge: bool = False


@harness_router.get("")
async def harness_evaluation(
    session: AsyncSession = Depends(get_session), principal: Principal = Depends(_harness_reader)
):
    latest = await session.scalar(
        select(AuditEvent.details)
        .where(
            AuditEvent.tenant_id == principal.tenant_id, AuditEvent.action == "harness.evaluated"
        )
        .order_by(AuditEvent.details["result"]["ran_at"].as_string().desc(), AuditEvent.id.desc())
        .limit(1)
    )
    return {
        "framework_comparison": harness_eval.FRAMEWORK_COMPARISON,
        "case_catalog": harness_eval.CASES,
        "thresholds": harness_eval.THRESHOLDS,
        "latest_run": latest["result"] if latest else await harness_eval.run_suite(),
        "result_source": "saved" if latest else "offline_baseline",
    }


@harness_router.post("/run")
async def evaluate_harness(
    payload: HarnessEvaluationRequest | None = None,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(_harness_reader),
):
    result = await harness_eval.run_suite(bool(payload and payload.use_llm_judge))
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "harness.evaluated",
        "harness",
        details={"result": result},
    )
    await session.commit()
    return result


router = APIRouter(prefix="/api/v1/hermes/evolution")
_reviewer = require_role("org_admin", "platform_admin")


class EvaluationView(BaseModel):
    id: str
    baseline_version: str
    candidate_version: str
    suite_version: str
    model: str
    model_digest: str | None
    dataset_version: int | None
    dataset_fingerprint: str | None
    status: str
    metrics: dict
    failure_reason: str | None
    created_at: datetime
    started_at: datetime | None
    finished_at: datetime | None


class CandidateView(BaseModel):
    id: str
    scope: Scope
    version: str
    baseline_version: str
    status: str
    signal_counts: dict[str, int]
    prompt_text: str | None
    source_signal_ids: list[str]
    evaluation: EvaluationView | None
    decision_reason: str | None
    decided_at: datetime | None


class GenerationView(BaseModel):
    id: str
    scope: Scope
    status: str
    baseline_version: str
    candidate_id: str | None
    retry_of: str | None
    failure_reason: str | None


class EvolutionView(BaseModel):
    can_review: bool
    active_versions: dict[str, str]
    candidates: list[CandidateView]
    generations: list[GenerationView] = Field(default_factory=list)
    datasets: dict[str, dict] = Field(default_factory=dict)


class DecisionRequest(BaseModel):
    reason: Annotated[str, StringConstraints(strip_whitespace=True)] = Field(
        min_length=1, max_length=500
    )


def evaluation_view(evaluation: EvolutionEvaluation) -> EvaluationView:
    result = EvaluationView.model_validate(evaluation, from_attributes=True)
    if evaluation_expired(evaluation):
        return result.model_copy(
            update={"status": "failed", "failure_reason": "evaluation_timeout"}
        )
    return result


async def evolution_view(session: AsyncSession, principal: Principal) -> EvolutionView:
    tenant_id = principal.tenant_id
    candidates = await session.scalars(
        select(EvolutionCandidate)
        .where(EvolutionCandidate.tenant_id == tenant_id)
        .order_by(EvolutionCandidate.scope)
    )
    counts = await signal_counts(session, tenant_id)
    views = []
    for candidate in candidates:
        evaluation = await latest_evaluation(session, tenant_id, candidate.id)
        views.append(
            CandidateView(
                id=candidate.id,
                scope=candidate.scope,
                version=candidate.version,
                baseline_version=candidate.baseline_version,
                status=candidate.status,
                signal_counts=counts.get(candidate.id, {}),
                prompt_text=candidate.prompt_text,
                source_signal_ids=candidate.source_signal_ids or [],
                evaluation=evaluation_view(evaluation) if evaluation else None,
                decision_reason=candidate.decision_reason,
                decided_at=candidate.decided_at,
            )
        )
    generations = await session.scalars(
        select(EvolutionGeneration)
        .where(EvolutionGeneration.tenant_id == tenant_id)
        .order_by(EvolutionGeneration.created_at.desc(), EvolutionGeneration.id.desc())
        .limit(10)
    )
    datasets = {}
    for scope in BASELINE_VERSIONS:
        dataset = await current_dataset(session, tenant_id, scope)
        if dataset is not None:
            datasets[scope] = {
                "id": dataset.id, "version": dataset.version, "case_count": len(dataset.snapshot),
            }
    return EvolutionView(
        can_review=principal.role in {"org_admin", "platform_admin"},
        active_versions=await active_prompt_versions(session, tenant_id),
        candidates=views,
        generations=[GenerationView.model_validate(record, from_attributes=True) for record in generations],
        datasets=datasets,
    )


# Preserve the original response shape for tenants without generation history.
@router.get("", response_model=EvolutionView, response_model_exclude_defaults=True)
async def get_evolution(
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(get_principal),
) -> EvolutionView:
    return await evolution_view(session, principal)


@router.post(
    "/candidates/{candidate_id}/evaluations",
    response_model=EvaluationView,
    status_code=status.HTTP_202_ACCEPTED,
)
async def request_evaluation(
    candidate_id: str,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(_reviewer),
) -> EvaluationView:
    try:
        evaluation = await enqueue_evaluation(session, principal, candidate_id)
    except LookupError as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, str(exc)) from exc
    except EvolutionConflict as exc:
        raise HTTPException(status.HTTP_409_CONFLICT, str(exc)) from exc
    await session.commit()
    return evaluation_view(evaluation)


class GenerationRequest(BaseModel):
    scope: Scope
    signal_ids: list[str] = Field(min_length=1, max_length=100)


class DatasetRequest(BaseModel):
    scope: Scope
    cases: list[dict] = Field(min_length=1, max_length=100)


async def _lock_evolution_writes(session: AsyncSession, tenant_id: str) -> None:
    if session.get_bind().dialect.name == "sqlite":
        # SQLite ignores FOR UPDATE. Acquire its write lock before reading the current dataset.
        await session.execute(
            update(Organization).where(Organization.id == tenant_id).values(name=Organization.name)
        )
    else:
        await _lock_tenant(session, tenant_id)


@router.post("/datasets", status_code=201)
async def create_dataset(
    payload: DatasetRequest,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(_reviewer),
) -> dict:
    if session.get_bind().dialect.name == "sqlite":
        await _lock_evolution_writes(session, principal.tenant_id)
    try:
        dataset = await publish_dataset(session, principal, payload.scope, payload.cases)
    except EvaluationUnavailable as exc:
        raise HTTPException(422, str(exc)) from exc
    await session.commit()
    return {"id": dataset.id, "scope": dataset.scope, "version": dataset.version}


class DatasetBootstrapRequest(BaseModel):
    scope: Scope


@router.post("/datasets/bootstrap", status_code=status.HTTP_201_CREATED)
async def bootstrap_dataset(
    payload: DatasetBootstrapRequest,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(_reviewer),
) -> dict:
    await _lock_evolution_writes(session, principal.tenant_id)
    dataset = await current_dataset(session, principal.tenant_id, payload.scope)
    bootstrapped = dataset is None
    if dataset is None:
        cases = RAG_CASES if payload.scope == RAG_SCOPE else SQL_CASES
        dataset = await publish_dataset(session, principal, payload.scope, [asdict(case) for case in cases])
        await session.commit()
    return {
        "id": dataset.id,
        "scope": dataset.scope,
        "version": dataset.version,
        "case_count": len(dataset.snapshot),
        "bootstrapped": bootstrapped,
    }


@router.get("/signals")
async def list_signals(
    scope: Scope,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(_reviewer),
    eligible_only: bool = False,
) -> list[dict]:
    tenant_id = principal.tenant_id
    baseline = BASELINE_VERSIONS[scope]
    active = (await active_prompt_versions(session, tenant_id))[scope]
    query = (
        select(EvolutionSignal, AnalysisRun.prompt_versions)
        .select_from(EvolutionSignal)
        .join(EvolutionCandidate)
        .join(
            AnalysisRun,
            and_(AnalysisRun.id == EvolutionSignal.run_id, AnalysisRun.tenant_id == tenant_id),
        )
        .where(
            EvolutionSignal.tenant_id == tenant_id,
            EvolutionCandidate.tenant_id == tenant_id,
            EvolutionCandidate.scope == scope,
        )
        .order_by(EvolutionSignal.created_at.desc(), EvolutionSignal.id.desc())
    )
    if eligible_only:
        version = AnalysisRun.prompt_versions[scope].as_string()
        matching_version = version == active
        if active == baseline:
            matching_version = or_(matching_version, version.is_(None))
        query = query.where(
            EvolutionSignal.kind.in_([kind for kind, signal_scope in SIGNAL_SCOPES.items() if signal_scope == scope]),
            matching_version,
        )
    else:
        query = query.limit(100)

    signals = []
    rows = await session.stream(query.execution_options(yield_per=100))
    try:
        async for signal, versions in rows:
            # An absent version falls back to baseline. Explicit null does not.
            eligible = SIGNAL_SCOPES.get(signal.kind) == scope and (versions or {}).get(scope, baseline) == active
            if not eligible_only or eligible:
                signals.append({
                    "id": signal.id,
                    "kind": signal.kind,
                    "run_id": signal.run_id,
                    "created_at": signal.created_at,
                    "eligible": eligible,
                })
                if len(signals) == 100:
                    break
    finally:
        await rows.close()
    return signals


@router.post("/generations", response_model=GenerationView, status_code=202)
async def request_generation(
    payload: GenerationRequest,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(_reviewer),
):
    try:
        generation = await enqueue_generation(session, principal, payload.scope, payload.signal_ids)
    except EvolutionConflict as exc:
        raise HTTPException(409, str(exc)) from exc
    await session.commit()
    return generation


@router.get("/generations/{generation_id}", response_model=GenerationView)
async def get_generation(
    generation_id: str,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(_reviewer),
):
    record = await session.scalar(
        select(EvolutionGeneration).where(
            EvolutionGeneration.tenant_id == principal.tenant_id,
            EvolutionGeneration.id == generation_id,
        )
    )
    if record is None:
        raise HTTPException(404, "生成记录不存在")
    return record


@router.post("/generations/{generation_id}/retry", response_model=GenerationView, status_code=202)
async def retry_failed_generation(
    generation_id: str,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(_reviewer),
):
    try:
        generation = await retry_generation(session, principal, generation_id)
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc
    except EvolutionConflict as exc:
        raise HTTPException(409, str(exc)) from exc
    await session.commit()
    return generation


@router.delete("/candidates/{candidate_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_candidate(
    candidate_id: str,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(_reviewer),
) -> None:
    tenant_id = principal.tenant_id
    await _lock_evolution_writes(session, tenant_id)
    candidate = await session.scalar(
        select(EvolutionCandidate)
        .where(EvolutionCandidate.id == candidate_id, EvolutionCandidate.tenant_id == tenant_id)
        .with_for_update()
    )
    if candidate is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "候选改进不存在")
    active = await active_prompt_versions(session, tenant_id)
    if candidate.status == "approved" or active.get(candidate.scope) == candidate.version:
        raise HTTPException(status.HTTP_409_CONFLICT, "当前生效中的候选版本不可直接删除，请先回滚至基线版本")

    generated = generated_version(candidate.scope, candidate.version)
    if candidate.status == "rolled_back" and generated:
        analysis_reference = select(AnalysisRun.id).where(
            AnalysisRun.tenant_id == tenant_id,
            AnalysisRun.status.in_(("queued", "running", "waiting_approval")),
            AnalysisRun.prompt_versions[candidate.scope].as_string() == candidate.version,
        ).exists()
        generation_reference = select(EvolutionGeneration.id).where(
            EvolutionGeneration.tenant_id == tenant_id,
            EvolutionGeneration.status.in_(("queued", "running")),
            EvolutionGeneration.baseline_version == candidate.version,
        ).exists()
        if await session.scalar(select(or_(analysis_reference, generation_reference))):
            raise HTTPException(status.HTTP_409_CONFLICT, "仍有在途运行使用该候选提示词版本，请稍候再删除")

    evaluation = await latest_evaluation(session, tenant_id, candidate_id)
    if evaluation is not None:
        await session.refresh(evaluation, with_for_update=True)
        if evaluation.status in {"queued", "running"} and not evaluation_expired(evaluation):
            raise HTTPException(status.HTTP_409_CONFLICT, "该候选版本正在执行成对评估，请等待完成后再删除")
    signals = (EvolutionSignal.candidate_id == candidate_id, EvolutionSignal.tenant_id == tenant_id)
    if not generated and await session.scalar(
        select(EvolutionSignal.id).where(*signals).limit(1)
    ):
        raise HTTPException(status.HTTP_409_CONFLICT, "内置基线信号归集记录不可删除")

    await session.execute(
        update(EvolutionGeneration)
        .where(EvolutionGeneration.candidate_id == candidate_id, EvolutionGeneration.tenant_id == tenant_id)
        .values(candidate_id=None)
    )
    await session.execute(
        delete(EvolutionEvaluation).where(
            EvolutionEvaluation.candidate_id == candidate_id, EvolutionEvaluation.tenant_id == tenant_id
        )
    )
    await session.execute(delete(EvolutionSignal).where(*signals))
    await session.delete(candidate)
    await audit(
        session, tenant_id, principal.user_id, "evolution.candidate_deleted", "evolution_candidate", candidate.id,
        {"scope": candidate.scope, "version": candidate.version, "status": candidate.status},
    )
    await session.commit()


@router.post("/candidates/{candidate_id}/{decision}", status_code=status.HTTP_204_NO_CONTENT)
async def review_candidate(
    candidate_id: str,
    decision: Literal["approve", "reject", "rollback"],
    payload: DecisionRequest,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(_reviewer),
) -> None:
    try:
        await decide_candidate(session, principal, candidate_id, decision, payload.reason)
    except LookupError as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, str(exc)) from exc
    except EvolutionConflict as exc:
        raise HTTPException(status.HTTP_409_CONFLICT, str(exc)) from exc
    await session.commit()
