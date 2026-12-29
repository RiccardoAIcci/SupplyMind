import { useEffect, useMemo, useRef, useState } from "react";
import type { ChartInstance } from "../../services/charts-runtime";
import { loadCharts } from "../../services/charts";
import { buildAnalysisPlots, type AnalysisPlot } from "./analysis-chart-data";
import "./analysis-result-chart.css";

const colors = ["#226c5c", "#7193ae"];
const axisText = "#546760";

function displayedValue(plot: AnalysisPlot, point: number, series: number) {
  const value = plot.points[point]?.values[series];
  return value ? value.text + (plot.unit === "数量" ? "" : plot.unit) : "暂无数据";
}

function chartOption(plot: AnalysisPlot, width: number) {
  const line = plot.kind === "line";
  const compact = width < 450;
  const categories = plot.points.map(point => point.label);
  const categoryAxis = {
    type: "category", data: categories, inverse: !line,
    axisTick: { show: false }, axisLine: { show: false },
    axisLabel: {
      color: axisText, fontSize: 12, lineHeight: 17, margin: 10, interval: line ? "auto" : 0,
      width: compact ? 76 : 138, overflow: "truncate", hideOverlap: line,
    },
  };
  const valueAxis = {
    type: "value", splitNumber: compact ? 3 : 5,
    max: plot.unit === "%" && plot.points.every(point => (point.values[0]?.value ?? 0) <= 100)
      ? 100 : undefined,
    minInterval: plot.unit === "种" ? 1 : undefined,
    axisLabel: { color: axisText, fontSize: 11, formatter: plot.unit === "%" ? "{value}%" : "{value}" },
    splitLine: { lineStyle: { color: "#d6e1db", type: "dashed" } },
  };
  const rightPadding = Math.max(48, ...plot.points.flatMap((p, i) =>
    p.values.map((_, j) => Math.min(compact ? 78 : 106, displayedValue(plot, i, j).length * 7 + 12))));

  return {
    animation: false, textStyle: { fontFamily: '"Segoe UI", "Microsoft YaHei", sans-serif' },
    grid: { left: 4, top: line ? 26 : 4, right: line ? 14 : rightPadding, bottom: 2, containLabel: true },
    xAxis: line ? categoryAxis : valueAxis, yAxis: line ? valueAxis : categoryAxis,
    tooltip: {
      trigger: "axis", confine: true, renderMode: "richText", backgroundColor: "#fff",
      axisPointer: { type: "shadow", shadowStyle: { color: "rgba(38,99,79,.06)" } },
      formatter: (params: { dataIndex: number }[]) => {
        const i = params[0]?.dataIndex;
        if (i == null || !plot.points[i]) return "";
        return [categories[i].replaceAll("\n", " · "), ...plot.names.map((name, j) =>
          `${name}  ${displayedValue(plot, i, j)}`)].join("\n");
      },
    },
    series: plot.names.map((name, index) => ({
      name, type: plot.kind, data: plot.points.map(point => point.values[index]?.value ?? null),
      barMaxWidth: 13, barGap: "35%", symbolSize: 6,
      itemStyle: { color: colors[index], borderRadius: line ? 0 : [0, 3, 3, 0] },
      label: {
        show: true, position: line ? "top" : "right", color: "#243d35", fontSize: 12,
        formatter: ({ dataIndex }: { dataIndex: number }) => displayedValue(plot, dataIndex, index),
      },
      labelLayout: { hideOverlap: true },
    })),
  };
}

function PlotCanvas({ plot }: { plot: AnalysisPlot }) {
  const host = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const element = host.current;
    if (!element) return;
    let chart: ChartInstance | undefined;
    let observer: ResizeObserver | undefined;
    let disposed = false;
    const resize = () => {
      if (!chart || !element.clientWidth) return;
      chart.resize();
      chart.setOption(chartOption(plot, element.clientWidth), true);
    };
    void loadCharts().then(({ init }) => {
      if (disposed) return;
      chart = init(element);
      chart.setOption(chartOption(plot, element.clientWidth), true);
      observer = new ResizeObserver(resize);
      observer.observe(element);
    }).catch(() => {
      observer?.disconnect();
      chart?.dispose();
      chart = undefined;
      if (!disposed) setFailed(true);
    });
    return () => { disposed = true; observer?.disconnect(); chart?.dispose(); };
  }, [plot]);
  if (failed) return <p role="status" className="analysis-plot-note">图表加载失败，可在查询明细中查看数值。</p>;
  const summary = plot.points.map((point, i) => `${point.label.replaceAll("\n", " ")}，${plot.names.map((name, j) => name + displayedValue(plot, i, j)).join("，")}`).join("。");
  const height = plot.kind === "line" ? 210 : 38 + plot.points.length * (plot.names.length === 2 ? 66 : 41);
  return <div ref={host} role="img" aria-label={`${plot.title}。${summary}`} className="analysis-plot-canvas" style={{ height }} />;
}

export function AnalysisResultChart({ rows, spec, sql }: {
  rows: Record<string, unknown>[]; spec?: Record<string, unknown>; sql?: string;
}) {
  const plots = useMemo(() => buildAnalysisPlots(rows, spec, sql), [rows, spec, sql]);
  const [selected, setSelected] = useState("");
  const active = plots.find(plot => plot.title === selected) ?? plots[0];
  if (!active) return null;
  const missing = active.points.some(point => point.values.some(value => !value));
  return <figure className="analysis-result-plot">
    <figcaption className="analysis-plot-caption">
      <h4>{active.title}</h4>
      {plots.length > 1 && <div className="analysis-plot-switch" role="group" aria-label="切换图表指标">
        {plots.map(plot => <button type="button" key={plot.title} aria-pressed={plot === active}
          onClick={() => setSelected(plot.title)}>{plot.names[0]}</button>)}
      </div>}
    </figcaption>
    <div className="analysis-plot-key">
      {active.names.map((name, index) => <span key={name}><i aria-hidden="true" style={{ backgroundColor: colors[index] }} />{name}</span>)}
      <span className="analysis-plot-unit">{active.unit === "数量" ? "数量" : `单位：${active.unit}`}</span>
    </div>
    <PlotCanvas key={active.title} plot={active} />
    {(active.points.length < active.total || missing) && <p className="analysis-plot-note">
      {active.points.length < active.total && `图中显示前 ${active.points.length} 项，共 ${active.total} 项。`}
      {missing && "缺失数值在图中留空。"}
    </p>}
  </figure>;
}
