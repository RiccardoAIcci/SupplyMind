import type { Dashboard } from "../app/types";
import { use, init, graphic, type ECharts, type ComposeOption } from "echarts/core";
import { BarChart, LineChart, type LineSeriesOption, type BarSeriesOption } from "echarts/charts";
import { GridComponent, TooltipComponent, type GridComponentOption, type TooltipComponentOption } from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";

use([LineChart, BarChart, GridComponent, TooltipComponent, CanvasRenderer]);

export type ChartInstance = ECharts;
export { init };

type OverviewOption = ComposeOption<GridComponentOption | TooltipComponentOption | LineSeriesOption | BarSeriesOption>;
const axisText = "#51645e";
const splitLine = { lineStyle: { type: "dashed" as const, color: "#d9e3df" } };
const tooltip = { confine: true, renderMode: "richText" as const, backgroundColor: "#fff", borderColor: "#c8d7d0", textStyle: { color: "#20382e" } };
const percent = (rate: number) => Number(rate.toFixed(1));
const maxRate = (rates: number[]) => Math.ceil(Math.max(100, ...rates) / 10) * 10;

export function trendOption(trend: Dashboard["trend"]): OverviewOption {
  const values = trend.map(point => point.rate);
  return {
    grid: { left: 16, right: 28, top: 24, bottom: 28, containLabel: true },
    tooltip: { ...tooltip, trigger: "axis", valueFormatter: value => `${percent(Number(value))}%` },
    xAxis: {
      type: "category", boundaryGap: false, data: trend.map(point => point.month),
      axisTick: { show: false }, axisLine: { lineStyle: { color: "#a9bbb2" } },
      axisLabel: {
        color: axisText, hideOverlap: true, showMaxLabel: true, margin: 10,
        formatter: (date: string) => date.replace(/^\d{4}-(\d{2}-\d{2})$/, "$1"),
      },
    },
    yAxis: {
      type: "value", min: Math.floor(Math.min(80, ...values) / 10) * 10, max: maxRate(values),
      axisLabel: { color: axisText, formatter: "{value}%" }, splitLine,
    },
    series: [{
      name: "生产达成率", type: "line", smooth: 0.25, data: values,
      symbol: "circle", symbolSize: 6, lineStyle: { width: 3, color: "#0d6a61" },
      itemStyle: { color: "#0d6a61" },
      areaStyle: { color: new graphic.LinearGradient(0, 0, 0, 1, [
        { offset: 0, color: "rgba(13,106,97,.32)" }, { offset: 1, color: "rgba(13,106,97,.02)" },
      ]) },
    }],
  };
}

type RankingRow = { label: string; rate: number; delivered_count?: number; on_time_count?: number; undelivered_count?: number };

export function rankingOption(rows: RankingRow[], metric: string, color: string): OverviewOption {
  const maximum = maxRate(rows.map(row => row.rate));
  return {
    grid: { left: 16, right: 48, top: 10, bottom: 10, containLabel: true },
    tooltip: {
      ...tooltip, trigger: "axis", axisPointer: { type: "shadow", shadowStyle: { color: "rgba(34,90,73,.06)" } },
      formatter: params => {
        const point = Array.isArray(params) ? params[0] : params;
        const row = rows[point.dataIndex];
        // The dashboard rate uses delivered orders as its denominator.
        const onTime = row.on_time_count ?? (row.delivered_count == null ? undefined : Math.round(row.rate * row.delivered_count / 100));
        return [row.label, `${metric}　${percent(row.rate)}%`,
          row.delivered_count != null && `已交付　${row.delivered_count} 笔`,
          onTime != null && `准时交付　${onTime} 笔`,
          row.undelivered_count != null && `未交付　${row.undelivered_count} 笔`,
        ].filter(Boolean).join("\n");
      },
    },
    xAxis: {
      type: "value", min: 0, max: maximum, interval: maximum / 4,
      axisLabel: { color: axisText, formatter: "{value}%", hideOverlap: true }, splitLine,
    },
    yAxis: {
      type: "category", inverse: true, data: rows.map(row => row.label), axisTick: { show: false },
      axisLine: { show: false }, axisLabel: { color: axisText, width: 92, overflow: "truncate" },
    },
    series: [{
      type: "bar", name: metric, data: rows.map(row => percent(row.rate)), barMaxWidth: 18,
      showBackground: true, backgroundStyle: { color: "#edf2ef", borderRadius: [0, 6, 6, 0] },
      itemStyle: { color, borderRadius: [0, 6, 6, 0] },
      label: { show: true, position: "right", formatter: "{c}%", color: "#243d32", fontWeight: 600 },
    }],
  };
}
