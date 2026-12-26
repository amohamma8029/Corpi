import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  CoreApiError, getNotebookSearchState, searchNotebook, type CoreConnection, type NotebookSearchResponse, type NotebookSearchResult,
} from "../api/client";
import { NotebookSearch, type NotebookSearchSession } from "./NotebookSearch";

vi.mock("../api/client", async (loadActual) => ({
  ...await loadActual<typeof import("../api/client")>(),
  searchNotebook: vi.fn(), getNotebookSearchState: vi.fn(),
}));
let connection: CoreConnection;
const result: NotebookSearchResult = {
  source_id: "source", source_version_id: "saved-version", index_version_id: "index",
  chunk_id: "chunk", manifest_id: "model", source_name: "Arabic rain study",
  text: "ﻣﻄـﺮ المطر", score: 0.2, import_id: "original-import", filename: "original.pdf",
  profile_id: "minilm-en", pdf_role: "previous",
  citations: [{ passage_id: "passage", ordinal: 0, start_offset: 1, end_offset: 10, page_number: 2 }],
};
const response: NotebookSearchResponse = { notebook_id: "one", mode: "meaning", revision: "a".repeat(64), ready_sources: 3, results: [result] };

beforeEach(() => {
  connection = { base_url: "http://127.0.0.1:1234", token: "test-only" };
  vi.resetAllMocks();
  vi.mocked(searchNotebook).mockResolvedValue(response);
  vi.mocked(getNotebookSearchState).mockResolvedValue({ notebook_id: "one", revision: response.revision });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

function submit(query = "rainfall") {
  fireEvent.change(screen.getByRole("searchbox", { name: "Find passages in PDFs" }), { target: { value: query } });
  fireEvent.submit(screen.getByRole("button", { name: "Search" }).closest("form")!);
}

function selectMode(mode: "words" | "meaning") {
  fireEvent.click(screen.getByRole("button", { name: "Search options" }));
  fireEvent.click(screen.getByRole("radio", { name: mode === "words" ? "Words" : "Meaning" }));
  fireEvent.click(screen.getByRole("button", { name: "Close search options" }));
}

it("searches on submit, preserves canonical RTL text and opens the mapped saved page", async () => {
  const open = vi.fn();
  render(<NotebookSearch connection={connection} notebookId="one" onOpen={open} />);
  const field = screen.getByRole("searchbox", { name: "Find passages in PDFs" });
  expect(field.getAttribute("autocomplete")).toBe("off");
  fireEvent.change(field, { target: { value: "rainfall" } });
  expect(searchNotebook).not.toHaveBeenCalled();
  submit();
  const button = await screen.findByRole("button", { name: "Open original.pdf, page 2" });
  expect(button.textContent).toBe("p.2original.pdf");
  expect(button.hasAttribute("data-cited")).toBe(false);
  expect(screen.getByText(result.text).getAttribute("dir")).toBe("auto");
  expect(screen.getByText(/Previous saved version/)).toBeTruthy();
  expect(screen.getByText(/Search model: MiniLM-L6-v2/)).toBeTruthy();
  expect(screen.getByText("Arabic rain study").parentElement?.textContent).toBe("Notebook source: Arabic rain study");
  fireEvent.click(button);
  expect(open).toHaveBeenCalledWith(result, 2, button);
  expect(searchNotebook).toHaveBeenCalledWith(connection, "one", "rainfall", "meaning");
});

it("automatically searches the settled query and only marks visible Words matches", async () => {
  vi.useFakeTimers();
  vi.mocked(searchNotebook).mockResolvedValue({ ...response, mode: "words" });
  render(<NotebookSearch connection={connection} notebookId="one" onOpen={() => {}} />);
  selectMode("words");
  const field = screen.getByRole("searchbox");
  fireEvent.change(field, { target: { value: "مط" } });
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  fireEvent.change(field, { target: { value: "المطر words" } });
  await act(async () => { await vi.advanceTimersByTimeAsync(349); });
  expect(searchNotebook).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(searchNotebook).toHaveBeenCalledExactlyOnceWith(connection, "one", "المطر words", "words", expect.any(AbortSignal));
  expect(screen.getByText("المطر").tagName).toBe("MARK");
  expect(screen.getByText("المطر").parentElement?.textContent).toBe(result.text);
});

it("lets users browse the same mounted files and rechecks before returning to passages", async () => {
  const session: NotebookSearchSession = { query: "", mode: "meaning", result: null, searched: false, scrollTop: 0 };
  const view = render(<NotebookSearch connection={connection} notebookId="one" session={session} onOpen={() => {}}
    tools={<button>Add PDF</button>} settings={<button>Download model</button>}>
    <input aria-label="File detail" defaultValue="initial" />
  </NotebookSearch>);
  const file = screen.getByRole("textbox", { name: "File detail" });
  fireEvent.change(file, { target: { value: "preserve me" } });
  expect(screen.getByRole("button", { name: "Add PDF" })).toBeTruthy();
  const options = screen.getByRole("button", { name: "Search options" });
  fireEvent.click(options);
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Search options" }));
  expect(screen.getByText(/Words matches any of the words you enter/)).toBeTruthy();
  const setup = screen.getByRole("button", { name: "Download model" });
  setup.focus();
  fireEvent.keyDown(setup, { key: "Escape" });
  expect(document.activeElement).toBe(options);
  expect(screen.queryByRole("button", { name: "Download model" })).toBeNull();
  expect(options.getAttribute("aria-expanded")).toBe("false");

  submit();
  await screen.findByRole("button", { name: "Open original.pdf, page 2" });
  expect(screen.queryByRole("textbox", { name: "File detail" })).toBeNull();
  const scroller = view.container.querySelector<HTMLElement>(".notebook-search__scroller")!;
  scroller.scrollTop = 67;

  fireEvent.click(screen.getByRole("button", { name: "Browse files" }));
  expect(screen.getByRole("textbox", { name: "File detail" })).toBe(file);
  expect(file).toHaveProperty("value", "preserve me");
  expect(screen.queryByRole("button", { name: "Open original.pdf, page 2" })).toBeNull();
  expect(screen.getByRole("searchbox")).toHaveProperty("value", "rainfall");
  let check!: (revision: string) => void;
  const holdRevision = () => {
    vi.mocked(getNotebookSearchState).mockImplementationOnce(() => new Promise((resolve) => {
      check = (revision) => resolve({ notebook_id: "one", revision });
    }));
  };
  holdRevision();
  fireEvent.click(screen.getByRole("button", { name: "Show passages" }));
  expect(screen.queryByRole("button", { name: "Open original.pdf, page 2" })).toBeNull();
  await act(async () => check(response.revision));
  expect(screen.getByRole("button", { name: "Open original.pdf, page 2" })).toBeTruthy();
  expect(scroller.scrollTop).toBe(67);

  fireEvent.click(screen.getByRole("button", { name: "Browse files" }));
  holdRevision();
  fireEvent.click(screen.getByRole("button", { name: "Show passages" }));
  await act(async () => check("b".repeat(64)));
  expect(screen.queryByRole("button", { name: "Open original.pdf, page 2" })).toBeNull();
  expect(screen.getByText(/Search data changed/)).toBeTruthy();
  expect(searchNotebook).toHaveBeenCalledTimes(1);
});

it("uses explicit Words mode and distinguishes no ready sources from no matches", async () => {
  vi.mocked(searchNotebook).mockResolvedValueOnce({ ...response, mode: "words", ready_sources: 0, results: [] });
  render(<NotebookSearch connection={connection} notebookId="one" onOpen={() => {}} />);
  selectMode("words");
  submit();
  expect(await screen.findByText(/No sources are ready yet/)).toBeTruthy();
  vi.mocked(searchNotebook).mockResolvedValueOnce({ ...response, mode: "words", results: [] });
  submit();
  expect(await screen.findByText(/No matches/)).toBeTruthy();
  expect(searchNotebook).toHaveBeenLastCalledWith(connection, "one", "rainfall", "words", expect.any(AbortSignal));
});

it("offers one PDF button per cited page without dropping the original citation mappings", async () => {
  const mapped = { ...result, citations: [result.citations[0],
    { ...result.citations[0], passage_id: "same-page", ordinal: 1 },
    { ...result.citations[0], passage_id: "next-page", ordinal: 2, page_number: 3 },
  ] };
  vi.mocked(searchNotebook).mockResolvedValue({ ...response, results: [mapped] });
  const open = vi.fn();
  render(<NotebookSearch connection={connection} notebookId="one" onOpen={open} />);
  submit();
  expect(await screen.findAllByRole("button", { name: "Open original.pdf, page 2" })).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Open original.pdf, page 3" }));
  expect(open).toHaveBeenCalledWith(mapped, 3, screen.getByRole("button", { name: "Open original.pdf, page 3" }));
  expect(mapped.citations).toHaveLength(3);
});

it.each(["meaning", "words"] as const)("ignores a late %s response across a notebook round trip", async mode => {
  let finish!: (value: NotebookSearchResponse) => void;
  vi.mocked(searchNotebook).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const view = render(<NotebookSearch connection={connection} notebookId="one" onOpen={() => {}} />);
  if (mode === "words") selectMode("words");
  submit();
  await waitFor(() => expect(searchNotebook).toHaveBeenCalledTimes(1));
  const signal = vi.mocked(searchNotebook).mock.calls[0][4];
  view.rerender(<NotebookSearch connection={connection} notebookId="two" onOpen={() => {}} />);
  view.rerender(<NotebookSearch connection={connection} notebookId="one" onOpen={() => {}} />);
  if (mode === "words") expect(signal?.aborted).toBe(true);
  await act(async () => finish({ ...response, mode }));
  expect(getNotebookSearchState).not.toHaveBeenCalled();
  expect(screen.queryByText(result.text)).toBeNull();
  expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("");
});

it("cancels the previous query and waits for composition before automatically searching again", async () => {
  vi.useFakeTimers();
  let finish!: (value: NotebookSearchResponse) => void;
  vi.mocked(searchNotebook).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  render(<NotebookSearch connection={connection} notebookId="one" onOpen={() => {}} />);
  submit();
  const field = screen.getByRole("searchbox");
  fireEvent.compositionStart(field);
  fireEvent.change(field, { target: { value: "مط" } });
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(searchNotebook).toHaveBeenCalledTimes(1);

  fireEvent.change(field, { target: { value: "المطر" } });
  fireEvent.compositionEnd(field);
  await act(async () => { await vi.advanceTimersByTimeAsync(350); });
  expect(searchNotebook).toHaveBeenCalledTimes(1);
  await act(async () => finish({ ...response, results: [{ ...result, filename: "older.pdf" }] }));
  expect(searchNotebook).toHaveBeenLastCalledWith(connection, "one", "المطر", "meaning");
  expect(searchNotebook).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("button", { name: "Open original.pdf, page 2" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Open older.pdf, page 2" })).toBeNull();
});

const searchBusy = new CoreApiError("/notebooks/one/search", 503, {
  detail: { code: "search_busy", message: "Another meaning search is running. Please retry shortly." },
});

it.each(["one", "two"])("finishes only the latest Meaning search in notebook %s after a 245-second hold", async (notebookId) => {
  vi.useFakeTimers();
  const original = { ...response, results: [{ ...result, filename: "superseded.pdf" }] };
  const latest = { ...response, notebook_id: notebookId, results: [{ ...result, filename: "latest.pdf" }] };
  let completeOriginal: (() => void) | undefined;
  let busyRejections = 0;
  vi.mocked(searchNotebook).mockImplementation(async (_, id, query) => {
    if (query === "earlier query") {
      // Several model loads and encodes can take longer than a single timeout.
      return new Promise(resolve => {
        completeOriginal = () => {
          completeOriginal = undefined;
          resolve(original);
        };
      });
    }
    if (completeOriginal) {
      ++busyRejections;
      throw searchBusy;
    }
    expect(id).toBe(notebookId);
    return latest;
  });
  vi.mocked(getNotebookSearchState).mockImplementation(async (_, id) => ({ notebook_id: id, revision: response.revision }));

  const onOpen = vi.fn();
  const view = render(<NotebookSearch key="one" connection={connection} notebookId="one" onOpen={onOpen} />);
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "earlier query" } });
  await act(async () => { await vi.advanceTimersByTimeAsync(350); });
  expect(completeOriginal).toBeTypeOf("function");
  view.rerender(<NotebookSearch key={notebookId} connection={connection} notebookId={notebookId} onOpen={onOpen} />);
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "intermediate query" } });
  await act(async () => { await vi.advanceTimersByTimeAsync(350); });
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "latest query" } });
  await act(async () => { await vi.advanceTimersByTimeAsync(244650); });

  await act(async () => completeOriginal!());
  expect(screen.queryByRole("button", { name: "Open latest.pdf, page 2" })).not.toBeNull();
  expect(screen.queryByRole("button", { name: "Open superseded.pdf, page 2" })).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(busyRejections).toBe(0);
  expect(vi.mocked(searchNotebook).mock.calls.map(([, id, query]) => [id, query])).toEqual([
    ["one", "earlier query"], [notebookId, "latest query"],
  ]);
  expect(getNotebookSearchState).toHaveBeenCalledExactlyOnceWith(connection, notebookId, expect.any(AbortSignal));
});

