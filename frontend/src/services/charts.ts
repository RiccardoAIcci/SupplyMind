let chartsPromise: Promise<typeof import("./charts-runtime")> | undefined;

/** Load the operations chart types on demand. */
export function loadCharts(): Promise<typeof import("./charts-runtime")> {
  chartsPromise ??= import("./charts-runtime");
  return chartsPromise;
}

export function loadGraphCharts(): Promise<typeof import("./charts-graph-runtime")> {
  return import("./charts-graph-runtime");
}
