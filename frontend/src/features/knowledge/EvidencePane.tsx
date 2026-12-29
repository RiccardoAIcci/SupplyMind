import { useId, type ReactNode } from "react";
import "./evidence-pane.css";

export function EvidencePane({ title, children }: { title: string; children: ReactNode }) {
  const titleId = useId();
  return <aside className="workspace-evidence" aria-labelledby={titleId}>
    <h2 id={titleId}>{title}</h2>
    <div className="workspace-evidence-body">{children}</div>
  </aside>;
}
