import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  CoreApiError, getNotebookSearchState, searchNotebook, type CoreConnection, type NotebookSearchResponse,
  type NotebookSearchResult,
} from "../api/client";
import { Button, PageTab } from "../workspace/ui";
import { LibrarySearchToolbar } from "./LibrarySearchToolbar";
import { modelName } from "./modelNames";

type SearchMode = NotebookSearchResponse["mode"];
const SEARCH_PAUSE_MS = 350;
const MAX_MEANING_BUSY_RETRIES = 60;
const SEARCH_CHANGED = "Search data changed. Search again for current results.";
const activeMeaningSearches = new WeakMap<CoreConnection, Set<() => void>>();
const searchModes = [
  { value: "meaning", label: "Meaning" },
  { value: "words", label: "Words" },
] as const;

export interface NotebookSearchSession {
  query: string;
  mode: SearchMode;
  result: NotebookSearchResponse | null;
  searched: boolean;
  scrollTop: number;
  browsingFiles?: boolean;
}

export function NotebookSearch({
  connection, notebookId, invalidationKey = 0, active = true, session,
  onResultsInvalidated, onOpen, tools, settings, children, uploading,
}: {
  connection: CoreConnection;
  notebookId: string;
  invalidationKey?: number;
  active?: boolean;
  session?: NotebookSearchSession;
  onResultsInvalidated?: () => void;
  onOpen: (result: NotebookSearchResult, page: number, opener: HTMLButtonElement) => void;
  tools?: ReactNode;
  uploading?: boolean;
  settings?: ReactNode;
  children?: ReactNode;
}) {
  const [query, setQuery] = useState(session?.query ?? "");
  const [mode, setMode] = useState<SearchMode>(session?.mode ?? "meaning");
  const [response, setResponse] = useState<NotebookSearchResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [browsingFiles, setBrowsingFiles] = useState(session?.browsingFiles ?? false);
  const request = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const revision = useRef<string | null>(null);
  const stateRead = useRef(0);
  const searching = useRef(false);
  const timer = useRef<number | null>(null);
  const composing = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLOListElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const restoreScroll = useRef<number | null>(null);
  const recheck = useRef<((result: NotebookSearchResponse, scrollTop: number) => void) | null>(null);
  const invalidation = useRef({ notebookId, key: invalidationKey });
  const publishInvalidation = useRef(onResultsInvalidated);
  publishInvalidation.current = onResultsInvalidated;
  const hasQuery = Boolean(query.trim());
  const showPassages = hasQuery && !browsingFiles;

  const stopSearch = useCallback(() => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
    ++request.current;
    ++stateRead.current;
    controller.current?.abort();
    controller.current = null;
    searching.current = false;
  }, []);

  const removeResults = useCallback(() => {
    if (results.current?.contains(document.activeElement)) input.current?.focus({ preventScroll: true });
    publishInvalidation.current?.();
    restoreScroll.current = null;
    setResponse(null);
  }, []);

  useLayoutEffect(() => {
    setQuery(session?.query ?? "");
    setMode(session?.mode ?? "meaning");
    setError(null);
    setNotice(session?.searched && !session.result ? "Search again for current results." : null);
    setOptionsOpen(false);
    setBrowsingFiles(session?.browsingFiles ?? false);
    composing.current = false;
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [connection, notebookId, session]);

  useLayoutEffect(() => {
    let stopped = false;
    let loading = 0;
    const stateController = new AbortController();
    const changed = invalidation.current.notebookId === notebookId && invalidation.current.key !== invalidationKey;
    invalidation.current = { notebookId, key: invalidationKey };
    const saved = changed ? null : session?.result;
    let restore = saved?.notebook_id === notebookId && saved.mode === session?.mode
      ? { result: saved, scrollTop: session.scrollTop, request: request.current } : null;

    function clear(message: string) {
      stopSearch();
      removeResults();
      if (session) session.result = null;
      restore = null;
      revision.current = null;
      setBusy(false);
      setError(null);
      if (input.current?.value.trim()) setNotice(message);
    }

    if (changed) {
      clear(SEARCH_CHANGED);
    } else {
      setBusy(false);
      setResponse(null);
    }
    revision.current = null;
    if (!active || !notebookId) {
      setOptionsOpen(false);
      composing.current = false;
      return;
    }

    async function refresh(now = false) {
      // Library stays open during ordinary browsing. Check only a result we could show.
      if (restore && restore.request !== request.current) restore = null;
      if (stopped || (!now && loading) || searching.current || (!restore && revision.current === null)) return;
      ++loading;
      const read = ++stateRead.current;
      try {
        const state = await getNotebookSearchState(connection, notebookId, stateController.signal);
        if (stopped || read !== stateRead.current) return;
        if (state.notebook_id !== notebookId) throw new Error("Search state belongs to another notebook.");
        if (revision.current !== null && state.revision !== revision.current) {
          clear(SEARCH_CHANGED);
          return;
        }
        if (restore) {
          if (restore.result.revision === state.revision) {
            restoreScroll.current = restore.scrollTop;
            setNotice(null);
            setResponse(restore.result);
            restore = null;
          } else {
            clear(SEARCH_CHANGED);
            return;
          }
        }
        revision.current = state.revision;
      } catch {
        if (!stopped && read === stateRead.current) {
          clear("Current search data could not be checked. Search again when the connection is available.");
        }
      } finally {
        --loading;
      }
    }

    recheck.current = (result, scrollTop) => {
      restore = { result, scrollTop, request: request.current };
      setResponse(null);
      setNotice("Checking search data…");
      void refresh(true);
    };
    void refresh();
    const poll = window.setInterval(() => void refresh(), 1500);
    return () => {
      stopped = true;
      stopSearch();
      recheck.current = null;
      stateController.abort();
      window.clearInterval(poll);
    };
  }, [active, connection, notebookId, invalidationKey, session, stopSearch, removeResults]);

  useLayoutEffect(() => {
    if (active && showPassages && response && scroller.current && restoreScroll.current !== null) {
      scroller.current.scrollTop = restoreScroll.current;
      restoreScroll.current = null;
    }
  }, [active, showPassages, response]);

  function resetResult() {
    stopSearch();
    removeResults();
    revision.current = null;
    if (session) {
      session.result = null;
      session.searched = false;
      session.scrollTop = 0;
    }
    setBusy(false);
    setNotice(null);
    setError(null);
  }

  async function runSearch(value: string, searchMode: SearchMode) {
    if (!value.trim() || !notebookId || !active || composing.current || searching.current) return;
    resetResult();
    const current = request.current;
    const searchController = new AbortController();
    controller.current = searchController;
    searching.current = true;
    if (session) session.searched = true;
    setBusy(true);
    try {
      const result = await searchWithBusyRetry(connection, notebookId, value, searchMode, searchController.signal);
      if (current !== request.current) return;
      if (result.notebook_id !== notebookId || result.mode !== searchMode) {
        throw new Error("The search response does not match this notebook and mode.");
      }
      const state = await getNotebookSearchState(connection, notebookId, searchController.signal);
      if (current !== request.current) return;
      if (state.notebook_id !== notebookId) throw new Error("Search state belongs to another notebook.");
      if (result.revision !== state.revision) {
        setNotice(SEARCH_CHANGED);
        return;
      }
      revision.current = state.revision;
      if (session) session.result = result;
      setResponse(result);
    } catch (cause) {
      if (current === request.current && !searchController.signal.aborted) {
        setError(cause instanceof Error ? cause.message : "Local search could not finish.");
      }
    } finally {
      if (current === request.current) {
        searching.current = false;
        controller.current = null;
        setBusy(false);
      }
    }
  }

  function scheduleSearch(value: string, searchMode: SearchMode) {
    if (!value.trim() || !active || composing.current) return;
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      timer.current = null;
      void runSearch(value, searchMode);
    }, SEARCH_PAUSE_MS);
  }

  function changeQuery(value: string) {
    if (value === query) return;
    resetResult();
    browseFiles(false);
    if (session) session.query = value;
    setQuery(value);
    scheduleSearch(value, mode);
  }

  function changeMode(value: SearchMode) {
    if (value === mode) return;
    resetResult();
    browseFiles(false);
    if (session) session.mode = value;
    setMode(value);
    scheduleSearch(query, value);
  }

  function browseFiles(browse: boolean) {
    if (browse && response && scroller.current) {
      restoreScroll.current = scroller.current.scrollTop;
      if (session) session.scrollTop = restoreScroll.current;
      publishInvalidation.current?.();
    }
    if (session) session.browsingFiles = browse;
    setBrowsingFiles(browse);
  }

  function switchLibraryView() {
    if (!showPassages && response) recheck.current?.(response, restoreScroll.current ?? session?.scrollTop ?? 0);
    browseFiles(showPassages);
  }

  // Leave a cancelled file chooser alone. Once transfer starts, expose its
  // progress and cancellation action without discarding the search.
  useLayoutEffect(() => {
    if (uploading && showPassages) browseFiles(true);
  }, [uploading]);

  const status = busy ? "Searching locally…"
    : notice ?? (response ? searchSummary(response) : "");

  if (!notebookId) return null;
  return <section className="notebook-search" aria-label="Notebook search" hidden={!active} data-mode={mode}>
    <LibrarySearchToolbar inputRef={input} query={query} onQueryChange={changeQuery}
      addPdf={tools} busy={busy} optionsOpen={optionsOpen} onOptionsChange={setOptionsOpen}
      matchingModeActive={mode === "words"} onSubmit={() => {
        browseFiles(false);
        void runSearch(query, mode);
      }} onCompositionStart={() => {
        composing.current = true;
        if (timer.current !== null) window.clearTimeout(timer.current);
        timer.current = null;
      }} onCompositionEnd={(event) => {
        composing.current = false;
        scheduleSearch(event.currentTarget.value, mode);
      }}>
      <div className="notebook-search__match-options">
        <fieldset className="notebook-search__modes" aria-describedby="notebook-search-mode-help">
          <legend className="visually-hidden">Search mode</legend>
          {searchModes.map(({ value, label }) => <label key={value}>
            <input id={`notebook-search-mode-${value}`} type="radio" name="notebook-search-mode" value={value}
              checked={mode === value} onChange={() => changeMode(value)} />
            {label}
          </label>)}
        </fieldset>
        <p id="notebook-search-mode-help">Meaning finds related passages. Words matches any of the words you enter.</p>
      </div>
      {settings}
    </LibrarySearchToolbar>
    {hasQuery ? <div className="notebook-search__view">
      <Button size="compact" variant="quiet" aria-controls={showPassages ? "notebook-search-files" : "notebook-search-passages"}
        onClick={switchLibraryView}>{showPassages ? "Browse files" : "Show passages"}</Button>
    </div> : null}
    <div id="notebook-search-files" className="notebook-search__files" hidden={showPassages}>{children}</div>
    <div id="notebook-search-passages" ref={scroller} className="notebook-search__scroller" hidden={!showPassages}
      onScroll={(event) => {
        if (active && showPassages && session && response) session.scrollTop = event.currentTarget.scrollTop;
      }}>
      <div className="notebook-search__results">
        <p role="status" className="notebook-search__summary">{status}</p>
        {error ? <p role="alert">{error}</p> : null}
        {response?.results.length ? <ol ref={results} className="notebook-search__result-list" role="list" aria-label="Search results">
          {response.results.map((result) => <PassageResult key={`${result.source_version_id}:${result.chunk_id}`}
            result={result} words={response.mode === "words" ? query : ""} onOpen={onOpen} />)}
        </ol> : null}
        {settings && response?.ready_sources === 0 && !optionsOpen
          ? <Button size="compact" onClick={() => setOptionsOpen(true)}>Local search settings</Button>
          : null}
      </div>
    </div>
  </section>;
}

