import hashlib
import re
from collections.abc import Iterable
from pathlib import Path

from app.core.config import get_settings

SOURCE_UNAVAILABLE = "文档原件不可用，请检查 API 与 worker 的文档共享卷，或重新上传原件后重试。"


def document_source_path(stored_path: str | None, digest: str | None) -> Path | None:
    """Find the original by its stored location or its content key on the current volume."""
    if digest and re.fullmatch(r"[0-9a-f]{64}", digest):
        mounted = Path(get_settings().document_directory) / digest
        if mounted.is_file():
            return mounted
    if stored_path:
        stored = Path(stored_path)
        if stored.is_file():
            return stored
    return None


class KnowledgeError(ValueError):
    pass


ALLOWED_TYPES = {
    "text/plain": "txt",
    "text/markdown": "md",
    "application/octet-stream": "txt",
    "application/pdf": "pdf",
}


def classify_document(filename: str, text: str) -> str:
    haystack = f"{filename} {text[:8000]}".lower()
    if any(keyword in haystack for keyword in ("指标", "公式", "口径", "metric", "kpi")):
        return "metric_definition"
    if any(keyword in haystack for keyword in ("制度", "规范", "policy", "compliance")):
        return "policy"
    if any(keyword in haystack for keyword in ("流程", "作业", "步骤", "process", "procedure")):
        return "process"
    return "other"


def extract_text(filename: str, content_type: str, payload: bytes) -> tuple[str, dict]:
    suffix = filename.lower().rsplit(".", 1)[-1] if "." in filename else ""
    if content_type == "application/pdf" or suffix == "pdf":
        import io

        from pypdf import PdfReader

        try:
            pages = [page.extract_text() or "" for page in PdfReader(io.BytesIO(payload)).pages]
        except Exception as exc:  # pragma: no cover - parser-specific failure
            raise KnowledgeError("Unable to parse PDF document") from exc
        return "\n\n".join(pages), {"page_count": len(pages)}
    if content_type not in ALLOWED_TYPES and suffix not in {"txt", "md", "markdown"}:
        raise KnowledgeError("Only PDF, Markdown, and TXT documents are supported")
    try:
        return payload.decode("utf-8"), {}
    except UnicodeDecodeError as exc:
        raise KnowledgeError("Document must be UTF-8 encoded") from exc


def chunk_text(
    text: str, size: int = 1200, overlap: int = 120, *, preserve_lines: bool = False
) -> Iterable[tuple[int, str, dict]]:
    normalized = (
        "\n".join(" ".join(line.split()) for line in text.splitlines()).strip()
        if preserve_lines
        else " ".join(text.split())
    )
    if not normalized:
        return
    if overlap >= size:
        raise ValueError("overlap must be smaller than size")
    ordinal = 0
    start = 0
    while start < len(normalized):
        end = min(start + size, len(normalized))
        chunk = normalized[start:end].strip()
        if chunk:
            yield ordinal, chunk, {"start": start, "end": end}
            ordinal += 1
        if end == len(normalized):
            break
        start = end - overlap


def sha256(payload: bytes) -> str:
    return hashlib.sha256(payload).hexdigest()
