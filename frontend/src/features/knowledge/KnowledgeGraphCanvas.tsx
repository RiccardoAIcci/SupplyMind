import { useEffect, useRef, useState } from "react";
import type { ChartInstance } from "../../services/charts-runtime";
import { loadGraphCharts } from "../../services/charts";
import type { GraphChartOption } from "../../services/charts-graph-runtime";
import type { GraphEdge, GraphNode } from "./KnowledgeGraphPanel";

// 深空藏青画布：13 类实体以高区分度色相着色，标签与连接线使用浅色层级。
const typeHue: Record<string, string> = {
  product_line: "#38bdf8",
  factory: "#818cf8",
  supplier: "#34d399",
  purchase_order: "#60a5fa",
  material: "#fbbf24",
  inventory_balance: "#22d3ee",
  work_order: "#fb923c",
  inspection: "#fb7185",
  sales_order: "#a3e635",
  delivery_plan: "#a78bfa",
  customer: "#f472b6",
  region: "#2dd4bf",
  metric: "#e879f9",
};

const clusterSpectrum = ["#38bdf8", "#34d399", "#fbbf24", "#a78bfa", "#fb7185", "#22d3ee"];
const stableBucket = (value: string) => [...value].reduce((hash, char) => ((hash * 31) + char.charCodeAt(0)) >>> 0, 7);
// 子簇分色阈值：非中心节点中单一类型占比超过 55% 时，该类型节点按子簇再分色。
const dominantNonCenterType = (nonCenter: GraphNode[]) => {
  if (!nonCenter.length) return undefined;
  const counts = nonCenter.reduce<Record<string, number>>((acc, node) => {
    acc[node.type] = (acc[node.type] ?? 0) + 1;
    return acc;
  }, {});
  return Object.entries(counts).find(([, count]) => count / nonCenter.length > 0.55)?.[0];
};
const transparent = (hex: string, alpha: number) => {
  const value = /^#[0-9a-fA-F]{6}$/.test(hex) ? hex.slice(1) : "94a3b8";
  const [r, g, b] = [0, 2, 4].map((index) => Number.parseInt(value.slice(index, index + 2), 16));
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
};

