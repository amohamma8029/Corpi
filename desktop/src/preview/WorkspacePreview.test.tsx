import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "../components/PdfViewer";
import { WorkspacePreview } from "./WorkspacePreview";

vi.mock("../api/client", () => { throw new Error("The preview imported the desktop core client."); });
vi.mock("@tauri-apps/api/core", () => { throw new Error("The preview imported the Tauri launcher."); });
vi.mock("pdfjs-dist/legacy/build/pdf.worker.mjs?worker", () => ({ default: class { terminate() {} } }));
vi.mock("pdfjs-dist/legacy/build/pdf.mjs", () => ({
  PDFWorker: { create: () => ({ destroy() {} }) },
  getDocument: () => ({
    destroy: async () => {},
    promise: Promise.resolve({
      numPages: 2,
      getPage: async () => ({ getViewport: () => ({ width: 612, height: 792 }) }),
    }),
  }),
}));

const dialog = HTMLDialogElement.prototype;
const showModal = Object.getOwnPropertyDescriptor(dialog, "showModal");
const close = Object.getOwnPropertyDescriptor(dialog, "close");
const scrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("The preview attempted a network call."); }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  Object.defineProperties(dialog, {
    showModal: { configurable: true, value: function (this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value: function (this: HTMLDialogElement) { this.open = false; } },
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  if (showModal) Object.defineProperty(dialog, "showModal", showModal);
  else Reflect.deleteProperty(dialog, "showModal");
  if (close) Object.defineProperty(dialog, "close", close);
  else Reflect.deleteProperty(dialog, "close");
  if (scrollIntoView) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", scrollIntoView);
  else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
});

function switchNotebook(name: RegExp) {
  fireEvent.keyDown(screen.getByRole("combobox", { name: "Open notebook" }), { key: "Enter" });
  fireEvent.click(screen.getByRole("option", { name }));
}

it("returns from the reader to the draft and stops a scripted reply without a late answer", async () => {
  render(<WorkspacePreview />);
  const draft = screen.getByRole("textbox", { name: "Message Corpi" });
  fireEvent.change(draft, { target: { value: "Did the instruments match?" } });
  const citedParagraph = screen.getByText(/The field report records/).closest(".message-paragraph") as HTMLElement;
  const citation = within(citedParagraph).getByRole("button", { name: "Open citation: Tidepool field report.pdf, page 2" });
  expect(within(citation).getByText("p.2")).toBeTruthy();
  expect(within(citation).getByText("Tidepool field report.pdf")).toBeTruthy();
  expect(citation.getAttribute("data-cited")).toBe("true");
  fireEvent.click(citation);
  const reader = await screen.findByRole("dialog");
  const page = within(reader).getByRole("spinbutton", { name: "Page number" });
  await waitFor(() => expect(page).toHaveProperty("value", "2"));
  fireEvent.click(within(reader).getByRole("button", { name: "Close PDF" }));
  expect(document.activeElement).toBe(citation);
  expect(draft).toHaveProperty("value", "Did the instruments match?");
  const missingParagraph = screen.getByText(/notebook entry mentions wind/).closest(".message-paragraph") as HTMLElement;
  fireEvent.click(within(missingParagraph).getByRole("button", { name: /Archived observation/ }));
  expect(screen.getByText(/sample citation is unavailable/)).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();

  vi.useFakeTimers();
  const send = screen.getByRole("button", { name: "Send" });
  send.focus();
  fireEvent.click(send);
  expect(screen.getByText(/Waiting for a reply/)).toBeTruthy();
  expect(document.activeElement).toBe(draft);
  fireEvent.change(draft, { target: { value: "Compare the next pair." } });
  const stop = screen.getByRole("button", { name: "Stop" });
  stop.focus();
  fireEvent.click(stop);
  expect(document.activeElement).toBe(draft);
  expect(draft).toHaveProperty("value", "Compare the next pair.");
  act(() => vi.advanceTimersByTime(3000));
  expect(screen.getByText("Reply stopped.")).toBeTruthy();
  expect(screen.queryByText(/Sample follow-up:/)).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it("keeps saved notes in their notebook and clears preview data on reload", () => {
  const view = render(<WorkspacePreview />);
  const contents = (article: HTMLElement) => Array.from(article.querySelectorAll(".message-paragraph"),
    (paragraph) => paragraph.textContent);
  const original = contents(screen.getAllByRole("article", { name: "Corpi reply" })[0]);
  fireEvent.click(screen.getByRole("button", { name: "View saved note" }));
  const saved = screen.getByRole("heading", { name: "North pool cooling" });
  expect(contents(saved.closest("article")!)).toEqual(original);
  fireEvent.click(screen.getByRole("button", { name: "Chat" }));
  fireEvent.change(screen.getByRole("combobox", { name: "Switch conversation" }), { target: { value: "methods" } });
  expect(screen.getByText(/How did we compare/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Save to Notes" }));
  fireEvent.click(screen.getByRole("button", { name: "View saved note" }));
  const noteName = "Survey method";
  const note = screen.getByRole("heading", { name: noteName });
  expect(document.activeElement).toBe(note);
  expect(within(note.closest("article")!).getByText(/same depth on both visits/)).toBeTruthy();
  switchNotebook(/Orchard notes/);
  fireEvent.click(screen.getByRole("button", { name: "Notes" }));
  expect(screen.queryByRole("heading", { name: noteName })).toBeNull();
  switchNotebook(/Coastal fieldwork/);
  expect(screen.getByRole("heading", { name: noteName })).toBeTruthy();
  view.unmount();
  render(<WorkspacePreview />);
  fireEvent.click(screen.getByRole("button", { name: "Notes" }));
  expect(screen.queryByRole("heading", { name: noteName })).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it("keeps selected PDFs with the draft and imports each sample only once per notebook", async () => {
  vi.useFakeTimers();
  render(<WorkspacePreview />);
  const fieldReport = "Tidepool field report.pdf";
  const sample = "Rock pool salinity log.pdf";
  const draft = screen.getByRole("textbox", { name: "Message Corpi" });
  const send = screen.getByRole("button", { name: "Send" });
  fireEvent.change(draft, { target: { value: "Compare the sampling times." } });

  const attach = screen.getByRole("button", { name: "Attach PDFs" });
  fireEvent.click(attach);
  const ready = screen.getByRole("checkbox", { name: fieldReport });
  expect(document.activeElement).toBe(ready);
  expect(screen.queryByRole("checkbox", { name: /Scanned survey appendix/ })).toBeNull();
  fireEvent.click(ready);
  fireEvent.keyDown(ready, { key: "Escape" });
  expect(document.activeElement).toBe(attach);
  expect(screen.queryByRole("dialog")).toBeNull();

  fireEvent.click(attach);
  fireEvent.click(screen.getByRole("button", { name: "Import sample PDF" }));
  expect(document.activeElement).toBe(draft);
  expect(draft).toHaveProperty("value", "Compare the sampling times.");
  const selected = screen.getByRole("list", { name: "Attached PDFs" });
  expect(within(selected).getByText(fieldReport)).toBeTruthy();
  expect(within(selected).getByText(sample)).toBeTruthy();
  expect(within(selected).getByText("Preparing")).toBeTruthy();
  expect(send).toHaveProperty("disabled", true);
  fireEvent.keyDown(draft, { key: "Enter", ctrlKey: true });
  expect(draft).toHaveProperty("value", "Compare the sampling times.");
  expect(screen.queryByText("Waiting for a reply…")).toBeNull();
  fireEvent.click(attach);
  const preparing = screen.getByRole("checkbox", { name: /Rock pool salinity log/ });
  fireEvent.click(preparing);
  expect(preparing).toHaveProperty("checked", false);
  expect(screen.getByRole("checkbox", { name: /Rock pool salinity log/ })).toBe(preparing);
  expect(send).toHaveProperty("disabled", false);
  fireEvent.click(preparing);
  fireEvent.keyDown(preparing, { key: "Escape" });
  expect(send).toHaveProperty("disabled", true);

  fireEvent.change(screen.getByRole("combobox", { name: "Switch conversation" }), { target: { value: "methods" } });
  expect(screen.queryByRole("list", { name: "Attached PDFs" })).toBeNull();
  fireEvent.change(screen.getByRole("combobox", { name: "Switch conversation" }), { target: { value: "tidepool" } });
  const resumedDraft = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message Corpi" });
  expect(resumedDraft).toHaveProperty("value", "Compare the sampling times.");
  resumedDraft.focus();
  resumedDraft.setSelectionRange(5, 5);
  act(() => vi.advanceTimersByTime(1800));
  expect(screen.getByRole("button", { name: "Send" })).toHaveProperty("disabled", false);
  expect(screen.getByText("Attached PDFs are ready.").closest('[role="status"]')).toBeTruthy();
  expect(document.activeElement).toBe(resumedDraft);
  expect(resumedDraft.selectionStart).toBe(5);
  fireEvent.click(screen.getByRole("button", { name: "Attach PDFs" }));
  fireEvent.click(screen.getByRole("button", { name: "Import sample PDF" }));
  expect(within(screen.getByRole("list", { name: "Attached PDFs" })).getAllByText(sample)).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: `Remove ${sample} from this message` }));
  expect(document.activeElement).toBe(screen.getByRole("button", { name: `Remove ${fieldReport} from this message` }));
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  const sent = screen.getByText("Compare the sampling times.").closest("article")!;
  expect(within(sent).getByText(fieldReport)).toBeTruthy();
  expect(within(sent).queryByText(sample)).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Sources" }));
  expect(screen.getByRole("heading", { name: sample })).toBeTruthy();
  switchNotebook(/Orchard notes/);
  fireEvent.click(screen.getByRole("button", { name: "Sources" }));
  expect(screen.queryByRole("heading", { name: sample })).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});
