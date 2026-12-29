from datetime import datetime

from sqlalchemy import JSON, DateTime, ForeignKey, Index, String, func
from sqlalchemy.orm import Mapped, mapped_column

from app.models import Base, TenantModel


class SimulationRun(TenantModel, Base):
    __tablename__ = "simulation_runs"
    __table_args__ = (Index("ix_simulation_runs_tenant_created", "tenant_id", "created_at"),)

    created_by: Mapped[str] = mapped_column(ForeignKey("users.id"))
    data_source_id: Mapped[str] = mapped_column(String(36))
    data_source_name: Mapped[str] = mapped_column(String(160))
    kind: Mapped[str] = mapped_column(String(24), default="supplier", server_default="supplier")
    inventory_snapshot: Mapped[dict | None] = mapped_column(JSON)
    metric_version: Mapped[str] = mapped_column(String(48))
    snapshot_id: Mapped[str] = mapped_column(String(64))
    snapshot_orders: Mapped[list] = mapped_column(JSON)
    parameters: Mapped[dict] = mapped_column(JSON)
    result: Mapped[dict] = mapped_column(JSON)
    explanation_run_id: Mapped[str | None] = mapped_column(
        ForeignKey("analysis_runs.id", ondelete="SET NULL"), unique=True, nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
