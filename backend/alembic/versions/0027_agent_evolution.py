"""Tenant signals, paired evaluations and scoped prompt selection.

Revision ID: 0027_agent_evolution
Revises: 0026_simulation_runs
"""

import sqlalchemy as sa

from alembic import op

revision = "0027_agent_evolution"
down_revision = "0026_simulation_runs"
branch_labels = None
depends_on = None


def _tenant_table(name: str, *columns) -> None:
    op.create_table(
        name,
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("tenant_id", sa.String(36), nullable=False),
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


def _created_at() -> sa.Column:
    return sa.Column(
        "created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
    )


def _candidate_id() -> sa.Column:
    return sa.Column(
        "candidate_id",
        sa.String(36),
        sa.ForeignKey("evolution_candidates.id", ondelete="CASCADE"),
        nullable=False,
    )


def upgrade() -> None:
    op.add_column(
        "analysis_runs",
        sa.Column("prompt_versions", sa.JSON(), nullable=False, server_default=sa.text("'{}'")),
    )
    op.add_column(
        "analysis_runs",
        sa.Column("model_configuration", sa.JSON(), nullable=False, server_default=sa.text("'{}'")),
    )
    _tenant_table(
        "evolution_candidates",
        sa.Column("scope", sa.String(32), nullable=False),
        sa.Column("version", sa.String(64), nullable=False),
        sa.Column("baseline_version", sa.String(64), nullable=False),
        sa.Column("status", sa.String(24), nullable=False),
        sa.Column("decided_by", sa.String(36)),
        sa.Column("decision_reason", sa.String(500)),
        sa.Column("decided_at", sa.DateTime(timezone=True)),
        _created_at(),
        sa.UniqueConstraint("tenant_id", "scope", "version", name="uq_evolution_candidate"),
    )
    _tenant_table(
        "evolution_signals",
        _candidate_id(),
        sa.Column(
            "run_id",
            sa.String(36),
            sa.ForeignKey("analysis_runs.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("kind", sa.String(40), nullable=False),
        _created_at(),
        sa.UniqueConstraint("tenant_id", "run_id", "kind", name="uq_evolution_signal"),
    )
    _tenant_table(
        "evolution_evaluations",
        _candidate_id(),
        sa.Column("baseline_version", sa.String(64), nullable=False),
        sa.Column("candidate_version", sa.String(64), nullable=False),
        sa.Column("suite_version", sa.String(64), nullable=False),
        sa.Column("model", sa.String(160), nullable=False),
        sa.Column("config_fingerprint", sa.String(64), nullable=False),
        sa.Column("model_digest", sa.String(64)),
        sa.Column("status", sa.String(24), nullable=False),
        sa.Column("metrics", sa.JSON(), nullable=False),
        sa.Column("failure_reason", sa.String(500)),
        sa.Column("started_at", sa.DateTime(timezone=True)),
        sa.Column("finished_at", sa.DateTime(timezone=True)),
        _created_at(),
    )
    _tenant_table(
        "evolution_prompt_pointers",
        sa.Column("scope", sa.String(32), nullable=False),
        sa.Column("version", sa.String(64), nullable=False),
        sa.UniqueConstraint("tenant_id", "scope", name="uq_evolution_prompt_pointer"),
    )
    for table in ("evolution_signals", "evolution_evaluations"):
        op.create_index(f"ix_{table}_candidate_id", table, ["candidate_id"])


def downgrade() -> None:
    op.drop_column("analysis_runs", "model_configuration")
    for table in (
        "evolution_prompt_pointers",
        "evolution_evaluations",
        "evolution_signals",
        "evolution_candidates",
    ):
        op.drop_table(table)
    op.drop_column("analysis_runs", "prompt_versions")
