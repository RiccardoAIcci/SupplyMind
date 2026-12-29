from sqlalchemy import and_, cast, func, or_, select
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import AnalysisRun, AuditEvent, Conversation, DataSource
from app.modules.simulations.models import SimulationRun

SIMULATION_TABLES = ("purchase_orders", "suppliers")
INVENTORY_TABLES = ("inventory_balances", "materials", "material_demand_plans")
EXPLANATION_GRAPH_VERSION = "simulation-explanation-v1"


def source_supports_simulations(
    source: DataSource, required: tuple[str, ...] | None = None
) -> bool:
    allowed = set(source.allowed_tables or [])
    return (
        source.engine == "postgresql"
        and source.status == "active"
        and (
            set(required) <= allowed
            if required
            else any(set(tables) <= allowed for tables in (SIMULATION_TABLES, INVENTORY_TABLES))
        )
    )


def simulation_source_permissions(session: AsyncSession, required=SIMULATION_TABLES):
    if session.get_bind().dialect.name == "postgresql":
        required_tables = (cast(DataSource.allowed_tables, JSONB).contains(list(required)),)
    else:
        # The app also supports its local SQLite store in development and tests.
        tables = func.json_each(DataSource.allowed_tables).table_valued("value")
        required_tables = tuple(
            select(tables.c.value).where(tables.c.value == name).correlate(DataSource).exists()
            for name in required
        )
    return and_(DataSource.engine == "postgresql", DataSource.status == "active", *required_tables)


def visible_simulation_source(session: AsyncSession, tenant_id, source_id):
    """Check current application permissions without reading the remote database."""
    return (
        select(DataSource.id)
        .where(
            DataSource.tenant_id == tenant_id,
            DataSource.id == source_id,
            or_(
                and_(SimulationRun.kind == "supplier", simulation_source_permissions(session)),
                and_(
                    SimulationRun.kind == "inventory",
                    simulation_source_permissions(session, INVENTORY_TABLES),
                ),
            ),
        )
        .correlate_except(DataSource)
        .exists()
    )


def visible_simulation_explanation(session: AsyncSession):
    # The current link moves on retry. Its transactional audit record identifies all older attempts.
    previous = (
        select(AuditEvent.id)
        .where(
            AuditEvent.tenant_id == SimulationRun.tenant_id,
            AuditEvent.resource_type == "simulation_run",
            AuditEvent.action == "simulation.explanation_requested",
            AuditEvent.resource_id == SimulationRun.id,
            AuditEvent.details["analysis_run_id"].as_string() == AnalysisRun.id,
        )
        .correlate(SimulationRun, AnalysisRun)
        .exists()
    )
    return or_(
        AnalysisRun.graph_version != EXPLANATION_GRAPH_VERSION,
        select(SimulationRun.id)
        .where(
            SimulationRun.tenant_id == AnalysisRun.tenant_id,
            SimulationRun.data_source_id == AnalysisRun.data_source_id,
            or_(SimulationRun.explanation_run_id == AnalysisRun.id, previous),
            visible_simulation_source(
                session, SimulationRun.tenant_id, SimulationRun.data_source_id
            ),
        )
        .correlate(AnalysisRun)
        .exists(),
    )


def visible_simulation_conversation(session: AsyncSession):
    # A conversation can contain persisted copies of the question and answer.
    return ~(
        select(AnalysisRun.id)
        .where(
            AnalysisRun.conversation_id == Conversation.id,
            AnalysisRun.tenant_id == Conversation.tenant_id,
            ~visible_simulation_explanation(session),
        )
        .correlate(Conversation)
        .exists()
    )
