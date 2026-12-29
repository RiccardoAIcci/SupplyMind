import { useRef } from "react";
import { DataView } from "../../components/DataView";
import "./system.css";
import { DeadLetterPanel } from "./DeadLetterPanel";
import {
  LoadBenchmarkConsole,
  PerformanceConsole,
  SystemStatusPanel,
  type LoadBenchmark,
  type PerformanceSnapshot,
  type SystemStatusData,
} from "./SystemStatusPanel";

type FailedTask = { id: string; document_id: string; status: string; dead_letter?: boolean; attempts?: number; error_message?: string; created_at: string };

export function SystemStatusPage({ details, showDeadLetters, failedTasks, retryingIds, onRetry, deletingIds, onDeleteTask, performance, performanceError, benchmark, benchmarkError, benchmarkBusy, onRunBenchmark }: {
  details: SystemStatusData | null;
  showDeadLetters: boolean;
  failedTasks: FailedTask[];
  retryingIds: ReadonlySet<string>;
  onRetry: (id: string) => void;
  deletingIds?: ReadonlySet<string>;
  onDeleteTask?: (id: string) => void;
  performance?: PerformanceSnapshot;
  performanceError?: string;
  benchmark?: LoadBenchmark;
  benchmarkError?: string;
  benchmarkBusy?: boolean;
  onRunBenchmark?: (concurrency: number, iterations: number) => void;
}) {
  const observability = useRef<HTMLElement>(null);
  return <DataView kicker="" title="系统状态" copy="查看平台依赖、Worker 队列、模型和组织数据源的实时状态。">
    {showDeadLetters && failedTasks.length > 0 && <DeadLetterPanel tasks={failedTasks} retryingIds={retryingIds} onRetry={onRetry}
      deletingIds={deletingIds} onDelete={showDeadLetters ? onDeleteTask : undefined} fallbackFocusRef={observability} />}
    <SystemStatusPanel details={details} />
    <section ref={observability} tabIndex={-1} className="system-console-grid" aria-label="可观测性控制台">
      <PerformanceConsole performance={performance} error={performanceError} />
      <LoadBenchmarkConsole benchmark={benchmark} canRun={showDeadLetters} busy={benchmarkBusy}
        error={benchmarkError} onRun={onRunBenchmark} />
    </section>
  </DataView>;
}
