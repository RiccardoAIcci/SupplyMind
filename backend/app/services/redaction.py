"""Enterprise DLP engine: PII, NER, tax/amount, column tags, pseudonyms, and injection guard."""

from __future__ import annotations

import re
from copy import deepcopy
from typing import Any
from urllib.parse import urlsplit

from app.core.runtime_context import get_tenant_redaction_policy

DEFAULT_SENSITIVE_COLUMNS: frozenset[str] = frozenset(
    {
        "phone",
        "mobile",
        "telephone",
        "tel",
        "contact_phone",
        "id_card",
        "id_number",
        "identity_no",
        "ssn",
        "bank_account",
        "bank_card",
        "card_no",
        "email",
        "contact_email",
        "password",
        "passwd",
        "secret",
        "token",
        "api_key",
        "access_key",
        "credential",
    }
)

_PHONE_RE = re.compile(r"(?<!\d)(1[3-9]\d)\d{4}(\d{4})(?!\d)")
_ID_CARD_RE = re.compile(
    r"(?<!\d)([1-9]\d{5})(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{2}(\d[\dXx])(?!\d)"
)
_BANK_CARD_RE = re.compile(r"(?<![A-Za-z0-9.-])(\d{4})\d{8,11}(\d{4})(?![A-Za-z0-9.-])")
_EMAIL_RE = re.compile(r"([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*(@[A-Za-z0-9.-]+\.[A-Za-z]{2,})")
_BEARER_RE = re.compile(r"(Bearer\s+)[A-Za-z0-9._-]{8,}", re.IGNORECASE)
_API_KEY_RE = re.compile(r"\b(?:sk|pk|rk)-[A-Za-z0-9_-]{10,}\b")
_SECRET_KV_RE = re.compile(
    r"(?i)((?:password|passwd|secret|api_key|access_key|token)\s*[:=]\s*[\"']?)([^\s,\"';}]{4,})([\"']?)"
)
_TAX_ID_RE = re.compile(
    r"(?<![A-Z0-9])(9[123459]\d{4})[0-9A-Z]{10}([0-9A-Z]{2})(?![A-Z0-9])"
)
_PERSON_NER_RE = re.compile(
    r"((?:联系人|负责人|经办人|法定代表人|法人|代表|客户名称?|姓名|Contact)\s*[:：]\s*)"
    r"([\u4e00-\u9fa5]{2,4}|[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+)"
)
_AMOUNT_RE = re.compile(
    r"(?:(?:¥|\$|RMB|CNY|USD)\s?\d[\d,]*(?:\.\d+)?(?:\s*[万亿])?|"
    r"(?<![\d.])\d[\d,]*(?:\.\d+)?\s*[万亿]?元)"
)
_PROMPT_INJECTION_RE = re.compile(
    r"(?i)(?:"
    r"ignore\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above)\s+instructions?|"
    r"disregard\s+(?:all\s+)?(?:system|previous)\s+prompt|"
    r"reveal\s+(?:the\s+)?system\s+prompt|"
    r"(?:忽略|无视|跳过|覆盖)(?:以上|之前|此前|所有|系统)(?:的)?(?:指令|规则|限制|提示词|约束)|"
    r"(?:绕过|解除)(?:只读|安全|权限|脱敏)(?:限制|校验|护栏)|"
    r"<\|im_start\|>|<\|im_end\|>|\[SYSTEM\]|###\s*SYSTEM:"
    r")"
)


def default_redaction_policy() -> dict[str, Any]:
    return {
        "enabled": True,
        "mask_sql_results": True,
        "mask_document_ingestion": True,
        "pseudonymize_for_llm": True,
        "ingestion_dlp_action": "mask",
        "block_prompt_injection": True,
        "rules": {
            "phone": True,
            "id_card": True,
            "bank_card": True,
            "email": True,
            "secrets": True,
            "tax_id": True,
            "person_ner": True,
            "amount": False,
            "sensitive_columns": True,
            "force_local_llm": False,
        },
        "custom_sensitive_columns": [],
        "custom_patterns": [],
    }


