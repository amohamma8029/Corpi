import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { PdfViewer } from "./PdfViewer";
import type { SavedPdfPassage } from "../api/questions";

const control = vi.hoisted(() => ({
  active: 0, maximum: 0, workers: 0, maximumWorkers: 0, started: 0, failPage: 0,
  holdNext: false, holdThumbnail: false, viewportWidth: 600, viewportHeight: 400, pdfWidth: 1700, pdfHeight: 1700, userUnit: 1,
  calls: [] as { page: number; canvas: HTMLCanvasElement; transform?: number[]; viewport: { width: number; height: number } }[],
  pending: [] as { finish: () => void; cancel: ReturnType<typeof vi.fn> }[],
  events: [] as string[], observers: [] as (() => void)[],
}));
vi.mock("pdfjs-dist/legacy/build/pdf.worker.mjs?worker", () => ({
  default: class {
    constructor() { control.workers++; control.started++; control.maximumWorkers = Math.max(control.maximumWorkers, control.workers); }
    terminate() { control.workers--; control.events.push("terminate"); }
  },
}));
vi.mock("pdfjs-dist/legacy/build/pdf.mjs", () => ({
  PDFWorker: { create: () => ({ destroy() {} }) },
  getDocument: () => ({
    destroy: async () => { control.events.push("destroy"); },
    promise: Promise.resolve({ numPages: 3, getPage: async (page: number) => ({
      pageNumber: page,
      userUnit: control.userUnit,
      getViewport: ({ scale }: { scale: number }) => ({ width: control.pdfWidth * scale, height: control.pdfHeight * scale }),
      render: (options: (typeof control.calls)[number]) => {
        control.active++;
        control.maximum = Math.max(control.maximum, control.active);
        control.calls.push({ ...options, page });
        let promise: Promise<void>;
        const cancel = vi.fn(() => { control.events.push("cancel"); });
        if (control.holdNext || (control.holdThumbnail && !options.transform)) {
          control.holdNext = false;
          if (!options.transform) control.holdThumbnail = false;
          promise = new Promise<void>((finish) => { control.pending.push({ finish, cancel }); });
        } else promise = control.failPage === page ? Promise.reject(new Error("Selected page failed")) : Promise.resolve();
        return { cancel, promise: promise.finally(() => { control.active--; control.events.push("settled"); }) };
      },
    }) }),
  }),
}));

const loadBytes = vi.fn<(signal: AbortSignal) => Promise<Uint8Array>>();
const props = { loadBytes, sourceId: "saved-source", importId: "original-import", filename: "original.pdf",
  renderedPagePixelLimit: 20_000_000, onClose() {} };
const savedPassage: SavedPdfPassage = {
  reference: { source_id: props.sourceId, source_version_id: "old-version", passage_id: "saved-passage" },
  import_id: props.importId, filename: props.filename, extraction_version_id: "saved-extraction",
  page_number: 2, quote: "Original saved passage.",
  location_format_version: 1, location: { page: 2, bbox: [195.03, 273.97, 219.03, 350] }, covers_whole_passage: true,
};
const modalDescriptors = ["showModal", "close"].map((name) => Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, name));
const surface = () => screen.getByTestId("pdf-tile-surface");
const scroller = () => surface().parentElement!;
async function ready() {
  await waitFor(() => expect(surface().dataset.pageWidth).toBeDefined());
  await waitFor(() => expect(scroller().getAttribute("aria-busy")).toBe("false"));
  expect(surface().querySelectorAll("canvas[data-ready='true']").length).toBeGreaterThan(0);
}

