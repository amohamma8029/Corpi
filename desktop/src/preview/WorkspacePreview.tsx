import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { Conversation, type Citation, type Message, type Note } from "../workspace/Conversation";
import type { ComposerModelChoice, ComposerModelSelection } from "../workspace/ComposerModel";
import { ImportProblem, Notifications, type FileOrder, type Reading } from "../workspace/Library";
import { Button } from "../workspace/ui";
import { NotebookForm, Workspace } from "../workspace/Workspace";
import type { WorkspaceView } from "../workspace/Workspace";
import { citationPdfs, coastalSources, importedSamplePdf, recoveredSamples, samplePassages, sampleNotebooks, type PreviewPdf, type PreviewSource } from "./fixtures";
import { PreviewLibrary, type LibrarySearch } from "./PreviewLibrary";

const PdfViewer = lazy(() => import("../components/PdfViewer").then(({ PdfViewer }) => ({ default: PdfViewer })));

interface Thread {
  draft: string;
  attachmentIds: readonly string[];
  messages: readonly Message[];
  status: "idle" | "waiting" | "stopped";
}

const replyDelay = 2400;
const importDelay = 1800;
const sampleModels: readonly ComposerModelChoice[] = [
  { id: "balanced", label: "Sample Balanced", efforts: ["Low", "Medium", "High"] },
  { id: "fast", label: "Sample Fast", efforts: ["Low"] },
];
const defaultModel = { modelId: sampleModels[0].id, effort: "Medium" };
const defaultOrder: FileOrder = { by: "added", descending: true };
const defaultSearch = { query: "", exact: false };

