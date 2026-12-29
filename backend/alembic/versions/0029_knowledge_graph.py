"""Publish tenant knowledge graphs built from approved supply-chain sources.

Revision ID: 0029_knowledge_graph
Revises: 0028_multimodal_media
"""

import sqlalchemy as sa

from alembic import op

revision = "0029_knowledge_graph"
down_revision = "0028_multimodal_media"
branch_labels = None
depends_on = None


def _tenant_table(name, *columns) -> None:
    definitions = (
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("tenant_id", sa.String(36), nullable=False),
        *columns,
    )
    inspector = sa.inspect(op.get_bind())
    if inspector.has_table(name):
        actual = {column["name"] for column in inspector.get_columns(name)}
        expected = {column.name for column in definitions if isinstance(column, sa.Column)}
        if not expected.issubset(actual):
            raise RuntimeError(f"Incomplete pre-existing graph table {name}: {sorted(expected - actual)}")
        existing_checks = {check["name"] for check in inspector.get_check_constraints(name)}
        for check in definitions:
            if isinstance(check, sa.CheckConstraint) and check.name not in existing_checks:
                op.create_check_constraint(check.name, name, check.sqltext)
    else:
        op.create_table(name, *definitions)
    op.create_index(f"ix_{name}_tenant_id", name, ["tenant_id"], if_not_exists=True)
    if op.get_bind().dialect.name == "postgresql":
        op.execute(f"ALTER TABLE {name} ENABLE ROW LEVEL SECURITY")
        op.execute(f"DROP POLICY IF EXISTS tenant_isolation ON {name}")
        op.execute(
            f"CREATE POLICY tenant_isolation ON {name} "
            "USING (tenant_id = current_setting('app.tenant_id', true)) "
            "WITH CHECK (tenant_id = current_setting('app.tenant_id', true))"
        )


def upgrade() -> None:
    _tenant_table(
        "knowledge_graph_builds",
        sa.Column(
            "knowledge_base_id",
            sa.String(36),
            sa.ForeignKey("knowledge_bases.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "source_id", sa.String(36), sa.ForeignKey("data_sources.id", ondelete="CASCADE"), nullable=False
        ),
        sa.Column("status", sa.String(24), nullable=False),
        sa.Column("error_message", sa.Text()),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.Column("finished_at", sa.DateTime(timezone=True)),
    )
    op.create_index(
        "ix_graph_build_scope",
        "knowledge_graph_builds",
        ["tenant_id", "knowledge_base_id", "source_id", "status"],
        if_not_exists=True,
    )
    _tenant_table(
        "knowledge_graph_records",
        sa.Column(
            "build_id",
            sa.String(36),
            sa.ForeignKey("knowledge_graph_builds.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("kind", sa.String(16), nullable=False),
        sa.Column("payload", sa.JSON(), nullable=False),
        sa.CheckConstraint("kind IN ('node', 'edge', 'document')", name="ck_graph_record_kind"),
    )
    op.create_index(
        "ix_knowledge_graph_records_build_id", "knowledge_graph_records", ["build_id"],
        if_not_exists=True,
    )


def downgrade() -> None:
    op.drop_table("knowledge_graph_records")
    op.drop_table("knowledge_graph_builds")
