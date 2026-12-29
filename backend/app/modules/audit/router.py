from datetime import datetime
from typing import NamedTuple

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_session
from app.dependencies import require_role
from app.models import AuditEvent, Membership, User
from app.modules.audit.schemas import AuditEventView
from app.modules.audit.service import count_tenant_events, get_tenant_event, get_tenant_events
from app.schemas import Principal

router = APIRouter(prefix="/api/v1", tags=["audit"])


_ACTION_LABELS = {
    "auth.login": "用户已登录",
    "auth.oidc_login": "用户通过单点登录进入系统",
    "auth.logout": "用户已退出登录",
    "auth.refresh": "已续签登录会话",
    "auth.organization_switched": "用户已切换组织",
    "organization.owner_updated": "已更新企业负责人",
    "organization.quota_updated": "已更新组织配额",
    "organization.settings_updated": "已更新组织设置",
    "member.invited": "已邀请组织成员",
    "member.invitation_created": "已创建成员邀请",
    "member.invitation_accepted": "成员已接受邀请",
    "member.invitation_resent": "已重新发送成员邀请",
    "member.invitation_revoked": "已撤销成员邀请",
    "member.role_updated": "已更新成员角色",
    "member.status_updated": "已更新成员状态",
    "member.enabled": "已启用成员",
    "member.disabled": "已停用成员",
    "agent_approval.requested": "已提交人工审批请求",
    "agent_approval.approved": "已批准外部操作",
    "agent_approval.rejected": "已拒绝外部操作",
    "agent_approval.expired": "人工审批已过期",
    "evolution.approve": "已批准候选版本",
    "evolution.reject": "已拒绝候选版本",
    "evolution.rollback": "已回滚候选版本",
    "evolution.evaluate": "已评估候选版本",
    "evolution.dataset_published": "已发布评估数据集",
    "evolution.generation_requested": "已提交候选版本生成任务",
    "evolution.generation_finished": "候选版本生成任务已结束",
    "evolution.evaluation_requested": "已提交候选版本评估任务",
    "evolution.evaluation_finished": "候选版本评估任务已结束",
    "dashboard.config_updated": "已更新供应链看板配置",
    "dashboard.refresh_queued": "已提交看板刷新任务",
    "dashboard.refreshed": "已刷新供应链看板",
    "knowledge_base.created": "已创建知识库",
    "knowledge_base.updated": "已更新知识库信息",
    "knowledge_base.deleted": "已删除知识库",
    "knowledge_base.archived": "已归档知识库",
    "knowledge_base.restored": "已恢复知识库",
    "knowledge_graph.rebuild_queued": "已提交知识图谱重建任务",
    "document.uploaded": "已上传知识文档",
    "document.ingestion_queued": "文档已进入索引队列",
    "document.ingestion_failed": "文档索引失败",
    "document.deleted": "已删除知识文档",
    "document.archived": "已归档知识文档",
    "document.restored": "已恢复知识文档",
    "knowledge.searched": "已检索知识库",
    "datasource.created": "已添加数据源",
    "datasource.schema_synced": "已同步数据源表结构",
    "datasource.schema_sync_queued": "已提交 Schema 同步任务",
    "datasource.tested": "已测试数据源连接",
    "datasource.test_failed": "数据源连接测试失败",
    "datasource.allowlist_updated": "已更新分析白名单",
    "datasource.column_classifications_updated": "已更新字段敏感分级",
    "datasource.query_executed": "已执行只读数据查询",
    "dlp.sql_redacted": "DLP 拦截并脱敏 SQL 查询结果",
    "dlp.document_masked": "DLP 扫描并脱敏知识文档",
    "dlp.document_blocked": "DLP 阻断高敏文档入库",
    "dlp.local_route_enforced": "DLP 强制敏感文档走本地向量模型",
    "dlp.prompt_injection_detected": "DLP 检出并中和提示词注入",
    "ai.model_config.created": "已新增模型接入配置",
    "ai.model_config.updated": "已更新模型接入配置",
    "ai.model_config.activated": "已切换当前启用大模型",
    "ai.model_config.reverted_to_env": "已恢复系统默认模型配置",
    "ai.model_config.deleted": "已删除模型接入配置",
    "ai.model_config.tested": "已测试大模型连通性",
    "ai.redaction_policy.updated": "已更新自动脱敏策略",
    "analysis.created": "已创建分析任务",
    "analysis.requested": "已提交分析任务",
    "analysis.retried": "已重试分析任务",
    "analysis.cancelled": "已取消分析任务",
    "analysis.executed": "已完成分析任务",
    "analysis.query_failed": "分析任务查询失败",
    "analysis.failed": "分析任务失败",
    "analysis.memory_failed": "记忆提取失败",
    "report.created": "已生成分析报告",
    "report.exported": "已导出报告",
    "report.export_queued": "已提交报告导出任务",
    "report.export_retried": "已重试报告导出",
    "report.downloaded": "已下载报告",
    "simulation.created": "已创建供应链推演",
    "simulation.explanation_requested": "已请求推演知识库解读",
    "simulation.explanation_generated": "已生成推演知识库解读",
    "simulation.explanation_failed": "推演知识库解读失败",
}


