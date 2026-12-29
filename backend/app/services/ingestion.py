from datetime import UTC, datetime
from time import monotonic

from sqlalchemy import and_, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.runtime_context import (
    bind_tenant_runtime,
    get_tenant_model_override,
    set_tenant_model_override,
)
from app.db import set_tenant_context
from app.models import (
    Chunk,
    ChunkTerm,
    Document,
    DocumentVersion,
    IngestionTask,
    KnowledgeBase,
    KnowledgeCorpusStat,
)
from app.modules.knowledge.repository import active_chunk_conditions
from app.modules.media.extraction import MediaExtraction, MediaPart, extract_media
from app.rag.ranking import term_frequencies
from app.services.audit import audit
from app.services.knowledge import (
    SOURCE_UNAVAILABLE,
    chunk_text,
    classify_document,
    document_source_path,
)
from app.services.llm import OpenAICompatibleClient, effective_llm_settings
from app.services.redaction import is_local_model_url as _is_local_model_url
from app.services.redaction import redact_text, resolve_redaction_policy

MEDIA_INGESTION_TASK = "supplymind.media.ingest"
TEXT_INGESTION_TASK = "supplymind.documents.ingest"
MEDIA_INGESTION_REQUESTED = "document.media_ingestion_requested"
TEXT_INGESTION_REQUESTED = "document.ingestion_requested"


def _chunk_specs(extracted: MediaExtraction, version: int) -> tuple[list, list]:
    parents = []
    children = []
    for part in extracted.parts:
        preserve_lines = bool(part.location.get("table"))
        for _, text, span in chunk_text(
            part.text, size=2400, overlap=240, preserve_lines=preserve_lines
        ):
            ordinal = len(parents)
            location = {**part.location, **span, "version": version}
            if "page_count" in extracted.metadata:
                location["page_count"] = extracted.metadata["page_count"]
            parents.append((ordinal, text, location))
            for child_ordinal, value, child_span in chunk_text(
                text, size=600, overlap=80, preserve_lines=preserve_lines
            ):
                children.append(
                    (
                        ordinal,
                        child_ordinal,
                        value,
                        {
                            **location,
                            "parent_ordinal": ordinal,
                            "child_ordinal": child_ordinal,
                            "start": span["start"] + child_span["start"],
                            "end": span["start"] + child_span["end"],
                        },
                    )
                )
    return parents, children


async def _embed_chunks(session: AsyncSession, children: list) -> list[list[float]]:
    if not children:
        return []
    settings = effective_llm_settings()
    client = OpenAICompatibleClient()
    vectors = []
    for start in range(0, len(children), 32):
        texts = [item[2] for item in children[start : start + 32]]
        batch = await client.embed(texts)
        if len(batch) != len(texts):
            raise ValueError("Embedding model did not return one vector per chunk")
        if session.get_bind().dialect.name == "postgresql" and any(
            len(vector) != settings.embedding_dimension for vector in batch
        ):
            raise ValueError(
                f"Embedding vectors must match configured dimension {settings.embedding_dimension}"
            )
        vectors.extend(batch)
    return vectors


