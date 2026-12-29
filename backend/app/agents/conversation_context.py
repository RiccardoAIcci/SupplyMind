"""Resolve a follow-up against completed turns in its own conversation."""
import asyncio
import logging

from deepagents import create_deep_agent
from langchain.agents.middleware import wrap_model_call
from langchain_core.messages import SystemMessage
from langchain_openai import ChatOpenAI
from sqlalchemy import select

from app.core.config import get_settings
from app.models import AnalysisRun, Conversation

logger = logging.getLogger(__name__)


async def prior_turns(session, run, principal):
    if not run.created_at:
        return []
    query = (
        select(AnalysisRun).join(Conversation, Conversation.id == AnalysisRun.conversation_id)
        .where(Conversation.id == run.conversation_id, Conversation.created_by == principal.user_id,
               Conversation.tenant_id == principal.tenant_id, AnalysisRun.tenant_id == principal.tenant_id,
               AnalysisRun.data_source_id == run.data_source_id, AnalysisRun.knowledge_base_id == run.knowledge_base_id,
               AnalysisRun.status == "completed", AnalysisRun.finished_at <= run.created_at, AnalysisRun.id != run.id)
        .order_by(AnalysisRun.finished_at.desc(), AnalysisRun.id.desc()).limit(4)
    )
    return list(reversed((await session.scalars(query)).all()))


CONTEXT_INSTRUCTIONS = (
    "Rewrite the final user question in Chinese as a standalone analytics question. "
    "Resolve references using earlier turns and preserve the metric definition, period and factory. "
    "Only return the question. Never execute tools or answer it."
)


@wrap_model_call
async def context_only(request, handler):
    return await handler(request.override(tools=[], system_message=SystemMessage(content=CONTEXT_INSTRUCTIONS)))


async def resolve_followup(question, history):
    settings = get_settings()
    messages = []
    for turn in history:
        messages.extend([("user", turn.question[:1200]), ("assistant", str((turn.result or {}).get("direct_answer") or "")[:1800])])
    messages.append(("user", question))
    try:
        model = ChatOpenAI(model=settings.ai_router_model or settings.chat_model, api_key=settings.chat_api_key,
                           base_url=settings.chat_base_url, max_retries=0, timeout=45, temperature=0,
                           extra_body=({"reasoning_effort": settings.chat_reasoning_effort} if settings.chat_reasoning_effort else {}))
        # The agent only rewrites references. Data access stays in the analysis worker.
        agent = create_deep_agent(
            model=model, name="conversation_context", middleware=[context_only],
            system_prompt=CONTEXT_INSTRUCTIONS,
        )
        async with asyncio.timeout(50):
            state = await agent.ainvoke({"messages": messages}, config={"recursion_limit": 32})
        text = state["messages"][-1].text
        if text.strip():
            return text.strip()[:2000], True
    except Exception as exc:
        logger.warning("Follow-up contextualization unavailable (%s)", type(exc).__name__)
    return question, False
