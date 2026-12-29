"""Public control-plane metadata and the policies used by the execution graph."""

import json
from contextlib import contextmanager
from contextvars import ContextVar
from importlib.metadata import version

from app.core.config import get_settings

ANALYSIS_ROLES = ["analyst", "org_admin", "platform_admin"]
MEMORY_TIERS = [
    {
        "key": key,
        "title": title,
        "scope": scope,
        "persistence": storage,
        "retention": retention,
        "description": description,
    }
    for key, title, scope, storage, retention, description in [
        (
            "working_memory",
            "工作记忆",
            "run",
            "LangGraph state",
            "运行期间",
            "保存工具输出、步骤与验证状态。",
        ),
        (
            "short_term_session",
            "会话记忆",
            "conversation/owner",
            "AnalysisRun",
            "最近四轮",
            "承接该用户同数据源与知识库的历史问答。",
        ),
        (
            "long_term_user",
            "用户长期记忆",
            "tenant/user",
            "UserMemory",
            "按用户设置保留",
            "用户启用后提取可复用的偏好与背景。",
        ),
        (
            "organization_semantic",
            "组织语义记忆",
            "tenant/source/knowledge_base",
            "KnowledgeGraph / RAG",
            "当前可见版本",
            "引用组织知识库与数据源中的可见证据。",
        ),
    ]
]
CONTEXT_MAX_CHARS = 4000
_USAGE = ContextVar("analysis_node_token_estimates", default=None)


@contextmanager
def measure_node_usage():
    counts = {"estimated_input_tokens": 0, "estimated_output_tokens": 0, "total_tokens": 0}
    token = _USAGE.set(counts)
    try:
        yield counts
    finally:
        _USAGE.reset(token)


def record_model_text(direction, content):
    """Estimate visible payload tokens when the model gateway omits provider usage."""
    counts = _USAGE.get()
    if counts is None:
        return
    content = content.model_dump() if hasattr(content, "model_dump") else content
    text = (
        content
        if isinstance(content, str)
        else json.dumps(content, default=str, ensure_ascii=False)
    )
    estimate = (len(text) + 3) // 4
    counts["estimated_" + direction + "_tokens"] += estimate
    counts["total_tokens"] += estimate


def record_reported_usage(by_model):
    counts = _USAGE.get()
    if counts is None:
        return
    for usage in by_model.values():
        for key in ("input_tokens", "output_tokens", "total_tokens"):
            counts[key] = counts.get(key, 0) + usage.get(key, 0)


async def measured_call(method, *args, **kwargs):
    record_model_text("input", (args, kwargs))
    result = await method(*args, **kwargs)
    record_model_text("output", result)
    return result


SKILL_CATALOG = [
    {
        "id": identifier,
        "name": name,
        "version": "1.0",
        "status": "active",
        "allowed_roles": roles,
        "required_tools": tools,
        "fallback_policy": fallback,
    }
    for identifier, name, tools, roles, fallback in [
        (
            "sql-analytics",
            "SQL 分析",
            ["schema.lookup", "sql.query"],
            ANALYSIS_ROLES,
            "retry_once_with_guard_feedback",
        ),
        (
            "rag-evidence",
            "知识检索",
            ["knowledge.search"],
            ANALYSIS_ROLES,
            "retain_verified_evidence",
        ),
        (
            "ontology-semantic",
            "本体校验",
            ["ontology.describe", "ontology.validate"],
            ANALYSIS_ROLES,
            "skip_unmapped_shapes",
        ),
        (
            "simulation-forecast",
            "供应商延误推演",
            ["simulations"],
            ANALYSIS_ROLES,
            "retain_input_snapshot",
        ),
        (
            "report-publisher",
            "报告发布",
            ["report.export"],
            ["org_admin", "platform_admin"],
            "require_approval",
        ),
    ]
]


def harness_overview():
    runtime = {name: version(name) for name in ("langgraph", "deepagents")}
    postgres = get_settings().database_url.startswith("postgresql")
    return {
        "memory_tiers": MEMORY_TIERS,
        "skills": SKILL_CATALOG,
        "runtime": runtime,
        "deepagents": {
            "framework": "DeepAgents + LangGraph",
            "version": runtime["deepagents"],
            "langgraph_checkpointer": "PostgreSQL" if postgres else "in-memory",
            "runtime_mode": "会话指代消解与图编排",
        },
        "context_engineering": {
            "default_budget_chars": CONTEXT_MAX_CHARS,
            "compaction_strategy": "预留当前问题，优先保留最近问答，再纳入用户记忆",
            "priority": ["question", "conversation", "memories"],
        },
        "fault_tolerance": {
            "sql_max_retries": 1,
            "verify_max_retries": 1,
            "supports_prompt_rollback": True,
            "rollback": "resynthesize_then_fail",
            "export": "human_approval",
        },
    }