it("submits Words immediately and discards queued Meaning while the old request runs", async () => {
  vi.useFakeTimers();
  let finish!: (value: NotebookSearchResponse) => void;
  vi.mocked(searchNotebook)
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockImplementation(async (_connection, _id, _query, mode) => {
      if (mode === "meaning") throw searchBusy;
      return { ...response, mode: "words" };
    });
  render(<NotebookSearch connection={connection} notebookId="one" onOpen={() => {}} />);
  submit("earlier Meaning");
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "queued Meaning" } });
  await act(async () => { await vi.advanceTimersByTimeAsync(350); });
  selectMode("words");
  await act(async () => submit("Words now"));
  expect(screen.queryByRole("button", { name: "Open original.pdf, page 2" })).not.toBeNull();

  await act(async () => {
    finish({ ...response, results: [{ ...result, filename: "superseded.pdf" }] });
    await vi.advanceTimersByTimeAsync(10000);
  });
  expect(vi.mocked(searchNotebook).mock.calls.map(([, , query, mode]) => [query, mode])).toEqual([
    ["earlier Meaning", "meaning"], ["Words now", "words"],
  ]);
  expect(screen.queryByRole("button", { name: "Open superseded.pdf, page 2" })).toBeNull();
  expect(screen.getByRole("button", { name: "Open original.pdf, page 2" })).toBeTruthy();
});

