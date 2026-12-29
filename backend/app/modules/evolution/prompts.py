"""The immutable prompt catalog deployable by the Hermes evolution workflow."""

import re
from contextlib import contextmanager
from contextvars import ContextVar
from types import MappingProxyType
from typing import Literal

RAG_SCOPE = "rag_rerank"
SQL_SCOPE = "sql_generation"
Scope = Literal["rag_rerank", "sql_generation"]

BASELINE_VERSIONS = MappingProxyType({RAG_SCOPE: "rag-rerank-v1", SQL_SCOPE: "sql-generation-v1"})
CANDIDATE_VERSIONS = MappingProxyType({RAG_SCOPE: "rag-rerank-v2", SQL_SCOPE: "sql-generation-v2"})

_PROMPT_ADDITIONS = MappingProxyType(
    {
        "rag-rerank-v1": "",
        "rag-rerank-v2": (
            "Prioritize an excerpt that explicitly states the requested definition, rule, or "
            "formula. Match the specific entity, metric, and qualifier in the query. "
            "Rank topical mentions without direct evidence below passages containing it.\n"
        ),
        "sql-generation-v1": "",
        "sql-generation-v2": (
            "Choose the smallest query that answers the current question. Verify each table, "
            "join key, filter, and projected column against the allowed schema. Match the "
            "requested output shape. Use explicit JOIN conditions and GROUP BY for requested "
            "groups. For ratios, verify the denominator and handle zero safely. "
            "Prefer portable read-only SQL syntax. "
        ),
    }
)

SIGNAL_SCOPES = MappingProxyType(
    {
        "rag_rerank_degraded": RAG_SCOPE,
        "rag_missing_citation": RAG_SCOPE,
        "sql_guard_rejected": SQL_SCOPE,
        "sql_retry": SQL_SCOPE,
        "sql_generation_failed": SQL_SCOPE,
    }
)


_resolved_prompt: ContextVar[tuple[str, str, str] | None] = ContextVar("resolved_prompt", default=None)


def generated_version(scope: Scope, version: str | None) -> bool:
    return isinstance(version, str) and re.fullmatch(rf"{scope}-g-[0-9a-f]{{32}}", version) is not None


def validate_prompt_version(scope: Scope, version: str | None) -> None:
    if (version is not None and version not in (BASELINE_VERSIONS[scope], CANDIDATE_VERSIONS[scope])
            and not generated_version(scope, version)):
        raise ValueError("Prompt version is outside its allowlisted scope")


@contextmanager
def bind_prompt(scope: Scope, version: str | None, text: str | None):
    """Bind one tenant-resolved immutable addition to this asynchronous model call."""
    validate_prompt_version(scope, version)
    if not generated_version(scope, version):
        yield
        return
    if not text:
        raise ValueError("Generated prompt text is unavailable")
    token = _resolved_prompt.set((scope, version, text))
    try:
        yield
    finally:
        _resolved_prompt.reset(token)


def prompt_addition(scope: Scope, version: str | None) -> str:
    validate_prompt_version(scope, version)
    if generated_version(scope, version):
        pin = _resolved_prompt.get()
        if pin is None or pin[:2] != (scope, version):
            raise ValueError("Generated prompt has no tenant-resolved text")
        return pin[2] + "\n"
    return _PROMPT_ADDITIONS[version or BASELINE_VERSIONS[scope]]
