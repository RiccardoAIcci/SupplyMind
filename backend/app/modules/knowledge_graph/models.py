from datetime import datetime

from sqlalchemy import JSON, CheckConstraint, DateTime, ForeignKey, Index, String, Text, func
from sqlalchemy.orm import Mapped, mapped_column

from app.models import Base, TenantModel


class GraphBuild(TenantModel, Base):
    __tablename__ = "knowledge_graph_builds"
    __table_args__ = (
        Index("ix_graph_build_scope", "tenant_id", "knowledge_base_id", "source_id", "status"),
    )

    knowledge_base_id: Mapped[str] = mapped_column(
        ForeignKey("knowledge_bases.id", ondelete="CASCADE")
    )
    source_id: Mapped[str] = mapped_column(ForeignKey("data_sources.id", ondelete="CASCADE"))
    status: Mapped[str] = mapped_column(String(24), default="queued")
    error_message: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class GraphRecord(TenantModel, Base):
    __tablename__ = "knowledge_graph_records"
    __table_args__ = (
        CheckConstraint("kind IN ('node', 'edge', 'document')", name="ck_graph_record_kind"),
    )
    build_id: Mapped[str] = mapped_column(
        ForeignKey("knowledge_graph_builds.id", ondelete="CASCADE"), index=True
    )
    kind: Mapped[str] = mapped_column(String(16))
    payload: Mapped[dict] = mapped_column(JSON)