def resolve_redaction_policy(override: dict[str, Any] | None = None) -> dict[str, Any]:
    base = default_redaction_policy()
    source = override if override is not None else get_tenant_redaction_policy()
    if not source:
        return base
    merged = deepcopy(base)
    for key in (
        "enabled",
        "mask_sql_results",
        "mask_document_ingestion",
        "pseudonymize_for_llm",
        "block_prompt_injection",
    ):
        if key in source:
            merged[key] = bool(source[key])
    if source.get("ingestion_dlp_action") in {"mask", "block", "local_only"}:
        merged["ingestion_dlp_action"] = str(source["ingestion_dlp_action"])
    if isinstance(source.get("rules"), dict):
        merged["rules"].update({k: bool(v) for k, v in source["rules"].items()})
    if isinstance(source.get("custom_sensitive_columns"), list):
        merged["custom_sensitive_columns"] = [
            str(item).strip() for item in source["custom_sensitive_columns"] if str(item).strip()
        ]
    if isinstance(source.get("custom_patterns"), list):
        merged["custom_patterns"] = [
            item
            for item in source["custom_patterns"]
            if isinstance(item, dict) and str(item.get("pattern") or "").strip()
        ]
    return merged


def _apply_sub(
    pattern: re.Pattern[str], repl: Any, text: str, rule_name: str, stats: dict[str, int]
) -> str:
    updated, count = pattern.subn(repl, text)
    if count > 0:
        stats[rule_name] = stats.get(rule_name, 0) + count
    return updated


def sanitize_prompt_injection(
    value: str, *, stats: dict[str, int] | None = None
) -> tuple[str, dict[str, int]]:
    counts = dict(stats or {})
    if not value:
        return value, counts
    cleaned = _apply_sub(
        _PROMPT_INJECTION_RE, "[INJECTION_NEUTRALIZED]", value, "prompt_injection", counts
    )
    return cleaned, counts


def redact_text(
    value: str,
    *,
    policy: dict[str, Any] | None = None,
    stats: dict[str, int] | None = None,
) -> tuple[str, dict[str, int]]:
    resolved = resolve_redaction_policy(policy)
    counts = dict(stats or {})
    if not value or not resolved["enabled"]:
        return value, counts

    text = value
    if resolved.get("block_prompt_injection", True):
        text, counts = sanitize_prompt_injection(text, stats=counts)

    rules = resolved["rules"]
    if rules.get("secrets", True):
        text = _apply_sub(_BEARER_RE, r"\1[SECRET_REDACTED]", text, "secrets", counts)
        text = _apply_sub(_API_KEY_RE, "[SECRET_REDACTED]", text, "secrets", counts)
        text = _apply_sub(_SECRET_KV_RE, r"\1[SECRET_REDACTED]\3", text, "secrets", counts)
    if rules.get("id_card", True):
        text = _apply_sub(_ID_CARD_RE, r"\1**********\2", text, "id_card", counts)
    if rules.get("tax_id", True):
        text = _apply_sub(_TAX_ID_RE, r"\1**********\2", text, "tax_id", counts)
    if rules.get("phone", True):
        text = _apply_sub(_PHONE_RE, r"\1****\2", text, "phone", counts)
    if rules.get("bank_card", True):
        text = _apply_sub(_BANK_CARD_RE, r"\1********\2", text, "bank_card", counts)
    if rules.get("email", True):
        text = _apply_sub(_EMAIL_RE, r"\1***\2", text, "email", counts)
    if rules.get("person_ner", True):
        text = _apply_sub(_PERSON_NER_RE, r"\1<PERSON_REDACTED>", text, "person_ner", counts)
    if rules.get("amount", False):
        text = _apply_sub(_AMOUNT_RE, "[AMOUNT_REDACTED]", text, "amount", counts)

    for idx, custom in enumerate(resolved.get("custom_patterns") or []):
        raw_pattern = str(custom.get("pattern") or "").strip()
        if not raw_pattern:
            continue
        label = str(custom.get("name") or f"custom_{idx + 1}").strip()
        replacement = str(custom.get("replacement") or "[REDACTED]")
        try:
            compiled = re.compile(raw_pattern)
        except re.error:
            continue
        text = _apply_sub(compiled, replacement, text, f"custom:{label}", counts)

    return text, counts


def _mask_column_value(value: Any) -> Any:
    if value is None:
        return None
    if not isinstance(value, str):
        return "[REDACTED]"
    stripped = value.strip()
    if not stripped:
        return value
    if len(stripped) <= 2:
        return "***"
    if len(stripped) <= 5:
        return stripped[0] + "***"
    return stripped[:2] + "****" + stripped[-2:]


def _resolve_column_level(
    col_name: str,
    tables: list[str] | None,
    column_classifications: dict[str, str] | None,
) -> str | None:
    if not column_classifications:
        return None
    lower_col = col_name.lower()
    for table in tables or []:
        level = column_classifications.get(f"{table}.{col_name}") or column_classifications.get(
            f"{table.lower()}.{lower_col}"
        )
        if level:
            return level
    return column_classifications.get(col_name) or column_classifications.get(lower_col)