class _Actor(NamedTuple):
    role: str
    name: str
    email: str


def _summary_text(value: object) -> str | None:
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None


def _action_summary(event: AuditEvent, details: dict) -> str:
    summary = _ACTION_LABELS.get(event.action, f"已记录操作（{event.action}）")
    # Project only typed, allowlisted values from redacted details into the list preview.
    interval = details.get("refresh_interval_seconds")
    if event.action == "dashboard.config_updated" and type(interval) is int and interval > 0:
        return f"{summary}，刷新间隔 {interval} 秒"
    return summary


def _view(event: AuditEvent, actor: _Actor | None) -> AuditEventView:
    details = event.details or {}
    input_summary = _summary_text(details.get("input_summary")) or _summary_text(
        details.get("input")
    )
    result_summary = _summary_text(details.get("result_summary")) or _summary_text(
        details.get("result")
    )
    action_failed = "failed" in event.action
    failure_reason = _summary_text(details.get("failure_reason"))
    if not failure_reason and (
        action_failed
        or "reject" in event.action
        or details.get("outcome") == "failed"
        or details.get("decision") == "rejected"
    ):
        failure_reason = _summary_text(details.get("reason"))
    if not failure_reason and action_failed:
        failure_reason = _summary_text(details.get("error"))
    return AuditEventView(
        id=event.id,
        actor_id=event.actor_id,
        action=event.action,
        resource_type=event.resource_type,
        resource_id=event.resource_id,
        details=details,
        occurred_at=event.occurred_at,
        actor_role=actor.role if actor else None,
        actor_name=actor.name if actor else None,
        actor_email=actor.email if actor else None,
        summary=result_summary or input_summary or _action_summary(event, details),
        trace_id=details.get("trace_id"),
        input_summary=input_summary,
        result_summary=result_summary,
        failure_reason=failure_reason,
    )


async def _event_views(
    session: AsyncSession, tenant_id: str, events: list[AuditEvent]
) -> list[AuditEventView]:
    actor_ids = {event.actor_id for event in events if event.actor_id}
    actors = {}
    if actor_ids:
        rows = await session.execute(
            select(User.id, Membership.role, User.display_name, User.email)
            .join(Membership, Membership.user_id == User.id)
            .where(Membership.organization_id == tenant_id, User.id.in_(actor_ids))
        )
        actors = {user_id: _Actor(role, name, email) for user_id, role, name, email in rows}
    return [_view(event, actors.get(event.actor_id)) for event in events]


@router.get("/audit", response_model=list[AuditEventView])
async def list_audit_events(
    response: Response,
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
    action: str | None = Query(default=None, max_length=100),
    resource_type: str | None = Query(default=None, max_length=100),
    actor_id: str | None = Query(default=None),
    occurred_from: datetime | None = Query(default=None),
    occurred_to: datetime | None = Query(default=None),
    run_id: str | None = Query(default=None, max_length=36),
    q: str | None = Query(default=None, max_length=120),
    category: str | None = Query(default=None, max_length=40),
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("platform_admin", "org_admin")),
) -> list[AuditEventView]:
    term = (q or "").strip()
    folded_term = term.casefold()
    filters = {
        "action": action,
        "resource_type": resource_type,
        "actor_id": actor_id,
        "occurred_from": occurred_from,
        "occurred_to": occurred_to,
        "run_id": run_id,
        "q": term,
        "category": category,
        "label_actions": tuple(
            code for code, label in _ACTION_LABELS.items() if folded_term in label.casefold()
        ) if folded_term else (),
    }
    events = await get_tenant_events(session, principal.tenant_id, limit, offset, **filters)
    total = await count_tenant_events(session, principal.tenant_id, **filters)
    if response is not None:
        response.headers["X-Total-Count"] = str(total)
        response.headers["X-Page-Offset"] = str(offset)
        response.headers["X-Page-Limit"] = str(limit)
    return await _event_views(session, principal.tenant_id, events)


@router.get("/audit/{event_id}", response_model=AuditEventView)
async def get_audit_event(
    event_id: str,
    session: AsyncSession = Depends(get_session),
    principal: Principal = Depends(require_role("platform_admin", "org_admin")),
) -> AuditEventView:
    event = await get_tenant_event(session, principal.tenant_id, event_id)
    if not event:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Audit event not found")
    return (await _event_views(session, principal.tenant_id, [event]))[0]
