import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Citation } from "../../app/domain-types";
import { Badge, Button, Card, Dialog } from "../../design-system/primitives";
import { loadCharts } from "../../services/charts";
import type { ChartInstance } from "../../services/charts-runtime";
import { CitationEvidence } from "../analysis/AnalysisCitations";

export type SimulationParameters = {
  supplier_code: string;
  supplier_name: string;
  delay_days: number;
  start_date: string;
  end_date: string;
};

type Metrics = {
  order_count: number;
  delivered_count: number;
  unfulfilled_count: number;
  baseline_on_time_count: number;
  simulated_on_time_count: number;
  baseline_on_time_rate: number | null;
  simulated_on_time_rate: number | null;
  delta_percentage_points: number | null;
  affected_delivered_count: number;
  newly_late_count: number;
};

export type SimulationRun = {
  id: string;
  created_at: string;
  data_source_name: string;
  metric_version: string;
  snapshot_id: string;
  parameters: SimulationParameters;
  result: Metrics;
  explanation_run_id?: string | null;
  explanation_status?: string | null;
  explanation_error?: string | null;
  explanation_knowledge_base_id?: string | null;
  explanation_knowledge_base_name?: string | null;
  explanation_result?: {
    direct_answer?: string;
    insights?: { recommendations?: string[] };
    citations?: Citation[];
  } | null;
};

export function percent(value: number | null) {
  return value === null ? "—" : `${value}%`;
}

function RateRow({ label, value, count, delivered, simulated }: {
  label: string;
  value: number | null;
  count: number;
  delivered: number;
  simulated?: boolean;
}) {
  return (
    <div className={`simulation-rate${simulated ? " simulated" : ""}`}>
      <div className="simulation-rate-heading">
        <span>{label} <small>{count} / {delivered} 笔已交付订单</small></span>
        <strong>{percent(value)}</strong>
      </div>
      <div className="simulation-rate-track" aria-hidden="true">
        <div style={{ width: `${value ?? 0}%` }} />
      </div>
    </div>
  );
}

const chartColors = { baseline: "#94a3b8", simulated: "#0f766e" };

const metricVersionLabels: Record<string, string> = {
  purchase_order_on_time: "采购交付准时率",
  purchase_delivery_on_time: "采购交付准时率",
  supplier_on_time_delivery: "供应商准时交付率",
  inventory_risk: "库存风险",
  inventory_turnover: "库存周转",
  production_attainment: "生产达成率",
  quality_pass_rate: "质量合格率",
  order_fulfillment: "订单履约",
};

/** Turn purchase_order_on_time_v1 into a readable label while keeping the code visible. */
export function metricVersionLabel(version: string) {
  const match = /^(.*?)(?:_v(\d+))?$/.exec(version);
  const base = match?.[1] || version;
  const suffix = match?.[2] ? ` v${match[2]}` : "";
  const known = metricVersionLabels[base] ?? base.replace(/[_-]+/g, " ").trim();
  return `${known || version}${suffix}`;
}

export function shortenIdentifier(value: string) {
  if (value.length <= 18) return value;
  return `${value.slice(0, 8)}…${value.slice(-5)}`;
}

