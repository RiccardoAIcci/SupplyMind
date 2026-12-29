"""Add column classifications, document ACLs, and enterprise DLP policy options."""

import sqlalchemy as sa

from alembic import op

revision = "0035_dlp_acl_and_column_labels"
down_revision = "0034_model_configs_and_redaction"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column(
        "data_sources",
        sa.Column("column_classifications", sa.JSON(), nullable=False, server_default="{}"),
    )
    op.add_column(
        "documents",
        sa.Column("sensitivity_level", sa.String(24), nullable=False, server_default="internal"),
    )
    op.add_column(
        "documents",
        sa.Column("allowed_roles", sa.JSON(), nullable=False, server_default="[]"),
    )
    op.add_column(
        "documents",
        sa.Column("allowed_departments", sa.JSON(), nullable=False, server_default="[]"),
    )
    op.add_column(
        "tenant_redaction_policies",
        sa.Column("pseudonymize_for_llm", sa.Boolean(), nullable=False, server_default=sa.true()),
    )
    op.add_column(
        "tenant_redaction_policies",
        sa.Column("ingestion_dlp_action", sa.String(24), nullable=False, server_default="mask"),
    )
    op.add_column(
        "tenant_redaction_policies",
        sa.Column(
            "block_prompt_injection", sa.Boolean(), nullable=False, server_default=sa.true()
        ),
    )


def downgrade():
    op.drop_column("tenant_redaction_policies", "block_prompt_injection")
    op.drop_column("tenant_redaction_policies", "ingestion_dlp_action")
    op.drop_column("tenant_redaction_policies", "pseudonymize_for_llm")
    op.drop_column("documents", "allowed_departments")
    op.drop_column("documents", "allowed_roles")
    op.drop_column("documents", "sensitivity_level")
    op.drop_column("data_sources", "column_classifications")
