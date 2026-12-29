import { AlertCircle } from "lucide-react";

export function AnalysisFailure({ message }: { message: string }) {
  const grouping = /must appear in the GROUP BY|GroupingError|not in GROUP BY/i.test(message);
  const queryFailed = /MCP tool failed: sql\.query|SQL planning was rejected|Read-only query execution failed/i.test(message);
  const sourceMismatch = /所选数据源缺少|授权数据源|表白名单/.test(message);
  const reason = grouping ? "查询中的汇总字段与分组不匹配，本次未生成结果。"
    : queryFailed ? "只读查询未能完成，本次未生成结果。" : message;
  return (
    <div className="analysis-failure">
      <p className="analysis-failure-title"><AlertCircle size={18} aria-hidden="true" />分析未完成 · 原因说明</p>
      <p className="analysis-failure-reason" role="alert">{reason}</p>
      {(grouping || queryFailed) && <details><summary>查看错误详情</summary><pre>{message}</pre></details>}
      {sourceMismatch && <p className="analysis-failure-hint">建议点击右上角“新建会话”，切换包含对应业务表的数据源（如 PostgreSQL 演示库）后重新提问。</p>}
    </div>
  );
}
