import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { modelName } from "./modelNames";
import { Button, Icon, PageTab } from "../workspace/ui";

import {
  getNotebookSearchState, searchNotebook, type CoreConnection, type NotebookSearchResponse,
  type NotebookSearchResult,
} from "../api/client";

export interface NotebookSearchSession {
  query: string;
  mode: "meaning" | "words";
  result: NotebookSearchResponse | null;
  searched: boolean;
  scrollTop: number;
}

export function NotebookSearch({ connection, notebookId, invalidationKey = 0, active = true, session, onResultsInvalidated, onOpen }: {
  connection: CoreConnection;
  notebookId: string;
  invalidationKey?: number;
  active?: boolean;
  session?: NotebookSearchSession;
  onResultsInvalidated?: () => void;
  onOpen: (result: NotebookSearchResult, page: number, opener: HTMLButtonElement) => void;
}) {
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<"meaning" | "words">("meaning");
  const [response, setResponse] = useState<NotebookSearchResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const request = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const epoch = useRef(0);
  const revision = useRef<string | null>(null);
  const stateRead = useRef(0);
  const searching = useRef(false);
  const searched = useRef(false);
  const scroller = useRef<HTMLElement>(null);
  const restoreScroll = useRef<number | null>(null);
  const invalidation = useRef({ notebookId, key: invalidationKey });
  const publishInvalidation = useRef(onResultsInvalidated);
  publishInvalidation.current = onResultsInvalidated;

  useEffect(() => {
    ++request.current;
    controller.current?.abort();
    setQuery(session?.query ?? "");
    setMode(session?.mode ?? "meaning");
    setResponse(null);
    setError(null);
    setBusy(false);
    setNotice(null);
    searched.current = session?.searched ?? false;
    return () => { ++request.current; controller.current?.abort(); };
  }, [connection, notebookId, session]);

  useLayoutEffect(() => {
    const current = ++epoch.current;
    let stopped = false;
    let loading = false;
    const stateController = new AbortController();
    const changed = invalidation.current.notebookId === notebookId && invalidation.current.key !== invalidationKey;
    invalidation.current = { notebookId, key: invalidationKey };
    const saved = changed ? null : session?.result;
    let restore = saved?.notebook_id === notebookId ? saved : null;
    function clear(message: string) {
      ++request.current;
      controller.current?.abort();
      searching.current = false;
      if (session) session.result = null;
      restore = null;
      publishInvalidation.current?.();
      setResponse(null);
      setBusy(false);
      if (searched.current) setNotice(message);
    }
    if (changed) {
      if (session?.searched || searched.current) clear("Search data changed. Search again for current results.");
    } else {
      ++request.current;
      controller.current?.abort();
      searching.current = false;
      setBusy(false);
      setResponse(null);
    }
    revision.current = null;
    if (!active || !notebookId) return;
    async function refresh() {
      if (stopped || loading || searching.current || !notebookId) return;
      loading = true;
      const read = ++stateRead.current;
      try {
        const state = await getNotebookSearchState(connection, notebookId, stateController.signal);
        if (stopped || current !== epoch.current || read !== stateRead.current) return;
        if (state.notebook_id !== notebookId) throw new Error("Search state belongs to another notebook.");
        if (revision.current !== null && state.revision !== revision.current) {
          clear("Search data changed. Search again for current results.");
        }
        if (restore && session?.result === restore) {
          if (restore.revision === state.revision) {
            restoreScroll.current = session?.scrollTop ?? 0;
            setNotice(null);
            setResponse(restore);
            restore = null;
          } else {
            clear("Search data changed. Search again for current results.");
          }
        }
        revision.current = state.revision;
      } catch {
        if (!stopped && current === epoch.current && read === stateRead.current) {
          clear("Current search data could not be checked. Search again when the connection is available.");
          revision.current = null;
        }
      } finally { loading = false; }
    }
    void refresh();
    const timer = window.setInterval(() => void refresh(), 1500);
    return () => { stopped = true; ++epoch.current; stateController.abort(); window.clearInterval(timer); };
  }, [active, connection, notebookId, invalidationKey, session]);

  useLayoutEffect(() => {
    if (active && response && scroller.current && restoreScroll.current !== null) {
      scroller.current.scrollTop = restoreScroll.current;
      restoreScroll.current = null;
    }
  }, [active, response]);

  function resetResult() {
    ++request.current;
    ++stateRead.current;
    controller.current?.abort();
    publishInvalidation.current?.();
    searching.current = false;
    searched.current = false;
    if (session) {
      session.result = null;
      session.searched = false;
      session.scrollTop = 0;
    }
    setResponse(null);
    setBusy(false);
    setNotice(null);
    setError(null);
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!query.trim() || !notebookId || !active) return;
    resetResult();
    const current = ++request.current;
    const currentEpoch = epoch.current;
    ++stateRead.current;
    searching.current = true;
    searched.current = true;
    if (session) session.searched = true;
    controller.current?.abort();
    controller.current = new AbortController();
    setBusy(true);
    setError(null);
    setResponse(null);
    setNotice(null);
    try {
      const result = await searchNotebook(connection, notebookId, query, mode, controller.current.signal);
      if (current !== request.current) return;
      if (result.notebook_id !== notebookId || result.mode !== mode) throw new Error("The search response does not match this notebook and mode.");
      const state = await getNotebookSearchState(connection, notebookId, controller.current.signal);
      if (current !== request.current || currentEpoch !== epoch.current) return;
      if (state.notebook_id !== notebookId) throw new Error("Search state belongs to another notebook.");
      revision.current = state.revision;
      if (result.revision !== state.revision) {
        setNotice("Search data changed. Search again for current results.");
        return;
      }
      if (session) session.result = result;
      setResponse(result);
    } catch (cause) {
      if (current === request.current && !(cause instanceof DOMException && cause.name === "AbortError")) {
        setError(cause instanceof Error ? cause.message : "Local search could not finish.");
      }
    } finally { if (current === request.current) { searching.current = false; setBusy(false); } }
  }

  if (!notebookId) return null;
  return <section ref={scroller} className="notebook-search workspace-page" aria-label="Notebook search"
    hidden={!active} onScroll={(event) => { if (active && session && response) session.scrollTop = event.currentTarget.scrollTop; }}>
    <header className="workspace-view-header"><h1>Find passages</h1></header>
    <div className="workspace-page__body">
      <form className="notebook-search__controls" onSubmit={(event) => void submit(event)}>
        <div className="notebook-search__field">
          <Icon name="search" />
          <label htmlFor="notebook-search-query" className="visually-hidden">Find a passage</label>
          <input id="notebook-search-query" type="search" placeholder="Search ready PDFs…" dir="auto" autoComplete="off" required maxLength={8192}
            value={query} onChange={(event) => {
              const value = event.currentTarget.value;
              if (value === query) return;
              resetResult();
              if (session) session.query = value;
              setQuery(value);
            }} />
        </div>
        <label className="visually-hidden" htmlFor="notebook-search-mode">Search mode</label>
        <select id="notebook-search-mode" value={mode}
          onChange={(event) => {
            const value = event.currentTarget.value as "meaning" | "words";
            if (value === mode) return;
            resetResult();
            if (session) session.mode = value;
            setMode(value);
          }}>
          <option value="meaning">Meaning</option>
          <option value="words">Words</option>
        </select>
        <Button variant="primary" type="submit" disabled={busy || !query.trim()}>{busy ? "Searching…" : "Search"}</Button>
      </form>
      {busy ? <p role="status" className="visually-hidden">Searching locally…</p> : null}
      {error ? <p role="alert">{error}</p> : null}
      {notice ? <p role="status">{notice}</p> : null}
      {response ? <>
        <p role="status" className="workspace-caption">{response.ready_sources === 0
          ? "No sources are ready yet. Check search preparation in Sources."
          : response.results.length === 0 ? "No matches. Try different words or switch search mode."
          : `${response.results.length} ${response.results.length === 1 ? "result" : "results"} from ${response.ready_sources} ready ${response.ready_sources === 1 ? "source" : "sources"}.`}</p>
        <ol className="search-results ruled-list" aria-label="Search results">
          {response.results.map((result) => {
            const filename = result.filename ?? result.source_name;
            const pages = Array.from(new Set(result.citations.flatMap(({ page_number }) => page_number === null ? [] : [page_number])));
            return <li className="search-result" key={`${result.source_version_id}:${result.chunk_id}`}>
              <header>
                <h2 dir="auto">{filename}</h2>
                {result.filename ? <small>{result.pdf_role === "current" ? "Current saved version"
                  : result.pdf_role === "previous" ? "Previous saved version" : "Saved version"}</small> : null}
              </header>
              <div className="message-paragraph">
                <p className="search-result__text" dir="auto">{result.text}</p>
                {result.import_id && pages.length ? <div className="message-links">
                  {pages.map((page) => <PageTab key={page} page={page} aria-label={`Open ${filename}, page ${page}`}
                    onClick={(event) => { event.currentTarget.focus(); onOpen(result, page, event.currentTarget); }} />)}
                </div> : null}
              </div>
              <footer>
                {result.filename && result.filename !== result.source_name ? <small>Notebook source: <bdi>{result.source_name}</bdi></small> : null}
                <small>Search model: {modelName(result.profile_id ?? result.manifest_id)}</small>
                {!result.import_id ? <small>No saved PDF is available for this result.</small>
                  : !pages.length ? <small>No PDF page is mapped for this passage.</small> : null}
              </footer>
            </li>;
          })}
        </ol>
      </> : null}
    </div>
  </section>;
}
