"""Per-request / per-task runtime overrides for tenant LLM configs and redaction policies."""

from contextvars import ContextVar
from typing import Any

from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.security import decrypt_secret
from app.models import TenantModelConfig, TenantRedactionPolicy

_tenant_model_override: ContextVar[dict[str, Any] | None] = ContextVar(
    "tenant_model_override", default=None
)
_tenant_redaction_policy: ContextVar[dict[str, Any] | None] = ContextVar(
    "tenant_redaction_policy", default=None
)
_tenant_actor_role: ContextVar[str | None] = ContextVar("tenant_actor_role", default=None)


def get_tenant_model_override() -> dict[str, Any] | None:
    return _tenant_model_override.get()


def set_tenant_model_override(value: dict[str, Any] | None) -> None:
    _tenant_model_override.set(value)


def get_tenant_redaction_policy() -> dict[str, Any] | None:
    return _tenant_redaction_policy.get()


def set_tenant_redaction_policy(value: dict[str, Any] | None) -> None:
    _tenant_redaction_policy.set(value)


def get_tenant_actor_role() -> str | None:
    return _tenant_actor_role.get()


def set_tenant_actor_role(role: str | None) -> None:
    _tenant_actor_role.set(role)


def model_config_to_override(config: TenantModelConfig) -> dict[str, Any]:
    """Convert an ORM TenantModelConfig into decrypted runtime overrides."""
    return {
        "id": config.id,
        "name": config.name,
        "provider": config.provider,
        "chat_base_url": config.chat_base_url or None,
        "chat_model": config.chat_model or None,
        "chat_api_key": (
            decrypt_secret(config.encrypted_chat_api_key)
            if config.encrypted_chat_api_key
            else None
        ),
        "chat_reasoning_effort": config.chat_reasoning_effort or "",
        "ai_router_model": config.router_model or None,
        "ai_answer_model": config.answer_model or None,
        "embedding_base_url": config.embedding_base_url or None,
        "embedding_model": config.embedding_model or None,
        "embedding_api_key": (
            decrypt_secret(config.encrypted_embedding_api_key)
            if config.encrypted_embedding_api_key
            else None
        ),
        "embedding_dimension": config.embedding_dimension or 1024,
        "rerank_base_url": config.rerank_base_url or None,
        "rerank_model": config.rerank_model or None,
        "rerank_api_key": (
            decrypt_secret(config.encrypted_rerank_api_key)
            if config.encrypted_rerank_api_key
            else None
        ),
    }


def redaction_policy_to_dict(policy: TenantRedactionPolicy) -> dict[str, Any]:
    """Serialize a TenantRedactionPolicy row into runtime policy parameters."""
    return {
        "enabled": bool(policy.enabled),
        "mask_sql_results": bool(policy.mask_sql_results),
        "mask_document_ingestion": bool(policy.mask_document_ingestion),
        "pseudonymize_for_llm": bool(getattr(policy, "pseudonymize_for_llm", True)),
        "ingestion_dlp_action": getattr(policy, "ingestion_dlp_action", "mask") or "mask",
        "block_prompt_injection": bool(getattr(policy, "block_prompt_injection", True)),
        "rules": dict(policy.rules or {}),
        "custom_sensitive_columns": list(policy.custom_sensitive_columns or []),
        "custom_patterns": list(policy.custom_patterns or []),
    }


async def bind_tenant_runtime(session: AsyncSession, tenant_id: str | None) -> None:
    """Load active tenant LLM configuration and redaction policy into ContextVars."""
    if not tenant_id:
        set_tenant_model_override(None)
        set_tenant_redaction_policy(None)
        return
    try:
        model_cfg = await session.scalar(
            select(TenantModelConfig)
            .where(TenantModelConfig.tenant_id == tenant_id, TenantModelConfig.is_active.is_(True))
            .limit(1)
        )
        redaction_cfg = await session.scalar(
            select(TenantRedactionPolicy)
            .where(TenantRedactionPolicy.tenant_id == tenant_id)
            .limit(1)
        )
    except SQLAlchemyError:
        set_tenant_model_override(None)
        set_tenant_redaction_policy(None)
        return

    set_tenant_model_override(model_config_to_override(model_cfg) if model_cfg else None)
    set_tenant_redaction_policy(
        redaction_policy_to_dict(redaction_cfg) if redaction_cfg else None
    )
