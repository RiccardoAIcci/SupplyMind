import hashlib
import json
from collections import Counter
from datetime import UTC, datetime, timedelta

from sqlalchemy import and_, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import AnalysisRun, Organization
from app.modules.evolution.evaluation import (
    EVALUATION_TIMEOUT_SECONDS,
    SUITE_VERSION,
    EvaluationUnavailable,
    failed_gates,
    ollama_configuration,
    ollama_model_digest,
    organization_cases,
)
from app.modules.evolution.models import (
    EvolutionCandidate,
    EvolutionDataset,
    EvolutionEvaluation,
    EvolutionGeneration,
    EvolutionPromptPointer,
    EvolutionSignal,
)
from app.modules.evolution.prompts import (
    BASELINE_VERSIONS,
    CANDIDATE_VERSIONS,
    SIGNAL_SCOPES,
    generated_version,
    prompt_addition,
)
from app.schemas import Principal
from app.services.audit import audit
from app.services.events import create_background_task_event

_IN_PROGRESS = {"queued", "running"}
_QUEUE_TIMEOUT_SECONDS = 900


class EvolutionConflict(ValueError):
    pass


async def _lock_tenant(session: AsyncSession, tenant_id: str) -> None:
    await session.scalar(
        select(Organization.id).where(Organization.id == tenant_id).with_for_update()
    )


async def active_prompt_versions(session: AsyncSession, tenant_id: str) -> dict[str, str]:
    pointers = await session.scalars(
        select(EvolutionPromptPointer)
        .join(
            EvolutionCandidate,
            and_(
                EvolutionCandidate.tenant_id == EvolutionPromptPointer.tenant_id,
                EvolutionCandidate.scope == EvolutionPromptPointer.scope,
                EvolutionCandidate.version == EvolutionPromptPointer.version,
            ),
        )
        .where(
            EvolutionPromptPointer.tenant_id == tenant_id, EvolutionCandidate.status == "approved"
        )
    )
    versions = dict(BASELINE_VERSIONS)
    for pointer in pointers:
        if pointer.scope in versions and (
            pointer.version == CANDIDATE_VERSIONS[pointer.scope]
            or generated_version(pointer.scope, pointer.version)
        ):
            versions[pointer.scope] = pointer.version
    return versions


async def current_dataset(
    session: AsyncSession, tenant_id: str, scope: str
) -> EvolutionDataset | None:
    return await session.scalar(
        select(EvolutionDataset)
        .where(EvolutionDataset.tenant_id == tenant_id, EvolutionDataset.scope == scope)
        .order_by(EvolutionDataset.version.desc())
        .limit(1)
    )


async def dataset_fingerprint(dataset: EvolutionDataset) -> str:
    content = json.dumps(
        [dataset.version, dataset.cases, dataset.snapshot],
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    )
    return hashlib.sha256(content.encode()).hexdigest()


async def publish_dataset(
    session: AsyncSession, principal: Principal, scope: str, cases: list[dict]
):
    organization_cases(scope, cases)
    await _lock_tenant(session, principal.tenant_id)
    current = await current_dataset(session, principal.tenant_id, scope)
    dataset = EvolutionDataset(
        tenant_id=principal.tenant_id,
        scope=scope,
        version=current.version + 1 if current else 1,
        cases=cases,
        snapshot=cases,
    )
    session.add(dataset)
    await session.flush()
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "evolution.dataset_published",
        "evolution_dataset",
        dataset.id,
        {"scope": scope, "version": dataset.version},
    )
    return dataset


async def deployed_prompt(
    session: AsyncSession, tenant_id: str, scope: str, version: str | None
) -> str:
    if not generated_version(scope, version):
        return prompt_addition(scope, version)
    text = await session.scalar(
        select(EvolutionCandidate.prompt_text).where(
            EvolutionCandidate.tenant_id == tenant_id,
            EvolutionCandidate.scope == scope,
            EvolutionCandidate.version == version,
            EvolutionCandidate.status.in_(["approved", "rolled_back"]),
        )
    )
    if not text:
        raise EvolutionConflict("此租户没有已发布的提示词版本")
    return text


