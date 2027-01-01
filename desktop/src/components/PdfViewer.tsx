import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  getDocument,
  PDFWorker,
  type PDFDocumentProxy,
  type RenderTask,
} from "pdfjs-dist/legacy/build/pdf.mjs";
import PdfJsWorker from "pdfjs-dist/legacy/build/pdf.worker.mjs?worker";

import { passageBox, type PdfPageTarget, type PdfPassageBox } from "./pdfPassages";
import { pageLayout, visibleTiles, type Tile } from "./pdfTiles";
import { Button, Icon } from "../workspace/ui";
import "./PdfViewer.css";

interface PdfViewerProps {
  sourceId: string;
  importId: string;
  loadBytes: (signal: AbortSignal) => Promise<Uint8Array>;
  filename: string;
  renderedPagePixelLimit: number;
  initialPage?: number;
  pageTarget?: PdfPageTarget;
  opener?: HTMLElement | null;
  fallbackFocus?: () => HTMLElement | null;
  onClose: () => void;
  inline?: boolean;
  onOpenReader?: (page: number, opener: HTMLElement) => void;
  // A page counts as read after its first visible tiles finish, not on navigation.
  onPageChange?: (page: number, pageCount: number) => void;
  // Overlay only: a PNG data URL for the successfully rendered page.
  onThumbnail?: (page: number, image: string) => void;
}

interface PreviewSize { width: number; height: number }

function revealPassage(scroller: HTMLDivElement, surface: HTMLDivElement, box: PdfPassageBox) {
  const clip = scroller.getBoundingClientRect();
  const page = surface.getBoundingClientRect();
  const left = page.left + box.left * page.width - clip.left - scroller.clientLeft;
  const top = page.top + box.top * page.height - clip.top - scroller.clientTop;
  if (left < 0 || left + box.width * page.width > scroller.clientWidth) scroller.scrollLeft += left - 14;
  if (top < 0 || top + box.height * page.height > scroller.clientHeight) scroller.scrollTop += top - 14;
}

