import { invoke } from "@tauri-apps/api/core";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  coreHealthWithRetry,
  createNotebook,
  cancelPdfAcquisition,
  cancelPdfProcessing,
  createPdfAcquisition,
  decideExtractionReview,
  getExtraction,
  getPdfAcquisition,
  getProviderSettings,
  listProviderModels,
  saveProviderSettings,
  clearProviderCredential,
  testProvider,
  listNotebooks,
  listModels,
  getNotebookModel,
  getNotebookSearchState,
  listNotebookSources,
  listPdfAcquisitions,
  listPdfImports,
  reopenExtractionReview,
  retryPdfAcquisition,
  retryPdfProcessing,
  uploadPdf,
  type ExtractionReport,
  type PdfAcquisition,
  storageReport,
  searchNotebook,
  trashSource,
  trashPdfImport,
  type NotebookSearchResult,
} from "./api/client";
import { App } from "./App";
import { PdfViewer } from "./components/PdfViewer";
import {
  askAgain, createConversation, getQuestionStatus, listConversations, listNotes, listReadyQuestionPdfs,
  openAnswer, openCitation, openConversation, openNote, readCitationPdf, saveNote, savePicker, stopQuestion, submitQuestion,
  type AttemptStatus, type ConversationRecord, type ConversationView, type NoteRecord, type OpenNote,
  type SavedAnswer, type SavedPdfPassage,
} from "./api/questions";
import { CoreApiError } from "./api/client";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("./api/questions", () => ({
  askAgain: vi.fn(),
  createConversation: vi.fn(),
  getQuestionStatus: vi.fn(),
  listConversations: vi.fn(),
  listNotes: vi.fn(),
  listReadyQuestionPdfs: vi.fn(),
  openAnswer: vi.fn(),
  openCitation: vi.fn(),
  openConversation: vi.fn(),
  openNote: vi.fn(),
  readCitationPdf: vi.fn(),
  saveNote: vi.fn(),
  savePicker: vi.fn(),
  stopQuestion: vi.fn(),
  submitQuestion: vi.fn(),
}));
vi.mock("./components/PdfViewer", () => ({
  PdfViewer: vi.fn(({ importId, initialPage }: { importId: string; initialPage?: number }) =>
    <div role="dialog">{importId} page {initialPage}</div>),
}));
vi.mock("./api/client", async (loadActual) => {
  const actual = await loadActual<typeof import("./api/client")>();
  return {
    ...actual,
    coreHealthWithRetry: vi.fn(),
    listNotebooks: vi.fn(),
    listModels: vi.fn(),
    getNotebookModel: vi.fn(),
    getProviderSettings: vi.fn(),
    listProviderModels: vi.fn(),
    saveProviderSettings: vi.fn(),
    testProvider: vi.fn(),
    clearProviderCredential: vi.fn(),
    storageReport: vi.fn(),
    createNotebook: vi.fn(),
    listNotebookSources: vi.fn(),
    listPdfAcquisitions: vi.fn(),
    listPdfImports: vi.fn(),
    retryPdfAcquisition: vi.fn(),
    retryPdfProcessing: vi.fn(),
    cancelPdfAcquisition: vi.fn(),
    cancelPdfProcessing: vi.fn(),
    getPdfAcquisition: vi.fn(),
    createPdfAcquisition: vi.fn(),
    uploadPdf: vi.fn(),
    getExtraction: vi.fn(),
    decideExtractionReview: vi.fn(),
    reopenExtractionReview: vi.fn(),
    searchNotebook: vi.fn(),
    getNotebookSearchState: vi.fn(),
    trashSource: vi.fn(),
    trashPdfImport: vi.fn(),
  };
});

const connection = { base_url: "http://127.0.0.1:4567", token: "launch-token" };
const notebook = {
  id: "0f5098ac-4a1b-47a5-9c20-c2ab1dbfcb3c", title: "Field notes",
  created_at: "2026-09-30T00:00:00.000000Z", updated_at: "2026-09-30T00:00:00.000000Z",
};
const savedAttempt: PdfAcquisition = {
  id: "attempt-1", retry_key: "key-1", notebook_id: notebook.id, intent: "add",
  target_source_id: null, filename: "saved.pdf", state: "waiting_cleanup", generation: 2,
  received_size_bytes: 200, expected_size_bytes: 200, input_sha256: "a".repeat(64),
  planned_managed_file_id: null, outcome_kind: null, source_id: null, import_id: null,
  failure_code: "file_cleanup_pending", updated_at: notebook.updated_at,
  can_retry: true, can_cancel: true, requires_upload: false,
};

const source = {
  id: "source-1", notebook_id: notebook.id, display_name: "Field report",
  created_at: notebook.created_at, updated_at: notebook.updated_at,
  current_import_id: "import-1", pending_import_id: null,
};

const providerSettings = {
  provider_id: "google-gemini",
  provider_label: "Google Gemini",
  generation_model: "gemini-3.8-flash",
  checker_model: "gemini-3.5-flash-lite",
  free_tier_acknowledged: false,
  output_token_allowance: 1024,
  safety_margin_tokens: 512,
  call_policies: {},
  credential_configured: false,
  generation_models: ["gemini-3.8-flash", "gemini-4-hydrogen"],
  checker_models: ["gemini-3.5-flash-lite", "gemini-3.8-flash"],
};

const emptyExtraction: ExtractionReport = {
  source_id: source.id,
  extraction_id: null,
  outcome: null,
  failure_code: null,
  failure_detail: null,
  parser_name: null,
  parser_version: null,
  normalization_version: null,
  passage_count: 0,
  pages: [],
  review: null,
};

const partialExtraction: ExtractionReport = {
  source_id: source.id,
  extraction_id: "extraction-1",
  outcome: "partial",
  failure_code: null,
  failure_detail: null,
  parser_name: "pdfminer.six",
  parser_version: "20260107",
  normalization_version: "faithfully-normalized-text-v1",
  passage_count: 1,
  pages: [
    { page_number: 1, classification: "extracted", text_drawn: true, extracted_chars: 120, unmapped_ratio: 0, image_area_ratio: 0 },
    { page_number: 2, classification: "image-only", text_drawn: true, extracted_chars: 1, unmapped_ratio: 0, image_area_ratio: 0.62 },
  ],
  review: { state: "pending", generation: 1, decided_at: null },
};

const sourceB = { ...source, id: "source-2", display_name: "Second source" };

const failedImport = {
  id: "import-1", source_id: source.id, source_version_id: "version-1",
  filename: "failed.pdf", state: "failed", failure_code: null,
  size_bytes: 10, sha256: "a".repeat(64), created_at: notebook.created_at,
  trashed: false, is_current: true, is_pending: false,
};

const searchPassage: SavedPdfPassage = {
  reference: { source_id: source.id, source_version_id: "old-version", passage_id: "passage" },
  import_id: "original-import", filename: "old.pdf", extraction_version_id: "extraction-original", page_number: 2,
  quote: "Canonical rainfall evidence", location_format_version: 1, covers_whole_passage: true,
  location: { page: 2, bbox: [10, 30, 100, 48] },
};

const searchResult: NotebookSearchResult = {
  source_id: source.id, source_version_id: "old-version", index_version_id: "index",
  chunk_id: "chunk", manifest_id: "model", source_name: source.display_name,
  text: "Canonical rainfall evidence", score: 0.1, import_id: searchPassage.import_id, filename: searchPassage.filename,
  profile_id: "minilm-en", pdf_role: "previous",
  citations: [{ passage_id: "passage", ordinal: 0, start_offset: null, end_offset: null, page_number: 2, saved_passage: searchPassage }],
};

function chooseNotebook(title: string) {
  fireEvent.keyDown(screen.getByRole("combobox", { name: "Open notebook" }), { key: "Enter" });
  fireEvent.click(screen.getByRole("option", { name: title }));
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  vi.mocked(invoke).mockResolvedValue(connection);
  vi.mocked(coreHealthWithRetry).mockResolvedValue({ app: "corpi-core", version: "0.1.0", status: "ok" });
  vi.mocked(listNotebooks).mockResolvedValue([notebook]);
  vi.mocked(listModels).mockResolvedValue([]);
  vi.mocked(getProviderSettings).mockResolvedValue(providerSettings);
  vi.mocked(listProviderModels).mockResolvedValue({
    generation_models: providerSettings.generation_models,
    checker_models: providerSettings.checker_models,
    discovered: true,
    warning: null,
  });
  vi.mocked(saveProviderSettings).mockResolvedValue(providerSettings);
  vi.mocked(clearProviderCredential).mockResolvedValue(providerSettings);
  vi.mocked(testProvider).mockResolvedValue({
    ok: true,
    provider_id: "google-gemini",
    model: "gemini-3.8-flash",
    request_id: "request-1",
    provider_request_id: "provider-request-1",
    input_tokens: 4,
    output_tokens: 1,
    total_tokens: 5,
  });
  vi.mocked(getNotebookModel).mockResolvedValue({
    notebook_id: notebook.id, active_profile_id: "minilm-en", pending_profile_id: null,
    generation: 0, ready_sources: 0, rebuilt_sources: 0, failed_sources: 0, cancelled_sources: 0,
  });
  vi.mocked(getNotebookSearchState).mockImplementation(async (_connection, notebookId) => ({ notebook_id: notebookId, revision: "a".repeat(64) }));
  vi.mocked(listNotebookSources).mockResolvedValue([]);
  vi.mocked(listConversations).mockResolvedValue([]);
  vi.mocked(listNotes).mockResolvedValue([]);
  vi.mocked(openAnswer).mockRejectedValue(new CoreApiError("/answers", 404, { detail: "Saved answer unavailable." }));
  vi.mocked(listReadyQuestionPdfs).mockResolvedValue([]);
  vi.mocked(listPdfAcquisitions).mockResolvedValue([]);
  vi.mocked(listPdfImports).mockResolvedValue([]);
  // Polling always receives an async API result, including while a test holds an upload.
  vi.mocked(getPdfAcquisition).mockRejectedValue(new Error("Acquisition not configured by this test"));
  vi.mocked(getExtraction).mockResolvedValue(emptyExtraction);
  vi.mocked(storageReport).mockResolvedValue({
    original_file_count: 0, original_bytes: 0, bytes_pending_removal: 0, retained_staging_bytes: 200,
    max_upload_bytes: 25_000_000, rendered_page_pixel_limit: 20_000_000,
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  vi.clearAllMocks();
  vi.useRealTimers();
});

const firstThread: ConversationRecord = {
  id: "thread-1", notebook_id: notebook.id, title: "Rainfall", picker_revision: 0,
  created_at: notebook.created_at, updated_at: notebook.updated_at,
};
const secondThread = { ...firstThread, id: "thread-2", title: "Soils" };
const readyPdf = { source_id: source.id, source_version_id: "version-1" };

function savedChat(
  conversation: ConversationRecord = firstThread, selected_source_ids: string[] = [], text?: string,
): ConversationView {
  return { conversation, selected_source_ids, messages: text ? [{
    id: `message-${conversation.id}`, ordinal: 1, role: "user", user_text: text, created_at: conversation.created_at,
    attempt_id: null, attempt_status: null, attempt_reason_code: null, answer_id: null,
  }] : [] };
}

async function showChat() {
  const navigation = within(screen.getByRole("navigation", { name: "Notebook views" }));
  fireEvent.click(await navigation.findByRole("button", { name: "Chat" }));
}

it("starts in Chat, creates a titled conversation, and reopens its saved history and picker after remount", { timeout: 10_000 }, async () => {
  vi.mocked(createConversation).mockResolvedValue(firstThread);
  vi.mocked(openConversation).mockResolvedValue(savedChat(firstThread, [source.id], "A saved question?"));
  vi.mocked(listNotebookSources).mockResolvedValue([source]);
  vi.mocked(listReadyQuestionPdfs).mockResolvedValue([readyPdf]);
  const app = render(<App />);
  const chatButton = await screen.findByRole("button", { name: "Chat" });
  expect(chatButton.getAttribute("aria-current")).toBe("page");
  expect(screen.queryByRole("heading", { name: "Library" })).toBeNull();
  await screen.findByText("Create a conversation to ask about your notebook.");
  expect(screen.queryByRole("textbox", { name: "Message Corpi" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "New conversation" }));
  fireEvent.change(screen.getByLabelText("Conversation title"), { target: { value: " Rainfall " } });
  fireEvent.click(screen.getByRole("button", { name: "Create conversation" }));
  expect(await screen.findByText("A saved question?")).toBeTruthy();
  expect(createConversation).toHaveBeenCalledWith(connection, notebook.id, "Rainfall");
  expect(await within(await screen.findByRole("list", { name: "Attached PDFs" })).findByText("Field report")).toBeTruthy();

  app.unmount();
  vi.mocked(listConversations).mockResolvedValue([firstThread]);
  render(<App />);
  expect(await screen.findByText("A saved question?")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Chat" }).getAttribute("aria-current")).toBe("page");
  expect(await within(await screen.findByRole("list", { name: "Attached PDFs" })).findByText("Field report")).toBeTruthy();
  expect(savePicker).not.toHaveBeenCalled();
});

it("keeps conversation drafts through Settings and separate notebooks despite late history", { timeout: 10_000 }, async () => {
  const notebookB = { ...notebook, id: "book-b", title: "Another notebook" };
  const threadB = { ...firstThread, notebook_id: notebookB.id, title: "B’s conversation" };
  vi.mocked(listNotebooks).mockResolvedValue([notebook, notebookB]);
  vi.mocked(listConversations).mockImplementation(async (_, id) =>
    id === notebook.id ? [firstThread, secondThread] : [threadB]);
  let late!: (response: ConversationView) => void;
  vi.mocked(openConversation).mockImplementation(async (_, address) => {
    if (address.notebookId === notebookB.id) return savedChat(threadB, [], "Notebook B only");
    if (address.conversationId === secondThread.id) {
      if (!late) return new Promise(resolve => { late = resolve; });
      return savedChat(secondThread, [], "Current A conversation");
    }
    return savedChat(firstThread, [], "Notebook A only");
  });
  render(<App />);
  await showChat();
  await screen.findByText("Notebook A only");
  fireEvent.change(screen.getByRole("textbox", { name: "Message Corpi" }), { target: { value: "Draft A1" } });
  fireEvent.click(screen.getByRole("button", { name: "Settings" }));
  await screen.findByRole("heading", { name: "Settings" });
  await showChat();
  expect((screen.getByRole("textbox", { name: "Message Corpi" }) as HTMLTextAreaElement).value).toBe("Draft A1");

  fireEvent.change(screen.getByRole("combobox", { name: "Switch conversation" }), { target: { value: secondThread.id } });
  fireEvent.change(screen.getByRole("textbox", { name: "Message Corpi" }), { target: { value: "Draft A2" } });
  chooseNotebook(notebookB.title);
  await showChat();
  await screen.findByText("Notebook B only");
  fireEvent.change(screen.getByRole("textbox", { name: "Message Corpi" }), { target: { value: "Draft B" } });
  expect(screen.queryByText("Notebook A only")).toBeNull();
  expect((screen.getByRole("textbox", { name: "Message Corpi" }) as HTMLTextAreaElement).value).toBe("Draft B");
  chooseNotebook(notebook.title);
  expect(await screen.findByRole("heading", { name: "Soils" })).toBeTruthy();
  await screen.findByText("Current A conversation");
  await act(async () => { late(savedChat(secondThread, [], "Late A text")); });
  expect(screen.queryByText("Late A text")).toBeNull();
  expect((screen.getByRole("textbox", { name: "Message Corpi" }) as HTMLTextAreaElement).value).toBe("Draft A2");
  fireEvent.change(screen.getByRole("combobox", { name: "Switch conversation" }), { target: { value: firstThread.id } });
  expect((screen.getByRole("textbox", { name: "Message Corpi" }) as HTMLTextAreaElement).value).toBe("Draft A1");
});

it("serializes picker writes and reloads rather than replaying a conflict", async () => {
  const sourceC = { ...source, id: "source-3", display_name: "Third source" };
  vi.mocked(listNotebookSources).mockResolvedValue([source, sourceB, sourceC]);
  vi.mocked(listReadyQuestionPdfs).mockResolvedValue([readyPdf,
    { source_id: sourceB.id, source_version_id: "version-2" }, { source_id: sourceC.id, source_version_id: "version-3" }]);
  vi.mocked(listConversations).mockResolvedValue([firstThread]);
  vi.mocked(openConversation).mockResolvedValue(savedChat(firstThread, [], "Earlier question"));
  let save!: (record: ConversationRecord) => void;
  vi.mocked(savePicker).mockImplementationOnce(() => new Promise(resolve => { save = resolve; }))
    .mockResolvedValueOnce({ ...firstThread, picker_revision: 2 })
    .mockRejectedValueOnce(new CoreApiError("/picker", 409, { detail: "Picker changed." }));
  render(<App />);
  await showChat();
  await screen.findByText("Earlier question");
  fireEvent.click(screen.getByRole("button", { name: "Attach PDFs" }));
  const picker = await screen.findByRole("dialog", { name: "Notebook PDFs" });
  fireEvent.click(await within(picker).findByRole("checkbox", { name: "Field report" }));
  fireEvent.click(within(picker).getByRole("checkbox", { name: "Second source" }));
  expect(savePicker).toHaveBeenCalledTimes(1);
  expect(vi.mocked(savePicker).mock.calls[0][2]).toEqual({ expected_revision: 0, source_ids: [source.id] });
  await act(async () => { save({ ...firstThread, picker_revision: 1 }); });
  expect(vi.mocked(savePicker).mock.calls[1][2]).toEqual({ expected_revision: 1, source_ids: [source.id, sourceB.id] });

  vi.mocked(openConversation).mockResolvedValue(savedChat({ ...firstThread, picker_revision: 3 }, ["unavailable-id"], "Earlier question"));
  fireEvent.click(within(picker).getByRole("checkbox", { name: "Third source" }));
  expect(await screen.findByText("PDF choices changed. Check the saved choices before trying again.")).toBeTruthy();
  expect(within(screen.getByRole("list", { name: "Attached PDFs" })).getByText("Unavailable PDF")).toBeTruthy();
  expect(savePicker).toHaveBeenCalledTimes(3);
});

it("does not overwrite a newer picker restored while an older save is still pending", async () => {
  vi.mocked(listNotebookSources).mockResolvedValue([source, sourceB]);
  vi.mocked(listReadyQuestionPdfs).mockResolvedValue([readyPdf, { source_id: sourceB.id, source_version_id: "version-2" }]);
  vi.mocked(listConversations).mockResolvedValue([firstThread]);
  vi.mocked(openConversation).mockResolvedValue(savedChat(firstThread, [], "Earlier question"));
  let deliver!: (record: ConversationRecord) => void;
  vi.mocked(savePicker).mockImplementationOnce(() => new Promise(resolve => { deliver = resolve; }));
  render(<App />);
  await showChat();
  await screen.findByText("Earlier question");
  fireEvent.click(screen.getByRole("button", { name: "Attach PDFs" }));
  const picker = await screen.findByRole("dialog", { name: "Notebook PDFs" });
  fireEvent.click(await within(picker).findByRole("checkbox", { name: "Field report" }));
  fireEvent.click(within(picker).getByRole("checkbox", { name: "Second source" }));
  vi.mocked(openConversation).mockResolvedValue(savedChat({ ...firstThread, picker_revision: 2 }, [sourceB.id], "Refreshed question"));
  fireEvent.click(screen.getByRole("button", { name: "Refresh Chat" }));
  await screen.findByText("Refreshed question");
  await act(async () => { deliver({ ...firstThread, picker_revision: 1 }); });
  expect(await screen.findByText("PDF choices changed. Check the saved choices before trying again.")).toBeTruthy();
  const chips = screen.getByRole("list", { name: "Attached PDFs" });
  expect(within(chips).queryByText("Field report")).toBeNull();
  expect(within(chips).getByText("Second source")).toBeTruthy();
  expect(savePicker).toHaveBeenCalledTimes(1);
});

it("removes multiple inaccessible PDF choices in one explicit write while keeping ready choices", async () => {
  const saved = { ...firstThread, picker_revision: 4 };
  vi.mocked(listNotebookSources).mockResolvedValue([source]);
  vi.mocked(listReadyQuestionPdfs).mockResolvedValue([readyPdf]);
  vi.mocked(listConversations).mockResolvedValue([saved]);
  vi.mocked(openConversation).mockResolvedValue(savedChat(saved, ["missing-1", source.id, "missing-2"]));
  vi.mocked(savePicker).mockImplementation(async (_connection, _address, picker) => {
    if (picker.source_ids.some(id => id.startsWith("missing-"))) {
      throw new CoreApiError("/picker", 400, { detail: "A picker source is not an accessible PDF in this notebook." });
    }
    return { ...saved, picker_revision: 5 };
  });
  render(<App />);
  await showChat();
  const remove = await screen.findByRole("button", { name: "Remove unavailable PDFs" });
  const draft = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message Corpi" });
  fireEvent.change(draft, { target: { value: "Keep the other PDF" } });
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(true);
  expect(savePicker).not.toHaveBeenCalled();
  fireEvent.click(remove);
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(false));
  expect(savePicker).toHaveBeenCalledExactlyOnceWith(connection, { notebookId: notebook.id, conversationId: firstThread.id },
    { expected_revision: 4, source_ids: [source.id] });
  const chips = screen.getByRole("list", { name: "Attached PDFs" });
  expect(within(chips).queryAllByText("Unavailable PDF")).toHaveLength(0);
  expect(within(chips).getByText("Field report")).toBeTruthy();
  expect(draft.value).toBe("Keep the other PDF");
});

const acceptedQuestion: AttemptStatus = {
  id: "attempt-1", conversation_id: firstThread.id, question_message_id: `message-${firstThread.id}`,
  status: "accepted", reason_code: null, generation_started: false, checking_started: false,
  retry_of_attempt_id: null, may_have_prior_charge: false, retry_may_repeat_charge: false, updated_at: notebook.updated_at,
};

function storedQuestion(attempt: AttemptStatus, text = "Frozen question?") {
  const view = savedChat(firstThread, [source.id], text);
  Object.assign(view.messages[0], {
    id: attempt.question_message_id, attempt_id: attempt.id,
    attempt_status: attempt.status, attempt_reason_code: attempt.reason_code,
  });
  return view;
}

function withSavedAnswer(view: ConversationView, answer: SavedAnswer) {
  return {
    ...view, messages: [...view.messages, {
      id: answer.message_id, role: "assistant", ordinal: 2, user_text: null, created_at: notebook.created_at,
      attempt_id: null, attempt_status: null, attempt_reason_code: null, answer_id: answer.id,
    }],
  };
}

async function prepareQuestion(conversation = savedChat(firstThread, [source.id])) {
  vi.mocked(listNotebookSources).mockResolvedValue([source]);
  vi.mocked(listReadyQuestionPdfs).mockResolvedValue([readyPdf]);
  vi.mocked(listConversations).mockResolvedValue([firstThread]);
  vi.mocked(openConversation).mockResolvedValue(conversation);
  render(<App />);
  await showChat();
  await screen.findByRole("list", { name: "Attached PDFs" });
  const draft = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message Corpi" });
  fireEvent.change(draft, { target: { value: "Frozen question?" } });
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(false));
  return draft;
}

