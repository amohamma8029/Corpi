import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "../components/PdfViewer";
import { MessageContent } from "../workspace/ChatEvidence";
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
const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("The preview attempted a network call."); }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    get() { throw new Error("The preview attempted to access the real clipboard."); },
  });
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
  if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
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

it("returns from the reader to the draft and stops a scripted reply without a late answer", { timeout: 10_000 }, async () => {
  render(<WorkspacePreview />);
  const draft = screen.getByRole("textbox", { name: "Message Corpi" });
  fireEvent.change(draft, { target: { value: "Did the instruments match?" } });
  const citedParagraph = screen.getByText(/The field report records/).closest(".chat-claim") as HTMLElement;
  const citation = within(citedParagraph).getByRole("button", { name: "Open citation: Tidepool field report.pdf, page 2" });
  expect(within(citation).getByText("1")).toBeTruthy();
  expect(citation.getAttribute("data-cited")).toBe("true");
  fireEvent.click(citation);
  const reader = await screen.findByRole("dialog");
  const page = within(reader).getByRole("spinbutton", { name: "Page number" });
  await waitFor(() => expect(page).toHaveProperty("value", "2"));
  fireEvent.click(within(reader).getByRole("button", { name: "Close PDF" }));
  expect(document.activeElement).toBe(citation);
  expect(draft).toHaveProperty("value", "Did the instruments match?");
  const missingParagraph = screen.getByText(/notebook entry mentions wind/).closest(".chat-claim") as HTMLElement;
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

it("attaches through the composer while Notes is open and returns from the cited page to the exact answer", { timeout: 10_000 }, async () => {
  render(<WorkspacePreview />);
  const contents = (article: HTMLElement) => Array.from(article.querySelectorAll(".chat-claim"),
    (paragraph) => paragraph.textContent);
  const initialReply = screen.getAllByRole("article", { name: "Corpi reply" })[0];
  const original = contents(initialReply);
  const citationTitle = "Tidepool field report.pdf";
  const switcher = screen.getByRole("combobox", { name: "Switch conversation" });
  fireEvent.change(switcher, { target: { value: "methods" } });
  const draft = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message Corpi" });
  fireEvent.change(draft, { target: { value: "Notes should stay beside this draft." } });
  draft.setSelectionRange(8, 13);
  fireEvent.click(screen.getByRole("button", { name: "Notes" }));
  const pane = within(screen.getByRole("complementary", { name: "Notebook notes 3" }));
  const search = pane.getByRole("searchbox", { name: "Find a note" });
  expect(search).toHaveProperty("placeholder", "Find a note");
  expect(document.activeElement).toBe(search);
  const currentNote = pane.getByRole("button", { name: /North pool cooling/ });
  expect(currentNote.getAttribute("aria-current")).toBe("true");
  fireEvent.click(currentNote);
  const saved = screen.getByRole("heading", { name: "North pool cooling" });
  expect(contents(saved.closest("article")!)).toEqual(original);
  expect(screen.getByRole("textbox", { name: "Message Corpi" })).toBe(draft);
  const note = within(saved.closest("article")!);
  fireEvent.click(note.getByText("Sources (2)"));
  expect(note.queryByRole("button", { name: /attach/i })).toBeNull();
  expect(screen.queryByRole("list", { name: "Attached PDFs" })).toBeNull();

  const attach = screen.getByRole("button", { name: "Attach PDFs" });
  fireEvent.click(attach);
  const picker = within(screen.getByRole("dialog", { name: "Notebook PDFs" }));
  const choice = picker.getByRole("checkbox", { name: citationTitle });
  expect(document.activeElement).toBe(choice);
  fireEvent.click(choice);
  expect(choice).toHaveProperty("checked", true);
  fireEvent.keyDown(choice, { key: "Escape" });
  expect(document.activeElement).toBe(attach);
  expect(screen.queryByRole("dialog", { name: "Notebook PDFs" })).toBeNull();
  expect(draft).toHaveProperty("value", "Notes should stay beside this draft.");
  expect(draft.selectionStart).toBe(8);
  expect(draft.selectionEnd).toBe(13);
  expect(screen.queryByText("Waiting for a reply…")).toBeNull();
  expect(within(screen.getByRole("list", { name: "Attached PDFs" })).getByText(citationTitle)).toBeTruthy();

  const citedPage = note.getByRole("button", { name: `Open cited PDF: ${citationTitle}, page 2` });
  expect(within(citedPage).getByText("p.2")).toBeTruthy();
  fireEvent.click(citedPage);
  const reader = await screen.findByRole("dialog", { name: "PDF viewer" });
  expect(within(reader).getByText(citationTitle)).toBeTruthy();
  await waitFor(() => expect(within(reader).getByRole("spinbutton", { name: "Page number" })).toHaveProperty("value", "2"));
  fireEvent.click(within(reader).getByRole("button", { name: "Close PDF" }));
  expect(document.activeElement).toBe(citedPage);
  expect(pane.getByRole("heading", { name: "North pool cooling" })).toBe(saved);
  expect(note.getByRole("button", { name: `Open cited PDF: ${citationTitle}, page 2` })).toBe(citedPage);
  expect(draft).toHaveProperty("value", "Notes should stay beside this draft.");
  expect(within(screen.getByRole("list", { name: "Attached PDFs" })).getByText(citationTitle)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Show answer in Chat" }));
  expect(document.activeElement).toBe(screen.getAllByRole("article", { name: "Corpi reply" })[0]);
  expect(screen.queryByRole("complementary")).toBeNull();
  expect(screen.queryByRole("list", { name: "Attached PDFs" })).toBeNull();
  fireEvent.change(switcher, { target: { value: "methods" } });
  expect(screen.getByRole("textbox", { name: "Message Corpi" })).toHaveProperty("value", "Notes should stay beside this draft.");
  expect(within(screen.getByRole("list", { name: "Attached PDFs" })).getByText(citationTitle)).toBeTruthy();
  expect(fetch).not.toHaveBeenCalled();
});

it("keeps questions labeled for assistive technology and citation Sources separate from draft attachments", { timeout: 10_000 }, async () => {
  render(<WorkspacePreview />);
  const question = within(screen.getAllByRole("article", { name: "Your message" })[0]);
  expect(question.queryByText("You", { exact: true })).toBeNull();
  expect(question.getByText(/Summarize the north pool/)).toBeTruthy();
  const draft = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message Corpi" });
  fireEvent.change(draft, { target: { value: "Compare the two visits.\nUse the same depth." } });
  const reply = within(screen.getAllByRole("article", { name: "Corpi reply" })[0]);
  const summary = reply.getByText("Sources (2)");
  fireEvent.click(summary);
  const sources = within(summary.closest("details")!);
  const citedPage = sources.getByRole("button", { name: "Open cited PDF: Tidepool field report.pdf, page 2" });
  expect(sources.queryByRole("button", { name: /attach/i })).toBeNull();
  fireEvent.click(citedPage);
  const reader = await screen.findByRole("dialog", { name: "PDF viewer" });
  expect(within(reader).getByText("Tidepool field report.pdf")).toBeTruthy();
  await waitFor(() => expect(within(reader).getByRole("spinbutton", { name: "Page number" })).toHaveProperty("value", "2"));
  fireEvent.click(within(reader).getByRole("button", { name: "Close PDF" }));
  expect(document.activeElement).toBe(citedPage);

  const choices = within(sources.getByRole("group", { name: "Cited sources" }));
  fireEvent.click(choices.getByRole("button", { name: /Archived observation/ }));
  expect(sources.queryByText(/PDF preparing|PDF unavailable for attachment/i)).toBeNull();
  const missingPage = sources.getByRole("button", { name: "Citation unavailable: Archived observation" });
  fireEvent.click(missingPage);
  expect(screen.getByText("This sample citation is unavailable.")).toBeTruthy();
  expect(screen.queryByRole("list", { name: "Attached PDFs" })).toBeNull();
  expect(draft).toHaveProperty("value", "Compare the two visits.\nUse the same depth.");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByText("Waiting for a reply…")).toBeNull();
});

it("opens the selected citation by identity even when two citations share a filename and page", () => {
  const title = "Survey.pdf";
  const first = { id: "first-passage", title, page: 2, excerpt: "First survey result." };
  const second = { id: "second-passage", title, page: 2, excerpt: "Second survey result." };
  const message = {
    id: "answer", role: "answer" as const, paragraphs: [{
      text: "The survey results differ.", citations: [first, second],
    }],
  };
  const openCitation = vi.fn();
  render(<MessageContent message={message} onCitation={openCitation} />);
  fireEvent.click(screen.getByText("Sources (2)"));
  expect(screen.getByText(first.excerpt)).toBeTruthy();
  const choices = within(screen.getByRole("group", { name: "Cited sources" }));
  fireEvent.click(choices.getByRole("button", { name: `2 ${title}` }));
  expect(screen.getByText(second.excerpt)).toBeTruthy();
  expect(screen.queryByText(first.excerpt)).toBeNull();
  expect(openCitation).not.toHaveBeenCalled();
  const opener = screen.getByRole("button", { name: `Open cited PDF: ${title}, page 2` });
  fireEvent.click(opener);
  expect(openCitation).toHaveBeenCalledExactlyOnceWith(second, opener);
});

it("searches, removes and restores saved notes and keeps them scoped to the sample notebook", { timeout: 10_000 }, () => {
  const view = render(<WorkspacePreview />);
  fireEvent.change(screen.getByRole("combobox", { name: "Switch conversation" }), { target: { value: "methods" } });
  expect(screen.getByText(/How did we compare/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Save to Notes" }));
  fireEvent.click(screen.getByRole("button", { name: "View saved note" }));
  const pane = within(screen.getByRole("complementary"));
  const note = pane.getByRole("heading", { name: "Survey method" });
  expect(document.activeElement).toBe(note);
  expect(pane.getByText(/The team recorded the water temperature/, { selector: ".chat-claim" }).textContent)
    .toContain("same depth on both visits.");
  fireEvent.click(pane.getByRole("button", { name: "Remove note" }));
  expect(pane.getByText("Note removed.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Save to Notes" })).toBeTruthy();
  fireEvent.click(pane.getByRole("button", { name: "Restore note" }));
  expect(screen.getByRole("button", { name: "View saved note" })).toBeTruthy();
  fireEvent.click(pane.getByRole("button", { name: "All notes" }));
  const search = pane.getByRole("searchbox", { name: "Find a note" });
  fireEvent.change(search, { target: { value: "same depth on both visits" } });
  const result = pane.getByRole("button", { name: /Survey method/ });
  expect(pane.queryByRole("button", { name: /Before the next survey/ })).toBeNull();
  fireEvent.click(result);
  fireEvent.change(screen.getByRole("combobox", { name: "Switch conversation" }), { target: { value: "tidepool" } });
  fireEvent.click(screen.getByRole("button", { name: "Show answer in Chat" }));
  expect(document.activeElement).toBe(screen.getByRole("article", { name: "Corpi reply" }));

  switchNotebook(/Orchard notes/);
  fireEvent.click(screen.getByRole("button", { name: "Notes" }));
  expect(screen.getByText("Save a reply to keep it here.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Survey method/ })).toBeNull();
  switchNotebook(/Coastal fieldwork/);
  const notes = screen.getByRole("button", { name: "Notes" });
  fireEvent.click(notes);
  expect(screen.getByRole("button", { name: /Survey method/ })).toBeTruthy();
  fireEvent.keyDown(screen.getByRole("searchbox", { name: "Find a note" }), { key: "Escape" });
  expect(screen.queryByRole("complementary")).toBeNull();
  expect(document.activeElement).toBe(notes);
  view.unmount();
  render(<WorkspacePreview />);
  fireEvent.click(screen.getByRole("button", { name: "Notes" }));
  expect(screen.queryByRole("button", { name: /Survey method/ })).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it("keeps draft and picks across conversations and holds Send while the sample PDF is preparing", { timeout: 10_000 }, () => {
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
  expect(screen.getAllByRole("status").map((status) => status.textContent)).toContain(`Preparing ${sample} for search.`);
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
  expect(fetch).not.toHaveBeenCalled();
});

it("offers the imported sample as an existing PDF and keeps it in Library after removing its draft reference", { timeout: 10_000 }, () => {
  vi.useFakeTimers();
  render(<WorkspacePreview />);
  const fieldReport = "Tidepool field report.pdf";
  const sample = "Rock pool salinity log.pdf";
  const draft = screen.getByRole("textbox", { name: "Message Corpi" });
  fireEvent.change(draft, { target: { value: "Compare the sampling times." } });
  const attach = screen.getByRole("button", { name: "Attach PDFs" });
  fireEvent.click(attach);
  fireEvent.click(screen.getByRole("checkbox", { name: fieldReport }));
  fireEvent.click(screen.getByRole("button", { name: "Import sample PDF" }));
  act(() => vi.advanceTimersByTime(1800));
  fireEvent.click(attach);
  expect(screen.queryByRole("button", { name: "Import sample PDF" })).toBeNull();
  expect(screen.getByRole("checkbox", { name: sample })).toHaveProperty("checked", true);
  fireEvent.keyDown(screen.getByRole("checkbox", { name: sample }), { key: "Escape" });
  expect(within(screen.getByRole("list", { name: "Attached PDFs" })).getAllByText(sample)).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: `Remove ${sample} from this message` }));
  expect(document.activeElement).toBe(screen.getByRole("button", { name: `Remove ${fieldReport} from this message` }));
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  const sent = screen.getByText("Compare the sampling times.").closest("article")!;
  expect(within(sent).getByText(fieldReport)).toBeTruthy();
  expect(within(sent).queryByText(sample)).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Library" }));
  expect(screen.getByRole("button", { name: sample })).toBeTruthy();
  const actions = screen.getByRole("button", { name: `File actions for ${sample}` });
  fireEvent.click(actions);
  expect(document.getElementById(actions.getAttribute("aria-controls")!)?.textContent).toContain("Sample import");
  switchNotebook(/Orchard notes/);
  fireEvent.click(screen.getByRole("button", { name: "Library" }));
  expect(screen.queryByRole("button", { name: sample })).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it("recovers sample files from the bell and creates an empty notebook without carrying those files over", async () => {
  render(<WorkspacePreview />);
  fireEvent.click(screen.getByRole("button", { name: "Library" }));
  const files = () => screen.getByRole("list", { name: "Notebook PDFs" });
  expect(files().children).toHaveLength(5);
  fireEvent.click(screen.getByRole("button", { name: "Needs attention (2)" }));
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(within(files()).getByRole("button", { name: "Estuary transect.pdf" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Re-import" }));
  expect(files().children).toHaveLength(7);
  expect(screen.queryByRole("button", { name: /Needs attention/ })).toBeNull();
  switchNotebook(/New notebook/);
  fireEvent.change(await screen.findByLabelText("Notebook title"), { target: { value: "Another study" } });
  fireEvent.click(screen.getByRole("button", { name: "Create notebook" }));
  expect(screen.getByText("No sample PDFs yet.")).toBeTruthy();
  switchNotebook(/Coastal fieldwork/);
  expect(files().children).toHaveLength(7);
  expect(fetch).not.toHaveBeenCalled();
});

it("keeps sample passage search inside Library and restores the exact result and focus after reading", async () => {
  render(<WorkspacePreview />);
  expect(screen.getByText("Fictional preview")).toBeTruthy();
  const tabs = within(screen.getByRole("navigation", { name: "Notebook views" }));
  expect(tabs.getAllByRole("button").map((tab) => tab.textContent?.trim())).toEqual(["Library", "Chat", "Settings"]);
  fireEvent.click(tabs.getByRole("button", { name: "Library" }));
  const search = screen.getByRole("searchbox", { name: "Search files and passages" });
  fireEvent.change(search, { target: { value: "north pool" } });
  const result = screen.getByRole("button", { name: "Open Tidepool field report.pdf, page 2" });
  expect(result.hasAttribute("data-cited")).toBe(false);
  fireEvent.click(result);
  const reader = await screen.findByRole("dialog");
  await waitFor(() => expect(within(reader).getByRole("spinbutton", { name: "Page number" })).toHaveProperty("value", "2"));
  fireEvent.click(within(reader).getByRole("button", { name: "Close PDF" }));
  expect(document.activeElement).toBe(result);
  expect(search).toHaveProperty("value", "north pool");
  fireEvent.change(search, { target: { value: "Tidepool field" } });
  expect(screen.getByRole("button", { name: "Tidepool field report.pdf" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Weather station export.pdf" })).toBeNull();
  fireEvent.click(tabs.getByRole("button", { name: "Settings" }));
  expect(screen.getByRole("heading", { name: "Preview settings" })).toBeTruthy();
  fireEvent.click(tabs.getByRole("button", { name: "Library" }));
  expect(screen.getByRole("searchbox", { name: "Search files and passages" })).toHaveProperty("value", "Tidepool field");
  expect(fetch).not.toHaveBeenCalled();
});

it("copies only the answer on request and confirms success without opening a dialog", async () => {
  vi.useFakeTimers();
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  render(<WorkspacePreview />);
  const reply = within(screen.getAllByRole("article", { name: "Corpi reply" })[0]);
  const copy = reply.getByRole("button", { name: "Copy answer" });
  expect(writeText).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(copy); });
  expect(writeText).toHaveBeenCalledExactlyOnceWith([
    "The north pool cooled by five degrees. The field report records 21 °C at the first visit and 16 °C in the afternoon.",
    "Both readings were taken at the same depth, so they’re comparable.",
    "An older notebook entry mentions wind. I’d leave that detail out of the field notes.",
  ].join("\n\n"));
  expect(reply.getByRole("button", { name: "Copied" })).toBe(copy);
  expect(screen.queryByRole("dialog")).toBeNull();
  act(() => vi.advanceTimersByTime(1600));
  expect(reply.getByRole("button", { name: "Copy answer" })).toBe(copy);
});

it("selects the answer for manual copying if access is denied and keeps the draft intact", async () => {
  const writeText = vi.fn().mockRejectedValue(new DOMException("Denied", "NotAllowedError"));
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  render(<WorkspacePreview />);
  const reply = screen.getAllByRole("article", { name: "Corpi reply" })[0];
  const copy = within(reply).getByRole("button", { name: "Copy answer" });
  fireEvent.click(copy);
  const dialog = await screen.findByRole("dialog", { name: "Copy answer" });
  expect(writeText).toHaveBeenCalledOnce();
  const text = within(dialog).getByRole<HTMLTextAreaElement>("textbox", { name: "Answer text" });
  expect(text.readOnly).toBe(true);
  expect(text.value).toContain("The north pool cooled by five degrees.");
  expect(text.selectionEnd - text.selectionStart).toBe(text.value.length);
  fireEvent.click(within(dialog).getByRole("button", { name: "Close copy answer" }));
  expect(document.activeElement).toBe(copy);

  const draft = screen.getByRole("textbox", { name: "Message Corpi" });
  fireEvent.change(draft, { target: { value: "قارن درجات الحرارة\nCompare temperatures." } });
  const model = screen.getByRole("button", { name: "Model and effort" });
  fireEvent.click(model);
  const picker = within(screen.getByRole("dialog", { name: "Model and effort" }));
  const modelSelect = picker.getByRole("combobox", { name: "Model" });
  expect(document.activeElement).toBe(modelSelect);
  fireEvent.click(picker.getByRole("radio", { name: "High" }));
  fireEvent.click(picker.getByRole("button", { name: "Use model" }));
  expect(document.activeElement).toBe(model);
  expect(model.textContent).toContain("High");
  fireEvent.click(model);
  const reopened = within(screen.getByRole("dialog", { name: "Model and effort" }));
  fireEvent.change(reopened.getByRole("combobox"), { target: { value: "fast" } });
  expect(reopened.getByRole("radio", { name: "Low" })).toHaveProperty("checked", true);
  fireEvent.keyDown(reopened.getByRole("combobox"), { key: "Escape" });
  expect(model.textContent).toContain("Sample Balanced");
  expect(draft).toHaveProperty("value", "قارن درجات الحرارة\nCompare temperatures.");
  expect(fetch).not.toHaveBeenCalled();
});
