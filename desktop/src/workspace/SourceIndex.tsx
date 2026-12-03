import { useId, type ReactNode } from "react";

export function IndexGroup({ label, count, attention, children }: { label: string; count?: number; attention?: boolean; children: ReactNode }) {
  const id = useId();
  return <section className="index-group" data-attention={attention || undefined} aria-labelledby={id}>
    <h2 className="index-label" id={id}>{label}{count !== undefined ? <span aria-hidden="true">{count}</span> : null}</h2>
    <div className="index-group__rows">{children}</div>
  </section>;
}

export function PdfGlyph() {
  return <span className="pdf-glyph" aria-hidden="true">PDF</span>;
}

export function SourceState({ children, tone, id }: {
  children: ReactNode;
  tone: "ready" | "attention" | "working";
  id?: string;
}) {
  return <span className="source-state" data-tone={tone} id={id}>{children}</span>;
}
