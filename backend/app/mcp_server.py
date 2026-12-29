"""SupplyMind's standards-compliant MCP Server."""

from mcp.server.fastmcp import FastMCP
from sqlalchemy import select

from app.agents.harness import ANALYSIS_ROLES
from app.db import SessionLocal, set_tenant_context
from app.mcp_runtime.security import verify_knowledge_tool_context, verify_tool_context
from app.models import AgentApproval, DataSource
from app.modules.evolution.prompts import RAG_SCOPE, bind_prompt
from app.modules.evolution.service import deployed_prompt
from app.modules.ontology.engine import get_ontology_overview, validate_shacl
from app.modules.reports.repository import get_for_tenant as get_report_for_tenant
from app.rag.retrieval import AdvancedRetriever
from app.services.datasource import execute_guarded_query, synchronize_schema

mcp = FastMCP("SupplyMind Enterprise Tools", host="0.0.0.0", port=8001)


def _ontology_principal(token):
    principal = verify_tool_context(token)
    if principal.role not in ANALYSIS_ROLES:
        raise PermissionError("Role cannot read the ontology")
    return principal


@mcp.tool(name="ontology.describe", description="Describe the supply-chain vocabulary and validation shapes")
async def ontology_describe(context_token: str) -> dict:
    principal = _ontology_principal(context_token)
    async with SessionLocal() as session:
        await set_tenant_context(session, principal.tenant_id)
        return await get_ontology_overview(session, principal.tenant_id)


@mcp.tool(name="ontology.validate", description="Validate approved tables against supply-chain shapes")
async def ontology_validate(context_token: str, source_id: str) -> dict:
    principal = _ontology_principal(context_token)
    async with SessionLocal() as session:
        await set_tenant_context(session, principal.tenant_id)
        return await validate_shacl(session, principal.tenant_id, source_id)


@mcp.tool(name="schema.lookup", description="Read an approved tenant datasource schema")
async def schema_lookup(context_token: str, data_source_id: str) -> dict:
    principal = verify_tool_context(context_token)
    async with SessionLocal() as session:
        await set_tenant_context(session, principal.tenant_id)
        source = await session.scalar(
            select(DataSource).where(
                DataSource.id == data_source_id,
                DataSource.tenant_id == principal.tenant_id,
            )
        )
        if not source:
            raise ValueError("Data source not found")
        schema = await synchronize_schema(source)
        return {"tables": schema.tables}


@mcp.tool(name="sql.query", description="Execute SQL after SupplyMind's mandatory read-only guard")
async def sql_query(context_token: str, data_source_id: str, sql: str) -> dict:
    principal = verify_tool_context(context_token)
    if principal.role not in {"analyst", "org_admin", "platform_admin"}:
        raise PermissionError("Role cannot query data")
    async with SessionLocal() as session:
        await set_tenant_context(session, principal.tenant_id)
        source = await session.scalar(
            select(DataSource).where(
                DataSource.id == data_source_id,
                DataSource.tenant_id == principal.tenant_id,
            )
        )
        if not source:
            raise ValueError("Data source not found")
        guarded, rows = await execute_guarded_query(source, sql)
        return {"sql": guarded.sql, "tables": guarded.tables, "rows": rows}


@mcp.tool(name="knowledge.search", description="Run SupplyMind's Advanced RAG retrieval pipeline")
async def knowledge_search(
    context_token: str, knowledge_base_id: str, query: str, limit: int = 8,
    data_source_id: str | None = None,
) -> dict:
    principal, prompt_version = verify_knowledge_tool_context(context_token)
    async with SessionLocal() as session:
        await set_tenant_context(session, principal.tenant_id)
        text = await deployed_prompt(session, principal.tenant_id, RAG_SCOPE, prompt_version)
        with bind_prompt(RAG_SCOPE, prompt_version, text):
            result = await AdvancedRetriever().search(
                session,
                principal.tenant_id,
                knowledge_base_id,
                query,
                limit,
                prompt_version=prompt_version,
                graph_source_id=data_source_id,
                include_graph=principal.role in {"analyst", "org_admin", "platform_admin"},
            )
        return {
            "results": result.results,
            "trace": result.trace,
            "degraded": result.degraded,
            "warnings": result.warnings,
        }


@mcp.tool(name="chart.render", description="Build a safe chart specification from query rows")
async def chart_render(context_token: str, rows: list[dict]) -> dict:
    verify_tool_context(context_token)
    if not rows:
        return {"spec": {"type": "table"}}
    fields = list(rows[0])
    numeric = next(
        (field for field, value in rows[0].items() if isinstance(value, (int, float))),
        fields[-1],
    )
    return {"spec": {"type": "bar", "x": fields[0], "y": numeric}}


@mcp.tool(
    name="report.export", description="Request a report export; execution requires human approval"
)
async def report_export(context_token: str, report_id: str, format: str = "pdf") -> dict:
    principal = verify_tool_context(context_token)
    if format != "pdf":
        raise ValueError("Only PDF export is supported")
    async with SessionLocal() as session:
        await set_tenant_context(session, principal.tenant_id)
        report = await get_report_for_tenant(
            session, report_id, principal.tenant_id, principal.user_id
        )
        if not report:
            raise ValueError("Report not found")
        approval = AgentApproval(
            tenant_id=principal.tenant_id,
            analysis_run_id=report.analysis_run_id,
            tool_name="report.export",
            side_effect="export",
            request_payload={"report_id": report_id, "format": format},
            requested_by=principal.user_id,
        )
        session.add(approval)
        await session.commit()
        await session.refresh(approval)
    return {
        "approval_id": approval.id,
        "report_id": report_id,
        "format": format,
        "status": "approval_required",
        "side_effect": "export",
        "requested_by": principal.user_id,
    }