async def enqueue_generation(
    session: AsyncSession,
    principal: Principal,
    scope: str,
    signal_ids: list[str],
    *,
    retry_of: str | None = None,
) -> EvolutionGeneration:
    tenant_id = principal.tenant_id
    await _lock_tenant(session, tenant_id)
    if scope not in BASELINE_VERSIONS or not signal_ids or len(set(signal_ids)) != len(signal_ids):
        raise EvolutionConflict("请选择当前范围内互不重复的信号")
    active = (await active_prompt_versions(session, tenant_id))[scope]
    rows = (
        await session.execute(
            select(EvolutionSignal.kind, AnalysisRun.prompt_versions)
            .join(
                AnalysisRun,
                and_(AnalysisRun.id == EvolutionSignal.run_id, AnalysisRun.tenant_id == tenant_id),
            )
            .where(EvolutionSignal.tenant_id == tenant_id, EvolutionSignal.id.in_(signal_ids))
        )
    ).all()
    if len(rows) != len(signal_ids) or any(
        SIGNAL_SCOPES.get(kind) != scope
        or (versions or {}).get(scope, BASELINE_VERSIONS[scope]) != active
        for kind, versions in rows
    ):
        raise EvolutionConflict("信号不存在或不属于当前生效版本")
    try:
        config = ollama_configuration(scope)
    except EvaluationUnavailable as exc:
        raise EvolutionConflict("当前 Ollama 配置无法生成候选提示词") from exc
    generation = EvolutionGeneration(
        tenant_id=tenant_id,
        scope=scope,
        baseline_version=active,
        signal_ids=sorted(signal_ids),
        signal_counts=dict(Counter(kind for kind, _ in rows)),
        requested_by=principal.user_id,
        model=config.model,
        config_fingerprint=config.fingerprint,
        retry_of=retry_of,
    )
    session.add(generation)
    await session.flush()
    session.add(
        create_background_task_event(
            tenant_id=tenant_id,
            aggregate_type="evolution_generation",
            aggregate_id=generation.id,
            event_type="evolution.generation_requested",
            payload={"generation_id": generation.id},
        )
    )
    await audit(
        session,
        tenant_id,
        principal.user_id,
        "evolution.generation_requested",
        "evolution_generation",
        generation.id,
        {"scope": scope, "retry_of": retry_of},
    )
    return generation


async def retry_generation(
    session: AsyncSession, principal: Principal, generation_id: str
) -> EvolutionGeneration:
    await _lock_tenant(session, principal.tenant_id)
    generation = await session.scalar(
        select(EvolutionGeneration).where(
            EvolutionGeneration.tenant_id == principal.tenant_id,
            EvolutionGeneration.id == generation_id,
        )
    )
    if generation is None:
        raise LookupError("生成记录不存在")
    if generation.status != "failed":
        raise EvolutionConflict("只能重试失败的生成记录")
    successor = await session.scalar(
        select(EvolutionGeneration).where(
            EvolutionGeneration.tenant_id == principal.tenant_id,
            EvolutionGeneration.retry_of == generation.id,
        )
    )
    if successor is not None:
        return successor
    return await enqueue_generation(
        session, principal, generation.scope, generation.signal_ids, retry_of=generation.id
    )


async def record_signal(session: AsyncSession, tenant_id: str, run_id: str, kind: str) -> None:
    scope = SIGNAL_SCOPES.get(kind)
    if scope is None:
        raise ValueError("Unknown evolution signal")
    if not await session.scalar(
        select(AnalysisRun.id).where(AnalysisRun.id == run_id, AnalysisRun.tenant_id == tenant_id)
    ):
        return
    await _lock_tenant(session, tenant_id)
    if await session.scalar(
        select(EvolutionSignal.id).where(
            EvolutionSignal.tenant_id == tenant_id,
            EvolutionSignal.run_id == run_id,
            EvolutionSignal.kind == kind,
        )
    ):
        return
    candidate = await session.scalar(
        select(EvolutionCandidate).where(
            EvolutionCandidate.tenant_id == tenant_id,
            EvolutionCandidate.scope == scope,
            EvolutionCandidate.version == CANDIDATE_VERSIONS[scope],
        )
    )
    if candidate is None:
        candidate = EvolutionCandidate(
            tenant_id=tenant_id,
            scope=scope,
            version=CANDIDATE_VERSIONS[scope],
            baseline_version=BASELINE_VERSIONS[scope],
        )
        session.add(candidate)
        await session.flush()
    session.add(
        EvolutionSignal(tenant_id=tenant_id, candidate_id=candidate.id, run_id=run_id, kind=kind)
    )


