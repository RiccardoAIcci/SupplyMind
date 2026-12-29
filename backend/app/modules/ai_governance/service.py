from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from time import perf_counter
from urllib.parse import urlparse

import httpx
from fastapi import HTTPException, status
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.security import decrypt_secret, encrypt_secret
from app.models import TenantModelConfig, TenantRedactionPolicy
from app.modules.ai_governance.schemas import (
    EndpointProbeResult,
    ModelConfigCreate,
    ModelConfigListResponse,
    ModelConfigUpdate,
    ModelConfigView,
    ModelConnectivityTestRequest,
    ModelConnectivityTestResponse,
    ProviderPresetView,
    RedactionPolicyPayload,
    RedactionPolicyView,
)
from app.services.redaction import default_redaction_policy, validate_custom_patterns

PROVIDER_PRESETS: list[ProviderPresetView] = [
    ProviderPresetView(
        id="ollama",
        label="Ollama（本地 / 内网私有部署）",
        description="完全离线私有化推理与向量化，默认不传 API Key 或填写占位符即可。",
        chat_base_url="http://host.docker.internal:11434/v1",
        chat_model="qwen3.5:4b",
        embedding_base_url="http://host.docker.internal:11434/v1",
        embedding_model="qwen3-embedding:0.6b",
        embedding_dimension=1024,
        requires_api_key=False,
    ),
    ProviderPresetView(
        id="deepseek",
        label="DeepSeek（深度求索）",
        description="高性价比中文推理与 SQL 生成模型（仅提供对话能力，向量模型可复用本地 Ollama 或其他服务）。",
        chat_base_url="https://api.deepseek.com/v1",
        chat_model="deepseek-chat",
        embedding_base_url="http://host.docker.internal:11434/v1",
        embedding_model="qwen3-embedding:0.6b",
        embedding_dimension=1024,
        requires_api_key=True,
    ),
    ProviderPresetView(
        id="dashscope",
        label="阿里云百炼（通义千问 DashScope）",
        description="OpenAI 兼容接口，原生同时支持 Qwen 对话与 text-embedding-v3 向量。",
        chat_base_url="https://dashscope.aliyuncs.com/compatible-mode/v1",
        chat_model="qwen-plus",
        embedding_base_url="https://dashscope.aliyuncs.com/compatible-mode/v1",
        embedding_model="text-embedding-v3",
        embedding_dimension=1024,
        requires_api_key=True,
    ),
    ProviderPresetView(
        id="zhipu",
        label="智谱清言（Zhipu GLM）",
        description="智谱 GLM-4 系列与 Embedding-3 接口。",
        chat_base_url="https://open.bigmodel.cn/api/paas/v4",
        chat_model="glm-4-plus",
        embedding_base_url="https://open.bigmodel.cn/api/paas/v4",
        embedding_model="embedding-3",
        embedding_dimension=1024,
        requires_api_key=True,
    ),
    ProviderPresetView(
        id="volcengine",
        label="火山引擎方舟（豆包大模型）",
        description="填写真实接入点 ID / 模型名称与方舟 API Key。",
        chat_base_url="https://ark.cn-beijing.volces.com/api/v3",
        chat_model="doubao-1-5-pro-32k-250115",
        embedding_base_url="http://host.docker.internal:11434/v1",
        embedding_model="qwen3-embedding:0.6b",
        embedding_dimension=1024,
        requires_api_key=True,
    ),
    ProviderPresetView(
        id="openai",
        label="OpenAI / 国际兼容端点",
        description="官方或企业代理 OpenAI 接口，使用 text-embedding-3-small 时请注意核对向量维度。",
        chat_base_url="https://api.openai.com/v1",
        chat_model="gpt-4.1-mini",
        embedding_base_url="https://api.openai.com/v1",
        embedding_model="text-embedding-3-small",
        embedding_dimension=1536,
        requires_api_key=True,
    ),
    ProviderPresetView(
        id="litellm",
        label="LiteLLM 企业模型网关",
        description="通过内置 LiteLLM Profile 统一转发、熔断降级并做模型预算管理。",
        chat_base_url="http://litellm:4000/v1",
        chat_model="planner",
        embedding_base_url="http://litellm:4000/v1",
        embedding_model="embedding",
        embedding_dimension=1024,
        requires_api_key=True,
    ),
    ProviderPresetView(
        id="custom",
        label="自定义 OpenAI 兼容服务 / vLLM",
        description="任意符合 OpenAI `/v1/chat/completions` 与 `/v1/embeddings` 规范的私有化服务。",
        chat_base_url="",
        chat_model="",
        embedding_base_url="",
        embedding_model="",
        embedding_dimension=1024,
        requires_api_key=False,
    ),
]


