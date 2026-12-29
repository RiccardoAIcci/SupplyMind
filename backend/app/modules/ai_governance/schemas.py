from datetime import datetime
from typing import Annotated, Any, Literal

from pydantic import BaseModel, Field, StringConstraints

ConfigName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]

ProviderId = Literal[
    "ollama",
    "openai",
    "deepseek",
    "dashscope",
    "zhipu",
    "volcengine",
    "litellm",
    "custom",
]


class ProviderPresetView(BaseModel):
    id: ProviderId
    label: str
    description: str
    chat_base_url: str
    chat_model: str
    embedding_base_url: str
    embedding_model: str
    embedding_dimension: int
    requires_api_key: bool


class ModelConfigBase(BaseModel):
    name: ConfigName
    provider: ProviderId = "custom"
    chat_base_url: str | None = None
    chat_model: str | None = Field(default=None, max_length=160)
    chat_reasoning_effort: str = Field(default="", max_length=32)
    router_model: str | None = Field(default=None, max_length=160)
    answer_model: str | None = Field(default=None, max_length=160)
    embedding_base_url: str | None = None
    embedding_model: str | None = Field(default=None, max_length=160)
    embedding_dimension: int = Field(default=1024, ge=64, le=8192)
    rerank_base_url: str | None = None
    rerank_model: str | None = Field(default=None, max_length=160)

class ModelConfigCreate(ModelConfigBase):
    chat_api_key: str | None = None
    embedding_api_key: str | None = None
    rerank_api_key: str | None = None
    activate: bool = False


class ModelConfigUpdate(BaseModel):
    name: ConfigName | None = None
    provider: ProviderId | None = None
    chat_base_url: str | None = None
    chat_model: str | None = Field(default=None, max_length=160)
    chat_api_key: str | None = None
    chat_reasoning_effort: str | None = Field(default=None, max_length=32)
    router_model: str | None = Field(default=None, max_length=160)
    answer_model: str | None = Field(default=None, max_length=160)
    embedding_base_url: str | None = None
    embedding_model: str | None = Field(default=None, max_length=160)
    embedding_api_key: str | None = None
    embedding_dimension: int | None = Field(default=None, ge=64, le=8192)
    rerank_base_url: str | None = None
    rerank_model: str | None = Field(default=None, max_length=160)
    rerank_api_key: str | None = None

class ModelConfigView(ModelConfigBase):
    id: str
    is_active: bool
    has_chat_api_key: bool
    chat_api_key_masked: str | None = None
    has_embedding_api_key: bool
    embedding_api_key_masked: str | None = None
    has_rerank_api_key: bool
    rerank_api_key_masked: str | None = None
    last_test_status: str | None = None
    last_tested_at: datetime | None = None
    last_test_message: str | None = None
    created_at: datetime
    updated_at: datetime


class ModelConfigListResponse(BaseModel):
    active_source: Literal["database", "environment"]
    environment_summary: dict[str, Any]
    configs: list[ModelConfigView]


class ModelConnectivityTestRequest(BaseModel):
    config_id: str | None = None
    provider: ProviderId = "custom"
    chat_base_url: str | None = None
    chat_model: str | None = None
    chat_api_key: str | None = None
    chat_reasoning_effort: str = ""
    embedding_base_url: str | None = None
    embedding_model: str | None = None
    embedding_api_key: str | None = None
    embedding_dimension: int = Field(default=1024, ge=64, le=8192)
    rerank_base_url: str | None = None
    rerank_model: str | None = None
    rerank_api_key: str | None = None


class EndpointProbeResult(BaseModel):
    configured: bool
    ok: bool | None = None
    latency_ms: int | None = None
    model: str | None = None
    detail: str = ""
    detected_dimension: int | None = None


class ModelConnectivityTestResponse(BaseModel):
    ok: bool
    summary: str
    chat: EndpointProbeResult
    embedding: EndpointProbeResult
    rerank: EndpointProbeResult


class CustomPatternItem(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    pattern: str = Field(min_length=1, max_length=240)
    replacement: str = Field(default="[REDACTED]", max_length=120)


class RedactionPolicyPayload(BaseModel):
    enabled: bool = True
    mask_sql_results: bool = True
    mask_document_ingestion: bool = True
    pseudonymize_for_llm: bool = True
    ingestion_dlp_action: Literal["mask", "block", "local_only"] = "mask"
    block_prompt_injection: bool = True
    rules: dict[str, bool] = Field(
        default_factory=lambda: {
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
        }
    )
    custom_sensitive_columns: list[str] = Field(default_factory=list)
    custom_patterns: list[CustomPatternItem] = Field(default_factory=list)


class RedactionPolicyView(RedactionPolicyPayload):
    updated_at: datetime | None = None


class RedactionPreviewRequest(BaseModel):
    text: str | None = None
    rows: list[dict[str, Any]] | None = None
    policy: RedactionPolicyPayload | None = None


class RedactionPreviewResponse(BaseModel):
    redacted_text: str | None = None
    redacted_rows: list[dict[str, Any]] | None = None
    pseudonym_map: dict[str, str] = Field(default_factory=dict)
    hits: dict[str, int]
    total_hits: int
