import { Button, Select } from "../../design-system/primitives";
import type { DashboardFilters as DashboardFilterState } from "../../app/types";

type Props = {
  value: DashboardFilterState;
  refreshing: boolean;
  cacheStatus?: string;
  refreshedAt?: string;
  onChange: (next: DashboardFilterState) => void;
  onRefresh: () => void;
  dimensions?: {
    selected_source_id?: string;
    sources?: { id: string; name: string }[];
    factories: string[];
    product_lines: string[];
  };
  config?: { refresh_interval_seconds: number };
  canConfigure?: boolean;
  onSaveConfig?: (seconds: number) => void;
};

export function DashboardFilters({ value, refreshing, cacheStatus, refreshedAt, onChange, onRefresh, dimensions, config, canConfigure, onSaveConfig }: Props) {
  const sources = dimensions?.sources || [];
  const activeSourceId = value.dataSourceId || dimensions?.selected_source_id || "";
  return <section className="dashboard-toolbar" aria-label="大屏筛选和刷新">
    <div className="dashboard-filters">
      {sources.length > 0 && <label>数据源<Select aria-label="大屏数据源" value={activeSourceId} onChange={(event) => onChange({ ...value, dataSourceId: event.target.value, factory: "", productLine: "" })}>{sources.map((source) => <option key={source.id} value={source.id}>{source.name}</option>)}</Select></label>}
      <label>工厂<Select value={value.factory} onChange={(event) => onChange({ ...value, factory: event.target.value })}><option value="">全部工厂</option>{(dimensions?.factories || []).map((factory) => <option key={factory} value={factory}>{factory}</option>)}</Select></label>
      <label>产品线<Select value={value.productLine} onChange={(event) => onChange({ ...value, productLine: event.target.value })}><option value="">全部产品线</option>{(dimensions?.product_lines || []).map((productLine) => <option key={productLine} value={productLine}>{productLine}</option>)}</Select></label>
      <label>时间范围<Select value={value.period} onChange={(event) => onChange({ ...value, period: event.target.value as DashboardFilterState["period"] })}><option value="7d">近 7 天</option><option value="30d">近 30 天</option><option value="90d">近 90 天</option></Select></label>
    </div>
    <div className="dashboard-refresh-state">
      {cacheStatus === "queued" && <span>刷新排队中</span>}
      {refreshedAt && <time dateTime={refreshedAt} title={`数据更新于 ${new Date(refreshedAt).toLocaleString("zh-CN")}`}>已同步</time>}
      {canConfigure && config && onSaveConfig && <Select aria-label="刷新间隔" value={config.refresh_interval_seconds} onChange={(event) => onSaveConfig(Number(event.target.value))}><option value={60}>每 1 分钟</option><option value={300}>每 5 分钟</option><option value={900}>每 15 分钟</option><option value={3600}>每小时</option></Select>}
      <Button type="button" tone="secondary" onClick={onRefresh} disabled={refreshing}>{refreshing ? "刷新中…" : "刷新指标"}</Button>
    </div>
  </section>;
}
