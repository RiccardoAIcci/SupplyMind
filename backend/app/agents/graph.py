"""State-driven Handoffs, Router and tool-like Subagent execution."""

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from time import perf_counter
from typing import Any

from langgraph.errors import GraphInterrupt
from langgraph.graph import END, START, StateGraph
from langgraph.types import Send, interrupt
from pydantic import BaseModel, Field

from app.agents.harness import (
    NODE_POLICY,
    NODE_TITLES,
    build_execution_plan,
    measure_node_usage,
    update_todo,
)
from app.agents.middleware import DynamicAgentMiddleware
from app.agents.state import AgentRoute, SupplyMindState

RouterHandler = Callable[[str], Awaitable[tuple[AgentRoute, float]]]
SubagentHandler = Callable[[str, SupplyMindState], Awaitable[dict[str, Any]]]
SynthesisHandler = Callable[[SupplyMindState], Awaitable[dict[str, Any]]]
VerificationHandler = Callable[[SupplyMindState], Awaitable[tuple[bool, str | None, str | None]]]


@dataclass
class AgentServices:
    run_subagent: SubagentHandler
    synthesize: SynthesisHandler
    route: RouterHandler | None = None
    verify: VerificationHandler | None = None
    middleware: DynamicAgentMiddleware | None = None
    progress: Callable[[str, dict], Awaitable[None]] | None = None
    prepare_context: Callable[[], Awaitable[dict]] | None = None


class SubagentToolInput(BaseModel):
    question: str = Field(min_length=2, max_length=4000)
    data_source_id: str | None = None
    knowledge_base_id: str | None = None


def _heuristic_route(question: str) -> tuple[AgentRoute, float]:
    lowered = question.lower()
    data_terms = ("统计", "趋势", "同比", "环比", "多少", "sql", "订单", "工厂", "数量", "金额")
    knowledge_terms = ("口径", "定义", "制度", "规范", "为什么", "知识库", "依据")
    data = any(term in lowered for term in data_terms)
    knowledge = any(term in lowered for term in knowledge_terms)
    if data and knowledge:
        return "hybrid", 0.9
    if data:
        return "data", 0.82
    if knowledge:
        return "knowledge", 0.82
    return "hybrid", 0.55


def _step_trace(started: float, node: str, **details: Any) -> dict:
    return {"node": node, **details, "elapsed_ms": max(1, int((perf_counter() - started) * 1000))}


