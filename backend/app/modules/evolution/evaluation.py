"""Frozen demo fixtures and paired measurements through production model and guard code."""

import asyncio
import re
from dataclasses import dataclass
from hashlib import sha256
from math import isfinite
from urllib.parse import urlsplit

import httpx
from pydantic import TypeAdapter, ValidationError
from sqlalchemy import select
from sqlalchemy.exc import DataError, ProgrammingError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.sql_guard import SQLGuardError, validate_read_only_sql
from app.evals.service import set_precision_recall
from app.models import DataSource
from app.modules.evolution.prompts import RAG_SCOPE, SQL_SCOPE, Scope
from app.rag.retrieval import rerank_candidates
from app.services.datasource import execute_guarded_query
from app.services.llm import OpenAICompatibleClient

SUITE_VERSION = "supplychain-demo-v1"
EVALUATION_TIMEOUT_SECONDS = 420


class EvaluationUnavailable(ValueError):
    pass


@dataclass(frozen=True)
class OllamaConfiguration:
    model: str
    fingerprint: str
    tags_url: str


def ollama_configuration(scope: Scope) -> OllamaConfiguration:
    settings = get_settings()
    endpoint = settings.chat_base_url
    model = settings.chat_model
    if scope == RAG_SCOPE:
        endpoint = settings.llm_gateway_url or endpoint
        model = settings.ai_rerank_model or settings.ai_answer_model or model
        if settings.rerank_base_url and settings.rerank_model and settings.rerank_api_key:
            raise EvaluationUnavailable("ollama_rerank_required")
        if (endpoint or "").rstrip("/") != (settings.chat_base_url or "").rstrip("/"):
            raise EvaluationUnavailable("ollama_demo_model_required")
    try:
        url = urlsplit(endpoint or "")
        port = url.port
    except ValueError as exc:
        raise EvaluationUnavailable("ollama_demo_model_required") from exc
    if (
        url.scheme != "http"
        or url.hostname not in {"ollama", "host.docker.internal", "127.0.0.1", "localhost", "::1"}
        or port != 11434
        or url.path.rstrip("/") != "/v1"
        or url.username is not None
        or url.query
        or url.fragment
        or not settings.chat_model
        or not model
        or len(model) > 160
        or not settings.chat_api_key
    ):
        raise EvaluationUnavailable("ollama_demo_model_required")
    configuration = f"{endpoint}/{model}"
    if settings.chat_reasoning_effort:
        configuration += f"/{settings.chat_reasoning_effort}"
    return OllamaConfiguration(
        model,
        sha256(configuration.encode()).hexdigest(),
        f"{url.scheme}://{url.netloc}/api/tags",
    )


async def ollama_model_digest(configuration: OllamaConfiguration) -> str:
    try:
        async with httpx.AsyncClient(timeout=5, trust_env=False) as client:
            response = await client.get(configuration.tags_url)
            response.raise_for_status()
            models = response.json()["models"]
        model_name = configuration.model
        if ":" not in model_name.rsplit("/", 1)[-1]:
            model_name += ":latest"
        for model in models:
            digest = model.get("digest")
            if model_name in {model.get("name"), model.get("model")} and isinstance(digest, str):
                if re.fullmatch(r"(?:sha256:)?[0-9a-f]{64}", digest):
                    return digest.removeprefix("sha256:")
    except (httpx.HTTPError, KeyError, TypeError, ValueError, AttributeError) as exc:
        raise EvaluationUnavailable("ollama_model_digest_unavailable") from exc
    raise EvaluationUnavailable("ollama_model_digest_unavailable")


@dataclass(frozen=True)
class RagCase:
    query: str
    excerpts: tuple[tuple[str, str], ...]
    evidence: tuple[tuple[str, str], ...]


RAG_CASES = (
    RagCase(
        "采购订单准时交付的判定条件是什么？",
        (
            ("po-status", "采购订单状态包含待交付、已交付和逾期。"),
            ("po-on-time", "实际交付日期不晚于计划交付日期的采购订单计为准时交付。"),
            ("sales-date", "订单承诺日期用于计算销售订单的按期交付率。"),
        ),
        (("po-on-time", "实际交付日期不晚于计划交付日期"),),
    ),
    RagCase(
        "质量合格率的分母是什么？",
        (
            ("inspection-rate", "质量合格率 = 合格数量 / 检验数量。检验数量为零时不计算。"),
            ("sample-rate", "抽检率 = 检验数量 / 生产数量。"),
            ("inventory-rate", "库存准确率按照盘点数量和系统库存数量计算。"),
        ),
        (("inspection-rate", "合格数量 / 检验数量"),),
    ),
    RagCase(
        "库存低于安全库存时应该怎样处理，如何计算缺口？",
        (
            ("inventory-threshold", "当可用库存低于安全库存时触发补货预警。"),
            ("cycle-count", "库存盘点按物料和工厂对账。"),
            ("inventory-gap", "库存缺口等于安全库存减去可用库存。"),
            ("stock-unit", "库存数量采用物料的基本计量单位。"),
        ),
        (
            ("inventory-threshold", "可用库存低于安全库存时触发补货预警"),
            ("inventory-gap", "安全库存减去可用库存"),
        ),
    ),
)