it("keeps one frozen submission alive through Settings, ignores mismatched and late events, and preserves later edits", async () => {
  const draft = await prepareQuestion();
  let receive!: (event: AttemptStatus) => void;
  let end!: () => void;
  vi.mocked(submitQuestion).mockImplementationOnce((_, _address, _payload, callback) => {
    receive = callback;
    return new Promise(resolve => { end = resolve; });
  });
  const send = screen.getByRole("button", { name: "Send" });
  fireEvent.click(send);
  fireEvent.submit(draft.closest("form")!);
  expect(submitQuestion).toHaveBeenCalledTimes(1);
  const [, address, payload, , signal] = vi.mocked(submitQuestion).mock.calls[0];
  expect(address).toEqual({ notebookId: notebook.id, conversationId: firstThread.id });
  expect(payload).toEqual({ text: "Frozen question?", picker_revision: 0, selected: [readyPdf], submission_id: expect.any(String) });
  const messages = screen.getByRole("region", { name: "Messages" });
  Object.defineProperties(messages, { scrollHeight: { value: 800 }, clientHeight: { value: 200 } });
  messages.scrollTop = 128;
  fireEvent.scroll(messages);
  fireEvent.change(draft, { target: { value: "My next question" } });
  fireEvent.click(screen.getByRole("button", { name: "Provider settings" }));
  await screen.findByRole("heading", { name: "Settings" });
  messages.scrollTop = 0;
  expect(signal.aborted).toBe(false);

  await act(async () => {
    receive({ ...acceptedQuestion, conversation_id: "another-thread" });
    receive(acceptedQuestion);
    receive({ ...acceptedQuestion, id: "another-attempt", status: "failed" });
  });
  const completed = { ...acceptedQuestion, status: "completed" };
  const history = storedQuestion(completed);
  history.messages.push({
    ...history.messages[0], id: "saved-reply", ordinal: 2, role: "assistant", user_text: "<a>Unchecked display</a>",
    answer_id: "answer-1", attempt_id: null, attempt_status: null,
  });
  vi.mocked(openConversation).mockResolvedValue(history);
  await act(async () => {
    receive(completed);
    receive({ ...acceptedQuestion, status: "failed", reason_code: "rate_limited" });
    end();
  });
  await showChat();
  expect(await screen.findByRole("article", { name: "Saved reply unavailable" })).toBeTruthy();
  expect(screen.queryByText("Unchecked display")).toBeNull();
  expect(screen.queryByRole("link", { name: "Unchecked display" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Save to Notes" })).toBeNull();
  expect(screen.queryByText("The provider is limiting requests. Wait a moment before trying again.")).toBeNull();
  expect(draft.value).toBe("My next question");
  expect(screen.getByRole("region", { name: "Messages" }).scrollTop).toBe(128);
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Provider settings" }));
  expect(submitQuestion).toHaveBeenCalledTimes(1);
});

it("keeps the draft after core rejects submission and after a transport error with no attempt ID", async () => {
  const draft = await prepareQuestion();
  vi.mocked(submitQuestion)
    .mockRejectedValueOnce(new CoreApiError("/questions", 503, { detail: "Question processing is not available." }))
    .mockRejectedValueOnce(new TypeError("Failed to fetch"));
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await screen.findByText("Question processing isn’t available right now. Your draft is still here.");
  expect(draft.value).toBe("Frozen question?");
  const send = screen.getByRole<HTMLButtonElement>("button", { name: "Send" });
  await waitFor(() => expect(send.disabled).toBe(false));
  fireEvent.click(send);
  const acknowledge = await screen.findByRole("button", { name: "Keep draft for a new question" });
  expect(send.disabled).toBe(true);
  expect(draft.value).toBe("Frozen question?");
  expect(submitQuestion).toHaveBeenCalledTimes(2);
  fireEvent.click(acknowledge);
  expect(send.disabled).toBe(false);
  expect(submitQuestion).toHaveBeenCalledTimes(2);
});

it.each([
  ["credential_missing", "Add a provider API key in Settings, then try again."],
  ["budget_exceeded", "The request is too long for this model. Ask a shorter question, attach fewer PDFs, or change models in Settings."],
  ["quota_exhausted", "The provider’s quota is exhausted. Check your provider account or try again later."],
  ["provider_unavailable", "The provider is temporarily unavailable. Try again later."],
  ["question_processing_failed", "Corpi couldn’t finish this question. No checked reply was saved. Try again or check Provider settings."],
])("shows recovery for worker failure %s without a checked answer", async (code, message) => {
  const failed = { ...acceptedQuestion, status: "failed", reason_code: code };
  const draft = await prepareQuestion();
  vi.mocked(openConversation).mockResolvedValue(storedQuestion(failed));
  vi.mocked(submitQuestion).mockImplementation(async (_, _address, _payload, receive) => {
    receive(acceptedQuestion);
    receive(failed);
  });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await screen.findByText(message);
  expect(draft.value).toBe("Frozen question?");
  expect(screen.queryByText("No answer")).toBeNull();
  expect(screen.queryByRole("button", { name: "Save to Notes" })).toBeNull();
  expect(askAgain).not.toHaveBeenCalled();
  expect(openAnswer).not.toHaveBeenCalled();
});

it("reconciles a lost Stop response and requires confirmation before an Ask again that may repeat a charge", async () => {
  const draft = await prepareQuestion();
  let receive!: (event: AttemptStatus) => void;
  let disconnected!: (cause: unknown) => void;
  const stopped = { ...acceptedQuestion, status: "stopped", reason_code: "user_stopped", retry_may_repeat_charge: true };
  vi.mocked(submitQuestion).mockImplementationOnce((_, _address, _payload, callback) => {
    receive = callback;
    return new Promise((_, reject) => { disconnected = reject; });
  });
  vi.mocked(stopQuestion).mockRejectedValue(new TypeError("Stop response lost"));
  vi.mocked(getQuestionStatus).mockResolvedValue(stopped);
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  fireEvent.click(screen.getByRole("button", { name: "Stop" }));
  expect(stopQuestion).not.toHaveBeenCalled();
  vi.mocked(openConversation).mockResolvedValue(storedQuestion(stopped));
  await act(async () => { receive(acceptedQuestion); });
  await screen.findByText("Reply stopped.");
  expect(stopQuestion).toHaveBeenCalledWith(connection, { notebookId: notebook.id, conversationId: firstThread.id }, acceptedQuestion.id);
  expect(getQuestionStatus).toHaveBeenCalledWith(connection, expect.anything(), acceptedQuestion.id, expect.any(AbortSignal));
  await act(async () => {
    receive({ ...acceptedQuestion, status: "completed" });
    disconnected(new Error("Connection closed"));
  });
  expect(screen.getByText("Reply stopped.")).toBeTruthy();
  expect(draft.value).toBe("Frozen question?");
  const retry = screen.getByRole<HTMLButtonElement>("button", { name: "Ask again" });
  await waitFor(() => expect(retry.disabled).toBe(false));
  fireEvent.click(retry);
  expect((await screen.findByRole("alert")).textContent).toContain("Asking again may repeat the charge");
  expect(askAgain).not.toHaveBeenCalled();
  vi.mocked(askAgain).mockRejectedValue(new CoreApiError("/questions/ask-again", 429, { detail: { code: "rate_limited" } }));
  fireEvent.click(screen.getByRole("button", { name: "Ask again and accept possible charge" }));
  await screen.findByText("The provider is limiting requests. Wait a moment before trying again.");
  expect(askAgain).toHaveBeenCalledTimes(1);
  const [, , id, payload] = vi.mocked(askAgain).mock.calls[0];
  expect(id).toBe(acceptedQuestion.id);
  expect(payload).toEqual({ picker_revision: 0, selected: [readyPdf], submission_id: expect.any(String) });
  expect(payload.submission_id).not.toBe(vi.mocked(submitQuestion).mock.calls[0][2].submission_id);
  expect(draft.value).toBe("Frozen question?");
});

it("reloads the saved outcome if Stop loses to completion, ignoring a late stopped frame", async () => {
  const draft = await prepareQuestion();
  let receive!: (event: AttemptStatus) => void;
  let end!: () => void;
  const completed = { ...acceptedQuestion, status: "completed" };
  vi.mocked(submitQuestion).mockImplementationOnce((_, _address, _payload, callback) => {
    receive = callback;
    callback(acceptedQuestion);
    return new Promise(resolve => { end = resolve; });
  });
  vi.mocked(stopQuestion).mockResolvedValue(completed);
  vi.mocked(openConversation).mockResolvedValue(storedQuestion(completed));
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  fireEvent.click(screen.getByRole("button", { name: "Stop" }));
  await waitFor(() => expect(draft.value).toBe(""));
  await act(async () => {
    receive({ ...acceptedQuestion, status: "stopped", reason_code: "user_stopped" });
    end();
  });
  expect(screen.queryByText("Reply stopped.")).toBeNull();
  expect(screen.queryByRole("button", { name: "Ask again" })).toBeNull();
  expect(screen.getByText("Frozen question?")).toBeTruthy();
  expect(openConversation).toHaveBeenCalledTimes(2);
});

it("reconciles a known interrupted attempt in its original notebook without replaying it", async () => {
  const other = { ...notebook, id: "other-notebook", title: "Other notebook" };
  const otherThread = { ...firstThread, notebook_id: other.id, title: "Other thread" };
  vi.mocked(listNotebooks).mockResolvedValue([notebook, other]);
  await prepareQuestion();
  let disconnect!: (cause: unknown) => void;
  const interrupted = { ...acceptedQuestion, status: "interrupted", reason_code: "client_disconnected" };
  vi.mocked(submitQuestion).mockImplementationOnce((_, _address, _payload, receive) => {
    receive(acceptedQuestion);
    return new Promise((_, reject) => { disconnect = reject; });
  });
  vi.mocked(getQuestionStatus).mockResolvedValue(interrupted);
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  fireEvent.click(screen.getByRole("button", { name: "Library" }));
  expect(screen.getByRole("heading", { name: "Library" })).toBeTruthy();
  vi.mocked(listConversations).mockImplementation(async (_, id) => id === other.id ? [otherThread] : [firstThread]);
  vi.mocked(openConversation).mockImplementation(async (_, address) =>
    address.notebookId === other.id ? savedChat(otherThread, [], "Other notebook question") : storedQuestion(interrupted));
  chooseNotebook(other.title);
  await screen.findByText("Other notebook question");
  fireEvent.change(screen.getByRole("textbox", { name: "Message Corpi" }), { target: { value: "Other notebook draft" } });
  await act(async () => { disconnect(new Error("Connection closed")); });
  const notice = "The connection ended before a checked reply was saved.";
  expect(getQuestionStatus).toHaveBeenCalledWith(connection, {
    notebookId: notebook.id, conversationId: firstThread.id,
  }, acceptedQuestion.id, expect.any(AbortSignal));
  expect(screen.queryByText(notice)).toBeNull();
  expect(screen.queryByText("Frozen question?")).toBeNull();
  expect(screen.getByRole("textbox", { name: "Message Corpi" })).toHaveProperty("value", "Other notebook draft");
  chooseNotebook(notebook.title);
  expect(screen.getByRole("button", { name: "Library" }).getAttribute("aria-current")).toBe("page");
  await showChat();
  await screen.findByText(notice);
  expect(screen.getByRole("textbox", { name: "Message Corpi" })).toHaveProperty("value", "Frozen question?");
  expect(submitQuestion).toHaveBeenCalledTimes(1);
  expect(askAgain).not.toHaveBeenCalled();
});

it("keeps the submitted PDF version when core interrupts it for a source replacement", async () => {
  const draft = await prepareQuestion();
  let deliver!: (event: AttemptStatus) => void;
  let end!: () => void;
  vi.mocked(submitQuestion).mockImplementationOnce((_, _address, _payload, receive) => {
    deliver = receive;
    receive(acceptedQuestion);
    return new Promise(resolve => { end = resolve; });
  });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  const replacement = { ...readyPdf, source_version_id: "version-replacement" };
  vi.mocked(listReadyQuestionPdfs).mockResolvedValue([replacement]);
  const interrupted = { ...acceptedQuestion, status: "interrupted", reason_code: "source_changed" };
  vi.mocked(openConversation).mockResolvedValue(storedQuestion(interrupted));
  vi.mocked(getQuestionStatus).mockResolvedValue(interrupted);
  vi.mocked(askAgain).mockRejectedValue(new CoreApiError("/questions/ask-again", 409, { detail: { code: "credential_missing" } }));
  await act(async () => {
    deliver(interrupted);
    deliver({ ...acceptedQuestion, status: "completed" });
    end();
  });
  await screen.findByText("A selected PDF changed. Check the attached PDFs before asking again.");
  expect(vi.mocked(submitQuestion).mock.calls[0][2].selected).toEqual([readyPdf]);
  expect(askAgain).not.toHaveBeenCalled();
  expect(screen.queryByRole("article", { name: "Saved reply unavailable" })).toBeNull();
  const retry = screen.getByRole<HTMLButtonElement>("button", { name: "Ask again" });
  await waitFor(() => expect(retry.disabled).toBe(false));
  fireEvent.click(retry);
  await screen.findByText("Add a provider API key in Settings, then try again.");
  expect(vi.mocked(askAgain).mock.calls[0][3].selected).toEqual([replacement]);
  expect(draft.value).toBe("Frozen question?");
  expect(savePicker).not.toHaveBeenCalled();
});

it("attaches a composer import to the originating conversation and keeps both drafts", async () => {
  vi.mocked(listConversations).mockResolvedValue([firstThread, secondThread]);
  vi.mocked(openConversation).mockImplementation(async (_, address) =>
    address.conversationId === firstThread.id ? savedChat(firstThread, [], "Question A") : savedChat(secondThread, [], "Question B"));
  vi.mocked(listPdfImports).mockResolvedValue([{ ...failedImport, filename: "distinctive.pdf", state: "pending" }]);
  vi.mocked(createPdfAcquisition).mockResolvedValue({ ...savedAttempt, requires_upload: true, state: "awaiting_upload" });
  let completeImport!: (saved: PdfAcquisition) => void;
  vi.mocked(uploadPdf).mockImplementation(() => new Promise(resolve => { completeImport = resolve; }));
  vi.mocked(savePicker).mockResolvedValue({ ...firstThread, picker_revision: 1 });
  render(<App />);
  await showChat();
  await screen.findByText("Question A");
  fireEvent.change(screen.getByRole("textbox", { name: "Message Corpi" }), { target: { value: "Draft with a PDF" } });
  expect(screen.getByRole("button", { name: "Send" })).toHaveProperty("disabled", true);
  expect(screen.getByText("Attach a ready PDF before sending.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Attach PDFs" }));
  fireEvent.click(await screen.findByRole("button", { name: "Import PDF…" }));
  const file = new File(["%PDF-1.4"], "distinctive.pdf", { type: "application/pdf" });
  fireEvent.change(screen.getByTestId("pdf-file-input"), { target: { files: [file] } });
  await waitFor(() => expect(uploadPdf).toHaveBeenCalledWith(connection, savedAttempt.id, file, expect.any(AbortSignal)));
  fireEvent.change(screen.getByRole("combobox", { name: "Switch conversation" }), { target: { value: secondThread.id } });
  fireEvent.change(screen.getByRole("textbox", { name: "Message Corpi" }), { target: { value: "Other draft" } });
  vi.mocked(listNotebookSources).mockResolvedValue([{ ...source, current_import_filename: file.name, current_import_processing: true }]);
  await act(async () => { completeImport({ ...savedAttempt, state: "completed", source_id: source.id }); });
  expect(savePicker).toHaveBeenCalledExactlyOnceWith(connection, { notebookId: notebook.id, conversationId: firstThread.id },
    { expected_revision: 0, source_ids: [source.id] });
  expect(screen.queryByRole("list", { name: "Attached PDFs" })).toBeNull();
  expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message Corpi" }).value).toBe("Other draft");
  fireEvent.change(screen.getByRole("combobox", { name: "Switch conversation" }), { target: { value: firstThread.id } });
  const chips = await screen.findByRole("list", { name: "Attached PDFs" });
  expect(within(chips).getByText(file.name)).toBeTruthy();
  expect(within(chips).getByText("Preparing")).toBeTruthy();
  expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message Corpi" }).value).toBe("Draft with a PDF");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(true);
});

const existingNote: OpenNote = {
  note: { id: "note-1", answer_id: "answer-1", created_at: notebook.created_at },
  conversation_id: firstThread.id,
  answer: {
    id: "answer-1", message_id: "message-reply",
    checked: {
      attempt_id: acceptedQuestion.id, schema_version: 543, rendering_version: 2,
      payload_json: '{"text":"<a href=\\"javascript:test()\\">Ignored payload</a>"}', retrieval_settings_json: "{}",
      citations: [{ source_id: source.id, source_version_id: "version-original", passage_id: "saved-passage", text_range: [0, 12] }],
    },
  },
};
const citedPassage: SavedPdfPassage = {
  reference: existingNote.answer.checked.citations[0], import_id: "import-original", extraction_version_id: "extraction-original",
  filename: "rainfall.pdf", page_number: 4, quote: "Saved quote.", location_format_version: 1,
  location: { page: 4 }, covers_whole_passage: false,
};

const intervalReference = existingNote.answer.checked.citations[0];
const wholeReference = { source_id: sourceB.id, source_version_id: "version-other", passage_id: "second-passage" };
const checkedClaims = [
  { claim_id: "rain", text: "It rained in May.", support: "fully_supported", citations: [intervalReference] },
  { claim_id: "timing", text: "The storm may have lasted a week.", support: "partially_supported", citations: [intervalReference] },
  { claim_id: "totals", text: "The totals disagree <a href=\"https://example.invalid\">here</a>.",
    support: "conflicting", citations: [wholeReference, intervalReference] },
];
const checkedNote: OpenNote = {
  ...existingNote,
  answer: { ...existingNote.answer, checked: {
    ...existingNote.answer.checked,
    schema_version: 1,
    rendering_version: 1,
    payload_json: JSON.stringify({
      schema_version: 1, rendering_version: 1, answer_coverage: "partial",
      answer: checkedClaims.map(claim => claim.text).join(" "), claims: checkedClaims,
      source_conflicts: [{ claim_id: "totals", text: checkedClaims[2].text, citations: checkedClaims[2].citations }],
      caveats: ["The selected sources answer only part of the question.",
        "One or more claims are only partially supported by the cited passages.",
        "The selected sources disagree on one or more claims."],
    }),
    citations: [intervalReference, { ...wholeReference, text_range: null }],
  } },
};

it("loads saved v1 after completion, saves to Notes in scope, and reopens the answer and exact citation", { timeout: 10_000 }, async () => {
  const draft = await prepareQuestion();
  const scope = { notebookId: notebook.id, conversationId: firstThread.id };
  const completed = { ...acceptedQuestion, status: "completed" };
  const answer = checkedNote.answer;
  const history = withSavedAnswer(storedQuestion(completed), answer);
  let receive!: (event: AttemptStatus) => void;
  let closeStream!: () => void;
  vi.mocked(submitQuestion).mockImplementation((_, _address, _payload, callback) => {
    receive = callback;
    callback(acceptedQuestion);
    return new Promise(resolve => { closeStream = resolve; });
  });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(screen.getByText("Waiting for a checked reply…")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Save to Notes" })).toBeNull();
  vi.mocked(openConversation).mockResolvedValue(history);
  let deliverReply!: (answer: SavedAnswer) => void;
  vi.mocked(openAnswer).mockImplementationOnce(() => new Promise(resolve => { deliverReply = resolve; }));
  await act(async () => { receive(completed); closeStream(); });
  expect(screen.getByText("Loading saved reply…")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Save to Notes" })).toBeNull();
  await act(async () => { deliverReply(answer); });
  const reply = await screen.findByRole("article", { name: "Corpi reply" });
  expect(openAnswer).toHaveBeenCalledWith(connection, scope, answer.id, undefined);
  expect(within(reply).getByText("Partial answer")).toBeTruthy();
  expect(within(reply).getByText("Fully supported")).toBeTruthy();
  expect(within(reply).getByText("Partly supported")).toBeTruthy();
  expect(within(reply).getByText("Sources disagree")).toBeTruthy();
  expect(within(reply).getByRole("list", { name: "Caveats" }).textContent).toContain("answer only part");
  const citations = within(reply).getAllByRole("button", { name: /^Open citation / });
  expect(citations.map(button => button.textContent)).toEqual(["1", "1", "2", "1"]);
  expect(reply.textContent).toContain(checkedClaims[2].text);
  expect(within(reply).queryByRole("link")).toBeNull();
  expect(draft.value).toBe("");

  let finishSave!: (note: NoteRecord) => void;
  vi.mocked(saveNote).mockRejectedValueOnce(new CoreApiError("/note", 503, { detail: "Question storage is busy. Try again." }))
    .mockImplementationOnce(() => new Promise(resolve => { finishSave = resolve; }));
  const bookmark = within(reply).getByRole("button", { name: "Save to Notes" });
  bookmark.focus();
  fireEvent.click(bookmark);
  expect((await within(reply).findByRole("alert")).textContent).toBe("Couldn’t save to Notes. Try Save to Notes again.");
  fireEvent.click(bookmark);
  fireEvent.click(bookmark);
  expect(bookmark.getAttribute("aria-disabled")).toBe("true");
  vi.mocked(listNotes).mockResolvedValue([checkedNote.note]);
  await act(async () => { finishSave(checkedNote.note); });
  expect(within(reply).getByText("Saved to Notes.").getAttribute("role")).toBe("status");
  expect(document.activeElement).toBe(bookmark);
  expect(saveNote).toHaveBeenCalledTimes(2);
  expect(saveNote).toHaveBeenLastCalledWith(connection, scope, answer.id);
  expect(listNotes).toHaveBeenCalledTimes(2);
  cleanup(); // New App instance must use the stored Note, not the previous render's save state.
  vi.mocked(listConversations).mockResolvedValue([secondThread, firstThread]);
  vi.mocked(openConversation).mockImplementation(async (_, address) =>
    address.conversationId === firstThread.id ? history : savedChat(secondThread, [], "Second question"));
  vi.mocked(openAnswer).mockResolvedValue(answer);
  vi.mocked(openNote).mockResolvedValue(checkedNote);
  render(<App />);
  await showChat();
  await screen.findByText("Second question");
  fireEvent.change(screen.getByRole("textbox", { name: "Message Corpi" }), { target: { value: "Draft in Soils" } });
  fireEvent.click(screen.getByRole("button", { name: "Notes" }));
  const pane = await screen.findByRole("complementary", { name: /Notebook notes/ });
  fireEvent.click(await within(pane).findByRole("button", { name: /Saved reply/ }));
  expect(await within(pane).findByText("Partial answer")).toBeTruthy();
  expect(openNote).toHaveBeenCalledWith(connection, notebook.id, checkedNote.note.id, expect.any(AbortSignal));
  const opener = within(pane).getByRole("button", { name: "Open citation 2" });
  const citationAddress = { ...scope, answerId: answer.id, ordinal: 1 };
  vi.mocked(openCitation).mockResolvedValue({ ...citedPassage, reference: { ...wholeReference, text_range: null } });
  const bytes = new Uint8Array([37, 80, 68, 70]);
  vi.mocked(readCitationPdf).mockResolvedValue(bytes);
  fireEvent.click(opener);
  expect((await screen.findByRole("dialog")).textContent).toContain("import-original page 4");
  expect(openCitation).toHaveBeenCalledExactlyOnceWith(connection, citationAddress);
  const props = vi.mocked(PdfViewer).mock.lastCall![0];
  expect(props.opener).toBe(opener);
  expect(props.filename).toBe("rainfall.pdf");
  const signal = new AbortController().signal;
  expect(await props.loadBytes(signal)).toEqual(bytes);
  expect(readCitationPdf).toHaveBeenCalledExactlyOnceWith(connection, citationAddress, signal);
  act(() => props.onClose());
  fireEvent.click(within(pane).getByRole("button", { name: "Show answer in Chat" }));
  const original = await screen.findByRole("article", { name: "Corpi reply" });
  expect(original.dataset.messageId).toBe(answer.message_id);
  expect(document.activeElement).toBe(original);
  expect(within(original).getByRole("button", { name: "View saved note" })).toBeTruthy();
  fireEvent.change(screen.getByRole("combobox", { name: "Switch conversation" }), { target: { value: secondThread.id } });
  expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message Corpi" }).value).toBe("Draft in Soils");
  expect(savePicker).not.toHaveBeenCalled();
  expect(submitQuestion).toHaveBeenCalledTimes(1);
});

it("renders a checked no-answer result with its caveat and no claim or citation controls", async () => {
  const text = "I couldn't find enough evidence to give a checked answer.";
  const caveat = "The selected sources do not provide enough evidence to answer the question.";
  const answer: SavedAnswer = { ...checkedNote.answer, checked: {
    ...checkedNote.answer.checked,
    citations: [],
    payload_json: JSON.stringify({
      schema_version: 1, rendering_version: 1, answer_coverage: "no_answer", answer: text,
      claims: [], source_conflicts: [], caveats: [caveat],
    }),
  } };
  vi.mocked(listConversations).mockResolvedValue([firstThread]);
  vi.mocked(openConversation).mockResolvedValue(withSavedAnswer(savedChat(firstThread), answer));
  vi.mocked(openAnswer).mockResolvedValue(answer);
  render(<App />);
  const reply = within(await screen.findByRole("article", { name: "Corpi reply" }));
  expect(reply.getByText("No answer")).toBeTruthy();
  expect(reply.getByText(text)).toBeTruthy();
  expect(reply.getByRole("list", { name: "Caveats" }).textContent).toBe(caveat);
  expect(reply.queryByText("Fully supported")).toBeNull();
  expect(reply.queryByRole("button", { name: /^Open citation / })).toBeNull();
  expect(reply.getByRole("button", { name: "Save to Notes" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Ask again" })).toBeNull();
});

it("keeps malformed and mismatched saved answers inert, then recovers when Chat is refreshed", async () => {
  vi.mocked(listConversations).mockResolvedValue([firstThread]);
  vi.mocked(openConversation).mockResolvedValue(withSavedAnswer(savedChat(firstThread), checkedNote.answer));
  const { checked } = checkedNote.answer;
  vi.mocked(openAnswer)
    .mockResolvedValueOnce({ ...checkedNote.answer, checked: { ...checked, citations: [...checked.citations].reverse() } })
    .mockResolvedValueOnce({ ...checkedNote.answer, message_id: "other-message" })
    .mockRejectedValueOnce(new CoreApiError("/answers", 503, { detail: "Question storage is busy. Try again." }))
    .mockResolvedValue(checkedNote.answer);
  render(<App />);
  await showChat();
  for (const error of [
    "This saved reply is invalid and can’t be displayed.",
    "This saved reply doesn’t match its message.",
    "Couldn’t load this saved reply. Refresh Chat to try again.",
  ]) {
    await screen.findByText(error);
    expect(screen.queryByText("Partial answer")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Open citation / })).toBeNull();
    expect(screen.queryByRole("button", { name: "Save to Notes" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Refresh Chat" }));
  }
  expect(await screen.findByText("Partial answer")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Save to Notes" })).toBeTruthy();
});

it("lets Notes recover from a malformed list without showing saved content", async () => {
  vi.mocked(listConversations).mockResolvedValue([firstThread]);
  vi.mocked(openConversation).mockResolvedValue(savedChat());
  vi.mocked(listNotes).mockResolvedValueOnce([{ ...checkedNote.note, created_at: "unreadable" }])
    .mockResolvedValue([checkedNote.note]);
  render(<App />);
  await showChat();
  fireEvent.click(screen.getByRole("button", { name: "Notes" }));
  const pane = screen.getByRole("complementary", { name: /Notebook notes/ });
  expect((await within(pane).findByRole("alert")).textContent).toBe("Couldn’t load saved notes. Refresh Chat to try again.");
  expect(within(pane).queryByRole("button", { name: /Saved reply/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Refresh Chat" }));
  expect(await within(pane).findByRole("button", { name: /Saved reply/ })).toBeTruthy();
  expect(within(pane).queryByRole("alert")).toBeNull();
});

async function reopenSavedNote() {
  vi.mocked(listConversations).mockResolvedValue([secondThread, firstThread]);
  vi.mocked(openConversation).mockResolvedValue(savedChat(secondThread, [], "Other conversation"));
  vi.mocked(listNotes).mockResolvedValue([existingNote.note]);
  vi.mocked(openNote).mockResolvedValue(existingNote);
  vi.mocked(listNotebookSources).mockResolvedValue([{ ...source, current_import_id: "import-replacement" }]);
  vi.mocked(listReadyQuestionPdfs).mockResolvedValue([{ ...readyPdf, source_version_id: "version-replacement" }]);
  render(<App />);
  await showChat();
  await screen.findByText("Other conversation");
  fireEvent.click(screen.getByRole("button", { name: "Notes" }));
  const pane = await screen.findByRole("complementary", { name: /Notebook notes/ });
  fireEvent.click(await within(pane).findByRole("button", { name: /Saved reply/ }));
  await within(pane).findByRole("heading", { name: "Saved reply" });
  return pane;
}

it("reopens a saved note by ID, uses the answer-scoped route for an older PDF, and returns to its exact message", async () => {
  const pane = await reopenSavedNote();
  const address = { notebookId: notebook.id, conversationId: firstThread.id, answerId: existingNote.answer.id, ordinal: 0 };
  expect(openNote).toHaveBeenCalledWith(connection, notebook.id, existingNote.note.id, expect.any(AbortSignal));
  expect(screen.queryByRole("link", { name: "Ignored payload" })).toBeNull();
  expect(screen.queryByText("Ignored payload")).toBeNull();
  expect(within(pane).queryByRole("button", { name: "Remove note" })).toBeNull();
  const opener = within(pane).getByRole<HTMLButtonElement>("button", { name: "Open cited PDF 1" });
  vi.mocked(openCitation).mockResolvedValue(citedPassage);
  const bytes = new Uint8Array([37, 80, 68, 70]);
  vi.mocked(readCitationPdf).mockResolvedValue(bytes);
  fireEvent.click(opener);
  expect((await screen.findByRole("dialog")).textContent).toContain("import-original page 4");
  expect(openCitation).toHaveBeenCalledWith(connection, address);
  const props = vi.mocked(PdfViewer).mock.lastCall![0];
  expect(props.opener).toBe(opener);
  expect(props.filename).toBe(citedPassage.filename);
  expect(props.pageTarget).toEqual({ page: 4, passages: [citedPassage] });
  const signal = new AbortController().signal;
  expect(await props.loadBytes(signal)).toEqual(bytes);
  expect(readCitationPdf).toHaveBeenCalledExactlyOnceWith(connection, address, signal);
  expect(savePicker).not.toHaveBeenCalled();
  expect(submitQuestion).not.toHaveBeenCalled();
  act(() => props.onClose());
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(within(pane).getByRole("button", { name: "Open cited PDF 1" })).toBe(opener);
  expect(screen.getByRole("heading", { name: "Soils" })).toBeTruthy();

  const origin = savedChat(firstThread);
  origin.messages.push({
    id: existingNote.answer.message_id, ordinal: 2, role: "assistant", user_text: null, created_at: notebook.created_at,
    attempt_id: null, attempt_status: null, attempt_reason_code: null, answer_id: existingNote.answer.id,
  });
  let deliver!: (view: ConversationView) => void;
  vi.mocked(openConversation).mockImplementationOnce(() => new Promise(resolve => { deliver = resolve; }));
  fireEvent.click(within(pane).getByRole("button", { name: "Show answer in Chat" }));
  expect(screen.getByRole("heading", { name: "Rainfall" })).toBeTruthy();
  expect(screen.queryByRole("complementary", { name: /Notebook notes/ })).toBeNull();
  await act(async () => { deliver(origin); });
  const answer = await screen.findByRole("article", { name: "Saved reply unavailable" });
  expect(answer.dataset.messageId).toBe(existingNote.answer.message_id);
  expect(document.activeElement).toBe(answer);
});

it("opens two saved answers with the exact filename and bytes of each cited import of the same source", async () => {
  const replacement = { ...readyPdf, source_version_id: "version-replacement" };
  vi.mocked(listNotebookSources).mockResolvedValue([{
    ...source, display_name: "rainfall.pdf", current_import_id: "import-replacement", current_import_filename: "replacement.pdf",
  }]);
  vi.mocked(listReadyQuestionPdfs).mockResolvedValue([replacement]);
  vi.mocked(listConversations).mockResolvedValue([firstThread]);
  const history = savedChat(firstThread, [source.id]);
  const citations = [
    { ...citedPassage, page_number: 2 },
    {
      ...citedPassage, filename: "replacement.pdf", import_id: "import-replacement", page_number: 2,
      reference: { ...citedPassage.reference, source_version_id: replacement.source_version_id, passage_id: "replacement-passage" },
    },
  ].map((passage, ordinal) => {
    const id = `answer-${ordinal}`;
    const messageId = `reply-${ordinal}`;
    const text = ordinal === 0 ? "May rainfall was measured." : "Seasonal changes were measured.";
    const answer: SavedAnswer = {
      id, message_id: messageId, checked: {
        ...checkedNote.answer.checked, citations: [passage.reference],
        payload_json: JSON.stringify({
          schema_version: 1, rendering_version: 1, answer_coverage: "full",
          answer: text, claims: [{ claim_id: "rain", text, support: "fully_supported", citations: [passage.reference] }],
          source_conflicts: [], caveats: [],
        }),
      },
    };
    history.messages.push({
      id: messageId, ordinal, role: "assistant", answer_id: id, created_at: notebook.created_at,
      user_text: null, attempt_id: null, attempt_status: null, attempt_reason_code: null,
    });
    vi.mocked(openAnswer).mockResolvedValueOnce(answer);
    return {
      passage, text, bytes: new Uint8Array([37, 80, 68, 70, ordinal]),
      address: { notebookId: notebook.id, conversationId: firstThread.id, answerId: id, ordinal: 0 },
    };
  });
  vi.mocked(openConversation).mockResolvedValue(history);
  await act(async () => { render(<App />); });
  const picker = screen.getByRole("list", { name: "Attached PDFs" });
  expect(within(picker).getByText("replacement.pdf")).toBeTruthy();
  const replies = screen.getAllByRole("article", { name: "Corpi reply" });
  expect(replies).toHaveLength(2);
  for (const [index, { passage, text, bytes, address }] of citations.entries()) {
    vi.mocked(openCitation).mockResolvedValueOnce(passage);
    vi.mocked(readCitationPdf).mockResolvedValueOnce(bytes);
    const reply = replies[index];
    expect(reply.textContent).toContain(text);
    expect(within(reply).getByText("Full answer")).toBeTruthy();
    const opener = within(reply).getByRole<HTMLButtonElement>("button", { name: "Open citation 1" });
    await act(async () => { fireEvent.click(opener); });
    await screen.findByRole("dialog");
    expect(openCitation).toHaveBeenLastCalledWith(connection, address);
    const props = vi.mocked(PdfViewer).mock.lastCall![0];
    expect(props.filename).toBe(passage.filename);
    expect(props.sourceId).toBe(source.id);
    expect(props.importId).toBe(passage.import_id);
    expect(props.initialPage).toBe(2);
    expect(props.pageTarget).toEqual({ page: 2, passages: [passage] });
    expect(props.opener).toBe(opener);
    const signal = new AbortController().signal;
    expect(await props.loadBytes(signal)).toEqual(bytes);
    expect(readCitationPdf).toHaveBeenLastCalledWith(connection, address, signal);
    act(() => props.onClose());
    expect(screen.queryByRole("dialog")).toBeNull();
  }
  expect(screen.getByRole("list", { name: "Attached PDFs" })).toBe(picker);
  expect(within(picker).getByText("replacement.pdf")).toBeTruthy();
  expect(savePicker).not.toHaveBeenCalled();
  expect(listPdfImports).not.toHaveBeenCalled();
});

it("reports an unavailable or unnamed citation and discards a delayed read after leaving Chat", async () => {
  const pane = await reopenSavedNote();
  const missing = new CoreApiError("/citations/0", 404, { detail: "The saved PDF passage is unavailable." });
  let deliver!: (passage: SavedPdfPassage) => void;
  vi.mocked(openCitation).mockRejectedValueOnce(missing)
    .mockResolvedValueOnce({ ...citedPassage, filename: "" })
    .mockImplementationOnce(() => new Promise(resolve => { deliver = resolve; }));
  const opener = within(pane).getByRole("button", { name: "Open cited PDF 1" });
  fireEvent.click(opener);
  await screen.findByText("Couldn’t open the saved citation. The saved PDF passage is unavailable.");
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(opener);
  await screen.findByText("Couldn’t open the saved citation. Core didn’t return the saved PDF filename.");
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(opener);
  fireEvent.click(screen.getByRole("button", { name: "Library" }));
  await act(async () => { deliver(citedPassage); });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(readCitationPdf).not.toHaveBeenCalled();
  expect(savePicker).not.toHaveBeenCalled();
});

it("keeps startup responsive while the shell is still connecting", async () => {
  let rejectConnection!: (error: Error) => void;
  vi.mocked(invoke).mockImplementation(
    () => new Promise<never>((_, reject) => {
      rejectConnection = reject;
    }),
  );

  render(<App />);
  expect(screen.getByText("Connecting to core…")).toBeTruthy();

  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  expect(screen.getByText("Connecting to core…")).toBeTruthy();

  await act(async () => {
    rejectConnection(new Error("core persistence startup failed: database remained busy"));
  });
  expect(screen.getByText("Core unavailable")).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toContain("database remained busy");
});

it("creates a notebook through the authenticated core client", async () => {
  const connection = { base_url: "http://127.0.0.1:4567", token: "launch-token" };
  const notebook = {
    id: "0f5098ac-4a1b-47a5-9c20-c2ab1dbfcb3c",
    title: "Field notes",
    created_at: "2026-09-30T00:00:00.000000Z",
    updated_at: "2026-09-30T00:00:00.000000Z",
  };
  vi.mocked(invoke).mockResolvedValue(connection);
  vi.mocked(coreHealthWithRetry).mockResolvedValue({
    app: "corpi-core",
    version: "0.1.0",
    status: "ok",
  });
  vi.mocked(listNotebooks).mockResolvedValueOnce([]).mockResolvedValue([notebook]);
  vi.mocked(listNotebookSources).mockResolvedValue([]);
  vi.mocked(storageReport).mockResolvedValue({
    original_file_count: 0,
    original_bytes: 0,
    bytes_pending_removal: 0,
    retained_staging_bytes: 0,
    max_upload_bytes: 25_000_000,
    rendered_page_pixel_limit: 20_000_000,
  });
  vi.mocked(createNotebook).mockResolvedValue(notebook);

  render(<App />);
  const title = await screen.findByLabelText("Notebook title");
  expect(screen.getByRole("heading", { name: "Start with a notebook" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Chat" })).toBeNull();
  fireEvent.change(title, { target: { value: "Field notes" } });
  fireEvent.click(screen.getByRole("button", { name: "Create notebook" }));

  await waitFor(() => expect(createNotebook).toHaveBeenCalledWith(connection, "Field notes"));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Open notebook" })));
  expect(screen.getByRole("button", { name: "Chat" }).getAttribute("aria-current")).toBe("page");
  await screen.findByText("Create a conversation to ask about your notebook.");
  fireEvent.click(screen.getByRole("button", { name: "Library" }));
  expect(await screen.findByRole("heading", { name: "Add your first PDF" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Add PDF" })).toBeTruthy();
});

it("offers creation inside the notebook chooser and returns focus on Escape", async () => {
  await act(async () => { render(<App />); });
  const trigger = screen.getByRole("combobox", { name: "Open notebook" });
  fireEvent.keyDown(trigger, { key: "Enter" });
  expect(screen.getByText("Current notebook")).toBeTruthy();
  const create = screen.getByRole("option", { name: "New notebook" });
  expect(create.id).toBe("new-notebook-toggle");
  fireEvent.click(create);
  const input = await screen.findByLabelText("Notebook title");
  expect(document.activeElement).toBe(input);
  fireEvent.keyDown(input, { key: "Escape" });
  expect(document.activeElement).toBe(trigger);
  expect(screen.queryByLabelText("Notebook title")).toBeNull();
  expect(createNotebook).not.toHaveBeenCalled();
});

async function expandFile(title = source.display_name) {
  fireEvent.click(await screen.findByRole("button", { name: `File actions for ${title}` }));
}

async function showLibrary() {
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Library" })); });
}

async function renderLibrary() {
  await act(async () => { render(<App />); });
  await showLibrary();
}

async function openNotifications() {
  fireEvent.click(await screen.findByRole("button", { name: /^Needs attention \(/ }));
}

function setSearchMode(mode: string, search: Pick<typeof screen, "getByRole"> = screen) {
  fireEvent.click(search.getByRole("button", { name: "Search options" }));
  const options = within(search.getByRole("region", { name: "Search options" }));
  fireEvent.click(options.getByRole("radio", { name: mode === "words" ? "Words" : "Meaning" }));
  fireEvent.click(options.getByRole("button", { name: "Close search options" }));
}

it("sorts known page totals first and resumes only the painted version in its own notebook", { timeout: 15000 }, async () => {
  const other = { ...notebook, id: "other", title: "Another notebook" };
  vi.mocked(listNotebooks).mockResolvedValue([notebook, other]);
  let current = source.current_import_id;
  vi.mocked(listNotebookSources).mockImplementation(async (_, id) => id === other.id ? [] : [
    { ...source, current_import_id: current },
    { ...sourceB, current_import_id: "second", page_count: 2 },
  ]);
  await renderLibrary();
  const order = screen.getByRole("combobox", { name: /Sort files/ });
  const files = () => within(screen.getByRole("list", { name: "Notebook PDFs" })).getAllByRole("listitem");
  for (const value of ["pages:false", "pages:true"]) {
    fireEvent.change(order, { target: { value } });
    expect(files()[0].textContent).toContain(sourceB.display_name);
  }
  fireEvent.click(screen.getByRole("button", { name: source.display_name }));
  await screen.findByRole("dialog");
  const viewer = vi.mocked(PdfViewer).mock.calls.at(-1)![0];
  expect(screen.queryByRole("region", { name: "Continue reading" })).toBeNull();
  act(() => viewer.onPageChange!(4, 8));
  act(() => viewer.onClose());
  expect(files()[0].textContent).toContain(source.display_name);
  chooseNotebook(other.title);
  await showLibrary();
  await screen.findByText("Add your first PDF");
  expect(screen.queryByRole("region", { name: "Continue reading" })).toBeNull();
  current = "replacement";
  chooseNotebook(notebook.title);
  const shelf = await screen.findByRole("region", { name: "Continue reading" });
  fireEvent.click(within(shelf).getByRole("button", { name: "Resume Field report, page 4 of 8, earlier version" }));
  expect(screen.getByRole("dialog").textContent).toBe("import-1 page 4");
  act(() => vi.mocked(PdfViewer).mock.calls.at(-1)![0].onClose());
  fireEvent.click(screen.getByRole("button", { name: source.display_name }));
  expect(screen.getByRole("dialog").textContent).toBe("replacement page 1");
});

it("keeps separate reading positions for a source's earlier and current saved PDFs", { timeout: 15000 }, async () => {
  const other = { ...notebook, id: "other", title: "Another notebook" };
  const earlier = { ...failedImport, filename: "old.pdf", state: "ready" };
  const updated = { ...earlier, id: "updated", filename: "updated.pdf", source_version_id: "version-2" };
  const firstRow = { ...source, display_name: "old.pdf", current_import_filename: earlier.filename };
  const secondRow = { ...sourceB, current_import_id: "second" };
  const thirdRow = { ...source, id: "source-3", display_name: "Third source", current_import_id: "third" };
  let rows: Awaited<ReturnType<typeof listNotebookSources>> = [firstRow, secondRow, thirdRow];
  vi.mocked(listNotebooks).mockResolvedValue([notebook, other]);
  vi.mocked(listNotebookSources).mockImplementation(async (_, id) => id === notebook.id ? rows : []);
  await renderLibrary();

  async function read(label: string, importId: string, page: number, pages: number) {
    fireEvent.click(screen.getByRole("button", { name: label }));
    await screen.findByRole("dialog");
    const reader = vi.mocked(PdfViewer).mock.calls.at(-1)![0];
    expect(reader.importId).toBe(importId);
    act(() => reader.onPageChange!(page, pages));
    act(() => reader.onClose());
  }

  await read(thirdRow.display_name, thirdRow.current_import_id, 3, 7);
  await read(firstRow.display_name, earlier.id, 4, 8);
  await read(secondRow.display_name, secondRow.current_import_id, 2, 5);
  chooseNotebook(other.title);
  await showLibrary();
  await screen.findByText("Add your first PDF");
  expect(screen.queryByRole("region", { name: "Continue reading" })).toBeNull();
  rows = [{ ...firstRow, current_import_id: updated.id, current_import_filename: updated.filename }, secondRow, thirdRow];
  chooseNotebook(notebook.title);
  await screen.findByRole("button", { name: firstRow.display_name });
  await read(firstRow.display_name, updated.id, 6, 12);

  const shelf = within(screen.getByRole("region", { name: "Continue reading" }));
  const olderCard = "Resume old.pdf, page 4 of 8, earlier version";
  const currentCard = "Resume updated.pdf, page 6 of 12";
  expect(shelf.queryByRole("button", { name: olderCard })).not.toBeNull();
  expect(shelf.getByRole("button", { name: currentCard })).toBeTruthy();
  expect(shelf.getAllByRole("button")).toHaveLength(3);
  expect(shelf.queryByRole("button", { name: /Resume Third source/ })).toBeNull();
  fireEvent.change(screen.getByRole("combobox", { name: /Sort files/ }), { target: { value: "opened:true" } });
  const files = within(screen.getByRole("list", { name: "Notebook PDFs" })).getAllByRole("listitem");
  expect(files[0].textContent).toContain(firstRow.display_name);
  expect(files[1].textContent).toContain(secondRow.display_name);

  fireEvent.click(shelf.getByRole("button", { name: olderCard }));
  expect(screen.getByRole("dialog").textContent).toBe(`${earlier.id} page 4`);
  act(() => vi.mocked(PdfViewer).mock.calls.at(-1)![0].onClose());
  fireEvent.click(shelf.getByRole("button", { name: currentCard }));
  expect(screen.getByRole("dialog").textContent).toBe(`${updated.id} page 6`);
  act(() => vi.mocked(PdfViewer).mock.calls.at(-1)![0].onClose());

  const previous = { ...earlier, is_current: false };
  vi.mocked(listPdfImports).mockResolvedValue([updated, previous]);
  await expandFile(firstRow.display_name);
  const history = within(await screen.findByTestId(`pdf-import-${earlier.id}`));
  vi.mocked(listPdfImports).mockResolvedValue([updated, { ...previous, trashed: true }]);
  vi.mocked(trashPdfImport).mockResolvedValue({ import_id: earlier.id, source_id: source.id, purge_deadline_at: notebook.updated_at });
  fireEvent.click(history.getByRole("button", { name: "Remove earlier import" }));
  await history.findByText("In trash; retained for 30 days");
  expect(shelf.queryByRole("button", { name: olderCard })).toBeNull();
  expect(shelf.getByRole("button", { name: currentCard })).toBeTruthy();
  expect(shelf.getByRole("button", { name: /Resume Third source/ })).toBeTruthy();
});

it.each(["Library row", "inline preview"])("labels a published replacement by its saved filename from the %s", async (opener) => {
  vi.useFakeTimers();
  const pending = { ...source, display_name: "old.pdf", current_import_filename: "old.pdf", pending_import_id: "updated" };
  const published = { ...pending, current_import_id: "updated", current_import_filename: "updated.pdf",
    pending_import_id: null, page_count: 8 };
  vi.mocked(listNotebookSources).mockResolvedValue([pending]);
  await renderLibrary();
  expect(screen.getByText("Replacement pending")).toBeTruthy();

  vi.mocked(listNotebookSources).mockResolvedValue([published]);
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  vi.useRealTimers();
  expect(screen.queryByText("Replacement pending")).toBeNull();
  expect(listPdfImports).not.toHaveBeenCalled();
  const control = opener === "inline preview"
    ? screen.getByRole("button", { name: "Preview old.pdf" })
    : screen.getByRole("button", { name: "old.pdf" });
  fireEvent.click(control);
  await screen.findByRole("dialog");
  const firstReader = vi.mocked(PdfViewer).mock.calls.at(-1)![0];
  expect(firstReader.importId).toBe("updated");
  expect(firstReader.filename).toBe("updated.pdf");
  if (opener === "inline preview") {
    expect(firstReader.inline).toBe(true);
    act(() => firstReader.onOpenReader!(3, control));
  }
  const reader = vi.mocked(PdfViewer).mock.calls.at(-1)![0];
  expect(reader.inline).toBeFalsy();
  expect(reader.importId).toBe("updated");
  expect(reader.filename).toBe("updated.pdf");
  const page = opener === "inline preview" ? 3 : 1;
  expect(reader.initialPage).toBe(page);
  act(() => reader.onPageChange!(page, 8));
  act(() => reader.onClose());
  expect(screen.getByRole("button", { name: `Resume updated.pdf, page ${page} of 8` })).toBeTruthy();
});

it("restores complete and partial attempts with the correct recovery controls", async () => {
  vi.mocked(listPdfAcquisitions).mockResolvedValue([
    savedAttempt,
    { ...savedAttempt, id: "partial", filename: "partial.pdf", state: "failed", input_sha256: null,
      can_retry: false, requires_upload: true, failure_code: "upload_interrupted" },
  ]);
  await renderLibrary();
  await openNotifications();
  const complete = await screen.findByRole("region", { name: "PDF import status: saved.pdf" });
  expect(within(complete).getByRole("button", { name: "Retry from saved PDF" })).toBeTruthy();
  const partial = screen.getByRole("region", { name: "PDF import status: partial.pdf" });
  expect(within(partial).getByRole("button", { name: "Select PDF again" })).toBeTruthy();
  expect(within(partial).queryByRole("button", { name: "Retry from saved PDF" })).toBeNull();
  expect(partial.textContent).toMatch(/no complete file was saved/i);
  expect(within(screen.getByRole("region", { name: "Needs attention" })).getByText("No saved copy")).toBeTruthy();

  vi.mocked(cancelPdfAcquisition).mockResolvedValue({ ...savedAttempt, state: "cancelled", can_retry: false, can_cancel: false });
  vi.mocked(listPdfAcquisitions).mockResolvedValue([]);
  fireEvent.click(within(complete).getByRole("button", { name: "Cancel import" }));
  await waitFor(() => expect(screen.queryByRole("region", { name: "PDF import status: saved.pdf" })).toBeNull());
  expect(cancelPdfAcquisition).toHaveBeenCalledWith(connection, savedAttempt.id);
});

it("retries a restored attempt and removes its status after a committed result", async () => {
  vi.mocked(listPdfAcquisitions).mockResolvedValue([savedAttempt]);
  vi.mocked(retryPdfAcquisition).mockResolvedValue({ ...savedAttempt, state: "completed", can_retry: false, can_cancel: false });
  await renderLibrary();
  await openNotifications();
  const retry = await screen.findByRole("button", { name: "Retry from saved PDF" });
  vi.mocked(listPdfAcquisitions).mockResolvedValue([]);
  fireEvent.click(retry);
  await waitFor(() => expect(screen.queryByRole("button", { name: "Retry from saved PDF" })).toBeNull());
  expect(retryPdfAcquisition).toHaveBeenCalledWith(connection, savedAttempt.id);
});

it("ignores a previous notebook's discovery reply after switching notebooks", async () => {
  const other = { ...notebook, id: "other-notebook", title: "Other notebook" };
  vi.mocked(listNotebooks).mockResolvedValue([notebook, other]);
  let resolveFirst!: (items: PdfAcquisition[]) => void;
  vi.mocked(listPdfAcquisitions).mockImplementation((_connection, id) => id === notebook.id
    ? new Promise((resolve) => { resolveFirst = resolve; })
    : Promise.resolve([{ ...savedAttempt, id: "other-attempt", notebook_id: other.id, filename: "other.pdf" }]));
  await renderLibrary();
  await waitFor(() => expect(listPdfAcquisitions).toHaveBeenCalledWith(connection, notebook.id));
  chooseNotebook(other.title);
  await showLibrary();
  await openNotifications();
  await screen.findByRole("region", { name: "PDF import status: other.pdf" });
  await act(async () => resolveFirst([savedAttempt]));
  expect(screen.queryByRole("region", { name: "PDF import status: saved.pdf" })).toBeNull();
  expect(screen.getByRole("region", { name: "PDF import status: other.pdf" })).toBeTruthy();
});

it.each([false, true])("isolates a late trash refresh when the next notebook load fails: %s", { timeout: 15000 }, async (failToLoad) => {
  const other = { ...notebook, id: "other-notebook", title: "Other notebook" };
  const otherSource = { ...sourceB, notebook_id: other.id };
  const remainingSource = { ...source, id: "source-remaining", display_name: "Remaining report from A" };
  vi.mocked(listNotebooks).mockResolvedValue([notebook, other]);
  let releaseRefresh!: () => void;
  vi.mocked(listNotebookSources).mockResolvedValueOnce([source]).mockImplementation((_connection, id) => {
    if (id === other.id) return failToLoad ? Promise.reject(new Error("Could not load B")) : Promise.resolve([otherSource]);
    return new Promise((resolve) => { releaseRefresh = () => resolve([remainingSource]); });
  });
  vi.mocked(listPdfImports).mockImplementation(async (_connection, id) => [{
    ...failedImport, source_id: id, filename: id === otherSource.id ? "other.pdf" : "first.pdf",
  }]);
  await renderLibrary();
  await expandFile();
  fireEvent.click(await screen.findByRole("button", { name: "Move source to trash" }, { timeout: 4000 }));
  await waitFor(() => expect(releaseRefresh).toBeTypeOf("function"));

  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "field notes" } });
  setSearchMode("words");
  chooseNotebook(other.title);
  await showLibrary();
  if (failToLoad) {
    expect((await screen.findByRole("alert")).textContent).toContain("Could not load B");
    expect(screen.queryByRole("button", { name: "Move source to trash" })).toBeNull();
  }
  else {
    await expandFile(otherSource.display_name);
    await screen.findByText("other.pdf");
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    await screen.findByRole("dialog");
  }
  await act(async () => releaseRefresh());
  expect(screen.queryAllByText("Remaining report from A")).toHaveLength(0);
  expect(screen.queryByText("first.pdf")).toBeNull();
  if (failToLoad) expect(screen.getByRole("alert").textContent).toContain("Could not load B");
  else {
    expect(screen.getByText("other.pdf")).toBeTruthy();
    expect(screen.getByRole("dialog")).toBeTruthy();
  }
  vi.mocked(listNotebookSources).mockResolvedValueOnce([remainingSource]);
  chooseNotebook(notebook.title);
  expect(await screen.findByRole("searchbox")).toHaveProperty("value", "field notes");
  expect(screen.getByRole("searchbox").closest(".notebook-search")?.getAttribute("data-mode")).toBe("words");
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "" } });
  expect(await screen.findByRole("button", { name: remainingSource.display_name })).toBeTruthy();
  expect(screen.queryByText("other.pdf")).toBeNull();
});

it("refreshes the revisited notebook when its earlier trash write finishes after re-entry", async () => {
  const other = { ...notebook, id: "other-notebook", title: "Other notebook" };
  let deleted = false;
  let finishTrash!: () => void;
  vi.mocked(listNotebooks).mockResolvedValue([notebook, other]);
  vi.mocked(listNotebookSources).mockImplementation(async (_connection, id) => id === notebook.id && !deleted ? [source] : []);
  vi.mocked(trashSource).mockImplementation(() => new Promise((resolve) => {
    finishTrash = () => {
      deleted = true;
      resolve({ source_id: source.id, purge_deadline_at: notebook.updated_at });
    };
  }));
  await renderLibrary();
  await expandFile();
  fireEvent.click(screen.getByRole("button", { name: "Move source to trash" }));
  expect(trashSource).toHaveBeenCalledWith(connection, source.id);
  chooseNotebook(other.title);
  await showLibrary();
  await screen.findByRole("heading", { name: "Add your first PDF" });
  expect(screen.queryByRole("button", { name: "Move source to trash" })).toBeNull();
  chooseNotebook(notebook.title);
  expect(await screen.findByRole("button", { name: "Move source to trash" })).toBeTruthy();
  await act(async () => finishTrash());
  expect(screen.queryByRole("button", { name: "Move source to trash" })).toBeNull();
  expect(screen.getByRole("heading", { name: "Add your first PDF" })).toBeTruthy();
});

it("uses fresh persisted state when reopening a notebook after another recovery completed", async () => {
  const other = { ...notebook, id: "other-notebook", title: "Other notebook" };
  vi.mocked(listNotebooks).mockResolvedValue([notebook, other]);
  vi.mocked(listPdfAcquisitions).mockResolvedValue([savedAttempt]);
  vi.mocked(retryPdfAcquisition).mockRejectedValue(new Error("Still waiting for cleanup"));
  vi.mocked(getPdfAcquisition).mockResolvedValue(savedAttempt);
  await renderLibrary();
  await openNotifications();
  fireEvent.click(await screen.findByRole("button", { name: "Retry from saved PDF" }));
  await screen.findByRole("alert");
  await waitFor(() => expect(screen.getByRole("combobox", { name: "Open notebook" })).toHaveProperty("disabled", false));
  // Maintenance completed the attempt after the failed retry; discovery is now empty.
  vi.mocked(listPdfAcquisitions).mockResolvedValue([]);
  chooseNotebook(other.title);
  await waitFor(() => expect(listPdfAcquisitions).toHaveBeenCalledWith(connection, other.id));
  chooseNotebook(notebook.title);
  await waitFor(() => expect(listPdfAcquisitions).toHaveBeenCalledTimes(3));
  expect(screen.queryByRole("button", { name: "Retry from saved PDF" })).toBeNull();
});

it("reselects partial input for the existing attempt instead of creating a second action", async () => {
  const partial = { ...savedAttempt, id: "partial", filename: "partial.pdf", state: "failed",
    input_sha256: null, can_retry: false, requires_upload: true, failure_code: "upload_interrupted" };
  vi.mocked(listPdfAcquisitions).mockResolvedValue([partial]);
  vi.mocked(getPdfAcquisition).mockResolvedValue(partial);
  vi.mocked(uploadPdf).mockResolvedValue({ ...partial, state: "completed", requires_upload: false, can_cancel: false });
  await renderLibrary();
  await openNotifications();
  fireEvent.click(await screen.findByRole("button", { name: "Select PDF again" }));
  const file = new File(["%PDF-1.4"], "partial.pdf", { type: "application/pdf" });
  vi.mocked(listPdfAcquisitions).mockResolvedValue([]);
  fireEvent.change(document.querySelector("[data-testid='pdf-file-input']")!, { target: { files: [file] } });
  await waitFor(() => expect(uploadPdf).toHaveBeenCalledWith(connection, partial.id, file, expect.any(AbortSignal)));
  expect(createPdfAcquisition).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.queryByRole("button", { name: "Select PDF again" })).toBeNull());
});

it("shows cancellation over an active query and ignores a late read after cancelling", async () => {
  vi.useFakeTimers();
  const uploading = { ...savedAttempt, state: "awaiting_upload", can_retry: false, input_sha256: null, requires_upload: true };
  vi.mocked(createPdfAcquisition).mockResolvedValue(uploading);
  vi.mocked(uploadPdf).mockImplementation((_connection, _id, _file, signal) => new Promise((_, reject) => {
    signal?.addEventListener("abort", () => reject(new DOMException("Upload aborted", "AbortError")), { once: true });
  }));
  let finishRead!: (item: PdfAcquisition) => void;
  let finishCancel!: (item: PdfAcquisition) => void;
  vi.mocked(getPdfAcquisition).mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }));
  vi.mocked(cancelPdfAcquisition).mockImplementationOnce(() => new Promise((resolve) => { finishCancel = resolve; }));
  await renderLibrary();
  const file = new File(["%PDF-1.4"], uploading.filename, { type: "application/pdf" });
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "rainfall" } });
  expect(screen.getByRole("button", { name: "Browse files" })).toBeTruthy();
  await act(async () => {
    fireEvent.change(screen.getByTestId("pdf-file-input"), { target: { files: [file] } });
  });
  expect(screen.getByRole("searchbox")).toHaveProperty("value", "rainfall");
  expect(screen.getByRole("button", { name: "Show passages" })).toBeTruthy();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Cancel import" })); });
  expect(cancelPdfAcquisition).toHaveBeenCalledWith(connection, uploading.id);
  expect(getPdfAcquisition).toHaveBeenCalledWith(connection, uploading.id);
  expect(uploadPdf).toHaveBeenCalledWith(connection, uploading.id, file, expect.objectContaining({ aborted: true }));
  await act(async () => finishCancel({
    ...uploading, generation: uploading.generation + 1, state: "cancelled", can_cancel: false, requires_upload: false,
  }));
  expect(screen.queryByRole("region", { name: `PDF import status: ${uploading.filename}` })).toBeNull();
  await act(async () => finishRead({ ...uploading, state: "failed", failure_code: "upload_interrupted" }));
  expect(screen.queryByRole("region", { name: `PDF import status: ${uploading.filename}` })).toBeNull();
});

it("shows saved files as loading and lets the user retry a failed read", async () => {
  vi.mocked(listNotebookSources).mockResolvedValue([source]);
  let rejectRead!: (cause: Error) => void;
  vi.mocked(listPdfImports).mockImplementationOnce(() => new Promise((_, reject) => { rejectRead = reject; }))
    .mockResolvedValue([{ ...failedImport, filename: "saved-original.pdf", state: "ready" }]);
  await renderLibrary();
  await expandFile();

  await waitFor(() => expect(listPdfImports).toHaveBeenCalledWith(connection, source.id));
  expect(screen.queryByText("No PDFs imported yet.")).toBeNull();
  expect(screen.getByText("Loading saved files…")).toBeTruthy();
  await act(async () => rejectRead(new Error("File history temporarily unavailable.")));
  expect(screen.getByText(/Couldn’t load saved files/)).toBeTruthy();
  expect(screen.queryByText("No PDFs imported yet.")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Saved files" }));
  expect(await screen.findByText("saved-original.pdf")).toBeTruthy();
  expect(screen.queryByText(/Couldn’t load saved files/)).toBeNull();
  expect(listPdfImports).toHaveBeenCalledTimes(2);
});

it("shows the page report with Confirm and Decline for a partial extraction", async () => {
  vi.mocked(listNotebookSources).mockResolvedValue([source]);
  vi.mocked(getExtraction).mockResolvedValue(partialExtraction);
  await renderLibrary();
  await expandFile();
  const report = await screen.findByRole("region", { name: "Text extraction" });
  expect(report.textContent).toContain("Outcome: partial");
  expect(within(report).getByRole("button", { name: "Confirm" })).toBeTruthy();
  expect(within(report).getByRole("button", { name: "Decline" })).toBeTruthy();
  fireEvent.click(within(report).getByText("Page report", { exact: false, selector: "summary" }));
  const pages = within(report).getByRole("list", { name: "Page report" });
  expect(pages.textContent).toContain("Page 2 — image-only");
  expect(pages.textContent).toContain("62% images");
});

it("confirms the reviewed extraction with its generation and offers Review Again", async () => {
  vi.mocked(listNotebookSources).mockResolvedValue([source]);
  vi.mocked(getExtraction).mockResolvedValue(partialExtraction);
  vi.mocked(decideExtractionReview).mockResolvedValue({
    state: "confirmed", generation: 1, decided_at: "2026-10-03T00:00:00.000000Z",
  });
  await renderLibrary();
  await expandFile();
  fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));
  await waitFor(() =>
    expect(decideExtractionReview).toHaveBeenCalledWith(connection, "extraction-1", {
      decision: "confirmed", generation: 1,
    }),
  );
  expect(await screen.findByText("Review: confirmed")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Review Again" })).toBeTruthy();
});

it("reopens the decision through Review Again", async () => {
  vi.mocked(listNotebookSources).mockResolvedValue([source]);
  vi.mocked(getExtraction).mockResolvedValue({
    ...partialExtraction,
    review: { state: "declined", generation: 1, decided_at: "2026-10-03T00:00:00.000000Z" },
  });
  vi.mocked(reopenExtractionReview).mockResolvedValue({ state: "pending", generation: 2, decided_at: null });
  await renderLibrary();
  await expandFile();
  fireEvent.click(await screen.findByRole("button", { name: "Review Again" }));
  await waitFor(() => expect(reopenExtractionReview).toHaveBeenCalledWith(connection, "extraction-1"));
  expect(await screen.findByRole("button", { name: "Confirm" })).toBeTruthy();
});

it("refreshes the reopened review after returning to a source before the write finishes", async () => {
  vi.mocked(listNotebookSources).mockResolvedValue([source, sourceB]);
  const confirmed: ExtractionReport = { ...partialExtraction, review: { state: "confirmed", generation: 1, decided_at: notebook.updated_at } };
  const reopened = { state: "pending", generation: 2, decided_at: null };
  let saved = confirmed;
  vi.mocked(getExtraction).mockImplementation(async (_connection, sourceId) =>
    sourceId === source.id ? saved : { ...emptyExtraction, source_id: sourceB.id, outcome: "complete" });
  let finishWrite!: (review: typeof reopened) => void;
  vi.mocked(reopenExtractionReview).mockImplementationOnce(() => new Promise((resolve) => { finishWrite = resolve; }));
  await renderLibrary();
  await expandFile();
  fireEvent.click(await screen.findByRole("button", { name: "Review Again" }));
  expect(reopenExtractionReview).toHaveBeenCalledWith(connection, partialExtraction.extraction_id);
  fireEvent.click(screen.getByRole("button", { name: "File actions for Second source" }));
  await screen.findByText("Outcome: complete");
  fireEvent.click(screen.getByRole("button", { name: "File actions for Field report" }));
  await screen.findByRole("button", { name: "Review Again" });
  saved = { ...confirmed, review: reopened };
  await act(async () => finishWrite(reopened));
  expect(await screen.findByRole("button", { name: "Confirm" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Review Again" })).toBeNull();
});

it("surfaces extraction failure codes instead of a generic label", async () => {
  vi.mocked(listNotebookSources).mockResolvedValue([source]);
  vi.mocked(getExtraction).mockResolvedValue({
    ...emptyExtraction,
    failure_code: "no_usable_text",
    failure_detail: "no_usable_text: the document has no usable text to extract",
  });
  await renderLibrary();
  await expandFile();
  expect(await screen.findByText(/no usable text could be read/)).toBeTruthy();
});

it("refetches the extraction report after processing actions", async () => {
  vi.mocked(listNotebookSources).mockResolvedValue([source]);
  vi.mocked(getExtraction).mockResolvedValue(emptyExtraction);
  vi.mocked(listPdfImports).mockResolvedValue([failedImport]);
  vi.mocked(retryPdfProcessing).mockResolvedValue({ job_id: "job-1", status: "queued" });
  await renderLibrary();
  await expandFile();
  const retry = await screen.findByRole("button", { name: "Retry processing" });
  await waitFor(() => expect(getExtraction).toHaveBeenCalled());
  const before = vi.mocked(getExtraction).mock.calls.length;
  fireEvent.click(retry);
  await waitFor(() => expect(getExtraction).toHaveBeenCalledTimes(before + 1));
  expect(getExtraction).toHaveBeenLastCalledWith(connection, source.id);
});

it("refreshes the import after returning to a source before its processing retry finishes", async () => {
  vi.mocked(listNotebookSources).mockResolvedValue([source, sourceB]);
  let saved = failedImport;
  vi.mocked(listPdfImports).mockImplementation(async (_connection, sourceId) => sourceId === source.id ? [saved] : []);
  let finishWrite!: (reply: Awaited<ReturnType<typeof retryPdfProcessing>>) => void;
  vi.mocked(retryPdfProcessing).mockImplementationOnce(() => new Promise((resolve) => { finishWrite = resolve; }));
  await renderLibrary();
  await expandFile();
  fireEvent.click(await screen.findByRole("button", { name: "Retry processing" }));
  expect(retryPdfProcessing).toHaveBeenCalledWith(connection, source.id, failedImport.id);
  fireEvent.click(screen.getByRole("button", { name: "File actions for Second source" }));
  await screen.findByText("No PDFs imported yet.");
  fireEvent.click(screen.getByRole("button", { name: "File actions for Field report" }));
  await screen.findByRole("button", { name: "Retry processing" });
  saved = { ...failedImport, state: "pending" };
  await act(async () => finishWrite({ job_id: "job-1", status: "queued" }));
  expect(await screen.findByRole("button", { name: "Cancel processing" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Retry processing" })).toBeNull();
});

it("refreshes the report when background processing completes", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    vi.mocked(listNotebookSources).mockResolvedValue([source]);
    vi.mocked(listPdfImports).mockResolvedValue([{ ...failedImport, state: "pending" }]);
    vi.mocked(getExtraction)
      .mockResolvedValueOnce(emptyExtraction)
      .mockResolvedValue(partialExtraction);
    await renderLibrary();
    await expandFile();
    await screen.findByRole("button", { name: "Cancel processing" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    expect(await screen.findByRole("region", { name: "Text extraction" })).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it.each(["confirmed", "declined"])("completes Review Again and Confirm after a delayed %s extraction poll", async state => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.mocked(listNotebookSources).mockResolvedValue([source]);
  vi.mocked(listPdfImports).mockResolvedValue([{ ...failedImport, id: "replacement", state: "pending", is_current: false, is_pending: true }]);
  const old = { ...partialExtraction, review: { state, generation: 1, decided_at: notebook.created_at } };
  vi.mocked(getExtraction).mockResolvedValue(old);
  vi.mocked(reopenExtractionReview).mockResolvedValue({ state: "pending", generation: 2, decided_at: null });
  vi.mocked(decideExtractionReview).mockResolvedValue({ state: "confirmed", generation: 2, decided_at: notebook.updated_at });
  await renderLibrary();
  await expandFile();
  await screen.findByRole("button", { name: "Review Again" });
  let finish!: (report: ExtractionReport) => void;
  vi.mocked(getExtraction).mockImplementationOnce(() => new Promise(done => { finish = done; }));
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(finish).toBeTypeOf("function");
  fireEvent.click(screen.getByRole("button", { name: "Review Again" }));
  await screen.findByRole("button", { name: "Confirm" });
  await act(async () => finish(old));
  fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
  await waitFor(() => expect(decideExtractionReview).toHaveBeenCalledWith(connection, "extraction-1", { decision: "confirmed", generation: 2 }));
  expect(await screen.findByText("Review: confirmed")).toBeTruthy();
});

it("cancels the review-waiting replacement and keeps the original file available", async () => {
  const pending = { ...failedImport, id: "replacement", filename: "replacement.pdf", state: "pending", is_current: false, is_pending: true };
  const original = { ...failedImport, filename: "original.pdf", state: "ready" };
  vi.mocked(listNotebookSources).mockResolvedValue([{ ...source, pending_import_id: pending.id }]);
  vi.mocked(listPdfImports).mockResolvedValue([pending, original]);
  vi.mocked(getExtraction).mockResolvedValue(partialExtraction);
  vi.mocked(cancelPdfProcessing).mockResolvedValue({ job_id: null, status: "cancelled" });
  await renderLibrary();
  await expandFile();
  const replacement = await screen.findByTestId("pdf-import-replacement");
  vi.mocked(listPdfImports).mockResolvedValue([{ ...pending, state: "failed", failure_code: "processing_cancelled", is_pending: false }, original]);
  fireEvent.click(within(replacement).getByRole("button", { name: "Cancel processing" }));
  await waitFor(() => expect(cancelPdfProcessing).toHaveBeenCalledWith(connection, source.id, pending.id));
  await within(replacement).findByRole("button", { name: "Retry processing" });
  expect(within(replacement).queryByRole("button", { name: "Cancel processing" })).toBeNull();
  expect(within(screen.getByTestId("pdf-import-import-1")).getByRole("button", { name: "Open" })).toHaveProperty("disabled", false);
  expect(screen.getByTestId("pdf-import-import-1").getAttribute("data-processing-state")).toBe("ready");
  expect(screen.getByTestId("pdf-import-import-1").getAttribute("data-current")).toBe("true");
  expect(replacement.getAttribute("data-processing-state")).toBe("failed");
  expect(screen.queryByRole("alert")).toBeNull();
});

it.each(["close details", "select another row"])("updates the collapsed replacement after you %s", async (navigation) => {
  vi.useFakeTimers();
  const original = { ...failedImport, filename: "original.pdf", state: "ready" };
  const replacement = { ...original, id: "replacement", filename: "replacement.pdf", state: "pending", is_current: false, is_pending: true };
  vi.mocked(listNotebookSources).mockResolvedValue([
    { ...source, pending_import_id: replacement.id, page_count: 3 }, { ...sourceB, page_count: 7 },
  ]);
  vi.mocked(listPdfImports).mockImplementation(async (_, id) => id === source.id ? [original, replacement] : [
    { ...original, id: sourceB.current_import_id, source_id: sourceB.id },
  ]);
  await renderLibrary();
  const actions = screen.getByRole("button", { name: `File actions for ${source.display_name}` });
  const otherActions = screen.getByRole("button", { name: `File actions for ${sourceB.display_name}` });
  const row = within(actions.closest("li")!);
  await act(async () => { fireEvent.click(actions); });
  expect(row.getByRole("button", { name: "Cancel processing" })).toBeTruthy();
  await act(async () => { fireEvent.click(navigation === "close details" ? actions : otherActions); });
  expect(actions.getAttribute("aria-expanded")).toBe("false");
  expect(row.getByText("Replacement pending")).toBeTruthy();
  expect(row.getByText("3")).toBeTruthy();

  vi.mocked(listNotebookSources).mockResolvedValue([
    { ...source, current_import_id: replacement.id, page_count: 12 }, { ...sourceB, page_count: 99 },
  ]);
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(row.queryByText("Replacement pending")).toBeNull();
  expect(row.getByText("12")).toBeTruthy();
  expect(actions.getAttribute("aria-expanded")).toBe("false");
  expect(otherActions.getAttribute("aria-expanded")).toBe(String(navigation === "select another row"));
  expect(within(otherActions.closest("li")!).getByText("7")).toBeTruthy();
  expect(listNotebookSources).toHaveBeenCalledTimes(2);
  await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
  expect(listNotebookSources).toHaveBeenCalledTimes(2);
  await act(async () => { fireEvent.click(row.getByRole("button", { name: source.display_name })); });
  expect(screen.getByRole("dialog").textContent).toBe("replacement page 1");
});

it("fills the page count of a new current import after its details close", async () => {
  vi.useFakeTimers();
  vi.mocked(listNotebookSources).mockResolvedValue([{ ...source, page_count: null }]);
  vi.mocked(listPdfImports).mockResolvedValue([{ ...failedImport, state: "pending" }]);
  await renderLibrary();
  const actions = screen.getByRole("button", { name: `File actions for ${source.display_name}` });
  const row = within(actions.closest("li")!);
  await act(async () => { fireEvent.click(actions); });
  expect(row.getByText("Current saved PDF · Processing")).toBeTruthy();
  await act(async () => { fireEvent.click(actions); });
  expect(row.queryByText("Replacement pending")).toBeNull();
  expect(row.getByText("—")).toBeTruthy();

  vi.mocked(listNotebookSources).mockResolvedValue([{ ...source, page_count: 8 }]);
  await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
  expect(row.getByText("8")).toBeTruthy();
  expect(actions.getAttribute("aria-expanded")).toBe("false");
});

it("refreshes and sorts first-import page counts after reopening without opening details", async () => {
  vi.useFakeTimers();
  const processing = { ...source, page_count: null, current_import_processing: true };
  const processingB = { ...processing, id: sourceB.id, display_name: sourceB.display_name, current_import_id: "import-2" };
  const known = { ...source, id: "source-3", display_name: "Counted file", current_import_id: "import-3",
    page_count: 2, current_import_processing: false };
  vi.mocked(listNotebookSources).mockResolvedValue([processing, processingB, known]);
  await renderLibrary();
  const order = screen.getByRole("combobox", { name: /Sort files/ });
  fireEvent.change(order, { target: { value: "pages:true" } });
  const files = () => within(screen.getByRole("list", { name: "Notebook PDFs" })).getAllByRole("listitem");
  expect(files()[0].textContent).toContain(known.display_name);
  const row = (name: string) => within(screen.getByRole("button", { name }).closest("li")!);
  expect(row(source.display_name).getByText("—")).toBeTruthy();
  expect(row(sourceB.display_name).getByText("—")).toBeTruthy();

  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  vi.mocked(listNotebookSources).mockResolvedValue([
    { ...processing, page_count: 8 }, // Page evidence can arrive while a partial import still awaits review.
    { ...processingB, current_import_processing: false }, // Terminal failure can leave no page evidence.
    known,
  ]);
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(row(source.display_name).queryByText("8")).not.toBeNull();
  expect(files()[0].textContent).toContain(source.display_name);
  expect(files()[2].textContent).toContain(sourceB.display_name);
  expect(row(sourceB.display_name).getByText("—")).toBeTruthy();
  expect(listNotebookSources).toHaveBeenCalledTimes(3);
  expect(listPdfImports).not.toHaveBeenCalled();
  expect(getExtraction).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(12000); });
  expect(listNotebookSources).toHaveBeenCalledTimes(3);
});

it("stops refreshing a failed current import that never got a page count", async () => {
  vi.useFakeTimers();
  vi.mocked(listNotebookSources).mockResolvedValue([{ ...source, page_count: null, current_import_processing: true }]);
  vi.mocked(listPdfImports).mockResolvedValue([{ ...failedImport, state: "pending" }]);
  await renderLibrary();
  const actions = screen.getByRole("button", { name: `File actions for ${source.display_name}` });
  await act(async () => { fireEvent.click(actions); });
  expect(screen.getByRole("button", { name: "Cancel processing" })).toBeTruthy();
  await act(async () => { fireEvent.click(actions); });
  vi.mocked(listPdfImports).mockResolvedValue([failedImport]);
  vi.mocked(listNotebookSources).mockResolvedValue([{ ...source, page_count: null, current_import_processing: false }]);
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(listNotebookSources).toHaveBeenCalledTimes(2);
  expect(listPdfImports).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
  expect(listNotebookSources).toHaveBeenCalledTimes(2);
  expect(listPdfImports).toHaveBeenCalledTimes(1);
});

it("does not overlap a held Library poll or replay it after a notebook round trip", async () => {
  vi.useFakeTimers();
  const other = { ...notebook, id: "other", title: "Another notebook" };
  const pendingRow = { ...source, pending_import_id: "replacement", page_count: 3 };
  const publishedRow = { ...source, current_import_id: "replacement", page_count: 12 };
  let fieldRows: Awaited<ReturnType<typeof listNotebookSources>> = [pendingRow];
  vi.mocked(listNotebooks).mockResolvedValue([notebook, other]);
  vi.mocked(listNotebookSources).mockImplementation(async (_, id) => id === notebook.id ? fieldRows : [
    { ...sourceB, notebook_id: other.id, page_count: 7 },
  ]);
  await renderLibrary();
  expect(screen.getByText("Replacement pending")).toBeTruthy();
  let finish!: (items: Awaited<ReturnType<typeof listNotebookSources>>) => void;
  vi.mocked(listNotebookSources).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
  expect(finish).toBeTypeOf("function");
  expect(listNotebookSources).toHaveBeenCalledTimes(2);

  chooseNotebook(other.title);
  await showLibrary();
  expect(screen.getByRole("button", { name: sourceB.display_name })).toBeTruthy();
  fieldRows = [publishedRow];
  chooseNotebook(notebook.title);
  await act(async () => {});
  const actions = screen.getByRole("button", { name: `File actions for ${source.display_name}` });
  const row = within(actions.closest("li")!);
  expect(row.getByText("12")).toBeTruthy();
  await act(async () => { finish([pendingRow]); });
  expect(row.getByText("12")).toBeTruthy();
  expect(row.queryByText("Replacement pending")).toBeNull();
  expect(listNotebookSources).toHaveBeenCalledTimes(4);
});

it("does not let a held Library poll overwrite a newer refresh in the same notebook", async () => {
  vi.useFakeTimers();
  const pendingRow = { ...source, pending_import_id: "replacement", page_count: 3 };
  const publishedRow = { ...source, current_import_id: "replacement", page_count: 12 };
  vi.mocked(listNotebookSources).mockResolvedValue([pendingRow, sourceB]);
  vi.mocked(trashSource).mockResolvedValue({ source_id: sourceB.id, purge_deadline_at: notebook.updated_at });
  await renderLibrary();
  const otherActions = screen.getByRole("button", { name: `File actions for ${sourceB.display_name}` });
  fireEvent.click(otherActions);
  await act(async () => {});
  let finish!: (items: Awaited<ReturnType<typeof listNotebookSources>>) => void;
  vi.mocked(listNotebookSources).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(finish).toBeTypeOf("function");

  vi.mocked(listNotebookSources).mockResolvedValue([publishedRow]);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Move source to trash" })); });
  expect(trashSource).toHaveBeenCalledWith(connection, sourceB.id);
  const row = within(screen.getByRole("button", { name: `File actions for ${source.display_name}` }).closest("li")!);
  expect(row.getByText("12")).toBeTruthy();
  await act(async () => { finish([pendingRow, sourceB]); });
  expect(row.getByText("12")).toBeTruthy();
  expect(row.queryByText("Replacement pending")).toBeNull();
  expect(otherActions.isConnected).toBe(false);
});

it("does not let a pre-cancellation import poll restore the replacement or its pending badge", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const pending = { ...failedImport, id: "replacement", filename: "replacement.pdf", state: "pending", is_current: false, is_pending: true };
  const original = { ...failedImport, filename: "original.pdf", state: "ready" };
  vi.mocked(listNotebookSources).mockResolvedValue([{ ...source, pending_import_id: pending.id }]);
  vi.mocked(listPdfImports).mockResolvedValue([pending, original]);
  vi.mocked(cancelPdfProcessing).mockResolvedValue({ job_id: null, status: "cancelled" });
  await renderLibrary();
  await expandFile();
  await screen.findByRole("button", { name: "Cancel processing" });
  let finish!: (items: typeof pending[]) => void;
  vi.mocked(listPdfImports).mockImplementationOnce(() => new Promise(done => { finish = done; }));
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(finish).toBeTypeOf("function");
  vi.mocked(listPdfImports).mockResolvedValue([{ ...pending, state: "failed", is_pending: false, failure_code: "processing_cancelled" }, original]);
  fireEvent.click(screen.getByRole("button", { name: "Cancel processing" }));
  await screen.findByRole("button", { name: "Retry processing" });
  await act(async () => finish([pending, original]));
  expect(screen.queryByRole("button", { name: "Cancel processing" })).toBeNull();
  expect(screen.queryByText("Replacement pending")).toBeNull();
});

it("does not let an older import poll restore a trashed history file", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const pending = { ...failedImport, id: "replacement", state: "pending", is_current: false, is_pending: true };
  const current = { ...failedImport, state: "ready" };
  const earlier = { ...failedImport, id: "earlier", filename: "earlier.pdf", state: "ready", is_current: false };
  vi.mocked(listNotebookSources).mockResolvedValue([source]);
  vi.mocked(listPdfImports).mockResolvedValue([pending, current, earlier]);
  vi.mocked(trashPdfImport).mockResolvedValue({ import_id: earlier.id, source_id: source.id, purge_deadline_at: notebook.updated_at });
  await renderLibrary();
  await expandFile();
  const history = await screen.findByTestId("pdf-import-earlier");
  let finish!: (items: typeof earlier[]) => void;
  vi.mocked(listPdfImports).mockImplementationOnce(() => new Promise(done => { finish = done; }));
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(finish).toBeTypeOf("function");
  vi.mocked(listPdfImports).mockResolvedValue([pending, current, { ...earlier, trashed: true }]);
  fireEvent.click(within(history).getByRole("button", { name: "Remove earlier import" }));
  await within(history).findByText("In trash; retained for 30 days");
  await act(async () => finish([pending, current, earlier]));
  expect(within(history).getByRole("button", { name: "Open" })).toHaveProperty("disabled", true);
  expect(within(history).queryByRole("button", { name: "Remove earlier import" })).toBeNull();
});

it.each([
  { action: "trash", mode: "words" },
  { action: "trash", mode: "meaning" },
  { action: "reopen", mode: "words" },
  { action: "reopen", mode: "meaning" },
] as const)("clears existing $mode search results when the source action is $action", async ({ action, mode }) => {
  vi.mocked(listNotebookSources).mockResolvedValue([source]);
  vi.mocked(getExtraction).mockResolvedValue({ ...partialExtraction,
    review: { state: "confirmed", generation: 1, decided_at: notebook.created_at } });
  vi.mocked(reopenExtractionReview).mockResolvedValue({ state: "pending", generation: 2, decided_at: null });
  vi.mocked(searchNotebook).mockResolvedValue({ notebook_id: notebook.id, mode, revision: "a".repeat(64), ready_sources: 1, results: [searchResult] });
  await renderLibrary();
  const search = within(screen.getByRole("region", { name: "Notebook search" }));
  const files = within(search.getByRole("list", { name: "Notebook PDFs" }));
  const sourceActions = { name: `File actions for ${source.display_name}` };
  await act(async () => { fireEvent.click(files.getByRole("button", sourceActions)); });
  const details = within(search.getByRole("region", sourceActions));
  expect(details.getByRole("button", { name: "Review Again" })).toBeTruthy();
  const input = await searchForRainfall(mode, search);
  const passages = within(document.getElementById("notebook-search-passages")!);
  expect(passages.getByRole("list", { name: "Search results" }).textContent).toContain(searchResult.text);
  const request = vi.mocked(searchNotebook).mock.calls[0];
  expect(request.slice(0, 4)).toEqual([connection, notebook.id, "rainfall", mode]);
  expect(request[4]).toEqual(mode === "words" ? expect.any(AbortSignal) : undefined);
  if (action === "trash") vi.mocked(listNotebookSources).mockResolvedValue([]);
  fireEvent.click(search.getByRole("button", { name: "Browse files" }));
  await act(async () => { fireEvent.click(details.getByRole("button", { name: action === "trash" ? "Move source to trash" : "Review Again" })); });
  if (action === "trash") expect(trashSource).toHaveBeenCalledWith(connection, source.id);
  else expect(reopenExtractionReview).toHaveBeenCalledWith(connection, partialExtraction.extraction_id);
  await act(async () => { fireEvent.click(search.getByRole("button", { name: "Show passages" })); });
  expect(passages.queryByRole("list", { name: "Search results" })).toBeNull();
  expect(input).toHaveProperty("value", "rainfall");
  expect(searchNotebook).toHaveBeenCalledTimes(1);
});

const searchMutations = [
  { control: "Confirm", api: decideExtractionReview, args: [partialExtraction.extraction_id, { decision: "confirmed", generation: 1 }] },
  { control: "Cancel processing", api: cancelPdfProcessing, args: [source.id, "replacement"] },
  { control: "Remove earlier import", api: trashPdfImport, args: [source.id, searchResult.import_id] },
  { control: "Move source to trash", api: trashSource, args: [source.id] },
];
const searchModes = ["words", "meaning"] as const;
const searchRevision = "a".repeat(64);

function holdSearchWrite() {
  let succeed!: () => void;
  let fail!: (error: Error) => void;
  const pending = new Promise<void>((resolve, reject) => {
    succeed = resolve;
    fail = reject;
  });
  return { pending, succeed, fail };
}

async function searchForRainfall(mode: typeof searchModes[number], search: Pick<typeof screen, "getByRole"> = screen) {
  const input = search.getByRole("searchbox");
  const toolbar = within(input.closest("form")!);
  setSearchMode(mode, search);
  await act(async () => {
    fireEvent.change(input, { target: { value: "rainfall" } });
    fireEvent.click(toolbar.getByRole("button", { name: "Search" }));
  });
  return input;
}

it.each(searchModes.flatMap(mode => searchMutations.map(mutation => ({ ...mutation, mode }))))(
  "preserves $mode passages until $control succeeds",
  async ({ mode, control, api, args }) => {
    const current = { ...failedImport, state: "ready" };
    const replacement = { ...failedImport, id: "replacement", state: "pending", is_current: false, is_pending: true };
    const earlier = { ...current, id: "original-import", source_version_id: "old-version", filename: "old.pdf", is_current: false };
    vi.mocked(listNotebookSources).mockResolvedValue([{ ...source, pending_import_id: replacement.id }]);
    vi.mocked(listPdfImports).mockResolvedValue([current, replacement, earlier]);
    vi.mocked(getExtraction).mockResolvedValue(partialExtraction);
    vi.mocked(searchNotebook).mockResolvedValue({
      notebook_id: notebook.id, mode, revision: searchRevision, ready_sources: 1, results: [searchResult],
    });
    let write = holdSearchWrite();
    vi.mocked(decideExtractionReview).mockImplementation(async () => {
      await write.pending;
      return { state: "confirmed", generation: 1, decided_at: notebook.updated_at };
    });
    vi.mocked(cancelPdfProcessing).mockImplementation(async () => {
      await write.pending;
      return { status: "cancelled", job_id: null };
    });
    vi.mocked(trashPdfImport).mockImplementation(async () => {
      await write.pending;
      return { source_id: source.id, import_id: earlier.id, purge_deadline_at: notebook.updated_at };
    });
    vi.mocked(trashSource).mockImplementation(async () => {
      await write.pending;
      return { source_id: source.id, purge_deadline_at: notebook.updated_at };
    });

    await renderLibrary();
    const search = within(screen.getByRole("region", { name: "Notebook search" }));
    const files = within(search.getByRole("list", { name: "Notebook PDFs" }));
    const sourceActions = { name: `File actions for ${source.display_name}` };
    await act(async () => fireEvent.click(files.getByRole("button", sourceActions)));
    const details = within(search.getByRole("region", sourceActions));
    const input = await searchForRainfall(mode, search);
    const passages = within(document.getElementById("notebook-search-passages")!);
    const resultName = { name: "Open old.pdf, page 2" };
    expect(passages.getByRole("button", resultName)).toBeTruthy();
    fireEvent.click(search.getByRole("button", { name: "Browse files" }));
    await act(async () => fireEvent.click(details.getByRole("button", { name: control })));
    expect(api).toHaveBeenNthCalledWith(1, connection, ...args);
    await act(async () => write.fail(new Error("Write rejected")));
    expect(screen.getByRole("alert").textContent).toBe("Write rejected");
    await act(async () => fireEvent.click(search.getByRole("button", { name: "Show passages" })));
    expect(passages.getByRole("status").textContent).not.toMatch(/Search data changed/);
    expect(passages.getByRole("button", resultName)).toBeTruthy();

    write = holdSearchWrite();
    fireEvent.click(search.getByRole("button", { name: "Browse files" }));
    await act(async () => fireEvent.click(details.getByRole("button", { name: control })));
    expect(api).toHaveBeenNthCalledWith(2, connection, ...args);
    await act(async () => fireEvent.click(search.getByRole("button", { name: "Show passages" })));
    const passage = passages.getByRole("button", resultName);
    passage.focus();
    expect(document.activeElement).toBe(passage);

    const refresh = control === "Move source to trash" ? listNotebookSources : listPdfImports;
    if (control !== "Confirm") vi.mocked(refresh).mockRejectedValueOnce(new Error("Refresh rejected"));
    await act(async () => write.succeed());
    if (control !== "Confirm") expect(screen.getByRole("alert").textContent).toBe("Refresh rejected");
    else expect(screen.queryByRole("alert")).toBeNull();
    expect(passages.getByRole("status").textContent).toMatch(/Search data changed/);
    expect(passages.queryByRole("button", resultName)).toBeNull();
    expect(input).toHaveProperty("value", "rainfall");
    expect(input.closest(".notebook-search")?.getAttribute("data-mode")).toBe(mode);
    expect(document.activeElement).toBe(input);
    expect(searchNotebook).toHaveBeenCalledTimes(1);
  },
);

it.each(["failed", "successful"])("keeps notebook searches separate during a %s trash write", async (outcome) => {
  const other = { ...notebook, id: "other-notebook", title: "Other notebook" };
  const otherResult = { ...searchResult, filename: "other.pdf" };
  vi.mocked(listNotebooks).mockResolvedValue([notebook, other]);
  vi.mocked(listNotebookSources).mockImplementation(async (_, id) => id === notebook.id ? [source] : []);
  vi.mocked(searchNotebook).mockImplementation(async (_, id, _query, mode) => ({
    notebook_id: id, mode, revision: searchRevision, ready_sources: 1,
    results: [id === notebook.id ? searchResult : otherResult],
  }));
  const write = holdSearchWrite();
  vi.mocked(trashSource).mockImplementation(async () => {
    await write.pending;
    return { source_id: source.id, purge_deadline_at: notebook.updated_at };
  });

  await renderLibrary();
  await expandFile();
  await searchForRainfall("words");
  expect(screen.getByRole("button", { name: "Open old.pdf, page 2" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Browse files" }));
  fireEvent.click(screen.getByRole("button", { name: "Move source to trash" }));
  expect(trashSource).toHaveBeenCalledWith(connection, source.id);

  chooseNotebook(other.title);
  await showLibrary();
  await screen.findByRole("heading", { name: "Add your first PDF" });
  await searchForRainfall("meaning");
  const otherPassage = screen.getByRole("button", { name: "Open other.pdf, page 2" });
  otherPassage.focus();
  await act(async () => {
    if (outcome === "failed") write.fail(new Error("Trash rejected"));
    else write.succeed();
  });
  expect(document.activeElement).toBe(otherPassage);
  expect(screen.getByRole("button", { name: "Open other.pdf, page 2" })).toBe(otherPassage);
  expect(screen.queryByRole("alert")).toBeNull();

  chooseNotebook(notebook.title);
  const showPassages = await screen.findByRole("button", { name: "Show passages" });
  await act(async () => fireEvent.click(showPassages));
  expect(screen.queryByRole("button", { name: "Open other.pdf, page 2" })).toBeNull();
  const originalPassage = screen.queryByRole("button", { name: "Open old.pdf, page 2" });
  if (outcome === "failed") expect(originalPassage).toBeTruthy();
  else expect(originalPassage).toBeNull();
  expect(screen.getByRole("searchbox")).toHaveProperty("value", "rainfall");
  expect(searchNotebook).toHaveBeenCalledTimes(2);
});

it("does not restore a changed search revision after a failed trash write", async () => {
  vi.mocked(listNotebookSources).mockResolvedValue([source]);
  vi.mocked(searchNotebook).mockResolvedValue({
    notebook_id: notebook.id, mode: "words", revision: searchRevision, ready_sources: 1, results: [searchResult],
  });
  const write = holdSearchWrite();
  vi.mocked(trashSource).mockImplementation(async () => {
    await write.pending;
    return { source_id: source.id, purge_deadline_at: notebook.updated_at };
  });
  await renderLibrary();
  await expandFile();
  const input = await searchForRainfall("words");
  const resultName = { name: "Open old.pdf, page 2" };
  expect(screen.getByRole("button", resultName)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Browse files" }));
  fireEvent.click(screen.getByRole("button", { name: "Move source to trash" }));
  expect(trashSource).toHaveBeenCalledWith(connection, source.id);
  vi.mocked(getNotebookSearchState).mockClear();
  vi.mocked(getNotebookSearchState).mockResolvedValue({ notebook_id: notebook.id, revision: "b".repeat(64) });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Show passages" })));
  expect(getNotebookSearchState).toHaveBeenCalledWith(connection, notebook.id, expect.any(AbortSignal));
  expect(screen.getByText(/Search data changed/)).toBeTruthy();
  expect(screen.queryByRole("button", resultName)).toBeNull();

  await act(async () => write.fail(new Error("Trash rejected")));
  expect(screen.getByRole("alert").textContent).toBe("Trash rejected");
  expect(screen.getByText(/Search data changed/)).toBeTruthy();
  expect(screen.queryByRole("button", resultName)).toBeNull();
  expect(input).toHaveProperty("value", "rainfall");
});

it("opens only the clicked page's saved passages in ordinal order, using the exact saved import", async () => {
  vi.mocked(listNotebookSources).mockResolvedValue([source]);
  vi.mocked(listPdfImports).mockResolvedValue([{ ...failedImport, id: "original-import", filename: "old.pdf", source_version_id: "old-version", state: "ready", is_current: false }]);
  const first = searchResult.citations[0];
  const laterPassage = { ...searchPassage, reference: { ...searchPassage.reference, passage_id: "later-passage" } };
  const otherPage = { ...searchPassage, page_number: 3, reference: { ...searchPassage.reference, passage_id: "other-page" } };
  const result = { ...searchResult, citations: [
    { ...first, ordinal: 1, passage_id: "later-passage", saved_passage: laterPassage },
    first,
    { ...first, ordinal: 2, passage_id: "other-page", page_number: 3, saved_passage: otherPage },
  ] };
  vi.mocked(searchNotebook).mockResolvedValue({ notebook_id: notebook.id, mode: "meaning", revision: "a".repeat(64), ready_sources: 1, results: [result] });
  await renderLibrary();
  await expandFile();

  const input = await screen.findByRole("searchbox", { name: "Find passages in PDFs" });
  await waitFor(() => expect(listPdfImports).toHaveBeenCalledWith(connection, source.id));
  fireEvent.change(input, { target: { value: "rainfall" } });
  fireEvent.submit(input.closest("form")!);
  fireEvent.click(await screen.findByRole("button", { name: "Open old.pdf, page 2" }));
  expect((await screen.findByRole("dialog")).textContent).toBe("original-import page 2");
  const opened = vi.mocked(PdfViewer).mock.lastCall![0];
  expect(opened).toMatchObject({ sourceId: source.id, importId: "original-import", initialPage: 2,
    pageTarget: { page: 2, passages: [searchPassage, laterPassage] } });
  act(() => opened.onClose());
  fireEvent.click(screen.getByRole("button", { name: "Open old.pdf, page 3" }));
  await screen.findByRole("dialog");
  expect(vi.mocked(PdfViewer).mock.lastCall![0].pageTarget).toEqual({ page: 3, passages: [otherPage] });
});

it("reports an unavailable search passage when its saved import identity disagrees", async () => {
  vi.mocked(listNotebookSources).mockResolvedValue([source]);
  vi.mocked(listPdfImports).mockResolvedValue([{ ...failedImport, id: "original-import", source_version_id: "old-version", state: "ready" }]);
  const wrongImport = { ...searchPassage, import_id: "replacement-import" };
  const result = { ...searchResult, citations: [{ ...searchResult.citations[0], saved_passage: wrongImport }] };
  vi.mocked(searchNotebook).mockResolvedValue({ notebook_id: notebook.id, mode: "meaning", revision: "a".repeat(64), ready_sources: 1, results: [result] });
  await renderLibrary();
  await expandFile();
  await searchForRainfall("meaning");
  fireEvent.click(await screen.findByRole("button", { name: "Open old.pdf, page 2" }));
  expect(await screen.findByText("This saved PDF passage is unavailable. Search again.")).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("does not let an older PDF lookup replace a later result opening", async () => {
  vi.mocked(listNotebookSources).mockResolvedValue([source, sourceB]);
  const secondPassage = { ...searchPassage, import_id: "second-import", filename: "second.pdf",
    reference: { ...searchPassage.reference, source_id: sourceB.id } };
  const second = { ...searchResult, source_id: sourceB.id, chunk_id: "second", import_id: secondPassage.import_id, filename: secondPassage.filename,
    citations: [{ ...searchResult.citations[0], saved_passage: secondPassage }] };
  vi.mocked(searchNotebook).mockResolvedValue({ notebook_id: notebook.id, mode: "meaning", revision: "a".repeat(64), ready_sources: 2, results: [searchResult, second] });
  await renderLibrary();
  await expandFile();

  const input = await screen.findByRole("searchbox", { name: "Find passages in PDFs" });
  await waitFor(() => expect(listPdfImports).toHaveBeenCalledWith(connection, source.id));
  fireEvent.change(input, { target: { value: "rainfall" } });
  fireEvent.submit(input.closest("form")!);
  const firstButton = await screen.findByRole("button", { name: "Open old.pdf, page 2" });
  let finish!: (value: Awaited<ReturnType<typeof listPdfImports>>) => void;
  vi.mocked(listPdfImports).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
    .mockResolvedValueOnce([{ ...failedImport, id: secondPassage.import_id, filename: secondPassage.filename,
      source_id: sourceB.id, source_version_id: "old-version", state: "ready" }]);
  fireEvent.click(firstButton);
  fireEvent.click(screen.getByRole("button", { name: "Open second.pdf, page 2" }));
  expect((await screen.findByRole("dialog")).textContent).toBe("second-import page 2");
  await act(async () => finish([{ ...failedImport, id: "original-import", source_version_id: "old-version", state: "ready" }]));
  expect(screen.getByRole("dialog").textContent).toBe("second-import page 2");
});

it("does not stack slow extraction polls or refetch for unchanged import lists", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const pending: Array<(report: ExtractionReport) => void> = [];
  try {
    vi.mocked(listNotebookSources).mockResolvedValue([source]);
    vi.mocked(listPdfImports).mockResolvedValue([{ ...failedImport, state: "pending" }]);
    vi.mocked(getExtraction).mockResolvedValue(emptyExtraction);
    await renderLibrary();
    await expandFile();
    await screen.findByRole("button", { name: "Cancel processing" });
    await waitFor(() => expect(getExtraction).toHaveBeenCalledWith(connection, source.id));
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByRole("region", { name: "Text extraction" })).toBeNull();
    const before = vi.mocked(getExtraction).mock.calls.length;
    vi.mocked(getExtraction).mockImplementation(() => new Promise((resolve) => { pending.push(resolve); }));
    await act(async () => { await vi.advanceTimersByTimeAsync(6500); });
    expect(vi.mocked(getExtraction).mock.calls.length - before).toBe(1);
    expect(pending).toHaveLength(1);
    await act(async () => { pending[0](partialExtraction); await Promise.resolve(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2200); });
    expect(pending).toHaveLength(2);
    expect(screen.getByText("Outcome: partial")).toBeTruthy();
  } finally {
    await act(async () => { for (const resolve of pending) resolve(partialExtraction); });
    vi.useRealTimers();
  }
});

it("refreshes the report after a replacement keeps the same source selected", async () => {
  vi.mocked(listNotebookSources).mockResolvedValue([source]);
  vi.mocked(listPdfAcquisitions).mockResolvedValue([savedAttempt]);
  vi.mocked(getExtraction)
    .mockResolvedValueOnce(emptyExtraction)
    .mockResolvedValue(partialExtraction);
  await renderLibrary();
  await expandFile();
  await openNotifications();
  const retry = await screen.findByRole("button", { name: "Retry from saved PDF" });
  await waitFor(() => expect(getExtraction).toHaveBeenCalled());
  const before = vi.mocked(getExtraction).mock.calls.length;
  vi.mocked(retryPdfAcquisition).mockResolvedValue({
    ...savedAttempt, state: "completed", requires_upload: false, can_retry: false, can_cancel: false,
  });
  vi.mocked(listPdfAcquisitions).mockResolvedValue([]);
  fireEvent.click(retry);
  await waitFor(() => expect(getExtraction).toHaveBeenCalledTimes(before + 1));
  expect(getExtraction).toHaveBeenLastCalledWith(connection, source.id);
  expect(await screen.findByRole("region", { name: "Text extraction" })).toBeTruthy();
});

it("ignores a report that arrives after switching sources", async () => {
  vi.mocked(listNotebookSources).mockResolvedValue([source, sourceB]);
  let resolveFirst!: (report: ExtractionReport) => void;
  vi.mocked(getExtraction).mockImplementation((_connection, sourceId) =>
    sourceId === source.id
      ? new Promise((resolve) => {
          resolveFirst = resolve;
        })
      : Promise.resolve({
          ...partialExtraction,
          source_id: sourceB.id,
          extraction_id: "extraction-b",
          outcome: "complete",
          review: null,
          pages: [],
        }),
  );
  await renderLibrary();
  await expandFile();
  await waitFor(() => expect(getExtraction).toHaveBeenCalledWith(connection, source.id));
  fireEvent.click(screen.getByRole("button", { name: "File actions for Second source" }));
  expect(await screen.findByText("Outcome: complete")).toBeTruthy();
  resolveFirst({ ...partialExtraction, source_id: source.id, extraction_id: "extraction-a" });
  await waitFor(() => expect(screen.queryByText("Outcome: partial")).toBeNull());
  expect(screen.getByText("Outcome: complete")).toBeTruthy();
});

it("ignores a file list that arrives after switching sources", async () => {
  vi.mocked(listNotebookSources).mockResolvedValue([source, sourceB]);
  let resolveStale!: (items: typeof failedImport[]) => void;
  vi.mocked(listPdfImports)
    .mockResolvedValueOnce([failedImport])
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStale = resolve;
        }),
    )
    .mockResolvedValue([{ ...failedImport, id: "import-2", source_id: sourceB.id, filename: "b.pdf" }]);
  await renderLibrary();
  await expandFile();
  fireEvent.click(await screen.findByRole("button", { name: "Retry processing" }));
  await waitFor(() => expect(retryPdfProcessing).toHaveBeenCalled());
  const row = screen.getByRole("button", { name: "File actions for Second source" });
  fireEvent.click(row);
  expect(row.getAttribute("aria-expanded")).toBe("true");
  expect(await within(row.closest("li")!).findByText(/b\.pdf/)).toBeTruthy();
  resolveStale([{ ...failedImport, filename: "a.pdf" }]);
  await act(async () => {
    await Promise.resolve();
  });
  expect(screen.queryByText(/a\.pdf/)).toBeNull();
  expect(screen.getByText(/b\.pdf/)).toBeTruthy();
});

it("drops polling responses that outlive their effect across a source round-trip", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    vi.mocked(listNotebookSources).mockResolvedValue([source, sourceB]);
    let resolveStaleImports!: (items: typeof failedImport[]) => void;
    let resolveStaleReport!: (report: ExtractionReport) => void;
    const staleImport = { ...failedImport, id: "stale-import", filename: "stale.pdf", state: "pending" };
    const freshImport = { ...failedImport, id: "fresh-import", filename: "a.pdf", state: "pending" };
    let importsCalls = 0;
    vi.mocked(listPdfImports).mockImplementation(() => {
      importsCalls += 1;
      if (importsCalls === 1) return Promise.resolve([staleImport]);
      if (importsCalls === 2)
        return new Promise((resolve) => {
          resolveStaleImports = resolve;
        });
      if (importsCalls === 3)
        return Promise.resolve([{ ...freshImport, id: "import-b", source_id: sourceB.id, filename: "b.pdf" }]);
      return Promise.resolve([freshImport]);
    });
    let reportCalls = 0;
    vi.mocked(getExtraction).mockImplementation((_connection, sourceId) => {
      reportCalls += 1;
      if (reportCalls === 1) return Promise.resolve(emptyExtraction);
      if (reportCalls === 2)
        return new Promise((resolve) => {
          resolveStaleReport = resolve;
        });
      if (sourceId === sourceB.id) return Promise.resolve({ ...emptyExtraction, source_id: sourceB.id });
      return Promise.resolve(partialExtraction);
    });

    await renderLibrary();
    await expandFile();
    await screen.findByText(/stale\.pdf/);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });

    fireEvent.click(screen.getByRole("button", { name: "File actions for Second source" }));
    await screen.findByText(/b\.pdf/);
    fireEvent.click(screen.getByRole("button", { name: "File actions for Field report" }));
    await screen.findByText(/a\.pdf/);
    expect(await screen.findByText("Outcome: partial")).toBeTruthy();

    resolveStaleImports([{ ...staleImport, filename: "stale.pdf" }]);
    resolveStaleReport({
      ...partialExtraction,
      extraction_id: "stale-report",
      outcome: "complete",
      review: null,
      pages: [],
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText(/a\.pdf/)).toBeTruthy();
    expect(screen.queryByText(/stale\.pdf/)).toBeNull();
    expect(screen.getByText("Outcome: partial")).toBeTruthy();
    expect(screen.queryByText("Outcome: complete")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
