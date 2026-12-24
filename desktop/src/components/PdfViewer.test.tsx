import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { PdfViewer } from "./PdfViewer";

const loadBytes = async () => new Uint8Array([37, 80, 68, 70]);
vi.mock("pdfjs-dist/legacy/build/pdf.worker.mjs?worker", () => ({
  default: class { terminate() {} },
}));
vi.mock("pdfjs-dist/legacy/build/pdf.mjs", () => ({
  PDFWorker: { create: () => ({ destroy() {} }) },
  getDocument: () => ({
    destroy: async () => {},
    promise: Promise.resolve({
      numPages: 2,
      getPage: async (number: number) => ({
        getViewport: ({ scale }: { scale: number }) => ({ width: 100 * scale, height: 100 * scale }),
        render: () => ({
          cancel() {},
          promise: number === 1 ? Promise.reject(new Error("Page one cannot render")) : Promise.resolve(),
        }),
      }),
    }),
  }),
}));

const originalShowModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "showModal");
const originalClose = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "close");
beforeEach(() => {
  // JSDOM has no layout/resize observer. Give the real tile effect a visible region.
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(300);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (originalShowModal) Object.defineProperty(HTMLDialogElement.prototype, "showModal", originalShowModal);
  else Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  if (originalClose) Object.defineProperty(HTMLDialogElement.prototype, "close", originalClose);
  else Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
});

it("keeps the canvas usable after a page error and clears the error when another page renders", async () => {
  // JSDOM has no modal API; actual focus/inert behavior is checked in native E2E.
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value: function (this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value: function (this: HTMLDialogElement) { this.open = false; } },
  });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({} as CanvasRenderingContext2D);
  render(<PdfViewer loadBytes={loadBytes}
    sourceId="source" importId="import" filename="two-pages.pdf" renderedPagePixelLimit={20_000_000}
    onClose={() => {}} />);
  expect((await screen.findByRole("alert")).textContent).toContain("Page one cannot render");
  const canvas = document.querySelector("canvas")!;
  const surface = canvas.parentElement!;
  const page = surface.parentElement!;
  expect(page.hidden).toBe(false);
  const close = screen.getByRole("button", { name: "Close PDF" });
  const pageInput = screen.getByRole("spinbutton", { name: "Page number" });
  close.focus();
  fireEvent.keyDown(close, { key: "Tab" });
  expect(document.activeElement).toBe(pageInput); // skip disabled Previous page
  fireEvent.keyDown(pageInput, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(close);
  fireEvent.click(screen.getByRole("button", { name: "Next page" }));
  await waitFor(() => expect(page.getAttribute("aria-busy")).toBe("false"));
  expect(screen.queryByRole("alert")).toBeNull();
  const input = screen.getByRole("spinbutton", { name: "Page number" });
  fireEvent.change(input, { target: { value: "1" } });
  expect(screen.getByLabelText("Page 2")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Go" }));
  expect(await screen.findByLabelText("Page 1")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Next page" }));
  await waitFor(() => expect(page.getAttribute("aria-busy")).toBe("false"));
  expect(document.querySelector("canvas")!.parentElement).toBe(surface);
  expect(document.querySelector("canvas")!.dataset.ready).toBe("true");
  expect(canvas.width).toBe(0);
  expect(canvas.height).toBe(0);
});

it("opens the exact initial citation page rather than page one", async () => {
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value: function (this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value: function (this: HTMLDialogElement) { this.open = false; } },
  });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({} as CanvasRenderingContext2D);
  render(<PdfViewer loadBytes={loadBytes}
    sourceId="source" importId="original-import" filename="two-pages.pdf" initialPage={2}
    renderedPagePixelLimit={20_000_000} onClose={() => {}} />);
  await waitFor(() => expect((screen.getByRole("spinbutton", { name: "Page number" }) as HTMLInputElement).value).toBe("2"));
  expect(screen.queryByRole("alert")).toBeNull();
});

it("rejects a citation outside the saved PDF instead of silently opening another page", async () => {
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value: function (this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value: function (this: HTMLDialogElement) { this.open = false; } },
  });
  render(<PdfViewer loadBytes={loadBytes}
    sourceId="source" importId="original-import" filename="two-pages.pdf" initialPage={3}
    renderedPagePixelLimit={20_000_000} onClose={() => {}} />);
  expect((await screen.findByRole("alert")).textContent).toContain("outside this PDF");
});