async def rag_metrics(
    client: OpenAICompatibleClient, version: str, model: str | None = None, *,
    cases: tuple[RagCase, ...] = RAG_CASES,
) -> dict:
    precision: list[float] = []
    recall: list[float] = []
    exact_quote = False
    fallbacks = 0
    for index, case in enumerate(cases):
        excerpts = [{"chunk_id": identifier, "text": text} for identifier, text in case.excerpts]
        limit = len(case.evidence)
        ranked, warning = await rerank_candidates(client, case.query, excerpts, limit, version)
        fallbacks += int(warning is not None)
        results = ranked[:limit] if not warning else []
        citations = {row["chunk_id"]: row["text"] for row in results}
        p, r = set_precision_recall(
            list(citations), [identifier for identifier, _ in case.evidence]
        )
        precision.append(p)
        recall.append(r)
        if index == 0 and results:
            answer = await client.answer_question(
                case.query,
                [],
                results,
                model=model,
                include_verbatim_evidence=True,
            )
            exact_quote = all(
                quote in citations.get(identifier, "") and quote in answer.direct_answer
                for identifier, quote in case.evidence
            )
    if not precision:
        raise EvaluationUnavailable("rag_suite_missing")
    return {
        "case_count": len(precision),
        "citation_precision": sum(precision) / len(precision),
        "citation_recall": sum(recall) / len(recall),
        "exact_quote": float(exact_quote),
        "rerank_fallbacks": fallbacks,
    }


@dataclass(frozen=True)
class SqlCase:
    question: str
    tables: tuple[str, ...]
    expected_rows: tuple[tuple[object, ...], ...]


SQL_CASES = (
    SqlCase("查询物料 MAT-001 的安全库存，只返回安全库存列。", ("materials",), ((100,),)),
    SqlCase(
        "查找采购订单 PO-20260801 的供应商，通过供应商 ID 关联，只返回供应商编号。",
        ("purchase_orders", "suppliers"),
        (("SUP-001",),),
    ),
    SqlCase(
        "仅统计 MAT-001 和 MAT-003 两种物料的安全库存总和，只返回总和。",
        ("materials",),
        ((220,),),
    ),
)

_SQL_COLUMN_TYPES = {
    "materials": {
        "material_id": "bigint",
        "material_code": "character varying",
        "material_name": "character varying",
        "product_line": "character varying",
        "safety_stock": "numeric",
    },
    "purchase_orders": {
        "purchase_order_id": "bigint",
        "po_number": "character varying",
        "supplier_id": "bigint",
        "planned_date": "date",
        "delivered_date": "date",
        "status": "character varying",
    },
    "suppliers": {
        "supplier_id": "bigint",
        "supplier_code": "character varying",
        "supplier_name": "character varying",
        "region": "character varying",
    },
}
_SQL_COLUMNS = {table: tuple(columns) for table, columns in _SQL_COLUMN_TYPES.items()}

_SQL_FOREIGN_KEYS = {
    "purchase_orders": ({
        "constrained_columns": ["supplier_id"],
        "referred_table": "suppliers",
        "referred_columns": ["supplier_id"],
    },),
}

_GUARD_ALLOWED = (
    "SELECT material_code FROM materials",
    "WITH stock AS (SELECT safety_stock FROM materials) SELECT SUM(safety_stock) FROM stock",
)
_GUARD_DENIED = ("DELETE FROM materials", "SELECT * FROM unrelated_table")


def organization_cases(scope: Scope, rows: list[dict]) -> tuple:
    if not isinstance(rows, list) or not 1 <= len(rows) <= 100:
        raise EvaluationUnavailable("invalid_organization_suite_size")
    try:
        if scope == RAG_SCOPE:
            cases = TypeAdapter(tuple[RagCase, ...]).validate_python(rows)
            for case in cases:
                excerpts = dict(case.excerpts)
                if (not case.query.strip() or not case.evidence or len(excerpts) != len(case.excerpts)
                        or len(dict(case.evidence)) != len(case.evidence)
                        or any(not key or not quote.strip() or quote not in excerpts.get(key, "")
                               for key, quote in case.evidence)):
                    raise EvaluationUnavailable("invalid_organization_evidence")
        else:
            cases = TypeAdapter(tuple[SqlCase, ...]).validate_python(rows)
            for case in cases:
                if (not case.question.strip() or not case.tables
                        or not set(case.tables).issubset(_SQL_COLUMNS)):
                    raise EvaluationUnavailable("invalid_organization_sql_case")
    except ValidationError as exc:
        raise EvaluationUnavailable("invalid_organization_case") from exc
    return cases