def build_enterprise_graph(services: AgentServices, *, checkpointer=None, store=None):
    middleware = services.middleware or DynamicAgentMiddleware()

    async def load_context(state: SupplyMindState) -> dict:
        started = perf_counter()
        context = middleware.resolve(
            "router", state.get("role", "viewer"), state.get("memories", [])
        )
        prepared = await services.prepare_context() if services.prepare_context else {}
        return {
            **prepared,
            "trace": [_step_trace(started, "context_loader", prompt_version=context.prompt_version)],
            "messages": [{"role": "user", "content": state["question"]}],
            "attempts": {"verification": 0},
        }

    async def router(state: SupplyMindState) -> dict:
        started = perf_counter()
        route, confidence = (
            await services.route(state["question"])
            if services.route
            else _heuristic_route(state["question"])
        )
        selected = {
            "data": ["data_analysis"],
            "knowledge": ["knowledge_research"],
            "hybrid": ["data_analysis", "knowledge_research"],
            "unsupported": [],
        }[route]
        return {
            "route": route,
            "route_confidence": confidence,
            "selected_subagents": selected,
            "trace": [
                _step_trace(started, "router", route=route, confidence=confidence, handoff=selected)
            ],
        }

    def dispatch(state: SupplyMindState):
        if state.get("route") == "unsupported":
            return "synthesize"
        return [
            Send("subagent", {**state, "selected_subagents": [name]})
            for name in state["selected_subagents"]
        ]

    async def subagent(state: SupplyMindState) -> dict:
        started = perf_counter()
        name = state["selected_subagents"][0]
        context = middleware.resolve(
            "data" if name == "data_analysis" else "knowledge",
            state.get("role", "viewer"),
            state.get("memories", []),
        )
        result = await services.run_subagent(name, state)
        return {
            "subagent_results": [{"agent": name, **result}],
            "citations": result.get("citations", []),
            "trace": [
                _step_trace(
                    started, name,
                    status="failed" if result.get("error") else "completed",
                    prompt_version=result.get("prompt_version") or context.prompt_version,
                    handoff="synthesize",
                    **(
                        {"retrieval_trace": result["retrieval_trace"]}
                        if result.get("retrieval_trace")
                        else {}
                    ),
                )
            ],
        }

    async def synthesize(state: SupplyMindState) -> dict:
        started = perf_counter()
        answer = await services.synthesize(state)
        return {
            "answer": answer,
            "requires_approval": bool(answer.get("requires_approval", False)),
            "trace": [_step_trace(started, "synthesis_agent", handoff="verifier")],
        }

    async def verify(state: SupplyMindState) -> dict:
        started = perf_counter()
        if services.verify:
            verified, error, retry_target = await services.verify(state)
        else:
            answer = state.get("answer") or {}
            verified = bool(answer.get("direct_answer"))
            error = None if verified else "answer_missing"
            retry_target = "synthesize" if not verified else None
        attempts = dict(state.get("attempts", {}))
        attempts["verification"] = attempts.get("verification", 0) + (0 if verified else 1)
        return {
            "verified": verified,
            "verification_error": error,
            "retry_target": retry_target,
            "attempts": attempts,
            "trace": [_step_trace(started, "answer_verifier", verified=verified, error=error)],
        }

    def after_verify(state: SupplyMindState) -> str:
        if not state.get("verified") and state.get("attempts", {}).get("verification", 0) < 2:
            return state.get("retry_target") or "synthesize"
        if state.get("requires_approval"):
            return "approval_gate"
        return "complete"

    async def approval_gate(state: SupplyMindState) -> dict:
        started = perf_counter()
        decision = interrupt(
            {
                "run_id": state.get("run_id"),
                "reason": "side_effect_tool",
                "answer": state.get("answer", {}),
            }
        )
        approved = bool(isinstance(decision, dict) and decision.get("approved"))
        return {
            "approval": decision if isinstance(decision, dict) else {"approved": approved},
            "completed": approved,
            "trace": [_step_trace(started, "approval_gate", approved=approved)],
        }

    async def complete(state: SupplyMindState) -> dict:
        started = perf_counter()
        return {
            "completed": bool(state.get("verified")),
            "trace": [_step_trace(started, "complete", verified=state.get("verified", False))],
        }

    async def emit(kind, payload):
        if services.progress:
            await services.progress(kind, payload)

    def instrument(node_name, handler):
        async def measured(state):
            name = state["selected_subagents"][0] if node_name == "subagent" else node_name
            phase, skills = NODE_POLICY[name]
            metadata = {
                "node": name,
                "title": NODE_TITLES[name],
                "message": NODE_TITLES[name],
                "phase": phase,
                "todo_id": name,
                "skills": skills,
                "context_budget": state.get("context_budget", {}),
                "trace_id": state.get("trace_id"),
                "token_usage": {},
            }
            await emit("todo_updated", {"id": name, "status": "running", **metadata})
            for skill in skills:
                await emit("skill_loaded", {"skill_id": skill, "todo_id": name})
            started = perf_counter()
            try:
                with measure_node_usage() as usage:
                    result = await handler(state)
            except GraphInterrupt:
                raise
            except Exception as exc:
                error = _step_trace(started, name, status="failed", error_type=type(exc).__name__)
                await emit("think_act_observe", {**metadata, **error, "token_usage": usage})
                await emit("todo_updated", {"id": name, "status": "failed", "phase": phase})
                raise
            step = result["trace"][0]
            status = "failed" if step.get("verified") is False else step.get("status", "completed")
            step.update(metadata, status=status)
            step["token_usage"] = usage
            result["token_usage"] = {name: step["token_usage"]}
            result["todo_status"] = {name: status}
            if name == "router":
                plan = build_execution_plan(state["question"], result["route"])
                for key, value in {**state.get("todo_status", {}), name: status}.items():
                    if any(item["id"] == key for item in plan["todo_list"]):
                        plan["todo_list"] = update_todo(plan["todo_list"], key, value)
                result["execution_plan"] = plan
                await emit("plan_created", {"route": plan["route"], "todos": plan["todo_list"]})
            elif name == "complete" and (plan := state.get("execution_plan")):
                statuses = {**state.get("todo_status", {}), name: status}
                result["execution_plan"] = {
                    **plan,
                    "todo_list": [
                        {**item, "status": statuses.get(item["id"], item["status"])}
                        for item in plan["todo_list"]
                    ],
                }
            await emit("think_act_observe", step)
            await emit("todo_updated", {"id": name, "status": status, "phase": phase})
            return result

        return measured

    graph = StateGraph(SupplyMindState)
    graph.add_node("load_context", instrument("context_loader", load_context))
    graph.add_node("router", instrument("router", router))
    graph.add_node("subagent", instrument("subagent", subagent))
    graph.add_node("synthesize", instrument("synthesis_agent", synthesize))
    graph.add_node("verify", instrument("answer_verifier", verify))
    graph.add_node("approval_gate", instrument("approval_gate", approval_gate))
    graph.add_node("complete", instrument("complete", complete))
    graph.add_edge(START, "load_context")
    graph.add_edge("load_context", "router")
    graph.add_conditional_edges("router", dispatch, ["subagent", "synthesize"])
    graph.add_edge("subagent", "synthesize")
    graph.add_edge("synthesize", "verify")
    graph.add_conditional_edges("verify", after_verify, ["synthesize", "approval_gate", "complete"])
    graph.add_edge("approval_gate", "complete")
    graph.add_edge("complete", END)
    return graph.compile(checkpointer=checkpointer, store=store)
