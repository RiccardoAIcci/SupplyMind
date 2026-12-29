from datetime import UTC, datetime, timedelta

import jwt

from app.core.config import get_settings
from app.modules.evolution.prompts import RAG_SCOPE, validate_prompt_version
from app.schemas import Principal


def issue_tool_context(
    principal: Principal, *, expires_seconds: int = 90, rag_prompt_version: str | None = None
) -> str:
    now = datetime.now(UTC)
    validate_prompt_version(RAG_SCOPE, rag_prompt_version)
    return jwt.encode(
        {
            "sub": principal.user_id,
            "tenant_id": principal.tenant_id,
            "role": principal.role,
            "rag_prompt_version": rag_prompt_version,
            "aud": "supplymind-mcp",
            "iat": now,
            "exp": now + timedelta(seconds=expires_seconds),
        },
        get_settings().mcp_service_secret,
        algorithm="HS256",
    )


def verify_tool_context(token: str) -> Principal:
    principal, _ = verify_knowledge_tool_context(token)
    return principal


def verify_knowledge_tool_context(token: str) -> tuple[Principal, str | None]:
    try:
        payload = jwt.decode(
            token,
            get_settings().mcp_service_secret,
            algorithms=["HS256"],
            audience="supplymind-mcp",
        )
        version = payload.get("rag_prompt_version")
        validate_prompt_version(RAG_SCOPE, version)
        principal = Principal(
            user_id=payload["sub"],
            tenant_id=payload["tenant_id"],
            role=payload["role"],
        )
        return principal, version
    except (jwt.PyJWTError, KeyError, ValueError) as exc:
        raise PermissionError("Invalid or expired MCP tool context") from exc