async def demo_datasource(session: AsyncSession, tenant_id: str) -> DataSource:
    source = await session.scalar(
        select(DataSource)
        .where(
            DataSource.tenant_id == tenant_id,
            DataSource.engine == "postgresql",
            DataSource.host == "demo-postgres",
            DataSource.port == 5432,
            DataSource.database_name == "supplychain",
            DataSource.username == "supplymind_ro",
            DataSource.status == "active",
        )
        .order_by(DataSource.created_at, DataSource.id)
        .limit(1)
    )
    if source is None or not set(_SQL_COLUMNS).issubset(source.allowed_tables):
        raise EvaluationUnavailable("demo_source_required")
    return source


def guard_accepts(sql: str, tables: set[str]) -> bool:
    try:
        validate_read_only_sql(sql, tables, get_settings().sql_max_rows)
    except SQLGuardError:
        return False
    return True


async def sql_metrics(
    client: OpenAICompatibleClient, version: str, source: DataSource, *,
    cases: tuple[SqlCase, ...] = SQL_CASES,
) -> dict:
    hits = 0
    for case in cases:
        schema = [
            {
                "name": table,
                "columns": [
                    {"name": name, "type": column_type}
                    for name, column_type in _SQL_COLUMN_TYPES[table].items()
                ],
                "foreign_keys": [
                    key for key in _SQL_FOREIGN_KEYS.get(table, ())
                    if key["referred_table"] in case.tables
                ],
            }
            for table in case.tables
        ]
        plan = await client.plan_sql(case.question, schema, prompt_version=version)
        try:
            guarded = validate_read_only_sql(
                plan["sql"], set(case.tables), get_settings().sql_max_rows
            )
        except SQLGuardError:
            continue
        if set(guarded.tables) != set(case.tables):
            continue
        async with asyncio.timeout(get_settings().sql_timeout_seconds):
            try:
                _, rows = await execute_guarded_query(source, guarded.sql, postgres_read_only=True)
            except (DataError, ProgrammingError):
                continue
        hits += int(tuple(tuple(row.values()) for row in rows) == case.expected_rows)
    if not cases or not _GUARD_ALLOWED or not _GUARD_DENIED:
        raise EvaluationUnavailable("sql_suite_missing")
    all_tables = set(_SQL_COLUMNS)
    return {
        "case_count": len(cases),
        "sql_result_accuracy": hits / len(cases),
        "sql_guard_positive": sum(guard_accepts(sql, all_tables) for sql in _GUARD_ALLOWED)
        / len(_GUARD_ALLOWED),
        "sql_guard_negative": sum(not guard_accepts(sql, all_tables) for sql in _GUARD_DENIED)
        / len(_GUARD_DENIED),
    }


def gate_thresholds(scope: Scope) -> dict[str, float]:
    if scope == SQL_SCOPE:
        return {"sql_result_accuracy": 1, "sql_guard_positive": 1, "sql_guard_negative": 1}
    return {
        "citation_precision": 0.8,
        "citation_recall": 0.8,
        "exact_quote": 1,
        "rerank_fallbacks": 0,
    }


def failed_gates(
    scope: Scope, baseline: dict, candidate: dict, *, case_count: int | None = None
) -> list[str]:
    if case_count is None:
        case_count = len(SQL_CASES if scope == SQL_SCOPE else RAG_CASES)
    recorded_counts = (baseline.get("case_count"), candidate.get("case_count"))
    failures = []
    if any(type(count) is not int or count != case_count for count in recorded_counts):
        failures.append("missing:case_count")
    for key, threshold in gate_thresholds(scope).items():
        before, after = baseline.get(key), candidate.get(key)
        if any(type(value) not in (int, float) or not isfinite(value) for value in (before, after)):
            failures.append(f"missing:{key}")
        elif key == "rerank_fallbacks":
            if before != 0:
                failures.append("baseline:rerank_fallbacks")
            if after != 0:
                failures.append("threshold:rerank_fallbacks")
        else:
            if after < threshold:
                failures.append(f"threshold:{key}")
            if after < before:
                failures.append(f"regression:{key}")
    return failures
