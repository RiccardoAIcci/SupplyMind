import type { CSSProperties, Ref } from "react";
import { Link } from "react-router-dom";
import { ArrowUpRight, GitBranch, TriangleAlert } from "lucide-react";
import { NAV_PATHS } from "../../app/navigation";
import type { Dashboard, DashboardFilters } from "../../app/types";
import { DashboardFilters as DashboardFiltersPanel } from "./DashboardFilters";
import "./overview.css";

type DashboardConfig = { dashboard_id: string; refresh_interval_seconds: number; visible_widgets: string[] };
type Props = {
  dashboard: Dashboard | null;
  dimensions: {
    selected_source_id?: string;
    sources?: { id: string; name: string }[];
    factories: string[];
    product_lines: string[];
    suppliers: string[];
  };
  filters: DashboardFilters;
  refreshing: boolean;
  error: string;
  config: DashboardConfig;
  canConfigure: boolean;
  onChangeFilters: (value: DashboardFilters) => void;
  onRefresh: () => void;
  onSaveConfig: (seconds: number) => void;
  onOpenAnalysis: (question: string) => void;
  chartRef: Ref<HTMLDivElement>;
  factoryChartRef: Ref<HTMLDivElement>;
  supplierChartRef: Ref<HTMLDivElement>;
};

const widgets = {
  采购交付: { key: "delivery", question: "分析本期采购交付准时率，并区分已交付与未交付订单。" },
  生产达成率: { key: "production", question: "分析本期生产达成率，指出达成率偏低的工厂与原因。" },
  库存风险物料: { key: "inventory", question: "分析本期库存低于安全库存的物料，并核对库存事实。" },
  质量合格率: { key: "quality", question: "分析本期质量合格率，并指出需要关注的工单。" },
  订单履约: { key: "fulfillment", question: "分析本期订单履约，分别列出已履约及仍待交付的订单。" },
} as const;

const formatNumber = (value: number) => new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 }).format(value);