async def _publish_index(
    session: AsyncSession,
    document: Document,
    parents: list,
    children: list,
    vectors: list[list[float]],
    metadata: dict,
) -> None:
    # Serialize publication for the corpus and keep all mutations in a savepoint.
    # If a database write fails, the caller can still commit the failed task state.
    async with session.begin_nested():
        await session.execute(
            select(KnowledgeBase.id)
            .where(
                KnowledgeBase.id == document.knowledge_base_id,
                KnowledgeBase.tenant_id == document.tenant_id,
            )
            .with_for_update()
        )
        await session.execute(
            update(Chunk)
            .where(
                Chunk.tenant_id == document.tenant_id,
                Chunk.document_id == document.id,
                Chunk.document_version == document.version,
                Chunk.is_current.is_(True),
            )
            .values(is_current=False)
        )
        common = {
            "tenant_id": document.tenant_id,
            "document_id": document.id,
            "document_version": document.version,
        }
        parent_chunks = [
            Chunk(
                **common,
                level="parent",
                ordinal=ordinal,
                text=text,
                location=location,
                token_count=term_frequencies(text)[1],
            )
            for ordinal, text, location in parents
        ]
        session.add_all(parent_chunks)
        await session.flush()
        terms: list[tuple[Chunk, dict]] = []
        for (parent_ordinal, ordinal, value, location), vector in zip(
            children, vectors, strict=True
        ):
            frequencies, token_count = term_frequencies(value)
            chunk = Chunk(
                **common,
                parent_chunk_id=parent_chunks[parent_ordinal].id,
                level="child",
                ordinal=parent_ordinal * 10_000 + ordinal,
                text=value,
                token_count=token_count,
                location=location,
                embedding=vector,
            )
            session.add(chunk)
            terms.append((chunk, frequencies))
        await session.flush()
        session.add_all(
            ChunkTerm(
                tenant_id=document.tenant_id,
                knowledge_base_id=document.knowledge_base_id,
                chunk_id=chunk.id,
                term=term,
                term_frequency=count,
                document_length=chunk.token_count,
            )
            for chunk, frequencies in terms
            for term, count in frequencies.items()
        )
        versions = await session.scalars(
            select(DocumentVersion).where(
                DocumentVersion.tenant_id == document.tenant_id,
                DocumentVersion.document_id == document.id,
                DocumentVersion.version == document.version,
            )
        )
        for version in versions:
            version.media_metadata = metadata
        child_count, average_length = (
            await session.execute(
                select(func.count(Chunk.id), func.avg(Chunk.token_count))
                .join(Document, Chunk.document_id == Document.id)
                .where(
                    Chunk.tenant_id == document.tenant_id,
                    Chunk.level == "child",
                    Chunk.is_current.is_(True),
                    Document.knowledge_base_id == document.knowledge_base_id,
                    Document.is_archived.is_(False),
                    or_(
                        and_(
                            Document.id == document.id,
                            Chunk.document_version == document.version,
                        ),
                        and_(Document.id != document.id, *active_chunk_conditions()),
                    ),
                )
            )
        ).one()
        corpus = await session.scalar(
            select(KnowledgeCorpusStat).where(
                KnowledgeCorpusStat.tenant_id == document.tenant_id,
                KnowledgeCorpusStat.knowledge_base_id == document.knowledge_base_id,
            )
        )
        if corpus is None:
            corpus = KnowledgeCorpusStat(
                tenant_id=document.tenant_id,
                knowledge_base_id=document.knowledge_base_id,
                index_version=1,
            )
            session.add(corpus)
        else:
            corpus.index_version += 1
        corpus.child_chunk_count = int(child_count or 0)
        corpus.average_document_length = float(average_length or 0)