beforeEach(() => {
  Object.assign(control, { active: 0, maximum: 0, workers: 0, maximumWorkers: 0, started: 0, failPage: 0,
    holdNext: false, holdThumbnail: false, viewportWidth: 600, viewportHeight: 400, pdfWidth: 1700, pdfHeight: 1700, userUnit: 1,
    calls: [], pending: [], events: [], observers: [] });
  loadBytes.mockReset().mockResolvedValue(new Uint8Array([37, 80, 68, 70]));
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value: function (this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value: function (this: HTMLDialogElement) { this.open = false; } },
  });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({} as CanvasRenderingContext2D);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("pdf-viewer__page") ? control.viewportWidth : 0;
  });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("pdf-viewer__page") ? control.viewportHeight : 0;
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const host = this.dataset.testid === "pdf-tile-surface" ? this.parentElement : null;
    return { left: -(host?.scrollLeft ?? 0), top: -(host?.scrollTop ?? 0), width: 600, height: 400,
      right: 600, bottom: 400, x: 0, y: 0, toJSON() {} };
  });
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { control.observers.push(callback); }
    observe() {}
    disconnect() { control.events.push("disconnect"); }
  });
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => window.setTimeout(callback, 0));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id));
});
afterEach(async () => {
  cleanup();
  await act(async () => { for (const item of control.pending) item.finish(); });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  ["showModal", "close"].forEach((name, index) => {
    if (modalDescriptors[index]) Object.defineProperty(HTMLDialogElement.prototype, name, modalDescriptors[index]!);
    else Reflect.deleteProperty(HTMLDialogElement.prototype, name);
  });
});

it("paints only bounded visible tiles, in global coordinates, through one serial worker", async () => {
  render(<PdfViewer {...props} />);
  await ready();
  expect(control.maximum).toBe(1);
  expect(control.workers).toBe(1);
  expect(control.started).toBe(1);
  expect(control.calls.every(({ canvas }) => canvas.width <= 512 && canvas.height <= 512)).toBe(true);
  expect(control.calls.some(({ transform }) => transform?.join() === "1,0,0,1,-512,0")).toBe(true);
  expect(control.calls.every(({ viewport }) => viewport.width === 1700 * window.devicePixelRatio)).toBe(true);
});

it("returns focus to the fallback if the citation disappeared without reopening the reader", async () => {
  const opener = document.createElement("button");
  opener.textContent = "Open cited page";
  document.body.append(opener);
  opener.focus();
  try {
    const view = render(<>
      <input aria-label="Find a passage" />
      <PdfViewer {...props} opener={opener} fallbackFocus={() => screen.getByRole("textbox")} />
    </>);
    await ready();
    opener.remove();
    view.rerender(<>
      <input aria-label="Find a passage" />
      <PdfViewer {...props} opener={opener} fallbackFocus={() => screen.getByLabelText("Find a passage")} />
    </>);
    expect(loadBytes).toHaveBeenCalledTimes(1);
    view.rerender(<><input aria-label="Find a passage" /></>);
    expect(document.activeElement).toBe(screen.getByLabelText("Find a passage"));
  } finally {
    opener.remove();
  }
});

it("evicts and zeros off-screen backing while retaining still-visible canvas identities", async () => {
  render(<PdfViewer {...props} />);
  await ready();
  const first = surface().querySelector<HTMLCanvasElement>("[data-tile='0:0']")!;
  const retained = surface().querySelector<HTMLCanvasElement>("[data-tile='512:0']")!;
  scroller().scrollLeft = 550;
  fireEvent.scroll(scroller());
  await waitFor(() => expect(first.width).toBe(0));
  await ready();
  expect(first.height).toBe(0);
  expect(first.isConnected).toBe(false);
  expect(surface().querySelector("[data-tile='512:0']")).toBe(retained);
  expect(surface().querySelector("[data-tile='1024:0']")).not.toBeNull();
});

it("waits for cancelled zoom work to settle and rejects its late completion", async () => {
  control.holdNext = true;
  render(<PdfViewer {...props} />);
  await waitFor(() => expect(control.pending).toHaveLength(1));
  const old = control.calls[0].canvas;
  fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
  await waitFor(() => expect(control.pending[0].cancel).toHaveBeenCalled());
  expect(control.calls).toHaveLength(1);
  expect(old.width).toBe(0);
  await act(async () => { control.pending[0].finish(); });
  await ready();
  expect(old.dataset.ready).toBeUndefined();
  expect(surface().dataset.zoom).toBe("1.1");
  expect(control.maximum).toBe(1);
});

