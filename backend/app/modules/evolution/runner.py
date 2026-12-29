import asyncio
import logging
from datetime import UTC, datetime

import httpx
from sqlalchemy import update

from app.core.runtime_context import bind_tenant_runtime
from app.db import SessionLocal, set_tenant_context
from app.modules.evolution import service
from app.modules.evolution.evaluation import (
    EVALUATION_TIMEOUT_SECONDS,
    SUITE_VERSION,
    EvaluationUnavailable,
    demo_datasource,
    failed_gates,
    gate_thresholds,
    ollama_configuration,
    ollama_model_digest,
    organization_cases,
    rag_metrics,
    sql_metrics,
)
from app.modules.evolution.models import (
    EvolutionCandidate,
    EvolutionEvaluation,
    EvolutionGeneration,
)
from app.modules.evolution.prompts import RAG_SCOPE, bind_prompt
from app.services.audit import audit
from app.services.llm import ModelConfigurationError, ModelResponseError, OpenAICompatibleClient

logger = logging.getLogger(__name__)


async def generate_candidate(generation_id: str, tenant_id: str) -> None:
    async with SessionLocal() as session:
        await set_tenant_context(session, tenant_id)
        await bind_tenant_runtime(session, tenant_id)
        generation = await session.scalar(
            update(EvolutionGeneration)
            .where(
                EvolutionGeneration.id == generation_id,
                EvolutionGeneration.tenant_id == tenant_id,
                EvolutionGeneration.status == "queued",
            )
            .values(status="running", started_at=datetime.now(UTC))
            .returning(EvolutionGeneration)
        )
        if generation is None:
            return
        # Keep the claim and the candidate in one transaction. A disconnected worker releases
        # its claim and a redelivered message can retry; two deliveries cannot publish twice.
        try:
            async with asyncio.timeout(EVALUATION_TIMEOUT_SECONDS):
                config = ollama_configuration(generation.scope)
                if (
                    config.model != generation.model
                    or config.fingerprint != generation.config_fingerprint
                ):
                    raise EvaluationUnavailable("ollama_configuration_changed")
                prior = await service.deployed_prompt(
                    session, tenant_id, generation.scope, generation.baseline_version
                )
                suggestion = await OpenAICompatibleClient().suggest_prompt(
                    generation.scope,
                    generation.signal_counts,
                    prior,
                    model=config.model,
                )
                if not isinstance(suggestion, str) or not 1 <= len(suggestion.strip()) <= 600:
                    raise ModelResponseError("Invalid generated prompt")
                if suggestion.strip() == prior.strip():
                    raise ModelResponseError("Generated prompt is unchanged")
                await service._lock_tenant(session, tenant_id)
                active = await service.active_prompt_versions(session, tenant_id)
                if active[generation.scope] != generation.baseline_version:
                    raise EvaluationUnavailable("baseline_changed")
        except Exception as exc:
            logger.warning("Evolution generation %s failed (%s)", generation_id, type(exc).__name__)
            generation.status = "failed"
            generation.failure_reason = (
                str(exc) if isinstance(exc, EvaluationUnavailable) else "generation_failed"
            )
        else:
            candidate = EvolutionCandidate(
                tenant_id=tenant_id,
                scope=generation.scope,
                version=f"{generation.scope}-g-{generation.id.replace('-', '')}",
                baseline_version=generation.baseline_version,
                prompt_text=suggestion.strip(),
                source_signal_ids=list(generation.signal_ids),
            )
            session.add(candidate)
            await session.flush()
            generation.candidate_id = candidate.id
            generation.status = "completed"
        generation.finished_at = datetime.now(UTC)
        await audit(
            session,
            tenant_id,
            None,
            "evolution.generation_finished",
            "evolution_generation",
            generation.id,
            {"status": generation.status, "candidate_id": generation.candidate_id},
        )
        await session.commit()