function chartOption(result: Metrics) {
  // Keep null rates intact: ECharts renders a gap instead of a fake 0%.
  const baselineRate = result.baseline_on_time_rate;
  const simulatedRate = result.simulated_on_time_rate;
  const rateSeries = {
    name: "准时率", type: "line" as const, yAxisIndex: 0,
    data: [baselineRate, simulatedRate],
    symbolSize: 9,
    lineStyle: { width: 3, color: chartColors.simulated },
    itemStyle: { color: chartColors.simulated },
    labelLayout: { hideOverlap: true },
    label: {
      show: true, position: "top" as const, color: "#111827", fontSize: 12,
      formatter: (params: { value?: number | null }) => params.value == null ? "—" : `${params.value}%`,
    },
  };
  const countSeries = (name: string, baseline: number, simulated: number) => ({
    name, type: "bar" as const, barMaxWidth: 26, yAxisIndex: 1,
    data: [
      { value: baseline, itemStyle: { color: chartColors.baseline, borderRadius: [3, 3, 0, 0] } },
      { value: simulated, itemStyle: { color: chartColors.simulated, borderRadius: [3, 3, 0, 0] } },
    ],
    labelLayout: { hideOverlap: true },
    // A "0" label next to "75%" is visual noise; only annotated non-zero counts.
    label: { show: true, position: "top" as const, color: "#111827", fontSize: 11, formatter: (params: { value?: number | null }) => (params.value ? String(params.value) : "") },
  });
  return {
    animation: false,
    textStyle: { fontFamily: 'Inter, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif' },
    legend: { top: 0, itemWidth: 12, itemHeight: 8, textStyle: { color: "#6b7280", fontSize: 11 } },
    grid: { left: 6, right: 34, top: 44, bottom: 4, containLabel: true },
    media: [
      { query: { maxWidth: 360 }, option: { grid: { top: 68 } } },
      { option: { grid: { top: 44 } } },
    ],
    tooltip: {
      trigger: "axis", confine: true, renderMode: "richText", backgroundColor: "#fff",
      axisPointer: { type: "shadow", shadowStyle: { color: "rgba(15,23,42,.05)" } },
      formatter: (params: { seriesName: string; seriesIndex: number; dataIndex: number; value: number | null }[]) =>
        params.map((item) => {
          const prefix = item.dataIndex === 0 ? "基线" : "推演后";
          if (item.seriesIndex === 0) {
            return `${prefix} · ${item.seriesName}  ${item.value == null ? "暂无已交付订单" : `${item.value}%`}`;
          }
          return `${prefix} · ${item.seriesName}  ${item.value == null ? "—" : `${item.value} 笔`}`;
        }).join("\n"),
    },
    xAxis: {
      type: "category", data: ["基线", "推演后"], axisTick: { show: false }, axisLine: { show: false },
      axisLabel: { color: "#6b7280", fontSize: 12 },
    },
    yAxis: [
      {
        type: "value", name: "准时率", min: 0, max: 100, splitNumber: 4,
        axisLabel: { color: "#6b7280", fontSize: 11, formatter: "{value}%" },
        splitLine: { lineStyle: { color: "#e5e7eb", type: "dashed" } },
        nameTextStyle: { color: "#6b7280", fontSize: 11 },
      },
      {
        type: "value", name: "订单数", minInterval: 1, position: "right",
        // Headroom keeps per-bar count labels from colliding with the rate line labels.
        max: (value: { max: number }) => Math.max(3, Math.ceil(value.max * 1.35)),
        axisLabel: { color: "#6b7280", fontSize: 11 },
        splitLine: { show: false },
        nameTextStyle: { color: "#6b7280", fontSize: 11 },
      },
    ],
    series: [
      rateSeries,
      countSeries("已按时订单", result.baseline_on_time_count, result.simulated_on_time_count),
      countSeries("延期新增逾期", 0, result.newly_late_count),
      countSeries("未履约订单", result.unfulfilled_count, result.unfulfilled_count),
    ],
  };
}