async def _require_candidate(
    session: AsyncSession, tenant_id: str, candidate_id: str
) -> EvolutionCandidate:
    await _lock_tenant(session, tenant_id)
    candidate = await session.scalar(
        select(EvolutionCandidate).where(
            EvolutionCandidate.tenant_id == tenant_id,
            EvolutionCandidate.id == candidate_id,
        )
    )
    if candidate is None:
        raise LookupError("候选改进不存在")
    legacy = (
        CANDIDATE_VERSIONS.get(candidate.scope) == candidate.version
        and BASELINE_VERSIONS.get(candidate.scope) == candidate.baseline_version
        and candidate.prompt_text is None
    )
    generated = candidate.prompt_text and generated_version(candidate.scope, candidate.version)
    if candidate.scope not in BASELINE_VERSIONS or not (legacy or generated):
        raise EvolutionConflict("候选提示词已移出允许列表")
    return candidate


async def latest_evaluation(
    session: AsyncSession, tenant_id: str, candidate_id: str
) -> EvolutionEvaluation | None:
    return await session.scalar(
        select(EvolutionEvaluation)
        .where(
            EvolutionEvaluation.tenant_id == tenant_id,
            EvolutionEvaluation.candidate_id == candidate_id,
        )
        .order_by(EvolutionEvaluation.created_at.desc(), EvolutionEvaluation.id.desc())
        .limit(1)
    )


def evaluation_expired(evaluation: EvolutionEvaluation) -> bool:
    if evaluation.status not in _IN_PROGRESS:
        return False
    started = evaluation.started_at or evaluation.created_at
    if started.tzinfo is None:
        started = started.replace(tzinfo=UTC)
    seconds = EVALUATION_TIMEOUT_SECONDS + 60 if evaluation.started_at else _QUEUE_TIMEOUT_SECONDS
    return datetime.now(UTC) >= started + timedelta(seconds=seconds)


async def enqueue_evaluation(
    session: AsyncSession, principal: Principal, candidate_id: str
) -> EvolutionEvaluation:
    tenant_id = principal.tenant_id
    candidate = await _require_candidate(session, tenant_id, candidate_id)
    active = await active_prompt_versions(session, tenant_id)
    if candidate.status != "candidate" or active[candidate.scope] != candidate.baseline_version:
        raise EvolutionConflict("当前候选状态无法提交评估")
    previous = await latest_evaluation(session, tenant_id, candidate.id)
    if previous and previous.status in _IN_PROGRESS:
        if not evaluation_expired(previous):
            return previous
        previous.status = "failed"
        previous.finished_at = datetime.now(UTC)
        previous.failure_reason = "evaluation_timeout"

    try:
        config = ollama_configuration(candidate.scope)
    except EvaluationUnavailable:
        config = None
    evaluation = EvolutionEvaluation(
        tenant_id=tenant_id,
        candidate_id=candidate.id,
        baseline_version=candidate.baseline_version,
        candidate_version=candidate.version,
        suite_version=SUITE_VERSION,
        model=config.model if config else "",
        config_fingerprint=config.fingerprint if config else "",
        created_at=datetime.now(UTC),
    )
    if candidate.prompt_text:
        dataset = await current_dataset(session, tenant_id, candidate.scope)
        if dataset is None or not dataset.snapshot:
            raise EvolutionConflict("生成候选需要组织评估数据集")
        evaluation.dataset_version = dataset.version
        evaluation.dataset_fingerprint = await dataset_fingerprint(dataset)
        evaluation.dataset_case_count = len(dataset.snapshot)
    session.add(evaluation)
    await session.flush()
    session.add(
        create_background_task_event(
            tenant_id=tenant_id,
            aggregate_type="evolution_evaluation",
            aggregate_id=evaluation.id,
            event_type="evolution.evaluation_requested",
            payload={"evaluation_id": evaluation.id},
        )
    )
    await audit(
        session,
        tenant_id,
        principal.user_id,
        "evolution.evaluation_requested",
        "evolution_candidate",
        candidate.id,
        {"evaluation_id": evaluation.id, "scope": candidate.scope},
    )
    return evaluation