export function WorkspacePreview() {
  const [notebooks, setNotebooks] = useState(sampleNotebooks);
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  const [notebookId, setNotebookId] = useState(sampleNotebooks[0].id);
  const [views, setViews] = useState<Record<string, WorkspaceView>>({});
  const [conversationIds, setConversationIds] = useState<Record<string, string>>({});
  const [threads, setThreads] = useState<Record<string, Thread>>({});
  const [imports, setImports] = useState<Record<string, "preparing" | "ready">>({});
  const [notes, setNotes] = useState<Record<string, Note[]>>({});
  const [notesOpen, setNotesOpen] = useState<Record<string, boolean>>({});
  const [models, setModels] = useState<Record<string, ComposerModelSelection>>({});
  const [searches, setSearches] = useState<Record<string, LibrarySearch>>({});
  const [orders, setOrders] = useState<Record<string, FileOrder>>({});
  const [selections, setSelections] = useState<Record<string, string>>({});
  const [history, setHistory] = useState<Record<string, Reading[]>>({});
  const [reader, setReader] = useState<{ notebookId: string; pdf: PreviewPdf; page: number; opener: HTMLElement } | null>(null);
  const [notice, setNotice] = useState("");
  const searchField = useRef<HTMLInputElement>(null);
  const timers = useRef(new Map<string, number>());
  const sequence = useRef(0);
  const notebook = notebooks.find((item) => item.id === notebookId) ?? notebooks[0];
  const view = views[notebook.id] ?? "chat";
  const conversation = notebook.conversations.find((item) => item.id === conversationIds[notebook.id]) ?? notebook.conversations[0];
  const threadKey = `${notebook.id}/${conversation.id}`;
  const thread: Thread = threads[threadKey] ?? { draft: "", attachmentIds: [], messages: conversation.messages, status: "idle" };
  const notebookNotes = notes[notebook.id] ?? notebook.notes;
  const importStatus = imports[notebook.id];
  const [recovered, setRecovered] = useState<string[]>([]);
  const sources = useMemo(() => {
    const available: PreviewSource[] = notebook.id === "coast" ? [
      ...coastalSources.filter(source => !recovered.includes(source.id)),
      ...recoveredSamples.filter(source => recovered.includes(source.id)),
    ] : [];
    if (importStatus) available.push({
      id: importedSamplePdf.id, title: importedSamplePdf.title, status: importStatus,
      pdf: importedSamplePdf, detail: importStatus === "ready" ? "2 pages · Sample import" : "Preparing this sample PDF for search",
    });
    return available;
  }, [notebook.id, importStatus, recovered]);
  const selectedSources = sources.filter((source) => thread.attachmentIds.includes(source.id));
  const needsAttention = sources.filter((source) => source.status === "unavailable");

  useEffect(() => {
    const pending = timers.current;
    return () => { pending.forEach(window.clearTimeout); pending.clear(); };
  }, []);

  function changeView(next: WorkspaceView) {
    setViews((items) => ({ ...items, [notebook.id]: next }));
    setNotice("");
  }

  function updateThread(update: (current: Thread) => Thread) {
    setThreads((items) => ({ ...items, [threadKey]: update(items[threadKey] ?? thread) }));
  }

  function send() {
    const draft = thread.draft.trim();
    if (!draft || selectedSources.some((source) => source.status !== "ready") || timers.current.has(threadKey)) return;
    setNotice("");
    const id = ++sequence.current;
    const question: Message = {
      id: `preview-question-${id}`, role: "question", paragraphs: [{ text: draft }],
      attachments: selectedSources.map(({ id, title }) => ({ id, title })),
    };
    updateThread((current) => ({ draft: "", attachmentIds: [], status: "waiting", messages: [...current.messages, question] }));
    const timer = window.setTimeout(() => {
      if (timers.current.get(threadKey) !== timer) return;
      timers.current.delete(threadKey);
      const passages = samplePassages.filter(({ sourceId }) => selectedSources.some((source) => source.id === sourceId));
      const reply: Message = { id: `preview-reply-${id}`, role: "answer", paragraphs: [
        { text: passages.length ? "Sample follow-up: here are excerpts from the selected PDFs." : "Sample follow-up: attach a sample PDF with a passage to see it cited here." },
        ...passages.map(({ text, citation }) => ({ text, citations: [citation] })),
      ] };
      updateThread((current) => ({ ...current, status: "idle", messages: [...current.messages, reply] }));
    }, replyDelay);
    timers.current.set(threadKey, timer);
  }

  function stop() {
    const timer = timers.current.get(threadKey);
    if (timer === undefined) return;
    window.clearTimeout(timer);
    timers.current.delete(threadKey);
    updateThread((current) => ({ ...current, status: "stopped" }));
  }

  function changeAttachment(id: string, selected: boolean) {
    updateThread((current) => {
      if (current.attachmentIds.includes(id) === selected) return current;
      return {
        ...current,
        attachmentIds: selected ? [...current.attachmentIds, id] : current.attachmentIds.filter((item) => item !== id),
      };
    });
  }

  function importPdf(attach: boolean) {
    const importKey = `import:${notebook.id}`;
    if (attach) changeAttachment(importedSamplePdf.id, true);
    if (importStatus || timers.current.has(importKey)) return;
    setImports((items) => ({ ...items, [notebook.id]: "preparing" }));
    timers.current.set(importKey, window.setTimeout(() => {
      timers.current.delete(importKey);
      setImports((items) => ({ ...items, [notebook.id]: "ready" }));
    }, importDelay));
  }

  function openCitation(citation: Citation, opener: HTMLButtonElement) {
    const pdf = citationPdfs.get(citation.id);
    if (!pdf || citation.page === undefined) {
      setNotice("This sample citation is unavailable.");
      return;
    }
    openPdf(pdf, citation.page, opener);
  }

  function openPdf(pdf: PreviewPdf, page: number, opener: HTMLElement) {
    setNotice("");
    setReader({ notebookId: notebook.id, pdf, page, opener });
  }

  function changeSavedNote(note: Note, saved: boolean) {
    setNotes((items) => {
      const current = items[notebook.id] ?? notebook.notes;
      if (!saved) return { ...items, [notebook.id]: current.filter((item) => item.id !== note.id) };
      return current.some((item) => item.id === note.id) ? items : { ...items, [notebook.id]: [...current, note] };
    });
  }

  function recordReading(page: number, pages: number) {
    if (!reader) return;
    const { notebookId: owner, pdf } = reader;
    setHistory((items) => {
      const current = items[owner] ?? [];
      const entry: Reading = { sourceId: pdf.id, importId: pdf.id, filename: pdf.title, page, pages };
      const previous = current[0];
      if (previous?.importId === pdf.id && previous.page === page && previous.pages === pages) return items;
      const next = [entry, ...current.filter((item) => item.importId !== pdf.id)];
      // Retain the full Last opened order, but only the visible cards need images.
      if (next[3]?.thumbnail) next[3] = { ...next[3], thumbnail: undefined };
      return { ...items, [owner]: next };
    });
  }

  function recordThumbnail(page: number, thumbnail: string) {
    if (!reader) return;
    const { notebookId: owner, pdf } = reader;
    setHistory((items) => ({
      ...items, [owner]: (items[owner] ?? []).map((entry, index) =>
        index === 0 && entry.importId === pdf.id && entry.page === page ? { ...entry, thumbnail } : entry),
    }));
  }

  return <>
    <Workspace notebooks={notebooks} notebookId={notebook.id} onNotebookChange={(id) => {
      setNotebookId(id); setNotice("");
    }} view={view} onViewChange={changeView} chatAvailable settingsAvailable
      onCreate={() => setCreating(true)}
      notebookAction={creating ? <NotebookForm title={title} onTitle={setTitle} disabled={!title.trim()}
        onDismiss={() => setCreating(false)} onSubmit={event => {
          event.preventDefault();
          if (!title.trim()) return;
          const id = `preview-book-${++sequence.current}`;
          setNotebooks(items => [...items, { id, title: title.trim(), notes: [],
            conversations: [{ id: "first", title: "New conversation", messages: [] }] }]);
          setViews(items => ({ ...items, [id]: "sources" }));
          setNotebookId(id);
          setTitle("");
          setCreating(false);
          setNotice("");
        }} /> : null}
      notifications={<Notifications key={notebook.id} count={needsAttention.length}>
        <ul className="ruled-list" aria-label="Sample import problems">
          {needsAttention.map(source => <ImportProblem key={source.id} missing={source.issue === "No saved copy"}
            title={source.issue} filename={source.title}>
            <Button size="compact" onClick={() => setRecovered(ids => [...ids, source.id])}>
              {source.issue === "No saved copy" ? "Re-import" : "Retry"}
            </Button>
          </ImportProblem>)}
        </ul>
      </Notifications>}
      status={<p className="workspace-status" title="Fictional notebook. Changes reset on refresh.">
        <strong>Fictional preview</strong>
      </p>}>
      {view === "chat" ? <Conversation key={notebook.id} title={conversation.title} conversations={notebook.conversations}
        conversationId={conversation.id} onConversationChange={(id) => {
          setConversationIds((items) => ({ ...items, [notebook.id]: id })); setNotice("");
        }}
        messages={thread.messages} draft={thread.draft} onDraftChange={(draft) => updateThread((current) => ({ ...current, draft }))}
        status={thread.status} onSend={send} onStop={stop} onCitation={openCitation}
        notes={notebookNotes} notesOpen={Boolean(notesOpen[notebook.id])}
        onNotesOpenChange={(open) => setNotesOpen((items) => ({ ...items, [notebook.id]: open }))}
        onNoteSavedChange={changeSavedNote} notice={notice}
        models={{
          choices: sampleModels, selection: models[notebook.id] ?? defaultModel,
          onChange: (selection) => setModels((items) => ({ ...items, [notebook.id]: selection })),
        }}
        attachments={{
          sources, selected: selectedSources, onSelectionChange: changeAttachment,
          onImport: importStatus ? undefined : () => importPdf(true),
          importLabel: "Import sample PDF",
        }} />
        : view === "settings" ? <section className="workspace-page" aria-label="Settings">
          <header className="workspace-view-header"><h1>Settings</h1></header>
          <div className="workspace-page__body">
            <section className="workspace-card">
              <h2>Preview settings</h2>
              <p>This fictional notebook uses scripted replies and sample PDFs. Desktop connections and stored files are only available in the app.</p>
            </section>
          </div>
        </section> : <PreviewLibrary key={notebook.id} notebookId={notebook.id} sources={sources}
          selected={selections[notebook.id] ?? ""} onSelect={(id) => setSelections((items) => ({ ...items, [notebook.id]: id }))}
          search={searches[notebook.id] ?? defaultSearch} onSearch={(search) => setSearches((items) => ({ ...items, [notebook.id]: search }))}
          searchField={searchField} order={orders[notebook.id] ?? defaultOrder}
          onOrder={(order) => setOrders((items) => ({ ...items, [notebook.id]: order }))}
          history={history[notebook.id] ?? []} onOpen={openPdf} onAdd={() => importPdf(false)} canAdd={!importStatus}
        />}
    </Workspace>
    {reader ? <Suspense fallback={<p role="status" className="workspace-notice">Loading PDF reader…</p>}>
      <PdfViewer sourceId={`preview-${reader.notebookId}-${reader.pdf.id}`} importId={reader.pdf.id} filename={reader.pdf.title} loadBytes={reader.pdf.loadBytes}
        initialPage={reader.page} opener={reader.opener} fallbackFocus={() => searchField.current}
        onPageChange={recordReading} onThumbnail={recordThumbnail}
        renderedPagePixelLimit={20_000_000} onClose={() => setReader(null)} />
    </Suspense> : null}
  </>;
}
