import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ModelSettings } from "./components/ModelSettings";
import { SettingsPage } from "./components/SettingsPage";
import { ImportProblem, Library, Notifications, type Reading, type FileOrder } from "./workspace/Library";
import { SearchProgress } from "./components/SearchProgress";
import { NotebookSearch, type NotebookSearchSession } from "./components/NotebookSearch";
import type { PdfPageTarget } from "./components/pdfPassages";
import { NotebookForm, Workspace, type WorkspaceView } from "./workspace/Workspace";
import { IndexGroup, PdfGlyph, SourceState } from "./workspace/SourceIndex";
import { Button, Icon } from "./workspace/ui";
import { NotebookChat } from "./chat/NotebookChat";
import { useNotebookChat } from "./chat/useNotebookChat";
import { openCitation, readCitationPdf, type CitationAddress, type ConversationAddress } from "./api/questions";
import type { Citation } from "./workspace/Conversation";

import {
  cancelPdfAcquisition,
  cancelPdfProcessing,
  CoreApiError,
  CoreConnection,
  CoreHealth,
  createNotebook,
  createPdfAcquisition,
  decideExtractionReview,
  ExtractionReport,
  ExtractionReview,
  getExtraction,
  getPdfAcquisition,
  listNotebookSources,
  listNotebooks,
  listPdfAcquisitions,
  listPdfImports,
  Notebook,
  NotebookSource,
  NotebookSearchResult,
  PdfAcquisition,
  PdfImport,
  reopenExtractionReview,
  retryPdfAcquisition,
  retryPdfProcessing,
  StorageReport,
  storageReport,
  trashPdfImport,
  trashSource,
  uploadPdf,
  coreHealthWithRetry,
  coreBinary,
} from "./api/client";

const PdfViewer = lazy(() =>
  import("./components/PdfViewer").then((module) => ({ default: module.PdfViewer })),
);

type CoreStatus = "connecting" | "ok" | "error";
type ImportIntent = "add" | "replace";
type SavedFiles = { items: PdfImport[] | null; error: string | null };
type LibrarySource = NotebookSource & { needsPageCountCheck?: boolean };
type ViewerImport = Pick<PdfImport, "source_id" | "id" | "filename"> & {
  citation?: CitationAddress;
  pageTarget?: PdfPageTarget;
};

const PROCESSING_REFRESH_MS = 2000;

const STATUS_TEXT: Record<CoreStatus, string> = {
  connecting: "Connecting to core…",
  ok: "Core ready",
  error: "Core unavailable",
};