async def decide_candidate(
    session: AsyncSession, principal: Principal, candidate_id: str, decision: str, reason: str
) -> None:
    tenant_id = principal.tenant_id
    candidate = await _require_candidate(session, tenant_id, candidate_id)
    pointer = await session.scalar(
        select(EvolutionPromptPointer).where(
            EvolutionPromptPointer.tenant_id == tenant_id,
            EvolutionPromptPointer.scope == candidate.scope,
        )
    )
    active = pointer.version if pointer else BASELINE_VERSIONS[candidate.scope]
    evaluation = await latest_evaluation(session, tenant_id, candidate.id)
    target = active
    if decision == "approve":
        if candidate.status != "candidate" or active != candidate.baseline_version:
            raise EvolutionConflict("当前生效版本已变更，请重新评估")
        if not evaluation or evaluation.status != "passed":
            raise EvolutionConflict("候选版本需要先通过成对评估")
        try:
            config = ollama_configuration(candidate.scope)
            digest = await ollama_model_digest(config)
        except EvaluationUnavailable as exc:
            raise EvolutionConflict("当前 Ollama 配置无法启用该候选版本") from exc
        if (
            evaluation.baseline_version != active
            or evaluation.candidate_version != candidate.version
            or evaluation.suite_version != SUITE_VERSION
            or evaluation.model != config.model
            or evaluation.config_fingerprint != config.fingerprint
            or evaluation.model_digest != digest
            or failed_gates(
                candidate.scope,
                evaluation.metrics.get("baseline") or {},
                evaluation.metrics.get("candidate") or {},
            )
        ):
            raise EvolutionConflict("当前配置与评估记录不一致，请重新评估")
        if candidate.prompt_text or evaluation.dataset_version is not None:
            dataset = await current_dataset(session, tenant_id, candidate.scope)
            if (
                not dataset
                or evaluation.dataset_case_count != len(dataset.snapshot)
                or evaluation.dataset_version != dataset.version
                or evaluation.dataset_fingerprint != await dataset_fingerprint(dataset)
            ):
                raise EvolutionConflict("组织评估数据集已更改，请重新评估")
            organization = evaluation.metrics.get("organization") or {}
            if organization_gates(candidate.scope, organization, evaluation.dataset_case_count):
                raise EvolutionConflict("组织评估指标未通过")
        target, candidate.status = candidate.version, "approved"
    elif decision == "reject":
        if candidate.status != "candidate":
            raise EvolutionConflict("只能拒绝待处理的候选改进")
        candidate.status = "rejected"
    elif decision == "rollback":
        if candidate.status != "approved" or active != candidate.version:
            raise EvolutionConflict("只能回滚该范围的当前生效版本")
        target, candidate.status = candidate.baseline_version, "rolled_back"
    else:
        raise ValueError("Unsupported evolution decision")

    if target != active:
        if pointer is None:
            session.add(
                EvolutionPromptPointer(tenant_id=tenant_id, scope=candidate.scope, version=target)
            )
        else:
            pointer.version = target
    candidate.decided_by = principal.user_id
    candidate.decision_reason = reason
    candidate.decided_at = datetime.now(UTC)
    await audit(
        session,
        tenant_id,
        principal.user_id,
        f"evolution.{decision}",
        "evolution_candidate",
        candidate.id,
        {
            "scope": candidate.scope,
            "from_version": active,
            "to_version": target,
            "reason": reason,
            "evaluation_id": evaluation.id if evaluation else None,
        },
    )


async def signal_counts(session: AsyncSession, tenant_id: str) -> dict[str, dict[str, int]]:
    rows = await session.execute(
        select(EvolutionSignal.candidate_id, EvolutionSignal.kind, func.count(EvolutionSignal.id))
        .where(EvolutionSignal.tenant_id == tenant_id)
        .group_by(EvolutionSignal.candidate_id, EvolutionSignal.kind)
    )
    counts: dict[str, dict[str, int]] = {}
    for candidate_id, kind, count in rows:
        counts.setdefault(candidate_id, {})[kind] = count
    return counts


def organization_gates(scope: str, metrics: dict, count: int | None) -> list[str]:
    if not count:
        return ["missing:organization_case_count"]
    return failed_gates(
        scope, metrics.get("baseline") or {}, metrics.get("candidate") or {}, case_count=count
    )