async def evaluate_candidate(evaluation_id: str, tenant_id: str) -> None:
    async with SessionLocal() as session:
        await set_tenant_context(session, tenant_id)
        evaluation = await session.scalar(
            update(EvolutionEvaluation)
            .where(
                EvolutionEvaluation.id == evaluation_id,
                EvolutionEvaluation.tenant_id == tenant_id,
                EvolutionEvaluation.status == "queued",
            )
            .values(status="running", started_at=datetime.now(UTC))
            .returning(EvolutionEvaluation)
        )
        if evaluation is None:
            return
        await session.commit()

    metrics: dict = {}
    failure = None
    model_digest = None
    status = "failed"
    try:
        async with asyncio.timeout(EVALUATION_TIMEOUT_SECONDS):
            async with SessionLocal() as session:
                await set_tenant_context(session, tenant_id)
                await bind_tenant_runtime(session, tenant_id)
                candidate = await service._require_candidate(
                    session, tenant_id, evaluation.candidate_id
                )
                if (
                    evaluation.baseline_version != candidate.baseline_version
                    or evaluation.candidate_version != candidate.version
                    or evaluation.suite_version != SUITE_VERSION
                ):
                    raise EvaluationUnavailable("suite_or_prompt_changed")
                scope = candidate.scope
                config = ollama_configuration(scope)
                if (
                    config.model != evaluation.model
                    or config.fingerprint != evaluation.config_fingerprint
                ):
                    raise EvaluationUnavailable("ollama_configuration_changed")
                source = await demo_datasource(session, tenant_id) if scope != RAG_SCOPE else None
                baseline_text = await service.deployed_prompt(
                    session, tenant_id, scope, candidate.baseline_version
                )
                cases = None
                if candidate.prompt_text:
                    dataset = await service.current_dataset(session, tenant_id, scope)
                    if (
                        dataset is None
                        or dataset.version != evaluation.dataset_version
                        or await service.dataset_fingerprint(dataset)
                        != evaluation.dataset_fingerprint
                        or len(dataset.snapshot) != evaluation.dataset_case_count
                    ):
                        raise EvaluationUnavailable("organization_dataset_changed")
                    cases = organization_cases(scope, dataset.snapshot)
            client = OpenAICompatibleClient()
            model_digest = await ollama_model_digest(config)
            metrics = {"thresholds": gate_thresholds(scope)}
            for role, version, text in (
                ("baseline", evaluation.baseline_version, baseline_text),
                ("candidate", evaluation.candidate_version, candidate.prompt_text),
            ):
                with bind_prompt(scope, version, text):
                    metrics[role] = (
                        await sql_metrics(client, version, source)
                        if source is not None
                        else await rag_metrics(client, version, config.model)
                    )
                    if cases:
                        metrics.setdefault("organization", {})[role] = (
                            await sql_metrics(client, version, source, cases=cases)
                            if source is not None
                            else await rag_metrics(client, version, config.model, cases=cases)
                        )
            if model_digest != await ollama_model_digest(config):
                raise EvaluationUnavailable("ollama_model_changed")
            gates = failed_gates(scope, metrics["baseline"], metrics["candidate"])
            if cases:
                gates.extend(service.organization_gates(scope, metrics["organization"], len(cases)))
            metrics["failed_gates"] = gates
            status = "failed_gate" if gates else "passed"
            failure = ", ".join(gates) if gates else None
    except EvaluationUnavailable as exc:
        failure = str(exc)
    except (TimeoutError, httpx.TimeoutException):
        failure = "evaluation_timeout"
    except (ModelConfigurationError, ModelResponseError, httpx.HTTPError):
        failure = "ollama_response_unavailable"
    except Exception as exc:
        logger.warning("Evolution evaluation %s failed (%s)", evaluation_id, type(exc).__name__)
        failure = "evaluation_execution_failed"

    async with SessionLocal() as session:
        await set_tenant_context(session, tenant_id)
        committed = await session.scalar(
            update(EvolutionEvaluation)
            .where(
                EvolutionEvaluation.id == evaluation_id,
                EvolutionEvaluation.tenant_id == tenant_id,
                EvolutionEvaluation.status == "running",
            )
            .values(
                status=status,
                metrics=metrics,
                failure_reason=failure,
                model_digest=model_digest,
                finished_at=datetime.now(UTC),
            )
            .returning(EvolutionEvaluation.id)
        )
        if committed:
            await audit(
                session,
                tenant_id,
                None,
                "evolution.evaluation_finished",
                "evolution_candidate",
                evaluation.candidate_id,
                {
                    "evaluation_id": evaluation_id,
                    "status": status,
                    "failure_reason": failure,
                },
            )
            await session.commit()