it("recovers from a transient busy response when there is no local Meaning request to wait for", async () => {
  vi.useFakeTimers();
  vi.mocked(searchNotebook).mockRejectedValueOnce(searchBusy);
  render(<NotebookSearch connection={connection} notebookId="one" onOpen={() => {}} />);
  submit();
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(screen.getByRole("button", { name: "Open original.pdf, page 2" })).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(searchNotebook).toHaveBeenCalledTimes(2);
});

it("cancels a busy Meaning retry when the user switches to Words", async () => {
  vi.useFakeTimers();
  vi.mocked(searchNotebook).mockRejectedValueOnce(searchBusy).mockResolvedValue({ ...response, mode: "words" });
  render(<NotebookSearch connection={connection} notebookId="one" onOpen={() => {}} />);
  submit();
  await act(async () => {});
  selectMode("words");
  await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
  expect(vi.mocked(searchNotebook).mock.calls.map(call => call[3])).toEqual(["meaning", "words"]);
  expect(screen.getByRole("button", { name: "Open original.pdf, page 2" })).toBeTruthy();
});

it("shows a persistent busy error after a bounded number of Meaning retries", async () => {
  vi.useFakeTimers();
  vi.mocked(searchNotebook).mockRejectedValue(searchBusy);
  render(<NotebookSearch connection={connection} notebookId="one" onOpen={() => {}} />);
  submit();
  await act(async () => { await vi.advanceTimersByTimeAsync(180000); });
  expect(vi.mocked(searchNotebook).mock.calls.length).toBeGreaterThan(1);
  expect(vi.mocked(searchNotebook).mock.calls.length).toBeLessThan(100);
  expect(screen.getByRole("alert").textContent).toBe(searchBusy.message);
  const requests = vi.mocked(searchNotebook).mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
  expect(searchNotebook).toHaveBeenCalledTimes(requests);
});