export function App() {
  const [connection, setConnection] = useState<CoreConnection | null>(null);
  const [status, setStatus] = useState<CoreStatus>("connecting");
  const [version, setVersion] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notebooks, setNotebooks] = useState<Notebook[]>([]);
  const [selectedNotebookId, setSelectedNotebookId] = useState("");
  const [view, setView] = useState<WorkspaceView>("sources");
  const [notebookLoading, setNotebookLoading] = useState(false);
  const [notebookLoadFailed, setNotebookLoadFailed] = useState(false);
  const [notebookTitle, setNotebookTitle] = useState("");
  const [creatingNotebook, setCreatingNotebook] = useState(false);
  const [sources, setSources] = useState<LibrarySource[]>([]);
  const [selectedSourceId, setSelectedSourceId] = useState("");
  const [savedFiles, setSavedFiles] = useState<SavedFiles>({ items: null, error: null });
  const imports = savedFiles.items ?? [];
  const [storage, setStorage] = useState<StorageReport | null>(null);
  const [acquisition, setAcquisition] = useState<PdfAcquisition | null>(null);
  const [savedAcquisitions, setSavedAcquisitions] = useState<PdfAcquisition[]>([]);
  const [extraction, setExtraction] = useState<ExtractionReport | null>(null);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [processingBusy, setProcessingBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [viewerImport, setViewerImport] = useState<ViewerImport | null>(null);
  const [reading, setReading] = useState<Record<string, Reading[]>>({});
  const [orders, setOrders] = useState<Record<string, FileOrder>>({});
  const [viewerPage, setViewerPage] = useState(1);
  const [viewerOpener, setViewerOpener] = useState<HTMLElement | null>(null);
  const [searchInvalidation, setSearchInvalidation] = useState(0);
  const currentNotebook = useRef({ id: "" });
  const notebookRequest = useRef(0);
  const notebookRefresh = useRef<number | null>(null);
  const sourceRefreshInFlight = useRef(false);
  const notebookViews = useRef(new Map<string, WorkspaceView>());
  const notebookSources = useRef(new Map<string, string>());
  const searchSessions = useRef(new Map<string, NotebookSearchSession>());
  const searchOpenerRequest = useRef(0);
  const viewerRequest = useRef(0);
  const [notebookCreation, setNotebookCreation] = useState(false);
  const focusCreatedNotebook = useRef(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const savedFilesHeading = useRef<HTMLHeadingElement>(null);
  const selectionSourceRef = useRef("");
  const extractionRequest = useRef(0);
  const reviewAction = useRef<number | null>(null);
  const importsRequest = useRef(0);
  const processingAction = useRef<number | null>(null);
  const nextIntentRef = useRef<{
    visit: { id: string }; intent: ImportIntent; sourceId?: string; acquisitionId?: string; chatAddress?: ConversationAddress;
  } | null>(null);
  const uploadControllerRef = useRef<AbortController | null>(null);
  const acquisitionIdRef = useRef("");
  const uploadOperation = useRef<object | null>(null);
  const cancelledAcquisitions = useRef(new Set<string>());
  const chat = useNotebookChat(connection, currentNotebook, selectedNotebookId, view === "chat",
    sources, !notebookLoading && !notebookLoadFailed, searchInvalidation);
  const loadPdf = useCallback((source: string, file: string, signal: AbortSignal) => {
    if (!connection) return Promise.reject(new Error("No notebook connection."));
    const sourceId = encodeURIComponent(source);
    const importId = encodeURIComponent(file);
    return coreBinary(connection, `/sources/${sourceId}/imports/${importId}/pdf`, signal);
  }, [connection]);
  const loadViewerBytes = useCallback((signal: AbortSignal) => {
    if (!viewerImport) return Promise.reject(new Error("No saved PDF is open."));
    if (connection && viewerImport.citation) return readCitationPdf(connection, viewerImport.citation, signal);
    return loadPdf(viewerImport.source_id, viewerImport.id, signal);
  }, [connection, loadPdf, viewerImport]);
  const rememberPage = useCallback((page: number, pages: number) => {
    if (!viewerImport || currentNotebook.current.id !== selectedNotebookId) return;
    const { source_id: sourceId, id: importId, filename } = viewerImport;
    setReading(all => {
      const prior = all[selectedNotebookId] ?? [];
      const entry = { sourceId, importId, page, pages, filename };
      const next: Reading[] = [entry, ...prior.filter(item => item.importId !== importId)];
      if (next[3]?.thumbnail) next[3] = { ...next[3], thumbnail: undefined };
      return { ...all, [selectedNotebookId]: next };
    });
  }, [selectedNotebookId, viewerImport]);
  const rememberThumbnail = useCallback((page: number, thumbnail: string) => {
    if (!viewerImport) return;
    setReading(all => {
      const list = all[selectedNotebookId];
      const first = list?.[0];
      if (first?.importId !== viewerImport.id || first.page !== page) return all;
      return { ...all, [selectedNotebookId]: [{ ...first, thumbnail }, ...list.slice(1)] };
    });
  }, [selectedNotebookId, viewerImport]);
  const readerFallback = useCallback(() =>
    document.querySelector<HTMLElement>(".notebook-chat:not([hidden]) .chat-notes__search")
      ?? document.querySelector<HTMLElement>(".notebook-chat:not([hidden]) .chat-composer textarea")
      ?? document.querySelector<HTMLElement>(".workspace-page:not([hidden]) :is(#notebook-search-query, #source-heading)")
      ?? document.querySelector<HTMLElement>(".workspace-page:not([hidden]) #add-pdf")
      ?? document.getElementById("notebook-select"), []);

  function selectSource(sourceId: string) {
    if (sourceId) notebookSources.current.set(currentNotebook.current.id, sourceId);
    if (selectionSourceRef.current !== sourceId) {
      selectionSourceRef.current = sourceId;
      ++importsRequest.current;
      ++extractionRequest.current;
      reviewAction.current = null;
      processingAction.current = null;
      setReviewBusy(false);
      setProcessingBusy(false);
      setSavedFiles({ items: null, error: null });
      setExtraction(null);
    }
    setSelectedSourceId(sourceId);
  }

  function switchNotebook(id: string) {
    if (id === currentNotebook.current.id) return;
    currentNotebook.current = { id };
    ++notebookRequest.current;
    ++viewerRequest.current;
    ++searchOpenerRequest.current;
    setSelectedNotebookId(id);
    setView(id ? notebookViews.current.get(id) ?? "chat" : "sources");
    setNotebookLoading(Boolean(id));
    setNotebookLoadFailed(false);
    setError(null);
    selectSource("");
    setSources([]);
    setSavedAcquisitions([]);
    setAcquisition(null);
    setViewerImport(null);
    if (id && !searchSessions.current.has(id)) {
      searchSessions.current.set(id, { query: "", mode: "meaning", result: null, searched: false, scrollTop: 0 });
    }
  }

  function changeView(next: WorkspaceView) {
    if (next !== view) {
      ++searchOpenerRequest.current;
      ++viewerRequest.current;
    }
    if (selectedNotebookId) notebookViews.current.set(selectedNotebookId, next);
    setView(next);
  }

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const conn = await invoke<CoreConnection>("core_connection");
        if (cancelled) return;
        const health: CoreHealth = await coreHealthWithRetry(conn);
        if (cancelled) return;
        setConnection(conn);
        setVersion(health.version);
        setStatus("ok");
      } catch (cause) {
        if (!cancelled) {
          setStatus("error");
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      }
    })();
    return () => {
      cancelled = true;
      uploadControllerRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!connection) return;
    let cancelled = false;
    void Promise.all([listNotebooks(connection), storageReport(connection)])
      .then(([items, report]) => {
        if (cancelled) return;
        setNotebooks(items);
        setStorage(report);
        if (!currentNotebook.current.id) switchNotebook(items[0]?.id ?? "");
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(messageFor(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [connection]);

  useLayoutEffect(() => {
    if (!focusCreatedNotebook.current) return;
    focusCreatedNotebook.current = false;
    setNotebookCreation(false);
    document.getElementById("notebook-select")?.focus();
  }, [selectedNotebookId]);

  useEffect(() => {
    if (!connection || !selectedNotebookId) return;
    void refreshNotebook(selectedNotebookId, undefined, true);
    return () => { if (currentNotebook.current.id === selectedNotebookId) ++notebookRequest.current; };
  }, [connection, selectedNotebookId]);

  useEffect(() => {
    if (!connection || !selectedSourceId) return;
    let cancelled = false;
    void refreshImportsFor(selectedSourceId, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [connection, selectedSourceId, acquisition?.updated_at]);

  useEffect(() => {
    if (!connection || !acquisition || !uploading) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void getPdfAcquisition(connection, acquisition.id)
        .then((latest) => { if (!cancelled) rememberAcquisition(latest); })
        .catch(() => undefined);
    }, 180);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [acquisition?.id, connection, uploading]);

  // Polling returns a new array even when the underlying import state is unchanged.
  // Refresh on actual transitions, not on every identical response object.
  const importsRevision = imports.map((item) =>
    `${item.id}:${item.state}:${item.is_current}:${item.is_pending}:${item.trashed}`,
  ).join("|");
  useEffect(() => {
    if (!connection || !selectedSourceId) {
      return;
    }
    let cancelled = false;
    void refreshExtractionFor(selectedSourceId, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [connection, selectedSourceId, importsRevision]);

  const processingActive = imports.some((item) => !item.trashed && item.state === "pending");
  useEffect(() => {
    if (!connection || !selectedSourceId || !(processingActive || uploading)) return;
    let cancelled = false;
    let loading = false;
    async function refresh() {
      if (loading || cancelled) return;
      loading = true;
      try {
        await Promise.all([refreshImportsFor(selectedSourceId, () => cancelled),
        refreshExtractionFor(selectedSourceId, () => cancelled)]);
      } finally { loading = false; }
    }
    const timer = window.setInterval(() => { void refresh(); }, PROCESSING_REFRESH_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [connection, selectedSourceId, processingActive, uploading]);
  const selectedSource = sources.find((source) => source.id === selectedSourceId) ?? null;
  useEffect(() => {
    if (!connection || !selectedNotebookId) return;
    const visit = currentNotebook.current;
    if (visit.id !== selectedNotebookId) return;
    const rowsToRefresh = new Map(sources.filter(source =>
      (source.id !== selectedSourceId && source.pending_import_id) ||
      (source.page_count == null && (source.current_import_processing || source.needsPageCountCheck)))
      .map(source => [source.id, source]));
    if (!rowsToRefresh.size) return;
    let cancelled = false;
    let timer: number | undefined;

    const refresh = async () => {
      const sameView = () => !cancelled && currentNotebook.current === visit && selectionSourceRef.current === selectedSourceId;
      if (!sameView()) return;
      if (!sourceRefreshInFlight.current && notebookRefresh.current === null) {
        sourceRefreshInFlight.current = true;
        const request = notebookRequest.current;
        const isCurrent = () => sameView() && request === notebookRequest.current;
        try {
          // The summary returns page evidence and processing state together
          // for all current imports, including first imports on a fresh visit.
          const items = await listNotebookSources(connection, visit.id);
          if (!isCurrent()) return;
          const byId = new Map(items.filter(item => item.notebook_id === visit.id).map(item => [item.id, item]));
          setSources(current => {
            let changed = false;
            const next = current.map(source => {
              // Keep newer rows and leave the selected import's pointers to its details read.
              if (source !== rowsToRefresh.get(source.id)) return source;
              const updated = byId.get(source.id);
              if (!updated) return source;
              const selected = source.id === selectedSourceId;
              const useUpdatedCurrent = !selected || updated.current_import_id === source.current_import_id;
              const currentId = selected ? source.current_import_id : updated.current_import_id;
              const pendingId = selected ? source.pending_import_id : updated.pending_import_id;
              const currentFilename = useUpdatedCurrent ? updated.current_import_filename : source.current_import_filename;
              const currentProcessing = useUpdatedCurrent ? updated.current_import_processing : source.current_import_processing;
              const pageCount = useUpdatedCurrent ? updated.page_count : source.page_count;
              if (currentId === source.current_import_id && pendingId === source.pending_import_id
                && source.current_import_filename === currentFilename && source.page_count === pageCount
                && source.current_import_processing === currentProcessing && !source.needsPageCountCheck) return source;
              changed = true;
              return { ...source, current_import_id: currentId, pending_import_id: pendingId,
                current_import_filename: currentFilename, current_import_processing: currentProcessing,
                page_count: pageCount, needsPageCountCheck: false };
            });
            return changed ? next : current;
          });
        } catch {
          // Keep the last good row snapshots and retry while there is pending work.
        } finally {
          sourceRefreshInFlight.current = false;
          if (!cancelled) timer = window.setTimeout(refresh, PROCESSING_REFRESH_MS);
        }
      } else {
        timer = window.setTimeout(refresh, PROCESSING_REFRESH_MS);
      }
    };

    timer = window.setTimeout(refresh, PROCESSING_REFRESH_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [connection, selectedNotebookId, selectedSourceId, sources]);
  const visibleAcquisitions = [
    ...savedAcquisitions.filter((item) => item.id !== acquisition?.id),
    ...(acquisition ? [acquisition] : []),
  ].filter((item) => item.notebook_id === selectedNotebookId && item.state !== "completed" && item.state !== "cancelled");
  const acquisitionRows = visibleAcquisitions.map((item) => {
    const active = uploading && item.id === acquisition?.id;
    return { item, active, stopped: !active && (item.requires_upload || item.state === "failed") };
  });
  const issues = acquisitionRows.filter(({ stopped, active, item }) => stopped || (!active && item.can_retry));
  const importing = acquisitionRows.filter(row => !issues.includes(row));

  function rememberAcquisition(item: PdfAcquisition) {
    // Cancelled attempts are terminal. An older status read can finish after the cancellation.
    if (item.state === "cancelled") cancelledAcquisitions.current.add(item.id);
    else if (cancelledAcquisitions.current.has(item.id)) return;
    if (item.notebook_id !== currentNotebook.current.id) return;
    setAcquisition(item);
    setSavedAcquisitions((items) => [
      ...items.filter((saved) => saved.id !== item.id),
      ...(item.state === "completed" || item.state === "cancelled" ? [] : [item]),
    ]);
  }

  async function refreshNotebook(notebookId: string, saved?: PdfAcquisition, opening = false) {
    const visit = currentNotebook.current;
    if (!connection || notebookId !== visit.id) return;
    const request = ++notebookRequest.current;
    notebookRefresh.current = request;
    const isCurrent = () => currentNotebook.current === visit && request === notebookRequest.current;
    try {
      const [sourceItems, attempts, report] = await Promise.all([
        listNotebookSources(connection, notebookId),
        listPdfAcquisitions(connection, notebookId),
        opening ? null : storageReport(connection),
      ]);
      if (!isCurrent()) return;
      const items = sourceItems.filter((item) => item.notebook_id === notebookId);
      const remembered = saved?.source_id ?? (selectionSourceRef.current || notebookSources.current.get(notebookId) || "");
      const nextSelected = items.some((item) => item.id === remembered) ? remembered : "";
      const unchangedSource = nextSelected && selectionSourceRef.current === nextSelected;
      setSources(items);
      selectSource(nextSelected);
      if (report) setStorage(report);
      setSavedAcquisitions(attempts.filter((item) => item.notebook_id === notebookId && !cancelledAcquisitions.current.has(item.id)));
      setNotebookLoadFailed(false);
      setError(null);
      if (unchangedSource) refreshSelectedSource(nextSelected);
    } catch (cause) {
      if (isCurrent()) {
        if (opening) setNotebookLoadFailed(true);
        setError(messageFor(cause));
      }
    } finally {
      if (notebookRefresh.current === request) notebookRefresh.current = null;
      if (isCurrent()) setNotebookLoading(false);
    }
  }

  async function submitNotebook(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!connection || creatingNotebook || uploading || !notebookTitle.trim()) return;
    setCreatingNotebook(true);
    try {
      const created = await createNotebook(connection, notebookTitle.trim());
      const items = await listNotebooks(connection);
      focusCreatedNotebook.current = true;
      setNotebooks(items);
      switchNotebook(created.id);
      setNotebookTitle("");
      setError(null);
    } catch (cause) {
      setError(messageFor(cause));
    } finally {
      setCreatingNotebook(false);
    }
  }

  function applyImports(sourceId: string, items: PdfImport[]) {
    if (selectionSourceRef.current !== sourceId) return;
    setSavedFiles({ items, error: null });
    const currentImport = items.find(item => item.is_current);
    const currentId = currentImport?.id ?? null;
    const currentFilename = currentImport?.filename ?? null;
    const currentProcessing = currentImport ? currentImport.state === "pending" : null;
    const pendingId = items.find(item => item.is_pending)?.id ?? null;
    setSources(current => {
      const source = current.find(item => item.id === sourceId);
      if (!source) return current;
      const sameImport = source.current_import_id === currentId;
      const pageCount = sameImport ? source.page_count : null;
      // A detail read can see completion or a new current import before the
      // summary does. Give the summary one last read for that import's pages.
      const finishedProcessing = sameImport && (source.current_import_processing || source.needsPageCountCheck);
      const newlyReady = currentImport?.state === "ready" && (!sameImport || source.current_import_processing == null);
      const needsPageCountCheck = pageCount == null && currentProcessing === false && Boolean(finishedProcessing || newlyReady);
      if (sameImport && source.pending_import_id === pendingId && source.current_import_filename === currentFilename
        && source.current_import_processing === currentProcessing && Boolean(source.needsPageCountCheck) === needsPageCountCheck) return current;
      return current.map(item => item === source ? { ...source, page_count: pageCount, current_import_id: currentId,
        current_import_filename: currentFilename, current_import_processing: currentProcessing,
        pending_import_id: pendingId, needsPageCountCheck } : item);
    });
  }

  async function refreshImportsFor(sourceId: string, cancelled = () => false) {
    if (!connection || processingAction.current !== null) return;
    const request = ++importsRequest.current;
    try {
      const items = await listPdfImports(connection, sourceId);
      if (!cancelled() && request === importsRequest.current) applyImports(sourceId, items);
    } catch (cause) {
      if (!cancelled() && request === importsRequest.current && selectionSourceRef.current === sourceId) {
        setSavedFiles((current) => ({ ...current, error: messageFor(cause) }));
      }
    }
  }

  async function refreshExtractionFor(sourceId: string, cancelled = () => false) {
    if (!connection || reviewAction.current !== null || processingAction.current !== null) return;
    const request = ++extractionRequest.current;
    await getExtraction(connection, sourceId)
      .then((report) => {
        if (!cancelled() && request === extractionRequest.current && selectionSourceRef.current === sourceId) setExtraction(report);
      })
      .catch(() => {
        if (!cancelled() && request === extractionRequest.current && selectionSourceRef.current === sourceId) setExtraction(null);
      });
  }

  function refreshSelectedSource(sourceId: string) {
    if (selectionSourceRef.current !== sourceId) return;
    void refreshImportsFor(sourceId);
    void refreshExtractionFor(sourceId);
  }

  function invalidateNotebookSearch(notebookId: string) {
    // A successful write also invalidates the saved result when the user is in another notebook.
    const session = searchSessions.current.get(notebookId);
    if (session) session.result = null;
    if (currentNotebook.current.id === notebookId) setSearchInvalidation(value => value + 1);
  }

  async function updateReview(decision: "confirmed" | "declined" | "reopen") {
    if (!connection || !extraction?.extraction_id || !extraction.review || reviewAction.current !== null || processingAction.current !== null) return;
    // A review write owns this view until it settles. Older reads and actions
    // cannot replace its generation, including after switching away and back.
    const action = ++extractionRequest.current;
    reviewAction.current = action;
    setReviewBusy(true);
    const notebookId = currentNotebook.current.id;
    const targetId = extraction.extraction_id;
    const sourceId = extraction.source_id;
    try {
      const review: ExtractionReview = decision === "reopen"
        ? await reopenExtractionReview(connection, targetId)
        : await decideExtractionReview(connection, targetId, { decision, generation: extraction.review.generation });
      invalidateNotebookSearch(notebookId);
      if (currentNotebook.current.id !== notebookId) return;
      if (reviewAction.current !== action || selectionSourceRef.current !== sourceId) {
        // A fresh visit could have read the former review before this write committed.
        if (selectionSourceRef.current === sourceId) void refreshExtractionFor(sourceId);
        return;
      }
      setExtraction((current) =>
        current?.extraction_id === targetId ? { ...current, review } : current,
      );
      setError(null);
    } catch (cause) {
      if (reviewAction.current === action && selectionSourceRef.current === sourceId) {
        setError(messageFor(cause));
        reviewAction.current = null;
        void refreshExtractionFor(sourceId);
      }
    } finally {
      if (reviewAction.current === action) reviewAction.current = null;
      if (selectionSourceRef.current === sourceId && reviewAction.current === null) setReviewBusy(false);
    }
  }

  function choosePdf(intent: ImportIntent, sourceId?: string, acquisitionId?: string, chatAddress?: ConversationAddress) {
    if (!selectedNotebookId || uploading) return;
    nextIntentRef.current = { visit: currentNotebook.current, intent, sourceId, acquisitionId, chatAddress };
    fileInputRef.current?.click();
  }

  async function acceptPdf(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file || !connection || !selectedNotebookId) return;
    const choice = nextIntentRef.current;
    nextIntentRef.current = null;
    if (choice && choice.visit !== currentNotebook.current) return;
    await importPdf(file, choice?.intent ?? "add", choice?.sourceId, choice?.acquisitionId, choice?.chatAddress);
  }

  async function importPdf(file: File, intent: ImportIntent, targetSourceId?: string, resumeId?: string, chatAddress?: ConversationAddress) {
    if (!connection || uploadOperation.current) return;
    const visit = currentNotebook.current;
    const operation = {};
    uploadOperation.current = operation;
    setUploading(true);
    setError(null);
    const controller = new AbortController();
    uploadControllerRef.current = controller;
    acquisitionIdRef.current = resumeId ?? "";
    try {
      const action = resumeId ? await getPdfAcquisition(connection, resumeId) : await createPdfAcquisition(connection, selectedNotebookId, {
        retry_key: crypto.randomUUID(),
        filename: file.name || "import.pdf",
        intent,
        ...(targetSourceId ? { target_source_id: targetSourceId } : {}),
      });
      if (action.notebook_id !== selectedNotebookId) throw new Error("This import belongs to another notebook.");
      if (currentNotebook.current !== visit || uploadOperation.current !== operation) return;
      rememberAcquisition(action);
      acquisitionIdRef.current = action.id;
      const saved = await uploadPdf(connection, action.id, file, controller.signal);
      if (currentNotebook.current === visit && uploadOperation.current === operation) rememberAcquisition(saved);
      await refreshNotebook(visit.id, currentNotebook.current === visit ? saved : undefined);
      if (saved.state === "completed" && saved.source_id && chatAddress?.notebookId === saved.notebook_id
        && currentNotebook.current === visit && uploadOperation.current === operation) {
        chat.attachImported(chatAddress, saved.source_id);
      }
    } catch (cause) {
      if (currentNotebook.current !== visit || uploadOperation.current !== operation) return;
      if (!controller.signal.aborted) setError(messageFor(cause));
      const id = acquisitionIdRef.current;
      if (id && !cancelledAcquisitions.current.has(id)) {
        void getPdfAcquisition(connection, id)
          .then(async (latest) => {
            if (currentNotebook.current !== visit || (uploadOperation.current && uploadOperation.current !== operation)) return;
            rememberAcquisition(latest);
            if (latest.state === "completed") {
              await refreshNotebook(visit.id, latest);
            }
          })
          .catch(() => undefined);
      }
    } finally {
      if (uploadOperation.current === operation) {
        uploadOperation.current = null;
        uploadControllerRef.current = null;
        acquisitionIdRef.current = "";
        setUploading(false);
      }
    }
  }

  async function retryImport(item: PdfAcquisition) {
    if (!connection || uploadOperation.current || !item.can_retry) return;
    const visit = currentNotebook.current;
    const operation = {};
    uploadOperation.current = operation;
    rememberAcquisition(item);
    setUploading(true);
    setError(null);
    try {
      const saved = await retryPdfAcquisition(connection, item.id);
      if (currentNotebook.current === visit) rememberAcquisition(saved);
      await refreshNotebook(visit.id, currentNotebook.current === visit ? saved : undefined);
    } catch (cause) {
      if (currentNotebook.current === visit) setError(messageFor(cause));
      const latest = await getPdfAcquisition(connection, item.id).catch(() => item);
      if (currentNotebook.current === visit) rememberAcquisition(latest);
    } finally {
      if (uploadOperation.current === operation) {
        uploadOperation.current = null;
        setUploading(false);
      }
    }
  }

  async function cancelImport(item: PdfAcquisition) {
    if (!connection || !item.can_cancel) return;
    const visit = currentNotebook.current;
    if (item.id === acquisitionIdRef.current) uploadControllerRef.current?.abort();
    try {
      const cancelled = await cancelPdfAcquisition(connection, item.id);
      rememberAcquisition(cancelled);
      await refreshNotebook(visit.id);
    } catch (cause) {
      if (currentNotebook.current === visit) setError(messageFor(cause));
    }
  }

  async function removeEarlierImport(item: PdfImport) {
    const sourceId = selectedSourceId;
    if (!connection || !sourceId || item.is_current || item.is_pending || item.trashed
      || processingAction.current !== null || reviewAction.current !== null) return;
    const notebookId = currentNotebook.current.id;
    const action = ++importsRequest.current;
    processingAction.current = action;
    ++extractionRequest.current;
    setProcessingBusy(true);
    try {
      await trashPdfImport(connection, sourceId, item.id);
      invalidateNotebookSearch(notebookId);
      setReading(all => ({ ...all, [notebookId]: (all[notebookId] ?? []).filter(entry => entry.importId !== item.id) }));
      if (currentNotebook.current.id !== notebookId) return;
      if (processingAction.current !== action || selectionSourceRef.current !== sourceId) {
        refreshSelectedSource(sourceId);
        return;
      }
      const [items, report] = await Promise.all([listPdfImports(connection, sourceId), storageReport(connection)]);
      if (processingAction.current !== action || selectionSourceRef.current !== sourceId) return;
      applyImports(sourceId, items);
      setStorage(report);
      setError(null);
    } catch (cause) {
      if (processingAction.current === action && selectionSourceRef.current === sourceId) setError(messageFor(cause));
    } finally {
      if (processingAction.current === action) {
        processingAction.current = null;
        setProcessingBusy(false);
        void refreshExtractionFor(sourceId);
      }
    }
  }

  async function updateProcessing(item: PdfImport, kind: "retry" | "cancel") {
    if (!connection || processingAction.current !== null || reviewAction.current !== null) return;
    const notebookId = currentNotebook.current.id;
    const action = ++importsRequest.current;
    processingAction.current = action;
    ++extractionRequest.current;
    setProcessingBusy(true);
    const sourceId = item.source_id;
    try {
      await (kind === "cancel" ? cancelPdfProcessing : retryPdfProcessing)(connection, sourceId, item.id);
      if (kind === "cancel") invalidateNotebookSearch(notebookId);
      if (currentNotebook.current.id !== notebookId) return;
      if (processingAction.current !== action || selectionSourceRef.current !== sourceId) {
        refreshSelectedSource(sourceId);
        return;
      }
      const items = await listPdfImports(connection, sourceId);
      if (processingAction.current !== action || selectionSourceRef.current !== sourceId) return;
      applyImports(sourceId, items);
      setError(null);
    } catch (cause) {
      if (processingAction.current === action && selectionSourceRef.current === sourceId) setError(messageFor(cause));
    } finally {
      if (processingAction.current === action) {
        processingAction.current = null;
        setProcessingBusy(false);
        void refreshExtractionFor(sourceId);
      }
    }
  }

  async function removeSource(sourceId: string) {
    if (!connection || !selectedNotebookId) return;
    const visit = currentNotebook.current;
    ++searchOpenerRequest.current;
    try {
      await trashSource(connection, sourceId);
      invalidateNotebookSearch(visit.id);
      setReading(all => ({ ...all, [visit.id]: (all[visit.id] ?? []).filter(entry => entry.sourceId !== sourceId) }));
      // A write may finish after visiting another notebook. If the user has
      // already returned to A, read under the new visit rather than replaying
      // the old visit's state. Search and focus in B are independent.
      if (currentNotebook.current.id === visit.id) {
        ++searchOpenerRequest.current;
        setViewerImport((item) => item?.source_id === sourceId ? null : item);
        await refreshNotebook(visit.id);
      }
    } catch (cause) {
      if (currentNotebook.current === visit) setError(messageFor(cause));
    }
  }

  async function openSearchResult(result: NotebookSearchResult, page: number, opener: HTMLElement) {
    if (!connection || !result.import_id) return;
    const visit = currentNotebook.current;
    const request = ++viewerRequest.current;
    const searchRequest = searchOpenerRequest.current;
    const isCurrent = () => currentNotebook.current === visit && request === viewerRequest.current
      && searchRequest === searchOpenerRequest.current && opener.isConnected && !opener.closest("[hidden]");
    try {
      const files = await listPdfImports(connection, result.source_id);
      if (!isCurrent()) return;
      const file = files.find((item) => item.id === result.import_id && item.source_id === result.source_id
        && item.source_version_id === result.source_version_id && !item.trashed);
      if (!file) throw new Error("This saved PDF is no longer available. Search again.");
      const mappings = result.citations.filter(citation => citation.page_number === page)
        .sort((a, b) => a.ordinal - b.ordinal);
      const passages = mappings.map(mapping => {
        const passage = mapping.saved_passage;
        const reference = passage?.reference;
        if (!passage || !reference || reference.source_id !== file.source_id
          || reference.source_version_id !== file.source_version_id || reference.passage_id !== mapping.passage_id
          || (reference.text_range?.[0] ?? null) !== mapping.start_offset
          || (reference.text_range?.[1] ?? null) !== mapping.end_offset
          || passage.import_id !== file.id || passage.page_number !== page) {
          throw new Error("This saved PDF passage is unavailable. Search again.");
        }
        return passage;
      });
      setViewerOpener(opener);
      setViewerImport({ ...file, pageTarget: { page, passages } });
      setError(null);
    } catch (cause) { if (isCurrent()) setError(messageFor(cause)); }
  }

  async function openSavedCitation(citation: Citation, opener: HTMLButtonElement) {
    const saved = citation.saved;
    const visit = currentNotebook.current;
    if (!connection || !saved || saved.address.notebookId !== visit.id || view !== "chat") return;
    const request = ++viewerRequest.current;
    const isCurrent = () => currentNotebook.current === visit && request === viewerRequest.current
      && opener.isConnected && !opener.closest("[hidden]");
    try {
      const passage = await openCitation(connection, saved.address);
      if (!isCurrent()) return;
      const actual = passage.reference;
      const expected = saved.reference;
      if (actual.source_id !== expected.source_id || actual.source_version_id !== expected.source_version_id
        || actual.passage_id !== expected.passage_id || actual.text_range?.[0] !== expected.text_range?.[0]
        || actual.text_range?.[1] !== expected.text_range?.[1] || !passage.import_id
        || !Number.isSafeInteger(passage.page_number) || passage.page_number < 1) {
        throw new Error("Core returned a different saved PDF reference.");
      }
      if (typeof passage.filename !== "string" || !passage.filename) {
        throw new Error("Core didn’t return the saved PDF filename.");
      }
      setViewerImport({
        source_id: actual.source_id, id: passage.import_id, citation: saved.address,
        filename: passage.filename,
        pageTarget: { page: passage.page_number, passages: [passage] },
      });
      setViewerOpener(opener);
      setError(null);
    } catch (cause) {
      if (isCurrent()) setError(`Couldn’t open the saved citation. ${messageFor(cause)}`);
    }
  }

  function openFile(sourceId: string, importId: string, page: number, opener: HTMLElement) {
    const source = sources.find(item => item.id === sourceId);
    if (!source) return;
    const entry = reading[selectedNotebookId]?.find(item => item.importId === importId);
    const currentFilename = source.current_import_id === importId ? source.current_import_filename : null;
    ++viewerRequest.current;
    setViewerOpener(opener);
    setViewerPage(page);
    setViewerImport({ source_id: sourceId, id: importId, filename: currentFilename ?? entry?.filename ?? source.display_name });
  }

  const notebookForm = <NotebookForm title={notebookTitle} onTitle={setNotebookTitle} onSubmit={submitNotebook}
    busy={creatingNotebook} disabled={uploading} onDismiss={notebookCreation ? () => setNotebookCreation(false) : undefined} />;

  const sourceDetails = selectedSource && connection ? (
    <section className="source-details" id="source-details" aria-labelledby="source-heading">
      <h4 ref={savedFilesHeading} tabIndex={-1}>Saved files</h4>
      {savedFiles.error ? <div>
        <p role="alert">Couldn’t load saved files. {savedFiles.error}</p>
        <Button size="compact" onClick={() => {
          savedFilesHeading.current?.focus({ preventScroll: true });
          setSavedFiles((current) => ({ ...current, error: null }));
          void refreshImportsFor(selectedSource.id);
        }} disabled={processingBusy}>Try again</Button>
      </div> : null}
      {imports.length ? (
        <ul className="import-list" aria-label="Saved PDF files">
          {[...imports].sort((a, b) => Number(b.is_current) - Number(a.is_current)
            || Number(b.is_pending) - Number(a.is_pending)).map((item) => (
            <li key={item.id} data-testid={`pdf-import-${item.id}`} data-processing-state={item.state} data-current={item.is_current}>
              <div className="import-file">
                <strong dir="auto">{item.filename}</strong>
                <small className="import-file__state">{importStateLabel(item, selectedSource)}</small>
                <small>{formatBytes(item.size_bytes)} · {new Date(item.created_at).toLocaleString()}</small>
              </div>
              <div className="workspace-actions">
                <Button size="compact" data-pdf-open disabled={item.trashed} onClick={(event) => {
                  event.currentTarget.focus();
                  ++viewerRequest.current;
                  setViewerPage(1);
                  setViewerOpener(event.currentTarget);
                  setViewerImport(item);
                }}>
                  Open
                </Button>
                {!item.is_current && !item.is_pending && !item.trashed ? (
                  <Button size="compact" variant="quiet" disabled={processingBusy || reviewBusy}
                    onClick={() => void removeEarlierImport(item)}>Remove earlier import</Button>
                ) : null}
                {item.state === "failed" && !item.trashed ? (
                  <Button size="compact" disabled={processingBusy || reviewBusy}
                    onClick={() => void updateProcessing(item, "retry")}>Retry processing</Button>
                ) : null}
                {item.state === "pending" && !item.trashed ? (
                  <Button size="compact" variant="quiet" disabled={processingBusy || reviewBusy}
                    onClick={() => void updateProcessing(item, "cancel")}>Cancel processing</Button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      ) : savedFiles.error ? null : savedFiles.items === null
        ? <p role="status">Loading saved files…</p>
        : <p>No PDFs imported yet.</p>}
      <div className="source-details__processing">
        {extraction && (extraction.outcome || extraction.failure_code || extraction.review || extraction.pages.length) ? (
          <section className="extraction-report source-details__section" aria-label="Text extraction">
            <div className="source-details__heading">
              <h4>Text extraction</h4>
              {extraction.review?.state === "pending" ? <SourceState tone="attention">Review text</SourceState> : null}
              {extraction.outcome ? <small>Outcome: {extraction.outcome}</small> : null}
            </div>
            {extraction.failure_code ? (
              <p role="alert">
                {extraction.failure_code === "no_usable_text"
                  ? "Extraction failed: no usable text could be read from this PDF."
                  : extraction.failure_code === "page_limit_exceeded"
                    ? "Extraction failed: the document is over the page limit."
                    : `Extraction failed: ${extraction.failure_code}`}
              </p>
            ) : null}
            {extraction.review && extraction.extraction_id ? (
              extraction.review.state === "pending" ? <>
                <p>Confirm to prepare search with the text Corpi could read. You can still open the original PDF.</p>
                <div className="workspace-actions">
                  <Button size="compact" disabled={reviewBusy || processingBusy} onClick={() => void updateReview("confirmed")}>Confirm</Button>
                  <Button size="compact" variant="quiet" disabled={reviewBusy || processingBusy}
                    onClick={() => void updateReview("declined")}>Decline</Button>
                </div>
              </> : <>
                <div className="workspace-actions">
                  <small>Review: {extraction.review.state}</small>
                  <Button size="compact" variant="quiet" disabled={reviewBusy || processingBusy}
                    onClick={() => void updateReview("reopen")}>Review Again</Button>
                </div>
              </>
            ) : null}
            {extraction.pages.length ? <details className="workspace-disclosure">
              <summary>Page report <span>({extraction.pages.length})</span></summary>
              <ul className="page-report" aria-label="Page report">
                {extraction.pages.map((page) => (
                  <li key={page.page_number}>
                    Page {page.page_number} — {page.classification} (
                    {page.extracted_chars} chars
                    {page.image_area_ratio > 0 ? `, ${Math.round(page.image_area_ratio * 100)}% images` : ""})
                  </li>
                ))}
              </ul>
            </details> : null}
          </section>
        ) : null}
        <SearchProgress connection={connection} sourceId={selectedSource.id} />
      </div>
      <div className="workspace-actions source-details__section">
        <Button size="compact" id="replace-pdf" onClick={() => choosePdf("replace", selectedSource.id)}
          disabled={uploading || !selectedSource.current_import_id}>Replace PDF</Button>
        <Button size="compact" variant="quiet" onClick={() => void removeSource(selectedSource.id)}>Move source to trash</Button>
      </div>
    </section>
  ) : null;

  const library = <div className="library-body">
    {importing.length ? <IndexGroup label="Importing" count={importing.length}>
      <ul className="ruled-list" aria-label="Importing">
        {importing.map(({ item, active }) => <li key={item.id}>
          <section className="acquisition-status" aria-label={`PDF import status: ${item.filename}`} aria-live="polite">
            <div className="source-row">
              <PdfGlyph />
              <div className="source-row__text"><h3><bdi>{item.filename}</bdi></h3><p>{acquisitionDetail(item, active)}</p></div>
              <SourceState tone="working">{item.state === "waiting_cleanup" ? "Waiting for cleanup"
                : item.state === "staged" || item.state === "finalizing" || active && item.can_retry
                  ? "Finishing import" : "Saving PDF"}</SourceState>
            </div>
            {active && !item.can_retry ? <progress max={Math.max(item.expected_size_bytes ?? 1, 1)}
              value={item.received_size_bytes} aria-label="PDF upload progress" /> : null}
            {item.can_cancel ? <Button size="compact" variant="quiet" disabled={uploading && !active}
              onClick={() => void cancelImport(item)}>Cancel import</Button> : null}
          </section>
        </li>)}
      </ul>
    </IndexGroup> : null}
    {sources.length && storage ? <Library key={selectedNotebookId} sources={sources} selected={selectedSourceId}
      details={sourceDetails} onSelect={id => {
        if (!id) notebookSources.current.delete(selectedNotebookId);
        selectSource(id);
      }} onRead={openFile} load={loadPdf} pixelLimit={storage.rendered_page_pixel_limit}
      history={reading[selectedNotebookId] ?? []} order={orders[selectedNotebookId] ?? { by: "added", descending: true }}
      onOrder={order => setOrders(all => ({ ...all, [selectedNotebookId]: order }))} />
      : !importing.length ? <div className="empty-state">
        {notebookLoading ? <p role="status">Loading notebook sources…</p>
          : notebookLoadFailed ? <>
            <h2>Sources couldn’t be loaded</h2>
            <Button onClick={() => void refreshNotebook(selectedNotebookId, undefined, true)}>Try again</Button>
          </> : !connection ? <h2>{status === "error" ? "Couldn’t open the local library" : "Opening Corpi"}</h2>
            : selectedNotebookId ? <>
              <h2>{issues.length ? "Import needs attention" : "Add your first PDF"}</h2>
              <p>{issues.length ? "Open the bell beside your notebook to recover the import."
                : "Saved originals are available while Corpi prepares them for search."}</p>
            </> : <>
              <h2>Start with a notebook</h2>
              {notebookForm}
            </>}
      </div> : null}
  </div>;

  return (
    <>
      <Workspace notebooks={notebooks} notebookId={selectedNotebookId} onNotebookChange={switchNotebook}
        switchingDisabled={uploading} view={view} onViewChange={changeView} settingsAvailable={Boolean(connection)}
        chatAvailable={Boolean(connection && selectedNotebookId)}
        notifications={<Notifications key={selectedNotebookId} count={issues.length}>
          <ul className="ruled-list">
            {issues.map(({ item }) => <ImportProblem key={item.id} missing={item.requires_upload}
              filename={item.filename} detail={acquisitionDetail(item, false)}
              title={item.requires_upload ? "No saved copy" : item.state === "waiting_cleanup" ? "Waiting for cleanup" : "Import stopped"}>
                  {item.can_retry ? <Button size="compact" aria-label="Retry from saved PDF" disabled={uploading}
                    onClick={() => void retryImport(item)}>Retry</Button> : null}
                  {item.requires_upload ? <Button size="compact" aria-label="Select PDF again" disabled={uploading}
                    onClick={() => choosePdf(item.intent === "replace" ? "replace" : "add",
                      item.target_source_id ?? undefined, item.id)}>Re-import</Button> : null}
                  {item.can_cancel ? <Button size="compact" variant="quiet" disabled={uploading}
                    onClick={() => void cancelImport(item)}>Cancel import</Button> : null}
            </ImportProblem>)}
          </ul>
        </Notifications>}
        status={<p id="core-status" className="workspace-status" role="status" data-state={status}>
          <span aria-hidden="true" className="workspace-status__dot" />
          {STATUS_TEXT[status]}{version ? <span> (v{version})</span> : null}
        </p>}
        onCreate={connection && selectedNotebookId ? () => setNotebookCreation(true) : undefined}
        notebookAction={notebookCreation ? notebookForm : null}>
        {error ? <p id="core-error" className="workspace-error" role="alert">{error}</p> : null}
        <input ref={fileInputRef} className="visually-hidden" data-testid="pdf-file-input"
          type="file" tabIndex={-1} accept="application/pdf,.pdf" onChange={acceptPdf} />
        <section className="workspace-page native-sources" aria-label="Notebook source" hidden={view !== "sources"}>
          <header className="workspace-view-header"><h1>Library</h1></header>
          {connection && selectedNotebookId ? <NotebookSearch key={selectedNotebookId} connection={connection}
            notebookId={selectedNotebookId} session={searchSessions.current.get(selectedNotebookId)}
            active={view === "sources"} uploading={uploading} invalidationKey={searchInvalidation}
            onResultsInvalidated={() => { ++searchOpenerRequest.current; }}
            onOpen={(result, page, opener) => void openSearchResult(result, page, opener)}
            settings={<ModelSettings connection={connection} notebookId={selectedNotebookId} />}
            tools={<Button variant="primary" id="add-pdf" onClick={() => choosePdf("add")} disabled={uploading}
              title={`Up to ${formatBytes(storage?.max_upload_bytes ?? 25_000_000)} per PDF`}><Icon name="plus" /> Add PDF</Button>}>
            {library}
          </NotebookSearch> : library}
        </section>
        {connection && chat.book?.opened ? <NotebookChat key={selectedNotebookId} chat={chat} connection={connection}
          notebookId={selectedNotebookId} active={view === "chat"} onCitation={(citation, opener) => void openSavedCitation(citation, opener)}
          onSettings={() => changeView("settings")}
          onImport={uploading ? undefined : address => choosePdf("add", undefined, undefined, address)} /> : null}
        {connection ? <section className="workspace-page" hidden={view !== "settings"}>
          <SettingsPage connection={connection} storage={storage} />
        </section> : null}
      </Workspace>

      {viewerImport && connection && storage ? (
        <Suspense fallback={<p role="status">Loading PDF viewer…</p>}>
          <PdfViewer
            loadBytes={loadViewerBytes}
            sourceId={viewerImport.source_id}
            importId={viewerImport.id}
            filename={viewerImport.filename}
            initialPage={viewerImport.pageTarget?.page ?? viewerPage}
            pageTarget={viewerImport.pageTarget}
            onPageChange={rememberPage}
            onThumbnail={rememberThumbnail}
            renderedPagePixelLimit={storage.rendered_page_pixel_limit}
            opener={viewerOpener}
            fallbackFocus={readerFallback}
            onClose={() => { ++viewerRequest.current; setViewerImport(null); }}
          />
        </Suspense>
      ) : null}
    </>
  );
}

function messageFor(cause: unknown): string {
  if (cause instanceof CoreApiError) return cause.message;
  return cause instanceof Error ? cause.message : String(cause);
}

function formatBytes(bytes: number): string {
  if (bytes < 1_000_000) return `${Math.round(bytes / 1_000)} KB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

function importStateLabel(item: PdfImport, source: NotebookSource): string {
  if (item.trashed) return "In trash; retained for 30 days";
  if (item.is_pending) return "Pending replacement";
  if (item.is_current && item.state === "ready") return "Current saved PDF";
  if (item.is_current && item.state === "failed") {
    return `Current PDF · processing failed${item.failure_code ? ` (${item.failure_code})` : ""}; original is available`;
  }
  if (item.is_current) return "Current saved PDF · Processing";
  if (source.current_import_id !== item.id) {
    if (item.state === "failed") {
      return `Earlier import · processing failed${item.failure_code ? ` (${item.failure_code})` : ""}`;
    }
    return "Earlier import";
  }
  return item.state;
}

function acquisitionDetail(item: PdfAcquisition, uploading: boolean): string {
  if ((uploading && !item.can_retry) || item.state === "receiving") {
    return item.expected_size_bytes
      ? `${formatBytes(item.received_size_bytes)} of ${formatBytes(item.expected_size_bytes)}`
      : `${formatBytes(item.received_size_bytes)} received`;
  }
  if (item.state === "waiting_cleanup") return "The previous copy is still being removed. Retry after cleanup finishes.";
  if (item.requires_upload) return "No complete file was saved. Select the same PDF to continue.";
  if (item.state === "failed") return item.failure_code ? item.failure_code.replaceAll("_", " ") : "The import could not be completed.";
  return "The PDF has been saved.";
}