export function OperationsOverviewPage(p: Props) {
  const configured = p.config.visible_widgets;
  const defaultWidgets = configured.length === 0;
  const show = (key: string) => defaultWidgets || configured.includes(key);
  const suppliers = p.dashboard?.rankings?.suppliers || [];
  const anomalies = p.dashboard?.anomalies || [];
  const factories = p.dashboard?.rankings?.factories?.filter(item => item.rate != null) || [];
  const rankedSuppliers = suppliers.filter(item => item.rate != null);
  const retail = p.dashboard?.retail;
  const retailRange = retail?.first_transaction_at && retail.last_transaction_at
    ? `${new Date(retail.first_transaction_at).toLocaleDateString("zh-CN")} 至 ${new Date(retail.last_transaction_at).toLocaleDateString("zh-CN")}`
    : "";
  const scope = [p.filters.factory, p.filters.productLine].filter(Boolean).join("、");
  const undeliveredTotal = suppliers.reduce((sum, supplier) => sum + (supplier.undelivered_count || 0), 0);
  const markets = retail?.top_markets ?? [];
  const marketPeak = Math.max(1, ...markets.map((market) => Number(market.net_transaction_value || 0)));
  const openMetric = (question: string) => p.onOpenAnalysis(`${question}请使用运营总览的范围（近 ${p.filters.period.slice(0, -1)} 天${scope ? "，" + scope : ""}）。`);

  return <section className="overview-workspace">
    <header className="workbench-page-header">
      <div><h1>运营总览</h1></div>
      <Link className="primary-button overview-simulation-link" to={NAV_PATHS["情景推演"]}>
        <GitBranch size={16} aria-hidden="true" />情景推演
      </Link>
    </header>
    <DashboardFiltersPanel value={p.filters} refreshing={p.refreshing} cacheStatus={p.dashboard?.cache_status}
      refreshedAt={p.dashboard?.refreshed_at} dimensions={p.dimensions} onChange={p.onChangeFilters}
      onRefresh={p.onRefresh} config={p.config} canConfigure={p.canConfigure} onSaveConfig={p.onSaveConfig} />
    {defaultWidgets && <p className="overview-widget-note" role="status">当前未单独配置组件显示，默认展示全部运营组件。</p>}
    {!p.dashboard && !p.error && <div className="panel overview-empty" role="status">正在读取运营指标…</div>}
    {!p.dashboard && p.error && <div className="panel overview-empty"><p role="alert">{p.error}</p><button className="secondary-button" onClick={p.onRefresh}>重试</button></div>}
    {p.dashboard && <>
      {(show("trend") || show("anomalies")) && <div className="overview-monitor">
        {show("anomalies") && <article className="panel overview-risks" data-has-anomalies={anomalies.length > 0 ? "true" : "false"}>
          <div className="panel-heading">
            <h2>待分析异常</h2>
            <span className="overview-risk-count">{anomalies.length > 0 ? `需优先处理 · ${anomalies.length} 项` : "0 项"}</span>
          </div>
          {anomalies.length ? <ul>{anomalies.map((item, index) => <li key={`${item.type}-${item.factory || index}`}>
            <button disabled={p.refreshing || !item.analysis_question} onClick={() => item.analysis_question && openMetric(item.analysis_question)}>
              <TriangleAlert size={18} aria-hidden="true" className={item.rate !== undefined && item.rate < 80 ? "severe" : undefined} />
              <span><strong>{item.factory || "未分配工厂"}</strong><small>{item.analysis_template || "生产达成率"} · 点击立即归因分析</small></span>
              <b>{item.rate === undefined ? "—" : `${item.rate.toFixed(1)}%`}</b>
              <ArrowUpRight size={15} aria-hidden="true" />
            </button>
          </li>)}</ul> : <p className="overview-inline-empty">当前筛选范围暂无异常。</p>}
        </article>}
        {show("trend") && <article className="panel overview-chart">
          <div className="panel-heading"><h2>生产达成率趋势</h2><span className="panel-meta">近 {p.filters.period.slice(0, -1)} 天</span></div>
          {p.dashboard.trend.length > 0
            ? <div ref={p.chartRef} role="img" className="chart-canvas" aria-label="生产达成率趋势图" />
            : <p className="overview-inline-empty">当前范围没有生产趋势数据。</p>}
        </article>}
      </div>}
      <div className="overview-metrics" aria-label="关键运营指标">
        {p.dashboard.cards.map((card) => {
          const item = widgets[card.label as keyof typeof widgets];
          if (item && !show(item.key)) return null;
          const summary = card.delivered_count !== undefined && card.undelivered_count !== undefined
            ? `已交付 ${card.delivered_count} · 未交付 ${card.undelivered_count}` : undefined;
          const body = <><span className="overview-metric-label">{card.label}{item && <ArrowUpRight size={14} aria-hidden="true" />}</span><strong>{card.value}</strong>{summary && <small>{summary}</small>}</>;
          return item
            ? <button className="overview-metric" key={card.label} onClick={() => openMetric(item.question)} disabled={p.refreshing} aria-label={`分析${card.label} ${card.value}`}>{body}</button>
            : <article className="overview-metric" key={card.label}>{body}</article>;
        })}
      </div>
      {(show("factories") || show("suppliers")) && <div className="overview-rankings">
        {show("factories") && <article className="panel overview-chart">
          <div className="panel-heading"><h2>工厂生产达成排行</h2></div>
          {factories.length > 0 ? <div ref={p.factoryChartRef} role="img" style={{ height: Math.max(140, factories.length * 36 + 48) }} className="ranking-chart" aria-label="工厂生产达成率排行图" /> : <p className="overview-inline-empty">当前范围没有工厂排行。</p>}
        </article>}
        {show("suppliers") && <article className="panel overview-chart">
          <div className="panel-heading"><h2>供应商交付排行</h2>
            {undeliveredTotal > 0 && <span className="overview-undelivered-chip" title={`当前筛选范围共有 ${undeliveredTotal} 笔未交付订单`}>未交付 {undeliveredTotal} 笔</span>}
          </div>
          {rankedSuppliers.length > 0
            ? <div ref={p.supplierChartRef} role="img" style={{ height: Math.max(140, rankedSuppliers.length * 36 + 48) }} className="ranking-chart" aria-label="供应商交付准时率排行图" />
            : <p className="overview-inline-empty">当前期间没有可计算的供应商准时率。</p>}
        </article>}
      </div>}
      {show("retail") && retail && <section className="panel retail-overview" aria-label="零售交易概览">
        <div className="retail-overview-heading">
          <div className="retail-overview-title">
            <h2>零售交易概览</h2>
            <span className="retail-source-pill">
              <span>{retail.source}</span>
              <span aria-hidden="true">·</span>
              <span>{formatNumber(retail.transaction_rows)} 条交易</span>
              {retailRange && <><span aria-hidden="true">·</span><span>{retailRange}</span></>}
            </span>
          </div>
          <button className="secondary-button" onClick={() => p.onOpenAnalysis("分析零售交易数据的各国销售额、退货风险和客户价值。")}>分析交易数据</button>
        </div>
        <div className="retail-metrics">
          <div><span>交易订单</span><strong>{formatNumber(retail.order_count)}</strong></div>
          <div><span>商品编码</span><strong>{formatNumber(retail.sku_count)}</strong></div>
          <div><span>覆盖国家</span><strong>{formatNumber(retail.country_count)}</strong></div>
          {retail.latest_30_days?.net_transaction_value !== undefined && <div><span>数据末期 30 天交易金额</span><strong>{formatNumber(Number(retail.latest_30_days.net_transaction_value))}</strong></div>}
        </div>
        {markets.length > 0 && <div className="retail-markets">
          <span className="retail-markets-title">数据末期 30 天重点市场</span>
          <ol className="retail-market-list">
            {markets.map((market, index) => {
              const amount = Number(market.net_transaction_value || 0);
              const share = Math.max(6, Math.round((amount / marketPeak) * 100));
              return <li key={`${market.country || "unknown"}-${index}`} style={{ "--market-share": `${share}%` } as CSSProperties}>
                <span className="retail-market-rank" aria-hidden="true">#{index + 1}</span>
                <div className="retail-market-main">
                  <strong>{market.country || "未标注国家"}</strong>
                  <small>{formatNumber(Number(market.transaction_rows || 0))} 条交易</small>
                  <span className="retail-market-bar" aria-hidden="true"><span /></span>
                </div>
                <b>{formatNumber(amount)}</b>
              </li>;
            })}
          </ol>
        </div>}
      </section>}
    </>}
  </section>;
}
