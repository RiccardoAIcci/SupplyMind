"""Persist tenant-scoped supply-chain simulation snapshots."""

import sqlalchemy as sa

from alembic import op

revision = "0026_simulation_runs"
down_revision = "0025_enterprise_agent_runtime"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "simulation_runs",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("tenant_id", sa.String(36), nullable=False),
        sa.Column("created_by", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("data_source_id", sa.String(36), nullable=False),
        sa.Column("data_source_name", sa.String(160), nullable=False),
        sa.Column("metric_version", sa.String(48), nullable=False),
        sa.Column("snapshot_id", sa.String(64), nullable=False),
        sa.Column("snapshot_orders", sa.JSON(), nullable=False),
        sa.Column("parameters", sa.JSON(), nullable=False),
        sa.Column("result", sa.JSON(), nullable=False),
        sa.Column(
            "explanation_run_id",
            sa.String(36),
            sa.ForeignKey("analysis_runs.id", ondelete="SET NULL"),
            unique=True,
        ),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
    )
    op.create_index("ix_simulation_runs_tenant_id", "simulation_runs", ["tenant_id"])
    op.create_index(
        "ix_simulation_runs_tenant_created", "simulation_runs", ["tenant_id", "created_at"]
    )
    if op.get_bind().dialect.name == "postgresql":
        op.execute("ALTER TABLE simulation_runs ENABLE ROW LEVEL SECURITY")
        op.execute(
            "CREATE POLICY simulation_runs_tenant_isolation ON simulation_runs "
            "USING (tenant_id = current_setting('app.tenant_id', true)) "
            "WITH CHECK (tenant_id = current_setting('app.tenant_id', true))"
        )


def downgrade() -> None:
    op.drop_table("simulation_runs")
