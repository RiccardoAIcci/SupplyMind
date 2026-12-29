"""Immutable organization suites and generated Hermes candidates.

Revision ID: 0032_evolution_iteration
Revises: 0031_inventory_simulation
"""

import sqlalchemy as sa

from alembic import op

revision = "0032_evolution_iteration"
down_revision = "0031_inventory_simulation"
branch_labels = None
depends_on = None


def _tenant_table(name: str, *columns) -> None:
    op.create_table(
        name,
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("tenant_id", sa.String(36), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        *columns,
    )
    op.create_index(f"ix_{name}_tenant_id", name, ["tenant_id"])
    if op.get_bind().dialect.name == "postgresql":
        op.execute(f"ALTER TABLE {name} ENABLE ROW LEVEL SECURITY")
        op.execute(
            f"CREATE POLICY tenant_isolation ON {name} "
            "USING (tenant_id = current_setting('app.tenant_id', true)) "
            "WITH CHECK (tenant_id = current_setting('app.tenant_id', true))"
        )


def upgrade() -> None:
    op.add_column("evolution_candidates", sa.Column("prompt_text", sa.String(600)))
    op.add_column("evolution_candidates", sa.Column("source_signal_ids", sa.JSON()))
    op.add_column("evolution_evaluations", sa.Column("dataset_version", sa.Integer()))
    op.add_column("evolution_evaluations", sa.Column("dataset_fingerprint", sa.String(64)))
    op.add_column("evolution_evaluations", sa.Column("dataset_case_count", sa.Integer()))
    _tenant_table(
        "evolution_datasets",
        sa.Column("scope", sa.String(32), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("cases", sa.JSON(), nullable=False),
        sa.Column("snapshot", sa.JSON(), nullable=False),
        sa.UniqueConstraint("tenant_id", "scope", "version", name="uq_evolution_dataset"),
    )
    _tenant_table(
        "evolution_generations",
        sa.Column("scope", sa.String(32), nullable=False),
        sa.Column("baseline_version", sa.String(64), nullable=False),
        sa.Column("signal_ids", sa.JSON(), nullable=False),
        sa.Column("signal_counts", sa.JSON(), nullable=False),
        sa.Column("requested_by", sa.String(36), nullable=False),
        sa.Column("model", sa.String(160), nullable=False),
        sa.Column("config_fingerprint", sa.String(64), nullable=False),
        sa.Column("status", sa.String(24), nullable=False),
        sa.Column("failure_reason", sa.String(64)),
        sa.Column("candidate_id", sa.String(36), sa.ForeignKey("evolution_candidates.id", ondelete="SET NULL")),
        sa.Column("retry_of", sa.String(36)),
        sa.Column("started_at", sa.DateTime(timezone=True)),
        sa.Column("finished_at", sa.DateTime(timezone=True)),
    )


def downgrade() -> None:
    op.drop_table("evolution_generations")
    op.drop_table("evolution_datasets")
    for column in ("dataset_case_count", "dataset_fingerprint", "dataset_version"):
        op.drop_column("evolution_evaluations", column)
    for column in ("source_signal_ids", "prompt_text"):
        op.drop_column("evolution_candidates", column)