async function searchWithBusyRetry(
  connection: CoreConnection, notebookId: string, query: string, mode: SearchMode, signal: AbortSignal,
) {
  if (mode === "words") return searchNotebook(connection, notebookId, query, mode, signal);
  let delay = 500;
  for (let retries = 0; ; retries++) {
    try {
      return await requestMeaningSearch(connection, notebookId, query, signal);
    } catch (cause) {
      if (!(cause instanceof CoreApiError) || cause.status !== 503
        || cause.code !== "search_busy" || retries === MAX_MEANING_BUSY_RETRIES) throw cause;
    }
    // Another caller can hold the core slot. Retry that response for at most
    // about two minutes, independently of waiting for our own request.
    await new Promise<void>((resolve, reject) => {
      signal.throwIfAborted();
      const cancel = () => {
        window.clearTimeout(retry);
        reject(signal.reason);
      };
      const retry = window.setTimeout(() => {
        signal.removeEventListener("abort", cancel);
        resolve();
      }, delay);
      signal.addEventListener("abort", cancel, { once: true });
    });
    delay = Math.min(delay * 2, 2000);
  }
}

async function requestMeaningSearch(
  connection: CoreConnection, notebookId: string, query: string, signal: AbortSignal,
) {
  let active = activeMeaningSearches.get(connection);
  while (active) {
    const waiters = active;
    await new Promise<void>((resolve, reject) => {
      signal.throwIfAborted();
      const cancel = () => {
        waiters.delete(resume);
        reject(signal.reason);
      };
      const resume = () => {
        signal.removeEventListener("abort", cancel);
        resolve();
      };
      waiters.add(resume);
      signal.addEventListener("abort", cancel, { once: true });
    });
    active = activeMeaningSearches.get(connection);
  }

  signal.throwIfAborted();
  const waiters = new Set<() => void>();
  activeMeaningSearches.set(connection, waiters);
  try {
    // An aborted fetch doesn't free the core's slot. Keep the transport open
    // through completion; the view still cancels queued work and ignores stale results.
    return await searchNotebook(connection, notebookId, query, "meaning");
  } finally {
    activeMeaningSearches.delete(connection);
    for (const resume of waiters) resume();
  }
}

