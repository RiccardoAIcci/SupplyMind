"""Persist immutable inventory simulation snapshots alongside supplier runs."""

import sqlalchemy as sa

from alembic import op

revision = "0031_inventory_simulation"
down_revision = "0029_knowledge_graph"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "simulation_runs", sa.Column("kind", sa.String(24), nullable=False, server_default="supplier")
    )
    op.add_column("simulation_runs", sa.Column("inventory_snapshot", sa.JSON(), nullable=True))


def downgrade() -> None:
    op.drop_column("simulation_runs", "inventory_snapshot")
    op.drop_column("simulation_runs", "kind")