def _normalize_url(raw: str | None) -> str | None:
    if raw is None:
        return None
    cleaned = raw.strip().rstrip("/")
    if not cleaned:
        return None
    try:
        parsed = urlparse(cleaned)
        _ = parsed.port  # Validate before persisting or using this endpoint.
        valid = (parsed.scheme in {"http", "https"} and parsed.hostname
                 and parsed.username is None and not parsed.query and not parsed.fragment)
    except ValueError:
        valid = False
    if not valid:
        raise HTTPException(422, "Invalid model endpoint URL")
    return cleaned


def _mask_secret(encrypted: str | None) -> tuple[bool, str | None]:
    if not encrypted:
        return False, None
    try:
        plain = decrypt_secret(encrypted)
    except Exception:
        return True, "****"
    if len(plain) <= 6:
        return True, "****"
    return True, f"{plain[:3]}****{plain[-4:]}"


def serialize_model_config(item: TenantModelConfig) -> ModelConfigView:
    has_chat, chat_masked = _mask_secret(item.encrypted_chat_api_key)
    has_emb, emb_masked = _mask_secret(item.encrypted_embedding_api_key)
    has_rerank, rerank_masked = _mask_secret(item.encrypted_rerank_api_key)
    return ModelConfigView(
        id=item.id,
        name=item.name,
        provider=item.provider,  # type: ignore[arg-type]
        chat_base_url=item.chat_base_url,
        chat_model=item.chat_model,
        chat_reasoning_effort=item.chat_reasoning_effort or "",
        router_model=item.router_model,
        answer_model=item.answer_model,
        embedding_base_url=item.embedding_base_url,
        embedding_model=item.embedding_model,
        embedding_dimension=item.embedding_dimension,
        rerank_base_url=item.rerank_base_url,
        rerank_model=item.rerank_model,
        is_active=item.is_active,
        has_chat_api_key=has_chat,
        chat_api_key_masked=chat_masked,
        has_embedding_api_key=has_emb,
        embedding_api_key_masked=emb_masked,
        has_rerank_api_key=has_rerank,
        rerank_api_key_masked=rerank_masked,
        last_test_status=item.last_test_status,
        last_tested_at=item.last_tested_at,
        last_test_message=item.last_test_message,
        created_at=item.created_at,
        updated_at=item.updated_at,
    )


async def list_model_configs_for_tenant(
    session: AsyncSession, tenant_id: str
) -> ModelConfigListResponse:
    rows = list(
        await session.scalars(
            select(TenantModelConfig)
            .where(TenantModelConfig.tenant_id == tenant_id)
            .order_by(TenantModelConfig.is_active.desc(), TenantModelConfig.updated_at.desc())
        )
    )
    settings = get_settings()
    active_source = "database" if any(item.is_active for item in rows) else "environment"
    return ModelConfigListResponse(
        active_source=active_source,  # type: ignore[arg-type]
        environment_summary={
            "chat_configured": bool(settings.chat_base_url and settings.chat_model),
            "chat_base_url": settings.chat_base_url or "",
            "chat_model": settings.chat_model or "",
            "embedding_configured": bool(settings.embedding_base_url and settings.embedding_model),
            "embedding_base_url": settings.embedding_base_url or "",
            "embedding_model": settings.embedding_model or "",
            "embedding_dimension": settings.embedding_dimension,
        },
        configs=[serialize_model_config(item) for item in rows],
    )


def _encrypt_optional(raw_key: str | None) -> str | None:
    if raw_key is None:
        return None
    cleaned = raw_key.strip()
    return encrypt_secret(cleaned) if cleaned else None


