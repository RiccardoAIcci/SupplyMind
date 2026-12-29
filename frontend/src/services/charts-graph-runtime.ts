import { init, use, type ComposeOption } from "echarts/core";
import { GraphChart, type GraphSeriesOption } from "echarts/charts";
import { TooltipComponent, type TooltipComponentOption } from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";

use([GraphChart, TooltipComponent, CanvasRenderer]);

export type GraphChartOption = ComposeOption<GraphSeriesOption | TooltipComponentOption>;
export { init };