def compact_context(question, history_turns, memories, max_chars=CONTEXT_MAX_CHARS):
    """Reserve the budget for the current question, then keep the most recent history that fits."""
    if max_chars < 0:
        raise ValueError("Context budget must be nonnegative")
    turns = []
    pairs = []
    for turn in history_turns:
        if isinstance(turn, str):
            turns.append(turn)
            pairs.append(None)
        else:
            q = turn["question"] if isinstance(turn, dict) else turn.question
            result = turn.get("result") if isinstance(turn, dict) else turn.result
            answer = str((result or {}).get("direct_answer") or "")
            turns.append(f"上轮问题：{q}\n上轮回答：{answer}")
            pairs.append((q, answer))
    raw = len(question) + sum(map(len, turns)) + sum(len(m["content"]) for m in memories)
    question = question[:max_chars]
    available = max_chars - len(question)
    kept = []
    resolver_turns = []
    for turn, pair in reversed(list(zip(turns, pairs, strict=True))):
        if available <= 0:
            break
        value = turn[:available]
        kept.append(value)
        if pair:
            question_part, answer_part = pair
            q = question_part[: max(0, len(value) - len("上轮问题："))]
            a = answer_part[: max(0, len(value) - len(q) - len("上轮问题：\n上轮回答："))]
            if q:
                resolver_turns.append({"question": q, "result": {"direct_answer": a}})
        available -= len(value)
    retained_memories = []
    for memory in memories:
        if available <= 0:
            break
        value = memory["content"][:available]
        retained_memories.append({**memory, "content": value})
        available -= len(value)
    size = len(question) + sum(map(len, kept)) + sum(len(m["content"]) for m in retained_memories)
    return {
        "question": question,
        "turns": kept[::-1],
        "memories": retained_memories,
        "resolver_turns": resolver_turns[::-1],
        "metrics": {
            "raw_chars": raw,
            "compressed_chars": size,
            "reduction_pct": round(100 * (raw - size) / raw, 2) if raw else 0,
            "turns_kept": len(kept),
            "memory_count": len(retained_memories),
            "max_chars": max_chars,
        },
    }


# IDs correspond to graph trace node names, including each parallel worker separately.
NODE_POLICY = {
    "context_loader": ("think", []),
    "router": ("think", []),
    "data_analysis": ("act", ["sql-analytics"]),
    "knowledge_research": ("act", ["rag-evidence"]),
    "synthesis_agent": ("observe", []),
    "answer_verifier": ("verify", []),
    "approval_gate": ("verify", []),
    "complete": ("verify", []),
    "simulation_explanation": ("observe", ["simulation-forecast"]),
}


NODE_TITLES = {
    "context_loader": "加载会话上下文",
    "router": "选择分析路径",
    "data_analysis": "查询业务数据",
    "knowledge_research": "检索知识证据",
    "synthesis_agent": "综合分析结果",
    "answer_verifier": "校验答案",
    "approval_gate": "等待人工审批",
    "complete": "完成分析",
    "simulation_explanation": "解读推演结果",
}


def build_execution_plan(question, route):
    nodes = ["context_loader", "router"]
    if route in {"data", "hybrid"}:
        nodes.append("data_analysis")
    if route in {"knowledge", "hybrid"}:
        nodes.append("knowledge_research")
    nodes.extend(["synthesis_agent", "answer_verifier", "complete"])
    return {
        "question": question,
        "route": route,
        "todo_list": [
            {
                "id": node,
                "title": NODE_TITLES[node],
                "phase": NODE_POLICY[node][0],
                "skills": NODE_POLICY[node][1],
                "status": "pending",
                "detail": "",
            }
            for node in nodes
        ],
    }


def update_todo(todo_list, todo_id, status, detail=""):
    if status not in {"pending", "running", "completed", "failed"}:
        raise ValueError("Unknown todo status")
    if not any(item["id"] == todo_id for item in todo_list):
        raise ValueError("Unknown todo ID")
    return [
        {**item, "status": status, "detail": detail} if item["id"] == todo_id else item
        for item in todo_list
    ]