async def create_model_config(
    session: AsyncSession, tenant_id: str, user_id: str, payload: ModelConfigCreate
) -> TenantModelConfig:
    chat_url = _normalize_url(payload.chat_base_url)
    emb_url = _normalize_url(payload.embedding_base_url)
    rerank_url = _normalize_url(payload.rerank_base_url)
    if payload.activate:
        await session.execute(
            update(TenantModelConfig)
            .where(TenantModelConfig.tenant_id == tenant_id)
            .values(is_active=False)
        )
    item = TenantModelConfig(
        tenant_id=tenant_id,
        name=payload.name.strip(),
        provider=payload.provider,
        chat_base_url=chat_url,
        chat_model=payload.chat_model.strip() if payload.chat_model else None,
        encrypted_chat_api_key=_encrypt_optional(payload.chat_api_key),
        chat_reasoning_effort=payload.chat_reasoning_effort.strip(),
        router_model=payload.router_model.strip() if payload.router_model else None,
        answer_model=payload.answer_model.strip() if payload.answer_model else None,
        embedding_base_url=emb_url,
        embedding_model=payload.embedding_model.strip() if payload.embedding_model else None,
        encrypted_embedding_api_key=_encrypt_optional(payload.embedding_api_key),
        embedding_dimension=payload.embedding_dimension,
        rerank_base_url=rerank_url,
        rerank_model=payload.rerank_model.strip() if payload.rerank_model else None,
        encrypted_rerank_api_key=_encrypt_optional(payload.rerank_api_key),
        is_active=payload.activate,
        created_by=user_id,
    )
    session.add(item)
    await session.flush()
    return item


async def update_model_config(
    session: AsyncSession, tenant_id: str, config_id: str, payload: ModelConfigUpdate
) -> TenantModelConfig:
    item = await session.scalar(
        select(TenantModelConfig).where(
            TenantModelConfig.id == config_id,
            TenantModelConfig.tenant_id == tenant_id,
        )
    )
    if not item:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Model config not found")
    data = payload.model_dump(exclude_unset=True)
    for url_field in ("chat_base_url", "embedding_base_url", "rerank_base_url"):
        if url_field in data:
            setattr(item, url_field, _normalize_url(data[url_field]))
    for text_field in (
        "name",
        "provider",
        "chat_model",
        "router_model",
        "answer_model",
        "embedding_model",
        "rerank_model",
    ):
        if text_field in data and data[text_field] is not None:
            setattr(item, text_field, str(data[text_field]).strip() or None)
    if "chat_reasoning_effort" in data and data["chat_reasoning_effort"] is not None:
        item.chat_reasoning_effort = str(data["chat_reasoning_effort"]).strip()
    if "embedding_dimension" in data and data["embedding_dimension"] is not None:
        item.embedding_dimension = int(data["embedding_dimension"])
    for key_field, enc_field in (
        ("chat_api_key", "encrypted_chat_api_key"),
        ("embedding_api_key", "encrypted_embedding_api_key"),
        ("rerank_api_key", "encrypted_rerank_api_key"),
    ):
        if key_field in data and data[key_field]:
            setattr(item, enc_field, _encrypt_optional(data[key_field]))
    await session.flush()
    return item


async def _probe_chat(
    base_url: str | None,
    model: str | None,
    api_key: str | None,
    reasoning_effort: str,
) -> EndpointProbeResult:
    if not base_url or not model:
        return EndpointProbeResult(configured=False, detail="未填写 Chat 地址或模型名")
    token = (api_key or "ollama").strip() or "ollama"
    started = perf_counter()
    body: dict = {
        "model": model,
        "temperature": 0,
        "max_tokens": 16,
        "messages": [{"role": "user", "content": "Reply with OK."}],
    }
    if reasoning_effort:
        body["reasoning_effort"] = reasoning_effort
    try:
        async with httpx.AsyncClient(timeout=20) as client:
            resp = await client.post(
                f"{base_url.rstrip('/')}/chat/completions",
                headers={"Authorization": f"Bearer {token}"},
                json=body,
            )
            ignored_reasoning = resp.status_code in (400, 422) and "reasoning_effort" in body
            if ignored_reasoning:
                body_no_reasoning = {k: v for k, v in body.items() if k != "reasoning_effort"}
                resp = await client.post(
                    f"{base_url.rstrip('/')}/chat/completions",
                    headers={"Authorization": f"Bearer {token}"},
                    json=body_no_reasoning,
                )
        latency = int((perf_counter() - started) * 1000)
        if resp.status_code >= 400:
            return EndpointProbeResult(
                configured=True,
                ok=False,
                latency_ms=latency,
                model=model,
                detail=f"HTTP {resp.status_code}: {resp.reason_phrase}",
            )
        data = resp.json()
        reply = str(data["choices"][0]["message"]["content"]).strip()[:60]
        return EndpointProbeResult(
            configured=True,
            ok=True,
            latency_ms=latency,
            model=model,
            detail=f"连通正常（回复: {reply or 'OK'}）" + ("（已自动忽略 reasoning_effort）" if ignored_reasoning else ""),
        )
    except Exception as exc:
        return EndpointProbeResult(
            configured=True,
            ok=False,
            latency_ms=int((perf_counter() - started) * 1000),
            model=model,
            detail=f"连接失败: {type(exc).__name__}",
        )