export function PdfViewer({
  sourceId,
  importId,
  loadBytes,
  filename,
  renderedPagePixelLimit,
  initialPage = 1,
  pageTarget,
  opener,
  fallbackFocus,
  onClose,
  inline = false,
  onOpenReader,
  onPageChange,
  onThumbnail,
}: PdfViewerProps) {
  const [loadedPdf, setLoadedPdf] = useState<{
    document: PDFDocumentProxy;
    loadBytes: PdfViewerProps["loadBytes"];
    sourceId: string;
    importId: string;
    filename: string;
    initialPage: number;
  } | null>(null);
  const document = loadedPdf?.loadBytes === loadBytes && loadedPdf.sourceId === sourceId
    && loadedPdf.importId === importId && loadedPdf.filename === filename && loadedPdf.initialPage === initialPage
    ? loadedPdf.document : null;
  const [renderedPage, setRenderedPage] = useState<{
    document: PDFDocumentProxy;
    pageNumber: number;
    zoom: number;
    previewSize: PreviewSize | null;
  } | null>(null);
  const [paintedPassages, setPaintedPassages] = useState<{
    document: PDFDocumentProxy;
    target: PdfPageTarget;
    marks: PdfPassageBox[];
    quotes: string[];
  } | null>(null);
  const [previewSize, setPreviewSize] = useState<PreviewSize | null>(null);
  const [pageNumber, setPageNumber] = useState(1);
  const [pageDraft, setPageDraft] = useState<string>();
  const [zoom, setZoom] = useState(1);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const renderRef = useRef<RenderTask | null>(null);
  const renderQueue = useRef<Promise<void>>(Promise.resolve());
  const workerRelease = useRef<Promise<void>>(Promise.resolve());
  const documentOwner = useRef<PDFDocumentProxy | null>(null);
  const revealedTarget = useRef<PdfPageTarget | null>(null);
  const reportedPage = useRef<{ document: PDFDocumentProxy; pageNumber: number } | null>(null);
  const thumbnailPage = useRef<number | null>(null);
  const thumbnailCallback = useRef(onThumbnail);
  thumbnailCallback.current = onThumbnail;
  const returnFocus = useRef({ opener, fallbackFocus });
  returnFocus.current = { opener, fallbackFocus };

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const previous = window.document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      const trigger = returnFocus.current.opener ?? previous;
      if (trigger instanceof HTMLElement && trigger.isConnected && !trigger.closest("[hidden]")) {
        trigger.focus({ preventScroll: true });
      }
      if (window.document.activeElement !== trigger) {
        returnFocus.current.fallbackFocus?.()?.focus({ preventScroll: true });
      }
    };
  }, [inline]);

  useLayoutEffect(() => {
    if (!inline) return;
    const scroller = scrollRef.current!;
    function measure() {
      const width = scroller.clientWidth;
      const height = scroller.clientHeight;
      setPreviewSize((size) => size?.width === width && size.height === height ? size : { width, height });
    }
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    measure();
    return () => observer.disconnect();
  }, [inline]);

  useEffect(() => {
    let current = true;
    const controller = new AbortController();
    let loadingTask: ReturnType<typeof getDocument> | undefined;
    let pdfWorker: PDFWorker | undefined;
    let nativeWorker: Worker | undefined;
    let release: Promise<void> | undefined;

    function releaseDocument() {
      // A cancelled task must settle before PDF.js destroys its transport/worker.
      const drain = renderQueue.current;
      return release ??= (async () => {
        await drain;
        await loadingTask?.destroy().catch(() => undefined);
        pdfWorker?.destroy();
        nativeWorker?.terminate();
      })();
    }

    documentOwner.current = null;
    revealedTarget.current = null;
    reportedPage.current = null;
    thumbnailPage.current = null;
    setLoadedPdf(null);
    setRenderedPage(null);
    setPaintedPassages(null);
    setPageNumber(1);
    setPageDraft(undefined);
    setLoading(true);
    setLoadError(null);
    setRenderError(null);

    async function loadPdf() {
      try {
        const bytes = await loadBytes(controller.signal);
        // The same mounted dialog can receive a new saved import/citation.
        // Finish the previous document's worker release before creating its successor.
        await workerRelease.current;
        if (!current) return;

        nativeWorker = new PdfJsWorker();
        pdfWorker = PDFWorker.create({ port: nativeWorker });
        const publicAssets = new URL(`${import.meta.env.BASE_URL}pdfjs/`, window.location.href).toString();
        loadingTask = getDocument({
          data: bytes,
          worker: pdfWorker,
          enableXfa: false,
          cMapUrl: new URL("cmaps/", publicAssets).toString(),
          standardFontDataUrl: new URL("standard_fonts/", publicAssets).toString(),
          wasmUrl: new URL("wasm/", publicAssets).toString(),
          iccUrl: new URL("iccs/", publicAssets).toString(),
          useWorkerFetch: true,
        });
        const loaded = await loadingTask.promise;
        if (current) {
          if (!Number.isInteger(initialPage) || initialPage < 1 || initialPage > loaded.numPages) {
            throw new Error("The saved citation page is outside this PDF.");
          }
          setPageNumber(initialPage);
          documentOwner.current = loaded;
          setLoadedPdf({ document: loaded, loadBytes, sourceId, importId, filename, initialPage });
        }
      } catch (cause) {
        await releaseDocument();
        if (current && !(cause instanceof DOMException && cause.name === "AbortError")) {
          const message = cause instanceof Error ? cause.message : String(cause);
          setLoadError(`Couldn't open ${filename}: ${message}`);
        }
      } finally {
        if (current) setLoading(false);
      }
    }

    void loadPdf();
    return () => {
      current = false;
      documentOwner.current = null;
      controller.abort();
      renderRef.current?.cancel();
      workerRelease.current = releaseDocument();
    };
  }, [filename, importId, initialPage, loadBytes, sourceId]);

  useEffect(() => {
    if (!document || documentOwner.current !== document) return;
    if (inline && (!previewSize || !previewSize.width || !previewSize.height)) return;
    const activeDocument = document;
    const surface = surfaceRef.current!;
    const scroller = scrollRef.current!;
    setRenderedPage(null);
    setRenderError(null);
    let stopped = false;
    let failed = false;
    let frame: number | undefined;
    let queued = false;
    let activeTile: string | undefined;
    let task: RenderTask | undefined;
    let desired: Tile[] = [];
    const entries = new Map<string, { canvas: HTMLCanvasElement; ready: boolean }>();
    const current = () => !stopped && documentOwner.current === activeDocument;

    function releaseTile(id: string) {
      const entry = entries.get(id);
      if (!entry) return;
      if (activeTile === id) task?.cancel();
      // Removing a DOM node alone does not free its backing storage.
      entry.canvas.width = entry.canvas.height = 0;
      entry.canvas.remove();
      entries.delete(id);
    }

    async function preparePage() {
      try {
        const page = await activeDocument.getPage(pageNumber);
        if (!current()) return;
        const original = page.getViewport({ scale: 1 });
        let scale = zoom;
        if (inline && previewSize) {
          scale = Math.min(previewSize.width / original.width, previewSize.height / original.height);
        }
        const cssViewport = page.getViewport({ scale });
        const layout = pageLayout(cssViewport.width, cssViewport.height,
          window.devicePixelRatio || 1, renderedPagePixelLimit);
        const viewport = page.getViewport({ scale: scale * layout.outputScale });
        surface.style.width = `${layout.cssWidth}px`;
        surface.style.height = `${layout.cssHeight}px`;
        Object.assign(surface.dataset, { pageWidth: String(layout.width), pageHeight: String(layout.height),
          pageNumber: String(pageNumber), zoom: String(scale), outputScale: String(layout.outputScale) });

        const passages = !inline && pageTarget?.page === pageNumber
          ? { document: activeDocument, target: pageTarget, marks: [] as PdfPassageBox[], quotes: [] as string[] } : null;
        if (passages) {
          for (const passage of passages.target.passages) {
            if (passage.import_id !== importId || passage.reference.source_id !== sourceId || passage.page_number !== pageNumber) continue;
            const box = passageBox(passage, { number: page.pageNumber, width: original.width, height: original.height, userUnit: page.userUnit });
            if (box) passages.marks.push(box);
            else passages.quotes.push(passage.quote);
          }
        }

        function pump() {
          if (queued || !current() || failed) return;
          queued = true;
          // The queue also spans page/zoom changes: cancellation cannot overlap a
          // new render with the previous PDF.js task that is still settling.
          renderQueue.current = renderQueue.current.then(async () => {
            while (current() && !failed) {
              const tile = desired.find((item) => !entries.get(item.id)?.ready);
              if (!tile) break;
              let entry = entries.get(tile.id);
              if (!entry) {
                const canvas = window.document.createElement("canvas");
                canvas.width = tile.width;
                canvas.height = tile.height;
                canvas.dataset.tile = tile.id;
                canvas.setAttribute("aria-label", `${filename}, page ${pageNumber}, tile ${tile.id}`);
                Object.assign(canvas.style, { position: "absolute", display: "block", boxShadow: "none",
                  left: `${tile.x * layout.cssWidth / layout.width}px`,
                  top: `${tile.y * layout.cssHeight / layout.height}px`,
                  width: `${tile.width * layout.cssWidth / layout.width}px`,
                  height: `${tile.height * layout.cssHeight / layout.height}px` });
                if (!canvas.getContext("2d", { alpha: false, willReadFrequently: true })) {
                  throw new Error("This webview couldn't allocate a PDF tile.");
                }
                entry = { canvas, ready: false };
                entries.set(tile.id, entry);
                surface.append(entry.canvas);
              }
              activeTile = tile.id;
              task = page.render({ canvas: entry.canvas, viewport,
                transform: [1, 0, 0, 1, -tile.x, -tile.y] });
              renderRef.current = task;
              try {
                await task.promise;
                if (current() && entries.get(tile.id) === entry) {
                  entry.ready = true;
                  entry.canvas.dataset.ready = "true";
                }
              } catch (cause) {
                if (current() && entries.get(tile.id) === entry) throw cause;
              } finally {
                if (renderRef.current === task) renderRef.current = null;
                task = undefined;
                activeTile = undefined;
              }
            }
            if (current() && !failed && desired.length > 0) {
              setRenderedPage({ document: activeDocument, pageNumber, zoom, previewSize });
              setPaintedPassages(passages);
            }
          }).catch((cause: unknown) => {
            if (current()) {
              failed = true;
              setRenderError(cause instanceof Error ? cause.message : "The selected page could not be rendered.");
            }
          }).finally(() => { queued = false; });
        }

        function updateVisible() {
          if (!current() || failed) return;
          const region = scroller.getBoundingClientRect();
          const bounds = surface.getBoundingClientRect();
          const next = visibleTiles(layout, { left: region.left + scroller.clientLeft - bounds.left,
            top: region.top + scroller.clientTop - bounds.top,
            width: scroller.clientWidth, height: scroller.clientHeight });
          if (desired.map((tile) => tile.id).join() === next.map((tile) => tile.id).join()) return;
          desired = next;
          const keep = new Set(next.map((tile) => tile.id));
          for (const id of entries.keys()) if (!keep.has(id)) releaseTile(id);
          setRenderedPage(null);
          pump();
        }
        if (inline) {
          desired = visibleTiles(layout, { left: 0, top: 0, width: layout.cssWidth, height: layout.cssHeight });
          pump();
        } else {
          refresh = () => {
            if (frame !== undefined || !current()) return;
            frame = requestAnimationFrame(() => { frame = undefined; updateVisible(); });
          };
          updateVisible();
        }
      } catch (cause) {
        if (current()) {
          failed = true;
          setRenderError(cause instanceof Error ? cause.message : "The selected page could not be rendered.");
        }
      }
    }

    let refresh = () => {};
    const schedule = () => refresh();
    const observer = inline ? null : new ResizeObserver(schedule);
    if (observer) {
      scroller.addEventListener("scroll", schedule, { passive: true });
      window.addEventListener("resize", schedule);
      observer.observe(scroller);
    }
    void preparePage();
    return () => {
      stopped = true;
      if (frame !== undefined) cancelAnimationFrame(frame);
      scroller.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      observer?.disconnect();
      task?.cancel();
      for (const id of entries.keys()) releaseTile(id);
      for (const key of ["pageWidth", "pageHeight", "pageNumber", "zoom", "outputScale"]) delete surface.dataset[key];
    };
  }, [document, filename, importId, inline, pageNumber, pageTarget, previewSize, renderedPagePixelLimit, sourceId, zoom]);

  const pageCount = document?.numPages ?? 0;
  const pageReady = renderedPage !== null && renderedPage.document === document
    && renderedPage.pageNumber === pageNumber && renderedPage.zoom === zoom && renderedPage.previewSize === previewSize;
  const visiblePassages = !renderError && paintedPassages?.document === document
    && paintedPassages.target === pageTarget && pageTarget?.page === pageNumber ? paintedPassages : null;

  useLayoutEffect(() => {
    if (!visiblePassages?.marks[0] || revealedTarget.current === visiblePassages.target) return;
    revealedTarget.current = visiblePassages.target;
    revealPassage(scrollRef.current!, surfaceRef.current!, visiblePassages.marks[0]);
  }, [visiblePassages]);

  useEffect(() => {
    if (!onPageChange || !document || !pageReady || documentOwner.current !== document) return;
    if (reportedPage.current?.document === document && reportedPage.current.pageNumber === pageNumber) return;
    reportedPage.current = { document, pageNumber };
    onPageChange(pageNumber, pageCount);
  }, [document, onPageChange, pageCount, pageNumber, pageReady]);

  const wantsThumbnail = !inline && onThumbnail !== undefined;
  useEffect(() => {
    if (!wantsThumbnail || !document || !pageReady || thumbnailPage.current === pageNumber) return;
    const activeDocument = document;
    let stopped = false;
    let task: RenderTask | undefined;
    const current = () => !stopped && documentOwner.current === activeDocument;

    async function capture() {
      if (!current()) return;
      const canvas = window.document.createElement("canvas");
      try {
        const page = await activeDocument.getPage(pageNumber);
        if (!current()) return;
        const original = page.getViewport({ scale: 1 });
        const scale = Math.min(96 / original.width, 144 / original.height);
        const { width, height, outputScale } = pageLayout(
          original.width * scale, original.height * scale, 1, renderedPagePixelLimit,
        );
        canvas.width = Math.min(width, 96);
        canvas.height = Math.min(height, 144);
        if (!canvas.getContext("2d", { alpha: false })) return;
        task = page.render({ canvas, viewport: page.getViewport({ scale: scale * outputScale }) });
        renderRef.current = task;
        await task.promise;
        if (!current()) return;
        const image = canvas.toDataURL("image/png");
        if (image.startsWith("data:image/png;base64,")) return image;
      } catch {
        // An unavailable thumbnail leaves the successfully painted reader usable.
      } finally {
        if (renderRef.current === task) renderRef.current = null;
        task = undefined;
        canvas.width = canvas.height = 0;
        if (current()) thumbnailPage.current = pageNumber;
      }
    }

    // The thumbnail shares the reader's worker and waits for visible tiles.
    const thumbnail = renderQueue.current.then(capture);
    renderQueue.current = thumbnail.then(() => undefined);
    void thumbnail.then((image) => {
      if (image && current()) thumbnailCallback.current?.(pageNumber, image);
    });
    return () => {
      stopped = true;
      task?.cancel();
    };
  }, [document, pageNumber, pageReady, renderedPagePixelLimit, wantsThumbnail]);

  const pages = (
    <div className="pdf-chrome__group" role="group" aria-label="Pages">
      <Button size="icon" variant="quiet" aria-label="Previous page" title="Previous page"
        onClick={() => { setPageDraft(undefined); setPageNumber(pageNumber - 1); }} disabled={!document || pageNumber <= 1}>
        <Icon name="previous" />
      </Button>
      {inline ? <span aria-live="polite">{pageCount ? `${pageNumber} of ${pageCount}` : "…"}</span> : (
        <form onSubmit={event => {
          event.preventDefault();
          const page = Number(pageDraft ?? pageNumber);
          if (!Number.isInteger(page) || page < 1 || page > pageCount) return;
          setPageNumber(page);
          setPageDraft(undefined);
        }}>
          <label>Page
            <input aria-label="Page number" type="number" required min={1} max={Math.max(1, pageCount)}
              value={pageDraft ?? pageNumber} onChange={event => setPageDraft(event.currentTarget.value)}
              disabled={!document} />
            <span>of {pageCount || "…"}</span>
          </label>
          <Button type="submit" size="compact" disabled={!document}>Go</Button>
        </form>
      )}
      <Button size="icon" variant="quiet" aria-label="Next page" title="Next page"
        onClick={() => { setPageDraft(undefined); setPageNumber(pageNumber + 1); }} disabled={!document || pageNumber >= pageCount}>
        <Icon name="next" />
      </Button>
    </div>
  );
  const content = (
    <div className="pdf-chrome__content">
      {loadError ? (
        <div className="pdf-viewer__message">
          <h3>The saved PDF could not be opened</h3>
          <p role="alert">{loadError}</p>
          {!inline ? <p>Close the reader to return to your workspace.</p> : null}
        </div>
      ) : null}
      {loading ? <p className="pdf-viewer__message" role="status">Verifying and opening the saved copy…</p> : null}
      {renderError ? <p className="pdf-viewer__message" role="alert">{renderError}</p> : null}
      {visiblePassages && visiblePassages.quotes.length > 0 ? (
        <section className="pdf-reader__quotes" aria-labelledby="pdf-reader-quote-label" tabIndex={0}>
          <h3 id="pdf-reader-quote-label">{visiblePassages.quotes.length === 1 ? "Saved quote" : "Saved quotes"}</h3>
          <p>Exact placement on this page is unavailable.</p>
          {visiblePassages.quotes.map((quote, index) => <blockquote key={index} dir="auto">{quote}</blockquote>)}
        </section>
      ) : null}
      <div
        ref={scrollRef}
        className="pdf-viewer__page"
        hidden={loading || loadError !== null}
        aria-label={`Page ${pageNumber}`}
        aria-busy={document !== null && !pageReady}
      >
        <div ref={surfaceRef} className="pdf-chrome__surface" data-testid="pdf-tile-surface">
          {visiblePassages?.marks.map(({ left, top, width, height }, index) => (
            <span key={index} className="pdf-reader__highlight" aria-hidden="true" style={{
              left: `${left * 100}%`, top: `${top * 100}%`, width: `${width * 100}%`, height: `${height * 100}%`,
            }} />
          ))}
        </div>
      </div>
    </div>
  );

  return inline ? (
    <section className="pdf-inline" aria-label="PDF preview" data-testid="pdf-inline-preview">
      <header className="pdf-chrome__title">
        <h2 dir="auto" title={filename}>{filename}</h2>
        <Button size="icon" variant="quiet" aria-label="Close preview" title="Close preview" onClick={onClose}>
          <Icon name="close" />
        </Button>
      </header>
      {content}
      <footer className="pdf-chrome__footer">
        {pages}
        {onOpenReader ? (
          // Keep the overlay opener focusable if the panel refits while the reader is open.
          <Button size="compact" variant="quiet" className="pdf-inline__open"
            aria-disabled={!pageReady}
            onClick={(event) => {
              if (pageReady && documentOwner.current === document) onOpenReader(pageNumber, event.currentTarget);
            }}>
            Open PDF <span aria-hidden="true">→</span>
          </Button>
        ) : null}
      </footer>
    </section>
  ) : (
    <dialog
      ref={dialogRef}
      className="pdf-reader"
      aria-label="PDF viewer"
      aria-modal="true"
      data-testid="pdf-viewer"
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onKeyDown={(event) => {
        if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) return;
        // Keep the focus cycle consistent when a native webview would focus
        // the dialog/container between the last and first enabled controls.
        const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(
          ":is(button, input):not(:disabled), .pdf-reader__quotes",
        ));
        if (!controls.length) return;
        const index = controls.findIndex((control) => control === window.document.activeElement);
        const next = index < 0 ? (event.shiftKey ? controls.length - 1 : 0)
          : (index + (event.shiftKey ? -1 : 1) + controls.length) % controls.length;
        event.preventDefault();
        controls[next].focus();
      }}
    >
      <header className="pdf-chrome__header">
        <div className="pdf-chrome__title">
          <Button size="compact" autoFocus onClick={onClose}><Icon name="previous" /> Close PDF</Button>
          <h2 dir="auto" title={filename}>{filename}</h2>
          <span className="pdf-chrome__version">Saved original</span>
        </div>
        <div className="pdf-viewer__controls">
          {pages}
          <div className="pdf-chrome__actions">
            <div className="pdf-chrome__group" role="group" aria-label="Zoom">
              <Button size="icon" variant="quiet" aria-label="Zoom out" title="Zoom out"
                onClick={() => setZoom((value) => Math.max(0.5, value - 0.1))} disabled={!document || zoom <= 0.5}>
                <Icon name="minus" />
              </Button>
              <span className="pdf-chrome__zoom" aria-live="polite">{Math.round(zoom * 100)}%</span>
              <Button size="icon" variant="quiet" aria-label="Zoom in" title="Zoom in"
                onClick={() => setZoom((value) => Math.min(3, value + 0.1))} disabled={!document || zoom >= 3}>
                <Icon name="plus" />
              </Button>
            </div>
          </div>
        </div>
      </header>
      {content}
    </dialog>
  );
}
