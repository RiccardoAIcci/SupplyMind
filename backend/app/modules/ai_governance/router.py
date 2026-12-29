from fastapi import APIRouter, Depends, HTTPException, Response, status
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.runtime_context import bind_tenant_runtime
from app.db import get_session
from app.dependencies import require_role
from app.models import TenantModelConfig
from app.modules.ai_governance.schemas import (
    ModelConfigCreate,
    ModelConfigListResponse,
    ModelConfigUpdate,
    ModelConfigView,
    ModelConnectivityTestRequest,
    ModelConnectivityTestResponse,
    ProviderPresetView,
    RedactionPolicyPayload,
    RedactionPolicyView,
    RedactionPreviewRequest,
    RedactionPreviewResponse,
)
from app.modules.ai_governance.service import (
    PROVIDER_PRESETS,
    create_model_config,
    get_redaction_policy_view,
    list_model_configs_for_tenant,
    run_connectivity_test,
    serialize_model_config,
    update_model_config,
    upsert_redaction_policy,
)
from app.schemas import Principal
from app.services.audit import audit
from app.services.redaction import redact_rows, redact_text, validate_custom_patterns

router = APIRouter(prefix="/api/v1/ai", tags=["Hermes 框架"])


@router.get("/provider-presets", response_model=list[ProviderPresetView])
async def get_provider_presets(
    _: Principal = Depends(require_role("analyst", "org_admin", "platform_admin")),
) -> list[ProviderPresetView]:
    return PROVIDER_PRESETS


@router.get("/model-configs", response_model=ModelConfigListResponse)
async def list_model_configs(
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
) -> ModelConfigListResponse:
    return await list_model_configs_for_tenant(session, principal.tenant_id)


@router.post("/model-configs", response_model=ModelConfigView, status_code=status.HTTP_201_CREATED)
async def add_model_config(
    payload: ModelConfigCreate,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
) -> ModelConfigView:
    item = await create_model_config(session, principal.tenant_id, principal.user_id, payload)
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "ai.model_config.created",
        "tenant_model_config",
        item.id,
        {"provider": item.provider, "chat_model": item.chat_model, "active": item.is_active},
    )
    await session.commit()
    await session.refresh(item)
    return serialize_model_config(item)


@router.patch("/model-configs/{config_id}", response_model=ModelConfigView)
async def patch_model_config(
    config_id: str,
    payload: ModelConfigUpdate,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
) -> ModelConfigView:
    item = await update_model_config(session, principal.tenant_id, config_id, payload)
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "ai.model_config.updated",
        "tenant_model_config",
        item.id,
        {"provider": item.provider, "chat_model": item.chat_model},
    )
    await session.commit()
    await session.refresh(item)
    return serialize_model_config(item)


@router.post("/model-configs/{config_id}/activate", response_model=ModelConfigView)
async def activate_model_config(
    config_id: str,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
) -> ModelConfigView:
    item = await session.scalar(
        select(TenantModelConfig).where(
            TenantModelConfig.id == config_id,
            TenantModelConfig.tenant_id == principal.tenant_id,
        )
    )
    if not item:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Model config not found")
    await session.execute(
        update(TenantModelConfig)
        .where(TenantModelConfig.tenant_id == principal.tenant_id)
        .values(is_active=False)
    )
    item.is_active = True
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "ai.model_config.activated",
        "tenant_model_config",
        item.id,
        {"provider": item.provider, "chat_model": item.chat_model},
    )
    await session.commit()
    await session.refresh(item)
    await bind_tenant_runtime(session, principal.tenant_id)
    return serialize_model_config(item)


@router.post("/model-configs/use-environment", status_code=status.HTTP_200_OK)
async def revert_to_environment_models(
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
) -> dict:
    await session.execute(
        update(TenantModelConfig)
        .where(TenantModelConfig.tenant_id == principal.tenant_id)
        .values(is_active=False)
    )
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "ai.model_config.reverted_to_env",
        "tenant_model_config",
        principal.tenant_id,
        {},
    )
    await session.commit()
    await bind_tenant_runtime(session, principal.tenant_id)
    return {"active_source": "environment"}