async def _probe_embedding(
    base_url: str | None,
    model: str | None,
    api_key: str | None,
    expected_dim: int,
) -> EndpointProbeResult:
    if not base_url or not model:
        return EndpointProbeResult(configured=False, detail="未配置独立 Embedding（将不校验向量）")
    token = (api_key or "ollama").strip() or "ollama"
    started = perf_counter()
    try:
        async with httpx.AsyncClient(timeout=12) as client:
            resp = await client.post(
                f"{base_url.rstrip('/')}/embeddings",
                headers={"Authorization": f"Bearer {token}"},
                json={"model": model, "input": ["SupplyMind connectivity probe"]},
            )
        latency = int((perf_counter() - started) * 1000)
        if resp.status_code >= 400:
            return EndpointProbeResult(
                configured=True,
                ok=False,
                latency_ms=latency,
                model=model,
                detail=f"HTTP {resp.status_code}: {resp.reason_phrase}",
            )
        vector = resp.json()["data"][0]["embedding"]
        actual_dim = len(vector)
        dim_ok = actual_dim == expected_dim
        detail = (
            f"向量生成正常（维度 {actual_dim} 匹配）"
            if dim_ok
            else f"维度不匹配：实际 {actual_dim}，配置期望 {expected_dim}"
        )
        return EndpointProbeResult(
            configured=True,
            ok=dim_ok,
            latency_ms=latency,
            model=model,
            detected_dimension=actual_dim,
            detail=detail,
        )
    except Exception as exc:
        return EndpointProbeResult(
            configured=True,
            ok=False,
            latency_ms=int((perf_counter() - started) * 1000),
            model=model,
            detail=f"连接失败: {type(exc).__name__}",
        )


async def _probe_rerank(
    base_url: str | None, model: str | None, api_key: str | None
) -> EndpointProbeResult:
    if not base_url or not model:
        return EndpointProbeResult(configured=False, detail="未配置专用 Rerank（将回退 LLM/RRF 重排）")
    token = (api_key or "ollama").strip() or "ollama"
    started = perf_counter()
    try:
        async with httpx.AsyncClient(timeout=12) as client:
            resp = await client.post(
                f"{base_url.rstrip('/')}/rerank",
                headers={"Authorization": f"Bearer {token}"},
                json={
                    "model": model,
                    "query": "supplier delivery",
                    "documents": ["supplier delivery policy", "factory maintenance schedule"],
                    "top_n": 1,
                },
            )
        latency = int((perf_counter() - started) * 1000)
        if resp.status_code >= 400:
            return EndpointProbeResult(
                configured=True,
                ok=False,
                latency_ms=latency,
                model=model,
                detail=f"HTTP {resp.status_code}: {resp.reason_phrase}",
            )
        return EndpointProbeResult(
            configured=True, ok=True, latency_ms=latency, model=model, detail="重排接口连通正常"
        )
    except Exception as exc:
        return EndpointProbeResult(
            configured=True,
            ok=False,
            latency_ms=int((perf_counter() - started) * 1000),
            model=model,
            detail=f"连接失败: {type(exc).__name__}",
        )