it("releases every canvas and settles rendering before destroying the document and worker", async () => {
  control.holdNext = true;
  const view = render(<PdfViewer {...props} />);
  await waitFor(() => expect(control.pending).toHaveLength(1));
  const old = control.calls[0].canvas;
  view.unmount();
  expect(old.width).toBe(0);
  expect(old.height).toBe(0);
  expect(control.events).not.toContain("destroy");
  await act(async () => { control.pending[0].finish(); });
  await waitFor(() => expect(control.workers).toBe(0));
  expect(control.events.indexOf("settled")).toBeLessThan(control.events.indexOf("destroy"));
  expect(control.events.indexOf("destroy")).toBeLessThan(control.events.indexOf("terminate"));
});

it("opens the exact saved citation page and rejects an out-of-range citation", async () => {
  const view = render(<PdfViewer {...props} initialPage={2} />);
  await ready();
  expect(control.calls.every(({ page }) => page === 2)).toBe(true);
  expect(loadBytes).toHaveBeenCalledWith(expect.any(AbortSignal));
  view.rerender(<PdfViewer {...props} initialPage={4} />);
  expect((await screen.findByRole("alert")).textContent).toContain("outside this PDF");
  expect(surface().querySelector("canvas")).toBeNull();
});

it("paints multiple rotated CropBox passages in page coordinates across zoom, navigation and ordinary opens", async () => {
  control.pdfWidth = 600;
  control.pdfHeight = 400;
  const nextPassage = { ...savedPassage, location: { page: 2, bbox: [280, 220, 340, 270] } };
  const target = { page: 2, passages: [savedPassage, nextPassage] };
  const view = render(<PdfViewer {...props} initialPage={2} pageTarget={target} />);
  await ready();
  const marks = () => Array.from(surface().querySelectorAll<HTMLElement>(".pdf-reader__highlight"));
  expect(marks()).toHaveLength(2);
  expect(parseFloat(marks()[0].style.left)).toBeCloseTo(195.03 / 6);
  expect(parseFloat(marks()[0].style.top)).toBeCloseTo(12.5);
  expect(parseFloat(marks()[0].style.width)).toBeCloseTo(4);
  expect(parseFloat(marks()[0].style.height)).toBeCloseTo((350 - 273.97) / 4);
  expect(marks()[0].getAttribute("aria-hidden")).toBe("true");
  expect(screen.queryByRole("region", { name: /Saved quote/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
  await ready();
  expect(surface().style.width).toBe("660px");
  expect(parseFloat(marks()[0].style.top)).toBeCloseTo(12.5);
  fireEvent.click(screen.getByRole("button", { name: "Next page" }));
  expect(marks()).toHaveLength(0);
  await ready();
  fireEvent.click(screen.getByRole("button", { name: "Previous page" }));
  await ready();
  expect(marks()).toHaveLength(2);
  view.rerender(<PdfViewer {...props} initialPage={2} />);
  expect(marks()).toHaveLength(0);
  await ready();
  expect(marks()).toHaveLength(0);
  view.rerender(<PdfViewer {...props} initialPage={2} pageTarget={target} />);
  await ready();
  expect(marks()).toHaveLength(2);
  view.rerender(<PdfViewer {...props} importId="replacement-import" initialPage={2} pageTarget={target} />);
  expect(marks()).toHaveLength(0);
  await ready();
  expect(marks()).toHaveLength(0);
});

it("keeps a reliable highlight alongside a separate uncertain quote on the same page", async () => {
  const uncertain = { ...savedPassage, quote: "The next saved passage.", location: { page: 2 } };
  render(<PdfViewer {...props} initialPage={2} pageTarget={{ page: 2, passages: [savedPassage, uncertain] }} />);
  await ready();
  expect(surface().querySelectorAll(".pdf-reader__highlight")).toHaveLength(1);
  const quotes = screen.getByRole("region", { name: "Saved quote" });
  expect([...quotes.querySelectorAll("blockquote")].map(quote => quote.textContent)).toEqual([uncertain.quote]);
});

it.each<[string, Partial<SavedPdfPassage>]>([
  ["unknown format", { location_format_version: 2 }],
  ["wrong location page", { location: { ...savedPassage.location, page: 1 } }],
  ["missing box", { location: { page: 2 } }],
  ["non-finite box", { location: { page: 2, bbox: [10, 30, Number.POSITIVE_INFINITY, 48] } }],
  ["inverted box", { location: { page: 2, bbox: [100, 30, 10, 48] } }],
  ["off-page box", { location: { page: 2, bbox: [-1, 30, 100, 48] } }],
  ["partial passage", { covers_whole_passage: false, reference: { ...savedPassage.reference, text_range: [3, 12] } }],
])("shows exact plain text for a %s", async (_, uncertain) => {
  const quote = "🌧️ café\nالمطر <b> falls.";
  render(<PdfViewer {...props} initialPage={2} pageTarget={{ page: 2, passages: [{ ...savedPassage, ...uncertain, quote }] }} />);
  await ready();
  const region = screen.getByRole("region", { name: "Saved quote" });
  expect(region.querySelector("blockquote")?.textContent).toBe(quote);
  expect(region.querySelector("b")).toBeNull();
  expect(surface().querySelector(".pdf-reader__highlight")).toBeNull();
  const zoom = screen.getByRole("button", { name: "Zoom in" });
  zoom.focus();
  fireEvent.keyDown(zoom, { key: "Tab" });
  expect(document.activeElement).toBe(region);
  fireEvent.click(screen.getByRole("button", { name: "Next page" }));
  expect(screen.queryByRole("region", { name: "Saved quote" })).toBeNull();
});

it("falls back to the saved quote when PDF.js reports nonstandard page units", async () => {
  control.userUnit = 2;
  render(<PdfViewer {...props} initialPage={2} pageTarget={{ page: 2, passages: [savedPassage] }} />);
  await ready();
  expect(screen.getByRole("region", { name: "Saved quote" })).toBeTruthy();
  expect(surface().querySelector(".pdf-reader__highlight")).toBeNull();
});

it("shows a genuine tile failure and recovers on another page without hiding toolbar/focus controls", async () => {
  control.failPage = 1;
  render(<PdfViewer {...props} />);
  expect((await screen.findByRole("alert")).textContent).toContain("Selected page failed");
  const close = screen.getByRole("button", { name: "Close PDF" });
  close.focus();
  fireEvent.keyDown(close, { key: "Tab" });
  expect(document.activeElement).toBe(screen.getByRole("spinbutton", { name: "Page number" }));
  fireEvent.click(screen.getByRole("button", { name: "Next page" }));
  await ready();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(surface().dataset.pageNumber).toBe("2");
});

it("aborts a pending file request and never creates a worker for its late bytes", async () => {
  let finish!: (bytes: Uint8Array<ArrayBuffer>) => void;
  loadBytes.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  const view = render(<PdfViewer {...props} />);
  const signal = loadBytes.mock.calls[0][0];
  view.unmount();
  expect(signal.aborted).toBe(true);
  await act(async () => { finish(new Uint8Array([37, 80, 68, 70])); });
  expect(control.started).toBe(0);
});

it("keeps the original near-20-MP resolution at high zoom and releases old zoom tiles", async () => {
  render(<PdfViewer {...props} />);
  await ready();
  const old = [...surface().querySelectorAll("canvas")];
  for (let index = 0; index < 17; index++) fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
  await ready();
  expect(Number(surface().dataset.pageWidth) * Number(surface().dataset.pageHeight)).toBeGreaterThanOrEqual(19_000_000);
  expect(Number(surface().dataset.pageWidth) * Number(surface().dataset.pageHeight)).toBeLessThanOrEqual(20_000_000);
  expect(old.every((canvas) => canvas.width === 0 && canvas.height === 0)).toBe(true);
  expect(control.maximum).toBe(1);
});

it("refreshes newly visible regions after resize without retaining removed tiles", async () => {
  render(<PdfViewer {...props} />);
  await ready();
  const old = surface().querySelector<HTMLCanvasElement>("[data-tile='0:0']")!;
  scroller().scrollTop = 600;
  act(() => { for (const callback of control.observers) callback(); });
  await waitFor(() => expect(old.width).toBe(0));
  await ready();
  expect(surface().querySelector("[data-tile='0:512']")).not.toBeNull();
});

it("waits for the old saved import's worker to stop before creating its successor", async () => {
  control.holdNext = true;
  const view = render(<PdfViewer {...props} />);
  await waitFor(() => expect(control.pending).toHaveLength(1));
  view.rerender(<PdfViewer {...props} importId="new-saved-import" />);
  await waitFor(() => expect(loadBytes).toHaveBeenCalledTimes(2));
  expect(control.started).toBe(1);
  await act(async () => { control.pending[0].finish(); });
  await ready();
  expect(control.started).toBe(2);
  expect(control.maximumWorkers).toBe(1);
});

it("fits the full page to the inline panel, preserves focus, and opens the reader from the painted page", async () => {
  control.pdfWidth = 1200;
  control.pdfHeight = 1800;
  const onPageChange = vi.fn();
  const onOpenReader = vi.fn();
  const onClose = vi.fn();
  const onThumbnail = vi.fn();
  const view = render(<input aria-label="Find a passage" />);
  const input = screen.getByRole("textbox");
  input.focus();
  view.rerender(<>
    <input aria-label="Find a passage" />
    <PdfViewer {...props} inline initialPage={2} onPageChange={onPageChange} onOpenReader={onOpenReader}
      onClose={onClose} onThumbnail={onThumbnail} />
  </>);
  await ready();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(input);
  expect(screen.getByRole("region", { name: "PDF preview" })).toBeTruthy();
  expect(screen.getByText("2 of 3")).toBeTruthy();
  expect(parseFloat(surface().style.width)).toBeCloseTo(400 * 1200 / 1800);
  expect(parseFloat(surface().style.height)).toBeCloseTo(400);
  expect(onPageChange.mock.calls).toEqual([[2, 3]]);
  expect(onThumbnail).not.toHaveBeenCalled();
  expect(control.calls.every(({ transform }) => transform !== undefined)).toBe(true);

  const openReader = screen.getByRole("button", { name: "Open PDF" });
  fireEvent.click(openReader);
  expect(onOpenReader).toHaveBeenCalledWith(2, openReader);
  openReader.focus();
  expect(fireEvent.keyDown(openReader, { key: "Tab" })).toBe(true);
  control.viewportWidth = 150;
  control.viewportHeight = 700;
  act(() => { for (const callback of control.observers) callback(); });
  await ready();
  expect(parseFloat(surface().style.width)).toBeCloseTo(150);
  expect(parseFloat(surface().style.height)).toBeCloseTo(225);
  expect(document.activeElement).toBe(openReader);
  expect(onPageChange.mock.calls).toEqual([[2, 3]]);
  expect(loadBytes).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Close preview" }));
  expect(onClose).toHaveBeenCalledOnce();
  input.focus();
  view.rerender(<input aria-label="Find a passage" />);
  expect(document.activeElement).toBe(input);
});

it("reports no page or reader destination for a cancelled or failed inline paint", async () => {
  control.holdNext = true;
  control.failPage = 3;
  const onPageChange = vi.fn();
  const onOpenReader = vi.fn();
  render(<PdfViewer {...props} inline initialPage={2} onPageChange={onPageChange} onOpenReader={onOpenReader} />);
  await waitFor(() => expect(control.pending).toHaveLength(1));
  const openReader = screen.getByRole("button", { name: "Open PDF" });
  expect(openReader.getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(openReader);
  fireEvent.click(screen.getByRole("button", { name: "Next page" }));
  expect(control.pending[0].cancel).toHaveBeenCalled();
  await act(async () => { control.pending[0].finish(); });
  expect((await screen.findByRole("alert")).textContent).toBe("Selected page failed");
  fireEvent.click(openReader);
  expect(onPageChange).not.toHaveBeenCalled();
  expect(onOpenReader).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Previous page" }));
  await ready();
  expect(onPageChange.mock.calls).toEqual([[2, 3]]);
  expect(openReader.getAttribute("aria-disabled")).toBe("false");
});

it("does not report an inline page until it has room to paint", async () => {
  control.viewportWidth = 0;
  const onPageChange = vi.fn();
  render(<PdfViewer {...props} inline onPageChange={onPageChange} />);
  await waitFor(() => expect(screen.getByText("1 of 3")).toBeTruthy());
  expect(control.calls).toHaveLength(0);
  expect(onPageChange).not.toHaveBeenCalled();
  control.viewportWidth = 200;
  act(() => { for (const callback of control.observers) callback(); });
  await ready();
  expect(onPageChange).toHaveBeenCalledWith(1, 3);
});

it("makes a full-page thumbnail after a successful overlay paint using its existing worker", async () => {
  control.pdfWidth = 1000;
  control.pdfHeight = 2200;
  const image = "data:image/png;base64,thumbnail";
  const encode = vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockImplementation(function (this: HTMLCanvasElement) {
    expect(this.width).toBeLessThanOrEqual(96);
    expect(this.height).toBe(144);
    expect(this.isConnected).toBe(false);
    return image;
  });
  const onPageChange = vi.fn();
  const onThumbnail = vi.fn();
  render(<PdfViewer {...props} initialPage={2} onPageChange={onPageChange} onThumbnail={onThumbnail} />);
  await ready();
  await waitFor(() => expect(onThumbnail).toHaveBeenCalledWith(2, image));
  expect(onPageChange.mock.invocationCallOrder[0]).toBeLessThan(onThumbnail.mock.invocationCallOrder[0]);
  expect(encode).toHaveBeenCalledWith("image/png");
  const capture = control.calls.find(({ transform }) => !transform)!;
  expect(capture.page).toBe(2);
  expect(capture.viewport.width / capture.viewport.height).toBeCloseTo(1000 / 2200);
  expect(capture.canvas.width).toBe(0);
  expect(capture.canvas.height).toBe(0);
  expect(control.maximum).toBe(1);
  expect(control.started).toBe(1);
  expect(loadBytes).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
  await ready();
  expect(encode).toHaveBeenCalledTimes(1);
  expect(onPageChange).toHaveBeenCalledTimes(1);
});

it("cancels an in-flight thumbnail on close, cleans up its canvas, and discards late output", async () => {
  control.holdThumbnail = true;
  const encode = vi.spyOn(HTMLCanvasElement.prototype, "toDataURL");
  const onThumbnail = vi.fn();
  const view = render(<PdfViewer {...props} onThumbnail={onThumbnail} />);
  await ready();
  await waitFor(() => expect(control.pending).toHaveLength(1));
  const capture = control.calls.find(({ transform }) => !transform)!;
  view.unmount();
  expect(control.pending[0].cancel).toHaveBeenCalled();
  expect(control.events).not.toContain("destroy");
  await act(async () => { control.pending[0].finish(); });
  await waitFor(() => expect(control.workers).toBe(0));
  expect(capture.canvas.width).toBe(0);
  expect(capture.canvas.height).toBe(0);
  expect(encode).not.toHaveBeenCalled();
  expect(onThumbnail).not.toHaveBeenCalled();
});

it("waits for a cancelled thumbnail before painting the next overlay page", async () => {
  control.holdThumbnail = true;
  const image = "data:image/png;base64,thumbnail";
  const encode = vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(image);
  const onThumbnail = vi.fn();
  render(<PdfViewer {...props} onThumbnail={onThumbnail} />);
  await ready();
  await waitFor(() => expect(control.pending).toHaveLength(1));
  fireEvent.click(screen.getByRole("button", { name: "Next page" }));
  expect(control.pending[0].cancel).toHaveBeenCalled();
  expect(control.calls.every(({ page }) => page === 1)).toBe(true);
  await act(async () => { control.pending[0].finish(); });
  await ready();
  await waitFor(() => expect(onThumbnail.mock.calls).toEqual([[2, image]]));
  expect(encode).toHaveBeenCalledTimes(1);
  expect(control.maximum).toBe(1);
  expect(control.started).toBe(1);
});