function ComparisonChart({ run }: { run: SimulationRun }) {
  const host = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  const { result } = run;

  useEffect(() => {
    // Recover when the operator switches runs after a failed load.
    setFailed(false);
    const element = host.current;
    if (!element) return;
    let supported = true;
    try {
      supported = Boolean(document.createElement("canvas").getContext("2d"));
    } catch {
      supported = false;
    }
    if (!supported) { setFailed(true); return; }
    let chart: ChartInstance | undefined;
    let observer: ResizeObserver | undefined;
    let disposed = false;
    const safeDispose = () => {
      observer?.disconnect();
      try { chart?.dispose(); } catch { /* the canvas may be unavailable in tests */ }
      chart = undefined;
    };
    void loadCharts().then(async ({ init }) => {
      if (disposed || !element.isConnected) return;
      // The shared chart runtime registers grid/tooltip only; this comparison chart adds a legend.
      const [{ LegendComponent }, { use }] = await Promise.all([import("echarts/components"), import("echarts/core")]);
      if (disposed || !element.isConnected) return;
      use([LegendComponent]);
      chart = init(element);
      chart.setOption(chartOption(result), true);
      setFailed(false);
      if (typeof ResizeObserver !== "undefined") {
        observer = new ResizeObserver(() => chart?.resize());
        observer.observe(element);
      }
      window.requestAnimationFrame(() => chart?.resize());
    }).catch(() => {
      safeDispose();
      if (!disposed) setFailed(true);
    });
    return () => { disposed = true; safeDispose(); };
    // Re-render only when the selected run changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run.id]);

  const summary = `准时率对比：基线 ${percent(result.baseline_on_time_rate)}，推演后 ${percent(result.simulated_on_time_rate)}。`
    + `已按时 ${result.baseline_on_time_count} / ${result.simulated_on_time_count} 笔，`
    + `延期新增逾期 0 / ${result.newly_late_count} 笔，未履约 ${result.unfulfilled_count} / ${result.unfulfilled_count} 笔。`;
  return <figure className="simulation-chart">
    <figcaption>基线 vs 推演后：准时率与订单结构</figcaption>
    {/* Keep the host mounted so a recovered loadCharts can re-init without remounting the panel. */}
    <div ref={host} className="simulation-chart-canvas" role="img" aria-label={summary} hidden={failed} />
    {failed
      ? <p className="simulation-chart-note" role="status">图表加载失败，可参考上方的准时率与订单统计。</p>
      : <p className="simulation-chart-note">折线为准时率（左轴），柱状为订单数量（右轴）；推演后使用深色。</p>}
  </figure>;
}

function SnapshotDialog({ run, open, onOpenChange }: { run: SimulationRun; open: boolean; onOpenChange: (open: boolean) => void }) {
  const { parameters } = run;
  const [copied, setCopied] = useState(false);
  const copySnapshot = async () => {
    if (!navigator.clipboard?.writeText) { setCopied(false); return; }
    try {
      await navigator.clipboard.writeText(run.snapshot_id);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  };
  return <Dialog open={open} onOpenChange={onOpenChange} title="数据快照" description="本次推演使用的数据源、指标版本与快照标识。">
    <dl className="simulation-snapshot-grid">
      <div><dt>计划交付日期</dt><dd>{parameters.start_date} 至 {parameters.end_date}（含首尾）</dd></div>
      <div><dt>供应商</dt><dd>{parameters.supplier_name}（{parameters.supplier_code}）</dd></div>
      <div><dt>延期天数</dt><dd>{parameters.delay_days} 天</dd></div>
      <div><dt>数据源</dt><dd>{run.data_source_name}</dd></div>
      <div><dt>指标版本</dt><dd className="simulation-snapshot-version">
        <strong>{metricVersionLabel(run.metric_version)}</strong>
        <code title={run.metric_version}>{run.metric_version}</code>
      </dd></div>
      <div><dt>快照标识</dt><dd className="simulation-snapshot-id">
        <code title={run.snapshot_id}>{shortenIdentifier(run.snapshot_id)}</code>
        <button type="button" className="text-button" onClick={() => void copySnapshot()}>{copied ? "已复制" : "复制"}</button>
      </dd></div>
      <div><dt>生成时间</dt><dd>{new Date(run.created_at).toLocaleString("zh-CN")}</dd></div>
    </dl>
  </Dialog>;
}

export function SimulationDetails({ run, actions }: { run: SimulationRun; actions?: ReactNode }) {
  const { parameters, result } = run;
  const delta = result.delta_percentage_points;
  const [snapshot, setSnapshot] = useState(false);
  return (
    <section className="panel simulation-panel simulation-comparison" aria-labelledby="simulation-comparison-title">
      <div className="simulation-section-heading">
        <div>
          <h2 id="simulation-comparison-title">采购交付准时率</h2>
          <p>{parameters.supplier_name}（{parameters.supplier_code}）延期 {parameters.delay_days} 天</p>
        </div>
        {(delta !== null || actions) && <div className="simulation-detail-actions">
          {delta !== null && <strong className={`simulation-delta${delta < 0 ? " negative" : ""}`}>
            {delta} 个百分点
          </strong>}
          {actions}
        </div>}
      </div>
      <Card className="simulation-rate-card">
        <RateRow label="基线" value={result.baseline_on_time_rate} count={result.baseline_on_time_count} delivered={result.delivered_count} />
        <RateRow label="推演后" value={result.simulated_on_time_rate} count={result.simulated_on_time_count} delivered={result.delivered_count} simulated />
        {result.baseline_on_time_rate === null && result.simulated_on_time_rate === null
          ? <p className="simulation-muted">当前时间范围暂无已交付订单，准时率暂不适用。</p>
          : result.delivered_count === 0 && <p className="simulation-muted">该日期范围内没有已交付订单，无法计算准时率。</p>}
      </Card>
      <ComparisonChart run={run} />
      <dl className="simulation-counts">
        <div><dt>采购订单</dt><dd>{result.order_count}</dd></div>
        <div><dt>已交付</dt><dd>{result.delivered_count}</dd></div>
        <div><dt>未履约</dt><dd>{result.unfulfilled_count}</dd></div>
        <div><dt>已调整交付日期</dt><dd>{result.affected_delivered_count}</dd></div>
        <div><dt>新增逾期</dt><dd>{result.newly_late_count}</dd></div>
      </dl>
      <div className="simulation-snapshot-actions">
        <p className="simulation-muted">准时率按已交付订单计算。实际交付日期等于或早于计划交付日期即为准时。</p>
        <Button tone="secondary" onClick={() => setSnapshot(true)}>查看数据快照</Button>
      </div>
      <SnapshotDialog run={run} open={snapshot} onOpenChange={setSnapshot} />
    </section>
  );
}

export function SimulationExplanation({ run }: { run: SimulationRun }) {
  const [citationsOpen, setCitationsOpen] = useState(false);
  const explanation = run.explanation_result;
  if (!explanation) return null;
  const delta = run.result.delta_percentage_points;
  const recommendations = explanation.insights?.recommendations ?? [];
  const citations = explanation.citations ?? [];
  const primaryCitation = citations[0];
  const extraCount = Math.max(0, citations.length - 1);
  return (
    <div className="simulation-explanation-content">
      {explanation.direct_answer && <Card className="simulation-answer-card">
        <div className="simulation-answer-head">
          <Badge tone={delta !== null && delta < 0 ? "warning" : "success"}>解读结论</Badge>
          {delta !== null && <span className="simulation-answer-delta">准时率变化 {delta} 个百分点</span>}
        </div>
        <p>{explanation.direct_answer}</p>
      </Card>}
      {recommendations.length > 0 && <section className="simulation-recommendations" aria-labelledby="simulation-recommendations-title">
        <h3 id="simulation-recommendations-title">AI 应对建议</h3>
        <ul>
          {recommendations.map((item, index) => <li key={index}><span aria-hidden="true">{index + 1}</span><p>{item}</p></li>)}
        </ul>
      </section>}
      {primaryCitation && <section className="simulation-references" aria-labelledby="simulation-references-title">
        <h3 id="simulation-references-title">引用资料 <Badge tone="neutral">{citations.length}</Badge></h3>
        <Card className="simulation-citation-card simulation-citation-primary">
          <Badge tone="success">引用 1</Badge>
          <CitationEvidence citation={primaryCitation} knowledgeBaseId={run.explanation_knowledge_base_id ?? undefined} />
        </Card>
        {extraCount > 0 && <Button tone="secondary" className="simulation-citations-more" aria-haspopup="dialog" onClick={() => setCitationsOpen(true)}>
          查看全部 {citations.length} 条引用
        </Button>}
        <Dialog open={citationsOpen} onOpenChange={setCitationsOpen} title="引用资料"
          description={`共 ${citations.length} 条引用，可逐条核对原文与出处。`} size="lg">
          <ul className="simulation-citations simulation-citations-dialog">
            {citations.map((item, index) => <li key={`${item.chunk_id ?? item.document_id}-${index}`}>
              <Card className="simulation-citation-card">
                <Badge tone="success">引用 {index + 1}</Badge>
                <CitationEvidence citation={item} knowledgeBaseId={run.explanation_knowledge_base_id ?? undefined} />
              </Card>
            </li>)}
          </ul>
        </Dialog>
      </section>}
    </div>
  );
}
