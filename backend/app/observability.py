import logging
import re
from contextlib import contextmanager
from functools import lru_cache
from importlib.util import find_spec
from typing import Any
from urllib.parse import urlsplit

from opentelemetry import trace
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from prometheus_client import Counter, Histogram

from app.core.config import get_settings

HTTP_REQUESTS = Counter(
    "supplymind_http_requests_total",
    "Total HTTP requests handled by the API",
    ("method", "path", "status"),
)
HTTP_REQUEST_DURATION = Histogram(
    "supplymind_http_request_duration_seconds",
    "HTTP request duration in seconds",
    ("method", "path"),
)
AGENT_RUNS = Counter(
    "supplymind_agent_runs_total",
    "Agent runs by route and terminal status",
    ("route", "status"),
)
AGENT_SUBAGENT_DURATION = Histogram(
    "supplymind_agent_subagent_duration_seconds",
    "Subagent execution latency",
    ("agent", "status"),
)
AGENT_FALLBACKS = Counter(
    "supplymind_agent_fallbacks_total",
    "Agent degradation and fallback decisions",
    ("stage", "fallback"),
)
RAG_STAGE_DURATION = Histogram(
    "supplymind_rag_stage_duration_seconds",
    "Advanced RAG stage latency",
    ("stage",),
)
MCP_TOOL_CALLS = Counter(
    "supplymind_mcp_tool_calls_total",
    "MCP tool calls by tool and status",
    ("tool", "status"),
)
MODEL_TOKENS = Counter(
    "supplymind_model_tokens_total",
    "Estimated model tokens emitted or consumed",
    ("model", "direction"),
)

_configured = False


def get_langfuse_status() -> dict:
    settings = get_settings()
    configured = bool(settings.langfuse_public_key and settings.langfuse_secret_key)
    installed = find_spec("langfuse") is not None
    try:
        hostname = urlsplit(settings.langfuse_host or "").hostname if configured else None
    except ValueError:
        hostname = None
    return {
        "configured": configured,
        "sdk_installed": installed,
        "enabled": configured and installed,
        "host": hostname,
        "status": ("configured" if installed else "sdk_unavailable") if configured else "disabled",
    }


_SENSITIVE_KEY = re.compile(
    r"(?:secret|password|passwd|api_key|credential|authorization|access_token|refresh_token)",
    re.I,
)
_SENSITIVE_VALUE = re.compile(
    r"(Bearer\s+[A-Za-z0-9._\-]+|(?:sk|pk)-[A-Za-z0-9\-_]{8,}|://[^:\s/]+:[^@\s/]+@)",
    re.I,
)


def _mask_langfuse_data(*, data: Any = None, **_: Any) -> Any:
    if isinstance(data, dict):
        return {
            k: ("[redacted]" if _SENSITIVE_KEY.search(str(k)) else _mask_langfuse_data(data=v))
            for k, v in data.items()
        }
    if isinstance(data, list):
        return [_mask_langfuse_data(data=item) for item in data]
    if isinstance(data, str):
        return _SENSITIVE_VALUE.sub("[redacted]", data)
    return data


@lru_cache(maxsize=1)
def _langfuse_client(public_key, secret_key, host):
    from langfuse import Langfuse

    return Langfuse(
        public_key=public_key,
        secret_key=secret_key,
        base_url=host or None,
        environment=get_settings().env,
        mask=_mask_langfuse_data,
        tracer_provider=TracerProvider(resource=Resource.create({"service.name": "supplymind-agent"})),
    )


def create_langgraph_callbacks() -> list:
    settings = get_settings()
    if not get_langfuse_status()["enabled"]:
        return []
    try:
        from langfuse.langchain import CallbackHandler

        _langfuse_client(
            settings.langfuse_public_key, settings.langfuse_secret_key, settings.langfuse_host
        )
        return [CallbackHandler(public_key=settings.langfuse_public_key, update_trace=True)]
    except Exception as exc:
        logging.getLogger(__name__).warning(
            "Langfuse callback unavailable (%s)", type(exc).__name__
        )
        return []


def flush_langfuse() -> None:
    settings = get_settings()
    if not get_langfuse_status()["enabled"]:
        return
    try:
        client = _langfuse_client(
            settings.langfuse_public_key, settings.langfuse_secret_key, settings.langfuse_host
        )
        client.flush()
    except Exception as exc:
        logging.getLogger(__name__).warning(
            "Langfuse flush failed (%s)", type(exc).__name__
        )



def configure_telemetry(service_name: str) -> None:
    global _configured
    if _configured:
        return
    endpoint = get_settings().otel_exporter_otlp_endpoint
    if not endpoint:
        _configured = True
        return
    from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter

    provider = TracerProvider(
        resource=Resource.create(
            {
                "service.name": service_name,
                "service.version": "0.1.0",
                "deployment.environment": get_settings().env,
            }
        )
    )
    provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter(endpoint=endpoint)))
    trace.set_tracer_provider(provider)
    _configured = True


@contextmanager
def genai_span(name: str, attributes: dict[str, Any] | None = None):
    with trace.get_tracer("supplymind.genai").start_as_current_span(name) as span:
        for key, value in (attributes or {}).items():
            if value is not None:
                span.set_attribute(key, value)
        try:
            yield span
        except Exception as exc:
            span.record_exception(exc)
            span.set_status(trace.Status(trace.StatusCode.ERROR, type(exc).__name__))
            raise
