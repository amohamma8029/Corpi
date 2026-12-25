import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { NotebookSource } from "../api/client";
import { Button, Icon } from "./ui";
import "./library.css";

const PdfViewer = lazy(() => import("../components/PdfViewer").then(module => ({ default: module.PdfViewer })));

export type Reading = {
  sourceId: string;
  importId: string;
  filename: string;
  page: number;
  pages: number;
  thumbnail?: string;
};

export type FileOrder = { by: "added" | "name" | "opened" | "pages"; descending: boolean };

const orders = {
  "added:true": "Newest first", "added:false": "Oldest first", "opened:true": "Last opened",
  "name:false": "Name A–Z", "name:true": "Name Z–A", "pages:true": "Most pages", "pages:false": "Fewest pages",
};

export function Notifications({ count, children }: { count: number; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    if (!count) {
      setOpen(false);
      if (document.activeElement === document.body) document.getElementById("notebook-select")?.focus();
      return;
    }
    if (document.activeElement === document.body) toggle.current?.focus();
    const outside = (event: Event) => {
      if (event.target instanceof Node && !anchor.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [open, count]);
  if (!count) return null;
  return <div className="notification-anchor" ref={anchor} onKeyDown={event => {
    if (event.key === "Escape" && open) {
      event.preventDefault();
      setOpen(false);
      toggle.current?.focus();
    }
  }}>
    <Button variant="quiet" size="icon" ref={toggle} aria-expanded={open} aria-label={`Needs attention (${count})`}
      onClick={() => setOpen(!open)}><Icon name="bell" /><span>{count}</span></Button>
    {open ? <section className="notification-panel" aria-label="Needs attention">{children}</section> : null}
  </div>;
}

export function ImportProblem({ missing, title, filename, detail, children }: {
  missing: boolean; title: string; filename: string; detail?: string; children: ReactNode;
}) {
  return <li><section aria-label={`PDF import status: ${filename}`} data-missing={missing}>
    <Icon name={missing ? "missing" : "stopped"} />
    <div><strong>{title}</strong><bdi>{filename}</bdi></div>
    <div className="workspace-actions">{children}</div>
    {detail ? <p>{detail}</p> : null}
  </section></li>;
}

function FileSort({ order, onChange }: { order: FileOrder; onChange: (order: FileOrder) => void }) {
  const value = `${order.by}:${order.descending}` as keyof typeof orders;
  const label = `Sort files: ${orders[value]}`;
  return <div className="file-sort">
    <Icon name="sort" />
    {value !== "added:true" ? <small>{orders[value]}</small> : null}
    <select value={value} aria-label={label} title={label}
      onChange={event => {
        const [by, direction] = event.target.value.split(":");
        onChange({ by: by as FileOrder["by"], descending: direction === "true" });
      }}>
      {Object.entries(orders).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
    </select>
  </div>;
}

export function Library({ sources, selected, details, onSelect, onRead, history, order, onOrder, load, pixelLimit }: {
  sources: (NotebookSource & { description?: string })[];
  selected: string;
  details: ReactNode;
  onSelect: (id: string) => void;
  onRead: (sourceId: string, importId: string, page: number, opener: HTMLElement) => void;
  history: Reading[];
  order: FileOrder;
  onOrder: (order: FileOrder) => void;
  load: (sourceId: string, importId: string, signal: AbortSignal) => Promise<Uint8Array>;
  pixelLimit: number;
}) {
  const [previewId, setPreviewId] = useState("");
  const eye = useRef<HTMLButtonElement | null>(null);
  const previousTop = useRef<number | null>(null);
  useLayoutEffect(() => {
    const anchor = eye.current;
    const list = anchor?.closest("ul");
    if (anchor && list && previousTop.current !== null) {
      list.scrollTop += anchor.getBoundingClientRect().top - previousTop.current;
      previousTop.current = null;
    }
  }, [previewId]);
  const preview = sources.find(source => source.current_import_id === previewId);
  const previewSource = preview?.id;
  const loadPreview = useCallback((signal: AbortSignal) =>
    load(previewSource!, previewId, signal), [load, previewSource, previewId]);
  const currentImports = new Map(sources.map(s => [s.id, s.current_import_id]));
  const recent = history.filter(entry => currentImports.has(entry.sourceId));
  const ranks = new Map<string, number>();
  recent.forEach((entry, i) => {
    if (!ranks.has(entry.sourceId)) ranks.set(entry.sourceId, recent.length - i);
  });
  const counts = new Map(recent.map(entry => [entry.importId, entry.pages]));
  const pages = (source: NotebookSource) => counts.get(source.current_import_id ?? "") ?? source.page_count;
  const sorted = [...sources].sort((a, b) => {
    const direction = order.descending ? -1 : 1;
    if (order.by === "name") return direction * a.display_name.localeCompare(b.display_name, undefined, { numeric: true });
    if (order.by === "added") return direction * a.created_at.localeCompare(b.created_at);
    const value = (s: NotebookSource) => order.by === "pages" ? pages(s) : ranks.get(s.id);
    const left = value(a), right = value(b);
    if (left == null || right == null) return Number(left == null) - Number(right == null);
    return direction * (left - right);
  });
  return <div className="library-grid" data-preview={preview ? "" : undefined}>
    {recent.length ? <section className="reading-shelf" aria-label="Continue reading">
      <h2>Continue reading</h2>
      <div>{recent.slice(0, 3).map(entry =>
        <button key={entry.importId} type="button" data-ui="reading" title={entry.filename}
          aria-label={`Resume ${entry.filename}, page ${entry.page} of ${entry.pages}${currentImports.get(entry.sourceId) !== entry.importId ? ", earlier version" : ""}`}
          onClick={e => onRead(entry.sourceId, entry.importId, entry.page, e.currentTarget)}>
          {entry.thumbnail ? <img alt="" src={entry.thumbnail} /> : <Icon name="read" />}
          <span><bdi>{entry.filename}</bdi><small>Page {entry.page} of {entry.pages}
            {currentImports.get(entry.sourceId) !== entry.importId ? " · Earlier version" : ""}</small></span>
        </button>)}</div>
    </section> : null}
    <section className="library-files" aria-label="Notebook PDFs">
      <h2>Files <span>{sources.length}</span><FileSort order={order} onChange={onOrder} /></h2>
      <div className="file-columns" aria-hidden="true"><span>Name</span><span>{sources.some(s => s.description) ? "Description" : "Date added"}</span><span>Pages</span></div>
      <ul className="source-list ruled-list" aria-label="Notebook PDFs">
        {sorted.map(source => {
          const expanded = selected === source.id;
          const id = source.current_import_id;
          const label = source.display_name;
          const count = pages(source);
          return <li key={source.id}>
            <div className="file-line">
              <button type="button" data-ui="read" className="file-title" title={label}
                onClick={e => id ? onRead(source.id, id, 1, e.currentTarget) : onSelect(source.id)}>
                <Icon name="note" /><bdi>{/\.pdf$/i.test(label)
                  ? <>{label.slice(0, -4)}<span className="file-extension">{label.slice(-4)}</span></>
                  : label}</bdi>
                {source.pending_import_id ? <small>{id ? "Replacement pending" : "Processing"}</small> : null}
              </button>
              <div className="file-description">{source.description ?? <time dateTime={source.created_at}>
                {new Date(source.created_at).toLocaleDateString(undefined,
                  { month: "short", day: "numeric", year: "numeric" })}</time>}</div>
              <span className="file-pages"><span>{count ?? "—"}</span>{count != null && (count === 1 ? " page" : " pages")}</span>
              {id ? <Button variant="quiet" size="icon" title="Preview PDF" aria-label={`Preview ${label}`}
                aria-pressed={id === previewId} onClick={e => {
                  eye.current = e.currentTarget;
                  previousTop.current = e.currentTarget.getBoundingClientRect().top;
                  setPreviewId(id === previewId ? "" : id);
                }}><Icon name="eye" /></Button> : <span />}
              <button type="button" data-ui="source" aria-label={`File actions for ${label}`} title="File actions and saved versions"
                id={expanded ? "source-heading" : undefined} aria-expanded={expanded}
                aria-controls={expanded ? "source-details" : undefined}
                onClick={() => onSelect(expanded ? "" : source.id)}><Icon name="more" /></button>
            </div>
            {expanded ? details : null}
          </li>;
        })}
      </ul>
    </section>
    {preview ? <div className="library-preview">
      <Suspense fallback={<p role="status">Loading preview…</p>}>
        <PdfViewer key={previewId} inline sourceId={preview.id} importId={previewId}
          filename={preview.current_import_filename ?? preview.display_name} renderedPagePixelLimit={pixelLimit} loadBytes={loadPreview}
          onOpenReader={(page, opener) => onRead(preview.id, previewId, page, opener)}
          onClose={() => {
            eye.current?.focus();
            previousTop.current = eye.current?.getBoundingClientRect().top ?? null;
            setPreviewId("");
          }} />
      </Suspense>
    </div> : null}
  </div>;
}