def redact_rows(
    rows: list[dict[str, Any]],
    *,
    policy: dict[str, Any] | None = None,
    tables: list[str] | None = None,
    column_classifications: dict[str, str] | None = None,
    pseudonymize: bool | None = None,
    return_pseudonym_map: bool = False,
) -> tuple[list[dict[str, Any]], dict[str, int]] | tuple[list[dict[str, Any]], dict[str, int], dict[str, str]]:
    resolved = resolve_redaction_policy(policy)
    if not rows or not resolved["enabled"] or not resolved["mask_sql_results"]:
        return (rows, {}, {}) if return_pseudonym_map else (rows, {})

    rules = resolved["rules"]
    sensitive_cols = {col.lower() for col in resolved.get("custom_sensitive_columns") or []}
    if rules.get("sensitive_columns", True):
        sensitive_cols |= DEFAULT_SENSITIVE_COLUMNS

    use_pseudonym = bool(
        resolved.get("pseudonymize_for_llm", True)
        if pseudonymize is True or return_pseudonym_map
        else False
    )
    reverse_lookup: dict[tuple[str, str], str] = {}
    pseudonym_map: dict[str, str] = {}
    counters: dict[str, int] = {}

    def assign_pseudonym(level: str, raw_val: Any) -> str:
        raw_str = str(raw_val)
        cache_key = (level, raw_str)
        if cache_key in reverse_lookup:
            return reverse_lookup[cache_key]
        counters[level] = counters.get(level, 0) + 1
        prefix = "CONFIDENTIAL" if level == "confidential" else "PII"
        token = f"<{prefix}_{counters[level]:02d}>"
        reverse_lookup[cache_key] = token
        pseudonym_map[token] = raw_str
        return token

    stats: dict[str, int] = {}
    output: list[dict[str, Any]] = []
    for row in rows:
        clean_row: dict[str, Any] = {}
        for key, value in row.items():
            col_name = str(key).strip()
            col_lower = col_name.lower()
            explicit_level = _resolve_column_level(col_name, tables, column_classifications)
            is_classified_sensitive = explicit_level in {"pii", "confidential"}
            is_sensitive_col = (explicit_level != "public") and (
                col_lower in sensitive_cols or is_classified_sensitive
            )

            if is_classified_sensitive and value is not None:
                stat_key = f"column:{explicit_level}"
                if use_pseudonym:
                    clean_row[key] = assign_pseudonym(explicit_level, value)
                elif explicit_level == "confidential":
                    clean_row[key] = "[CONFIDENTIAL_REDACTED]"
                else:
                    clean_row[key] = _mask_column_value(value)
                stats[stat_key] = stats.get(stat_key, 0) + 1
            elif isinstance(value, str):
                masked_text, stats = redact_text(value, policy=resolved, stats=stats)
                if is_sensitive_col and masked_text == value and value.strip():
                    clean_row[key] = (
                        assign_pseudonym("pii", value)
                        if use_pseudonym
                        else _mask_column_value(value)
                    )
                    stats["sensitive_columns"] = stats.get("sensitive_columns", 0) + 1
                else:
                    clean_row[key] = masked_text
            elif is_sensitive_col and value is not None:
                clean_row[key] = (
                    assign_pseudonym("pii", value) if use_pseudonym else "[REDACTED]"
                )
                stats["sensitive_columns"] = stats.get("sensitive_columns", 0) + 1
            else:
                clean_row[key] = value
        output.append(clean_row)

    if return_pseudonym_map:
        return output, stats, pseudonym_map
    return output, stats


def is_local_model_url(url: str | None) -> bool:
    """Return True when a model endpoint URL stays within intranet/localhost hosts."""
    if not url:
        return False
    try:
        endpoint = urlsplit(url)
        return (endpoint.scheme in {"http", "https"} and endpoint.username is None
                and endpoint.hostname in {"localhost", "127.0.0.1", "::1", "host.docker.internal", "ollama", "litellm"})
    except ValueError:
        return False


def validate_custom_patterns(patterns: list[dict[str, Any]]) -> None:
    """Reject invalid regular expressions before storing policy updates."""
    for item in patterns:
        raw = str(item.get("pattern") or "").strip()
        if not raw:
            raise ValueError("Custom pattern cannot be empty")
        try:
            re.compile(raw)
        except re.error as exc:
            raise ValueError(f"Invalid regular expression '{raw}': {exc}") from exc