@router.delete("/model-configs/{config_id}", status_code=status.HTTP_204_NO_CONTENT)
async def remove_model_config(
    config_id: str,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
) -> Response:
    item = await session.scalar(
        select(TenantModelConfig).where(
            TenantModelConfig.id == config_id,
            TenantModelConfig.tenant_id == principal.tenant_id,
        )
    )
    if not item:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Model config not found")
    await session.delete(item)
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "ai.model_config.deleted",
        "tenant_model_config",
        config_id,
        {"name": item.name},
    )
    await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/model-configs/test", response_model=ModelConnectivityTestResponse)
async def test_model_config_connectivity(
    payload: ModelConnectivityTestRequest,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
) -> ModelConnectivityTestResponse:
    result = await run_connectivity_test(session, principal.tenant_id, payload)
    if payload.config_id:
        await audit(
            session,
            principal.tenant_id,
            principal.user_id,
            "ai.model_config.tested",
            "tenant_model_config",
            payload.config_id,
            {"ok": result.ok, "summary": result.summary[:200]},
        )
        await session.commit()
    return result


@router.get("/redaction-policy", response_model=RedactionPolicyView)
async def read_redaction_policy(
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("analyst", "org_admin", "platform_admin")),
) -> RedactionPolicyView:
    return await get_redaction_policy_view(session, principal.tenant_id)


@router.put("/redaction-policy", response_model=RedactionPolicyView)
async def save_redaction_policy(
    payload: RedactionPolicyPayload,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("org_admin", "platform_admin")),
) -> RedactionPolicyView:
    updated = await upsert_redaction_policy(session, principal.tenant_id, principal.user_id, payload)
    await audit(
        session,
        principal.tenant_id,
        principal.user_id,
        "ai.redaction_policy.updated",
        "tenant_redaction_policy",
        principal.tenant_id,
        {
            "enabled": updated.enabled,
            "mask_sql_results": updated.mask_sql_results,
            "mask_document_ingestion": updated.mask_document_ingestion,
        },
    )
    await session.commit()
    await bind_tenant_runtime(session, principal.tenant_id)
    return updated


@router.post("/redaction-policy/preview", response_model=RedactionPreviewResponse)
async def preview_redaction(
    payload: RedactionPreviewRequest,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("analyst", "org_admin", "platform_admin")),
) -> RedactionPreviewResponse:
    if payload.policy is not None:
        try:
            validate_custom_patterns([item.model_dump() for item in payload.policy.custom_patterns])
        except ValueError as exc:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)
            ) from exc
        policy_dict = payload.policy.model_dump()
    else:
        policy_dict = (await get_redaction_policy_view(session, principal.tenant_id)).model_dump()

    hits: dict[str, int] = {}
    redacted_text_val: str | None = None
    redacted_rows_val: list[dict] | None = None
    pseudonym_map: dict[str, str] = {}
    if payload.text is not None:
        eval_policy = {**policy_dict, "enabled": True}
        redacted_text_val, hits = redact_text(payload.text, policy=eval_policy, stats=hits)
    if payload.rows is not None:
        eval_policy = {**policy_dict, "enabled": True, "mask_sql_results": True}
        redacted_rows_val, row_hits, pseudonym_map = redact_rows(
            payload.rows,
            policy=eval_policy,
            pseudonymize=bool(eval_policy.get("pseudonymize_for_llm", True)),
            return_pseudonym_map=True,
        )
        for key, count in row_hits.items():
            hits[key] = hits.get(key, 0) + count

    return RedactionPreviewResponse(
        redacted_text=redacted_text_val,
        redacted_rows=redacted_rows_val,
        pseudonym_map=pseudonym_map,
        hits=hits,
        total_hits=sum(hits.values()),
    )