function searchSummary(response: NotebookSearchResponse) {
  if (response.ready_sources === 0) return "No sources are ready yet. Check search preparation in Library.";
  if (!response.results.length) return "No matches. Try different words or switch search mode.";
  const count = response.results.length;
  const match = response.mode === "words" ? "wording match" : "related passage";
  const plural = response.mode === "words" ? "wording matches" : "related passages";
  return `${count} ${count === 1 ? match : plural} from ${response.ready_sources} ready ${response.ready_sources === 1 ? "source" : "sources"}.`;
}

function PassageResult({ result, words, onOpen }: {
  result: NotebookSearchResult;
  words: string;
  onOpen: (result: NotebookSearchResult, page: number, opener: HTMLButtonElement) => void;
}) {
  const filename = result.filename ?? result.source_name;
  const pages = Array.from(new Set(result.citations.flatMap(({ page_number }) => page_number === null ? [] : [page_number])));
  return <li className="notebook-search__match">
    <p className="notebook-search__excerpt" dir="auto">{highlightWords(result.text, words)}</p>
    {result.import_id && pages.length ? <div className="notebook-search__links">
      {pages.map((page, index) => <PageTab key={page} page={page} reference={index === 0 ? filename : undefined}
        aria-label={`Open ${filename}, page ${page}`} onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          onOpen(result, page, event.currentTarget);
        }} />)}
    </div> : <bdi>{filename}</bdi>}
    <div className="notebook-search__match-details">
      {result.filename ? <small>{result.pdf_role === "current" ? "Current saved version"
        : result.pdf_role === "previous" ? "Previous saved version" : "Saved version"}</small> : null}
      {result.filename && result.filename !== result.source_name ? <small>Notebook source: <bdi>{result.source_name}</bdi></small> : null}
      <small>Search model: {modelName(result.profile_id ?? result.manifest_id)}</small>
      {!result.import_id ? <small>No saved PDF is available for this result.</small>
        : !pages.length ? <small>No PDF page is mapped for this passage.</small> : null}
    </div>
  </li>;
}

function highlightWords(text: string, query: string): ReactNode {
  const tokens = /[\p{L}\p{M}\p{N}]+/gu;
  const words = new Set(query.toLowerCase().match(tokens));
  if (!words.size) return text;
  const excerpt: ReactNode[] = [];
  let previous = 0;
  for (const { 0: word, index } of text.matchAll(tokens)) {
    if (!words.has(word.toLowerCase())) continue;
    excerpt.push(text.slice(previous, index), <mark key={index}>{word}</mark>);
    previous = index + word.length;
  }
  return previous ? [...excerpt, text.slice(previous)] : text;
}
