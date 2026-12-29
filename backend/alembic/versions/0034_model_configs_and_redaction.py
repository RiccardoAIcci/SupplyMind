"""Add tenant model configurations and data redaction policies."""

import sqlalchemy as sa

from alembic import op

revision = "0034_model_configs_and_redaction"
down_revision = "0033_tenant_runtime"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "tenant_model_configs",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("tenant_id", sa.String(36), nullable=False, index=True),
        sa.Column("name", sa.String(120), nullable=False),
        sa.Column("provider", sa.String(40), nullable=False, server_default="custom"),
        sa.Column("chat_base_url", sa.Text(), nullable=True),
        sa.Column("chat_model", sa.String(160), nullable=True),
        sa.Column("encrypted_chat_api_key", sa.Text(), nullable=True),
        sa.Column("chat_reasoning_effort", sa.String(32), nullable=False, server_default=""),
        sa.Column("router_model", sa.String(160), nullable=True),
        sa.Column("answer_model", sa.String(160), nullable=True),
        sa.Column("embedding_base_url", sa.Text(), nullable=True),
        sa.Column("embedding_model", sa.String(160), nullable=True),
        sa.Column("encrypted_embedding_api_key", sa.Text(), nullable=True),
        sa.Column("embedding_dimension", sa.Integer(), nullable=False, server_default="1024"),
        sa.Column("rerank_base_url", sa.Text(), nullable=True),
        sa.Column("rerank_model", sa.String(160), nullable=True),
        sa.Column("encrypted_rerank_api_key", sa.Text(), nullable=True),
        sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.false(), index=True),
        sa.Column("last_test_status", sa.String(24), nullable=True),
        sa.Column("last_tested_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_test_message", sa.Text(), nullable=True),
        sa.Column("created_by", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
    )

    op.create_table(
        "tenant_redaction_policies",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("tenant_id", sa.String(36), nullable=False, index=True),
        sa.Column("enabled", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("mask_sql_results", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("mask_document_ingestion", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("rules", sa.JSON(), nullable=False, server_default="{}"),
        sa.Column("custom_sensitive_columns", sa.JSON(), nullable=False, server_default="[]"),
        sa.Column("custom_patterns", sa.JSON(), nullable=False, server_default="[]"),
        sa.Column("updated_by", sa.String(36), sa.ForeignKey("users.id"), nullable=True),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.UniqueConstraint("tenant_id", name="uq_tenant_redaction_policy"),
    )

    if op.get_bind().dialect.name != "postgresql":
        return

    for table in ("tenant_model_configs", "tenant_redaction_policies"):
        op.execute(f"ALTER TABLE public.{table} ENABLE ROW LEVEL SECURITY")
        op.execute(f"""
            CREATE POLICY tenant_isolation ON public.{table}
            USING (tenant_id = current_setting('app.tenant_id', true))
            WITH CHECK (tenant_id = current_setting('app.tenant_id', true))
        """)
        op.execute(f"GRANT SELECT, INSERT, UPDATE, DELETE ON public.{table} TO supplymind_app")


def downgrade():
    op.drop_table("tenant_redaction_policies")
    op.drop_table("tenant_model_configs")