it.each([
  { mode: "meaning", cause: new CoreApiError("/search", 503, { detail: { code: "worker_unavailable", message: searchBusy.message } }) },
  { mode: "words", cause: searchBusy },
] as const)("does not retry a $mode request on $cause.code", async ({ mode, cause }) => {
  vi.useFakeTimers();
  vi.mocked(searchNotebook).mockRejectedValue(cause);
  render(<NotebookSearch connection={connection} notebookId="one" onOpen={() => {}} />);
  if (mode === "words") selectMode(mode);
  submit();
  await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
  expect(screen.getByRole("alert").textContent).toBe(cause.message);
  expect(searchNotebook).toHaveBeenCalledTimes(1);
});

it("shows a local worker error and permits another explicit search", async () => {
  vi.mocked(searchNotebook).mockRejectedValueOnce(new Error("The local search worker could not finish."));
  render(<NotebookSearch connection={connection} notebookId="one" onOpen={() => {}} />);
  submit();
  expect((await screen.findByRole("alert")).textContent).toContain("could not finish");
  submit();
  expect(await screen.findByText(result.text)).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("clears displayed results and returns focus after a local review/trash mutation without losing the query", async () => {
  const view = render(<NotebookSearch connection={connection} notebookId="one" invalidationKey={0} onOpen={() => {}} />);
  submit();
  (await screen.findByRole("button", { name: "Open original.pdf, page 2" })).focus();
  view.rerender(<NotebookSearch connection={connection} notebookId="one" invalidationKey={1} onOpen={() => {}} />);
  expect(screen.queryByText(result.text)).toBeNull();
  expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("rainfall");
  expect(screen.getByText(/Search data changed/)).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByRole("searchbox"));
  expect(searchNotebook).toHaveBeenCalledTimes(1);
});

it("ignores an in-flight Meaning result after a local mutation", async () => {
  let finish!: (value: NotebookSearchResponse) => void;
  vi.mocked(searchNotebook).mockImplementationOnce(() => new Promise(done => { finish = done; }));
  const view = render(<NotebookSearch connection={connection} notebookId="one" invalidationKey={0} onOpen={() => {}} />);
  submit();
  await waitFor(() => expect(searchNotebook).toHaveBeenCalledTimes(1));
  view.rerender(<NotebookSearch connection={connection} notebookId="one" invalidationKey={1} onOpen={() => {}} />);
  await act(async () => finish(response));
  expect(getNotebookSearchState).not.toHaveBeenCalled();
  expect(screen.queryByText(result.text)).toBeNull();
});

it.each(["words", "meaning"] as const)("clears %s results after backend-only expiry without repeating inference", async mode => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.mocked(searchNotebook).mockResolvedValue({ ...response, mode });
  const view = render(<NotebookSearch connection={connection} notebookId="one" onOpen={() => {}} />);
  selectMode(mode);
  submit();
  await screen.findByText(result.text);
  vi.mocked(getNotebookSearchState).mockResolvedValue({ notebook_id: "one", revision: "b".repeat(64) });
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  expect(screen.queryByText(result.text)).toBeNull();
  expect(searchNotebook).toHaveBeenCalledTimes(1);
  view.unmount();
});