async def _lock_ingestion_claim(
    session: AsyncSession, task: IngestionTask, document: Document, attempt: int
) -> bool:
    await set_tenant_context(session, task.tenant_id)
    claimed_task = await session.scalar(
        select(IngestionTask)
        .where(IngestionTask.id == task.id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if not claimed_task or claimed_task.status != "processing" or claimed_task.attempts != attempt:
        return False
    claimed_document = await session.scalar(
        select(Document)
        .where(
            Document.id == document.id,
            Document.tenant_id == task.tenant_id,
        )
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if claimed_document and claimed_document.version == claimed_task.document_version:
        return True
    claimed_task.status = "cancelled"
    claimed_task.error_message = "文档已删除或版本已经变更"
    claimed_task.finished_at = datetime.now(UTC)
    return False


async def process_ingestion(
    session: AsyncSession, task: IngestionTask, document: Document, *, durable_claim: bool = False
) -> None:
    """Compute before publication and preserve prior chunk IDs for issued references."""
    if task.status != "queued":
        return
    if task.document_version is not None and task.document_version != document.version:
        task.status = "cancelled"
        task.error_message = "文档版本已经变更"
        task.finished_at = datetime.now(UTC)
        return
    started = monotonic()
    task.document_version = document.version
    task.status = "processing"
    task.attempts += 1
    task.started_at = datetime.now(UTC)
    task.finished_at = None
    document.status = "processing"
    await session.flush()
    attempt = task.attempts
    if durable_claim:
        await session.commit()
    owns_claim = not durable_claim
    try:
        source = document_source_path(document.source_path, document.content_sha256)
        if source is None:
            raise FileNotFoundError(SOURCE_UNAVAILABLE)
        await bind_tenant_runtime(session, document.tenant_id)
        extracted = await extract_media(
            source, document.filename, document.content_type
        )
        if not extracted.parts and extracted.metadata["kind"] != "text":
            raise ValueError("未提取到可索引的文字、语音或视觉内容")
        redaction_policy = resolve_redaction_policy()
        prior_override = get_tenant_model_override()
        local_override_applied = False
        if redaction_policy["enabled"] and redaction_policy["mask_document_ingestion"]:
            redaction_counts: dict[str, int] = {}
            masked_parts: list[MediaPart] = []
            for part in extracted.parts:
                clean_text, redaction_counts = redact_text(
                    part.text, policy=redaction_policy, stats=redaction_counts
                )
                masked_parts.append(MediaPart(text=clean_text, location=part.location))
            extracted.parts = masked_parts
            total_hits = sum(redaction_counts.values())
            dlp_action = redaction_policy.get("ingestion_dlp_action", "mask")
            sample_preview = " ".join(item.text for item in masked_parts[:2])[:180]
            if total_hits > 0:
                if dlp_action == "block":
                    extracted.metadata = {
                        **extracted.metadata,
                        "redaction": {
                            "applied": True,
                            "action": "blocked",
                            "total": total_hits,
                            "counts": redaction_counts,
                        },
                    }
                    document.media_metadata = extracted.metadata
                    await audit(
                        session,
                        document.tenant_id,
                        document.created_by,
                        "dlp.document_blocked",
                        "document",
                        document.id,
                        {
                            "filename": document.filename,
                            "hits": redaction_counts,
                            "total_hits": total_hits,
                            "sample_preview": sample_preview,
                        },
                    )
                    raise ValueError(
                        f"触发 DLP 阻断策略：文档包含敏感信息或注入风险（共 {total_hits} 处），已拦截入库"
                    )
                if dlp_action == "local_only":
                    eff_emb = effective_llm_settings()
                    if not _is_local_model_url(eff_emb.embedding_base_url):
                        env_settings = get_settings()
                        if _is_local_model_url(env_settings.embedding_base_url):
                            set_tenant_model_override(
                                {
                                    **(prior_override or {}),
                                    "embedding_base_url": env_settings.embedding_base_url,
                                    "embedding_model": env_settings.embedding_model,
                                    "embedding_api_key": env_settings.embedding_api_key,
                                    "embedding_dimension": env_settings.embedding_dimension,
                                }
                            )
                            local_override_applied = True
                        else:
                            await audit(
                                session,
                                document.tenant_id,
                                document.created_by,
                                "dlp.document_blocked",
                                "document",
                                document.id,
                                {
                                    "filename": document.filename,
                                    "hits": redaction_counts,
                                    "reason": "local_only_no_local_embedding",
                                },
                            )
                            raise ValueError(
                                "触发本地模型分流策略：含敏文档禁止送往外部云端 Embedding 模型"
                            )
                    await audit(
                        session,
                        document.tenant_id,
                        document.created_by,
                        "dlp.local_route_enforced",
                        "document",
                        document.id,
                        {"filename": document.filename, "hits": redaction_counts},
                    )
                audit_action = (
                    "dlp.prompt_injection_detected"
                    if redaction_counts.get("prompt_injection", 0) > 0 and len(redaction_counts) == 1
                    else "dlp.document_masked"
                )
                await audit(
                    session,
                    document.tenant_id,
                    document.created_by,
                    audit_action,
                    "document",
                    document.id,
                    {
                        "filename": document.filename,
                        "hits": redaction_counts,
                        "total_hits": total_hits,
                        "action": dlp_action,
                        "sample_preview": sample_preview,
                    },
                )
            extracted.metadata = {
                **extracted.metadata,
                "redaction": {
                    "applied": True,
                    "action": dlp_action if total_hits > 0 else "clean",
                    "total": total_hits,
                    "counts": redaction_counts,
                },
            }
        else:
            extracted.metadata = {
                **extracted.metadata,
                "redaction": {"applied": False, "action": "disabled", "total": 0, "counts": {}},
            }
        parents, children = _chunk_specs(extracted, document.version)
        try:
            vectors = await _embed_chunks(session, children)
        finally:
            if local_override_applied:
                set_tenant_model_override(prior_override)
        if durable_claim:
            owns_claim = await _lock_ingestion_claim(session, task, document, attempt)
            if not owns_claim:
                return
        await _publish_index(session, document, parents, children, vectors, extracted.metadata)
        document.indexed_version = document.version
        document.media_metadata = extracted.metadata
        sample = " ".join(item.text for item in extracted.parts[:20])[:8000]
        document.category = classify_document(document.filename, sample)
        if sample:
            document.language = (
                "zh" if any("\u4e00" <= char <= "\u9fff" for char in sample) else "en"
            )
        document.embedding_model = effective_llm_settings().embedding_model if vectors else None
        document.embedding_dimension = len(vectors[0]) if vectors else None
        document.status = "completed"
        document.error_message = None
        task.status = "completed"
        task.error_message = None
        task.dead_letter = False
        task.next_retry_at = None
    except Exception as exc:
        if durable_claim and not owns_claim:
            owns_claim = await _lock_ingestion_claim(session, task, document, attempt)
            if not owns_claim:
                return
        document.status = "failed"
        document.error_message = str(exc)[:500]
        task.status = "failed"
        task.error_message = document.error_message
        task.dead_letter = task.attempts >= task.max_attempts
        raise
    finally:
        if owns_claim:
            task.elapsed_ms = int((monotonic() - started) * 1000)
            task.finished_at = datetime.now(UTC)