export function KnowledgeGraphCanvas({ nodes, edges, onNode, onEdge, selectedEdgeId }: {
  nodes: GraphNode[];
  edges: GraphEdge[];
  onNode: (id: string) => void;
  onEdge: (id: string) => void;
  selectedEdgeId?: string;
}) {
  const canvas = useRef<HTMLDivElement>(null);
  const chartInstance = useRef<ChartInstance>();
  const selection = useRef(selectedEdgeId);
  const actions = useRef({ onNode, onEdge });
  const [error, setError] = useState(false);
  actions.current = { onNode, onEdge };
  selection.current = selectedEdgeId;
  const nonCenterNodes = nodes.filter((node) => node.depth !== 0);
  const dominantType = dominantNonCenterType(nonCenterNodes);
  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    let stopped = false;
    let chart: ChartInstance | undefined;
    let observer: ResizeObserver | undefined;
    setError(false);
    const centerNodes = nodes.filter((node) => node.depth === 0);
    const focused = centerNodes.length === 1 && nodes.some((node) => Number(node.depth) > 0);
    const colors = new Map(nodes.map((node) => {
      const color = node.depth !== 0 && node.type === dominantType
        ? clusterSpectrum[stableBucket(`${node.code}:${node.label}`) % clusterSpectrum.length]
        : typeHue[node.type] || "#94a3b8";
      return [node.id, color];
    }));
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const degree = edges.reduce<Record<string, number>>((counts, edge) => {
      counts[edge.from_id] = (counts[edge.from_id] ?? 0) + 1;
      counts[edge.to_id] = (counts[edge.to_id] ?? 0) + 1;
      return counts;
    }, {});
    const positionedNodes = (width: number, height: number) => {
      const cx = width / 2;
      const cy = height / 2;
      const minDim = Math.min(width, height);
      const depthOne = nodes.filter((node) => Number(node.depth) === 1).sort((a, b) => a.id.localeCompare(b.id));
      const outerNodes = nodes.filter((node) => Number(node.depth) >= 2).sort((a, b) => a.id.localeCompare(b.id));
      const locations = new Map<string, { x: number; y: number; ring: "center" | "inner" | "outer" | "single" }>();
      if (focused) {
        const center = centerNodes[0];
        locations.set(center.id, { x: cx, y: cy, ring: "center" });
        if (depthOne.length <= 14) {
          depthOne.forEach((node, index) => {
            const angle = (Math.PI * 2 * index) / depthOne.length - Math.PI / 2;
            locations.set(node.id, { x: cx + Math.cos(angle) * minDim * .34, y: cy + Math.sin(angle) * minDim * .34, ring: "single" });
          });
        } else {
          const innerCount = Math.ceil(depthOne.length / 2);
          const outerCount = depthOne.length - innerCount;
          depthOne.forEach((node, index) => {
            const inner = index < innerCount;
            const count = inner ? innerCount : outerCount;
            const ringIndex = inner ? index : index - innerCount;
            const angle = (Math.PI * 2 * ringIndex) / count - Math.PI / 2 + (inner ? 0 : Math.PI / outerCount);
            const radius = minDim * (inner ? .24 : .39);
            locations.set(node.id, { x: cx + Math.cos(angle) * radius, y: cy + Math.sin(angle) * radius, ring: inner ? "inner" : "outer" });
          });
        }
        outerNodes.forEach((node, index) => {
          const angle = (Math.PI * 2 * index) / outerNodes.length - Math.PI / 2;
          locations.set(node.id, { x: cx + Math.cos(angle) * minDim * .44, y: cy + Math.sin(angle) * minDim * .44, ring: "outer" });
        });
      }
      return nodes.map((node) => {
        const isCenter = Number(node.depth) === 0;
        const location = locations.get(node.id);
        const color = colors.get(node.id) || "#94a3b8";
        const size = isCenter ? 32 : Number(node.depth) === 1 ? (location?.ring === "inner" || degree[node.id] > 2 ? 20 : 18) : 15;
        return {
          id: node.id,
          name: node.label,
          value: node.code,
          ...(location ? { x: location.x, y: location.y, fixed: true } : {}),
          symbolSize: size,
          label: isCenter ? { show: true, fontSize: 12, fontWeight: 700, color: "#ffffff", backgroundColor: "rgba(15, 23, 42, 0.82)", borderColor: "rgba(56, 189, 248, 0.45)", borderWidth: 1, borderRadius: 4, padding: [3, 7], position: "bottom" as const, distance: 9 } : undefined,
          itemStyle: { color, borderColor: "rgba(241, 245, 249, 0.85)", borderWidth: isCenter ? 2.5 : 1.6, shadowBlur: isCenter ? 26 : 14, shadowColor: transparent(color, isCenter ? .68 : .44) },
        };
      });
    };
    const graphOption = (width = element.clientWidth || 680, height = element.clientHeight || 480): GraphChartOption => ({
      animation: !reducedMotion,
      animationDuration: 520,
      animationEasing: "cubicOut",
      tooltip: { trigger: "item", renderMode: "richText", backgroundColor: "rgba(15, 23, 42, 0.92)", borderColor: "rgba(56, 189, 248, 0.35)", borderWidth: 1, padding: [7, 10], textStyle: { color: "#f1f5f9", fontSize: 12 } },
      series: [{
        type: "graph",
        layout: focused ? "none" : "force",
        force: focused ? undefined : { repulsion: nodes.length < 10 ? 420 : 130, edgeLength: [90, 165], gravity: .1, layoutAnimation: !reducedMotion },
        roam: true,
        scaleLimit: { min: .6, max: 3 },
        symbol: "circle",
        label: { color: "#e2e8f0", fontSize: 11, fontWeight: 500, position: "bottom", distance: 7, show: true, textBorderColor: "#09111f", textBorderWidth: 2.5, formatter: (params: { name?: string }) => { const name = params.name || ""; return name.length > 12 ? `${name.slice(0, 12)}…` : name; } },
        labelLayout: { hideOverlap: true, moveOverlap: "shiftY" },
        edgeSymbol: ["none", "arrow"], edgeSymbolSize: 7,
        lineStyle: { color: "rgba(125, 211, 252, 0.44)", width: 1.5, curveness: .16 },
        emphasis: { focus: "adjacency", lineStyle: { color: "#38bdf8", width: 2.8, shadowBlur: 10, shadowColor: "rgba(56, 189, 248, 0.65)" }, label: { show: true }, edgeLabel: { show: true, color: "#bae6fd", fontSize: 10, backgroundColor: "rgba(15, 23, 42, 0.82)", padding: [2, 6], borderRadius: 4 } },
        blur: { itemStyle: { opacity: .42 }, lineStyle: { opacity: .3 }, label: { opacity: .62 } },
        data: positionedNodes(width, height),
        links: edges.map((edge) => ({ id: edge.id, name: edge.label, source: edge.from_id, target: edge.to_id, lineStyle: { color: transparent(colors.get(edge.to_id) || colors.get(edge.from_id) || "#94a3b8", .42), width: 1.5, curveness: .16 } })),
      }],
    });
    void loadGraphCharts().then(({ init }) => {
      if (stopped) return;
      chart = init(element);
      chartInstance.current = chart;
      chart.setOption(graphOption());
      chart.on("click", (event) => {
        const id = (event.data as { id?: string } | undefined)?.id;
        if (!id) return;
        if (event.dataType === "node") actions.current.onNode(id);
        if (event.dataType === "edge") actions.current.onEdge(id);
      });
      const index = edges.findIndex(({ id }) => selection.current === id);
      if (index >= 0) chart.dispatchAction({ type: "highlight", dataType: "edge", dataIndex: index });
      let lastWidth = element.clientWidth || 680;
      let lastHeight = element.clientHeight || 480;
      observer = new ResizeObserver(() => {
        const width = element.clientWidth || 680;
        const height = element.clientHeight || 480;
        chart?.resize();
        if (focused && (Math.abs(width - lastWidth) > 1 || Math.abs(height - lastHeight) > 1)) {
          lastWidth = width;
          lastHeight = height;
          chart?.setOption(graphOption(width, height));
        }
      });
      observer.observe(element);
    }).catch(() => { if (!stopped) setError(true); });
    return () => {
      stopped = true;
      observer?.disconnect();
      chart?.dispose();
      chartInstance.current = undefined;
    };
  }, [edges, nodes]);
  useEffect(() => {
    const chart = chartInstance.current;
    if (!chart) return;
    chart.dispatchAction({ type: "downplay", dataType: "edge" });
    const index = edges.findIndex(({ id }) => selectedEdgeId === id);
    if (index >= 0) chart.dispatchAction({ type: "highlight", dataType: "edge", dataIndex: index });
  }, [edges, selectedEdgeId]);
  return <div className="knowledge-graph__canvas">
    <div ref={canvas} className="knowledge-graph__chart" aria-hidden="true" />
    <div className="knowledge-graph__hud knowledge-graph__hud--status" aria-hidden="true"><span className="knowledge-graph__hud-pulse" />知识图谱 · {nodes.length} 实体 · {edges.length} 关系{dominantType ? " · 同类子簇分色" : ""}</div>
    <div className="knowledge-graph__hud knowledge-graph__hud--hint" aria-hidden="true">滚轮缩放 · 拖拽平移 · 点击节点聚焦</div>
    {error && <div className="knowledge-graph__canvas-error" role="status">
      <p>图谱画布加载失败（如刚更新版本请点击刷新），可继续使用关系清单。</p>
      <button type="button" onClick={() => window.location.reload()}>刷新重试</button>
    </div>}
  </div>;
}