async def run_connectivity_test(
    session: AsyncSession, tenant_id: str, payload: ModelConnectivityTestRequest
) -> ModelConnectivityTestResponse:
    saved: TenantModelConfig | None = None
    if payload.config_id:
        saved = await session.scalar(
            select(TenantModelConfig).where(
                TenantModelConfig.id == payload.config_id,
                TenantModelConfig.tenant_id == tenant_id,
            )
        )
        if not saved:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail="Model config not found"
            )

    chat_url = _normalize_url(payload.chat_base_url) or (saved.chat_base_url if saved else None)
    chat_model = (payload.chat_model or "").strip() or (saved.chat_model if saved else None)
    chat_key = (
        (payload.chat_api_key or "").strip()
        or (
            decrypt_secret(saved.encrypted_chat_api_key)
            if saved and saved.encrypted_chat_api_key
            else None
        )
    )
    reasoning = payload.chat_reasoning_effort or (saved.chat_reasoning_effort if saved else "")

    emb_url = _normalize_url(payload.embedding_base_url) or (
        saved.embedding_base_url if saved else None
    )
    emb_model = (payload.embedding_model or "").strip() or (
        saved.embedding_model if saved else None
    )
    emb_key = (
        (payload.embedding_api_key or "").strip()
        or (
            decrypt_secret(saved.encrypted_embedding_api_key)
            if saved and saved.encrypted_embedding_api_key
            else None
        )
        or chat_key
    )
    emb_dim = payload.embedding_dimension or (saved.embedding_dimension if saved else 1024)

    rerank_url = _normalize_url(payload.rerank_base_url) or (saved.rerank_base_url if saved else None)
    rerank_model = (payload.rerank_model or "").strip() or (saved.rerank_model if saved else None)
    rerank_key = (
        (payload.rerank_api_key or "").strip()
        or (
            decrypt_secret(saved.encrypted_rerank_api_key)
            if saved and saved.encrypted_rerank_api_key
            else None
        )
        or chat_key
    )

    chat_res, emb_res, rerank_res = await asyncio.gather(
        _probe_chat(chat_url, chat_model, chat_key, reasoning),
        _probe_embedding(emb_url, emb_model, emb_key, emb_dim),
        _probe_rerank(rerank_url, rerank_model, rerank_key),
    )

    probes = [p for p in (chat_res, emb_res, rerank_res) if p.configured]
    overall_ok = bool(probes) and all(p.ok is True for p in probes)
    summary = (
        "所有已配置模型连通校验通过"
        if overall_ok
        else "；".join(p.detail for p in probes if p.ok is False) or "请至少配置对话或向量模型端点"
    )
    if saved is not None:
        saved.last_test_status = "passed" if overall_ok else "failed"
        saved.last_tested_at = datetime.now(UTC)
        saved.last_test_message = summary[:500]
        await session.flush()

    return ModelConnectivityTestResponse(
        ok=overall_ok,
        summary=summary,
        chat=chat_res,
        embedding=emb_res,
        rerank=rerank_res,
    )


async def get_redaction_policy_view(session: AsyncSession, tenant_id: str) -> RedactionPolicyView:
    row = await session.scalar(
        select(TenantRedactionPolicy).where(TenantRedactionPolicy.tenant_id == tenant_id)
    )
    if not row:
        defaults = default_redaction_policy()
        return RedactionPolicyView(**defaults, updated_at=None)
    return RedactionPolicyView(
        enabled=row.enabled,
        mask_sql_results=row.mask_sql_results,
        mask_document_ingestion=row.mask_document_ingestion,
        pseudonymize_for_llm=getattr(row, "pseudonymize_for_llm", True),
        ingestion_dlp_action=getattr(row, "ingestion_dlp_action", "mask") or "mask",
        block_prompt_injection=getattr(row, "block_prompt_injection", True),
        rules={**default_redaction_policy()["rules"], **dict(row.rules or {})},
        custom_sensitive_columns=list(row.custom_sensitive_columns or []),
        custom_patterns=list(row.custom_patterns or []),
        updated_at=row.updated_at,
    )


async def upsert_redaction_policy(
    session: AsyncSession, tenant_id: str, user_id: str, payload: RedactionPolicyPayload
) -> RedactionPolicyView:
    try:
        validate_custom_patterns([item.model_dump() for item in payload.custom_patterns])
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)
        ) from exc
    row = await session.scalar(
        select(TenantRedactionPolicy).where(TenantRedactionPolicy.tenant_id == tenant_id)
    )
    cols = [c.strip() for c in payload.custom_sensitive_columns if c.strip()]
    patterns = [item.model_dump() for item in payload.custom_patterns]
    if row is None:
        row = TenantRedactionPolicy(
            tenant_id=tenant_id,
            enabled=payload.enabled,
            mask_sql_results=payload.mask_sql_results,
            mask_document_ingestion=payload.mask_document_ingestion,
            pseudonymize_for_llm=payload.pseudonymize_for_llm,
            ingestion_dlp_action=payload.ingestion_dlp_action,
            block_prompt_injection=payload.block_prompt_injection,
            rules=dict(payload.rules),
            custom_sensitive_columns=cols,
            custom_patterns=patterns,
            updated_by=user_id,
        )
        session.add(row)
    else:
        row.enabled = payload.enabled
        row.mask_sql_results = payload.mask_sql_results
        row.mask_document_ingestion = payload.mask_document_ingestion
        row.pseudonymize_for_llm = payload.pseudonymize_for_llm
        row.ingestion_dlp_action = payload.ingestion_dlp_action
        row.block_prompt_injection = payload.block_prompt_injection
        row.rules = dict(payload.rules)
        row.custom_sensitive_columns = cols
        row.custom_patterns = patterns
        row.updated_by = user_id
    await session.flush()
    await session.refresh(row)
    return await get_redaction_policy_view(session, tenant_id)