it("does not publish a response whose snapshot changed before display", async () => {
  vi.mocked(getNotebookSearchState).mockResolvedValue({ notebook_id: "one", revision: "b".repeat(64) });
  render(<NotebookSearch connection={connection} notebookId="one" onOpen={() => {}} />);
  submit();
  await waitFor(() => expect(searchNotebook).toHaveBeenCalledTimes(1));
  await act(async () => {});
  expect(screen.queryByText(result.text)).toBeNull();
  expect(screen.getByText(/Search data changed/)).toBeTruthy();
});

it("keeps valid results when the lightweight state is unchanged", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  render(<NotebookSearch connection={connection} notebookId="one" onOpen={() => {}} />);
  submit();
  await screen.findByText(result.text);
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(screen.getByText(result.text)).toBeTruthy();
  expect(searchNotebook).toHaveBeenCalledTimes(1);
});

it.each(["words", "meaning"] as const)("rechecks %s results before restoring Library passages", async (mode) => {
  const session: NotebookSearchSession = { query: "", mode, result: null, searched: false, scrollTop: 0 };
  vi.mocked(searchNotebook).mockResolvedValue({ ...response, mode });
  const renderSearch = (active: boolean) => <NotebookSearch connection={connection} notebookId="one"
    active={active} session={session} onOpen={() => {}} />;
  const view = render(renderSearch(true));
  submit();
  expect(await screen.findByText(result.text)).toBeTruthy();
  const resultsView = view.container.querySelector<HTMLElement>(".notebook-search__scroller")!;
  resultsView.scrollTop = 89;
  fireEvent.scroll(resultsView);
  expect(session.scrollTop).toBe(89);

  view.rerender(renderSearch(false));
  resultsView.scrollTop = 0;
  let checkRevision!: (revision: string) => void;
  vi.mocked(getNotebookSearchState).mockImplementationOnce(() => new Promise((resolve) => {
    checkRevision = (revision) => resolve({ notebook_id: "one", revision });
  }));
  view.rerender(renderSearch(true));
  expect(screen.queryByText(result.text)).toBeNull();
  expect(screen.getByRole("searchbox")).toHaveProperty("value", "rainfall");
  expect(screen.getByRole("region", { name: "Notebook search" }).getAttribute("data-mode")).toBe(mode);
  await act(async () => checkRevision(response.revision));
  expect(screen.getByText(result.text)).toBeTruthy();
  expect(resultsView.scrollTop).toBe(89);

  view.rerender(renderSearch(false));
  vi.mocked(getNotebookSearchState).mockResolvedValue({ notebook_id: "one", revision: "b".repeat(64) });
  await act(async () => view.rerender(renderSearch(true)));
  expect(screen.queryByText(result.text)).toBeNull();
  expect(screen.getByText(/Search data changed/)).toBeTruthy();
  expect(screen.getByRole("searchbox")).toHaveProperty("value", "rainfall");
  expect(searchNotebook).toHaveBeenCalledTimes(1);
});

it("hides results when their current eligibility can no longer be checked", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  render(<NotebookSearch connection={connection} notebookId="one" onOpen={() => {}} />);
  submit();
  await screen.findByText(result.text);
  vi.mocked(getNotebookSearchState).mockRejectedValue(new Error("offline"));
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  expect(screen.queryByText(result.text)).toBeNull();
  expect(screen.getByText(/could not be checked/)).toBeTruthy();
  expect(searchNotebook).toHaveBeenCalledTimes(1);
});
