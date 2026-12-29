"""Versioned evidence, media queue routing, and owner-scoped image attachments."""

import sqlalchemy as sa

from alembic import op

revision = "0028_multimodal_media"
down_revision = "0027_agent_evolution"
branch_labels = None
depends_on = None


def _add_columns(table: str, *columns: sa.Column) -> None:
    existing = {item["name"] for item in sa.inspect(op.get_bind()).get_columns(table)}
    for column in columns:
        if column.name not in existing:
            op.add_column(table, column)


def upgrade() -> None:
    bind = op.get_bind()
    if "document_versions" not in sa.inspect(bind).get_table_names():
        return  # SQLite development uses model metadata for fresh databases.
    _add_columns(
        "documents",
        sa.Column("indexed_version", sa.Integer(), nullable=True),
        sa.Column("media_metadata", sa.JSON(), nullable=False, server_default="{}"),
    )
    _add_columns(
        "document_versions",
        sa.Column("filename", sa.String(255), nullable=True),
        sa.Column("content_type", sa.String(120), nullable=True),
        sa.Column("media_metadata", sa.JSON(), nullable=False, server_default="{}"),
    )
    _add_columns(
        "document_chunks",
        sa.Column("document_version", sa.Integer(), nullable=False, server_default="1"),
        sa.Column("is_current", sa.Boolean(), nullable=False, server_default=sa.true()),
    )
    op.create_index(
        "ix_document_chunks_version",
        "document_chunks",
        ["document_id", "document_version", "is_current"],
        if_not_exists=True,
    )
    _add_columns(
        "ingestion_tasks",
        sa.Column("document_version", sa.Integer(), nullable=True),
        sa.Column("queue", sa.String(16), nullable=False, server_default="analysis"),
    )
    op.execute(
        """UPDATE document_versions
           SET filename = documents.filename, content_type = documents.content_type
           FROM documents WHERE document_versions.document_id = documents.id
           AND document_versions.version = documents.version
           AND document_versions.content_sha256 = documents.content_sha256"""
    )
    op.execute(
        """UPDATE document_chunks SET document_version = documents.version
           FROM documents WHERE document_chunks.document_id = documents.id"""
    )
    op.execute("UPDATE documents SET indexed_version = version WHERE status = 'completed'")
    tables = sa.inspect(bind).get_table_names()
    if "analysis_attachments" not in tables:
        op.create_table(
            "analysis_attachments",
            sa.Column("id", sa.String(36), primary_key=True),
            sa.Column("tenant_id", sa.String(36), nullable=False),
            sa.Column("created_by", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
            sa.Column("filename", sa.String(255), nullable=False),
            sa.Column("content_type", sa.String(120), nullable=False),
            sa.Column("source_path", sa.Text(), nullable=False),
            sa.Column("width", sa.Integer(), nullable=False),
            sa.Column("height", sa.Integer(), nullable=False),
            sa.Column("status", sa.String(24), nullable=False, server_default="queued"),
            sa.Column("observations", sa.Text(), nullable=True),
            sa.Column("error_message", sa.Text(), nullable=True),
            sa.Column("attempts", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now()),
            sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now()),
        )
    for column in ("tenant_id", "created_by"):
        op.create_index(
            f"ix_analysis_attachments_{column}",
            "analysis_attachments",
            [column],
            if_not_exists=True,
        )
    if bind.dialect.name == "postgresql":
        op.execute("ALTER TABLE analysis_attachments ENABLE ROW LEVEL SECURITY")
        op.execute("DROP POLICY IF EXISTS tenant_isolation ON analysis_attachments")
        op.execute(
            "CREATE POLICY tenant_isolation ON analysis_attachments "
            "USING (tenant_id = current_setting('app.tenant_id', true)) "
            "WITH CHECK (tenant_id = current_setting('app.tenant_id', true))"
        )
    _add_columns(
        "analysis_runs",
        sa.Column(
            "image_attachment_id",
            sa.String(36),
            sa.ForeignKey("analysis_attachments.id"),
            nullable=True,
        ),
    )


def downgrade() -> None:
    if "analysis_attachments" not in sa.inspect(op.get_bind()).get_table_names():
        return
    constraints = sa.inspect(op.get_bind()).get_foreign_keys("analysis_runs")
    for constraint in constraints:
        if constraint["constrained_columns"] == ["image_attachment_id"]:
            if constraint["name"]:
                op.drop_constraint(constraint["name"], "analysis_runs", type_="foreignkey")
            break
    op.drop_column("analysis_runs", "image_attachment_id")
    op.drop_table("analysis_attachments")
    op.drop_column("ingestion_tasks", "queue")
    op.drop_column("ingestion_tasks", "document_version")
    op.drop_index("ix_document_chunks_version", table_name="document_chunks")
    op.drop_column("document_chunks", "is_current")
    op.drop_column("document_chunks", "document_version")
    for column in ("media_metadata", "content_type", "filename"):
        op.drop_column("document_versions", column)
    op.drop_column("documents", "media_metadata")
    op.drop_column("documents", "indexed_version")
