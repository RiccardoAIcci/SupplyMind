from datetime import datetime

from sqlalchemy import JSON, DateTime, ForeignKey, String, UniqueConstraint, event, func, inspect
from sqlalchemy.orm import Mapped, mapped_column

from app.models import Base, TenantModel


class EvolutionCandidate(TenantModel, Base):
    __tablename__ = "evolution_candidates"
    __table_args__ = (
        UniqueConstraint("tenant_id", "scope", "version", name="uq_evolution_candidate"),
    )

    scope: Mapped[str] = mapped_column(String(32))
    version: Mapped[str] = mapped_column(String(64))
    baseline_version: Mapped[str] = mapped_column(String(64))
    prompt_text: Mapped[str | None] = mapped_column(String(600))
    source_signal_ids: Mapped[list[str] | None] = mapped_column(JSON)
    status: Mapped[str] = mapped_column(String(24), default="candidate")
    decided_by: Mapped[str | None] = mapped_column(String(36))
    decision_reason: Mapped[str | None] = mapped_column(String(500))
    decided_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


@event.listens_for(EvolutionCandidate, "before_update")
def preserve_candidate_revision(mapper, connection, candidate: EvolutionCandidate) -> None:
    attributes = inspect(candidate).attrs
    for field in (
        "tenant_id",
        "scope",
        "version",
        "baseline_version",
        "prompt_text",
        "source_signal_ids",
    ):
        if attributes[field].history.has_changes():
            raise ValueError("An evolution candidate revision cannot be edited")


class EvolutionSignal(TenantModel, Base):
    __tablename__ = "evolution_signals"
    __table_args__ = (UniqueConstraint("tenant_id", "run_id", "kind", name="uq_evolution_signal"),)

    candidate_id: Mapped[str] = mapped_column(
        ForeignKey("evolution_candidates.id", ondelete="CASCADE"), index=True
    )
    run_id: Mapped[str] = mapped_column(ForeignKey("analysis_runs.id", ondelete="CASCADE"))
    kind: Mapped[str] = mapped_column(String(40))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class EvolutionEvaluation(TenantModel, Base):
    __tablename__ = "evolution_evaluations"

    candidate_id: Mapped[str] = mapped_column(
        ForeignKey("evolution_candidates.id", ondelete="CASCADE"), index=True
    )
    baseline_version: Mapped[str] = mapped_column(String(64))
    candidate_version: Mapped[str] = mapped_column(String(64))
    suite_version: Mapped[str] = mapped_column(String(64))
    model: Mapped[str] = mapped_column(String(160))
    config_fingerprint: Mapped[str] = mapped_column(String(64))
    model_digest: Mapped[str | None] = mapped_column(String(64))
    dataset_version: Mapped[int | None]
    dataset_fingerprint: Mapped[str | None] = mapped_column(String(64))
    dataset_case_count: Mapped[int | None]
    status: Mapped[str] = mapped_column(String(24), default="queued")
    metrics: Mapped[dict] = mapped_column(JSON, default=dict)
    failure_reason: Mapped[str | None] = mapped_column(String(500))
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class EvolutionPromptPointer(TenantModel, Base):
    __tablename__ = "evolution_prompt_pointers"
    __table_args__ = (UniqueConstraint("tenant_id", "scope", name="uq_evolution_prompt_pointer"),)

    scope: Mapped[str] = mapped_column(String(32))
    version: Mapped[str] = mapped_column(String(64))


class EvolutionDataset(TenantModel, Base):
    __tablename__ = "evolution_datasets"
    __table_args__ = (
        UniqueConstraint("tenant_id", "scope", "version", name="uq_evolution_dataset"),
    )

    scope: Mapped[str] = mapped_column(String(32))
    version: Mapped[int]
    cases: Mapped[list[dict]] = mapped_column(JSON)
    snapshot: Mapped[list[dict]] = mapped_column(JSON)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class EvolutionGeneration(TenantModel, Base):
    __tablename__ = "evolution_generations"

    scope: Mapped[str] = mapped_column(String(32))
    baseline_version: Mapped[str] = mapped_column(String(64))
    signal_ids: Mapped[list[str]] = mapped_column(JSON)
    signal_counts: Mapped[dict[str, int]] = mapped_column(JSON)
    requested_by: Mapped[str] = mapped_column(String(36))
    model: Mapped[str] = mapped_column(String(160))
    config_fingerprint: Mapped[str] = mapped_column(String(64))
    status: Mapped[str] = mapped_column(String(24), default="queued")
    failure_reason: Mapped[str | None] = mapped_column(String(64))
    candidate_id: Mapped[str | None] = mapped_column(
        ForeignKey("evolution_candidates.id", ondelete="SET NULL")
    )
    retry_of: Mapped[str | None] = mapped_column(String(36))
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
