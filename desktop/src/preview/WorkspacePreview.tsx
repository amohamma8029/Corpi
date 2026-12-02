import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Conversation, Notes, type Citation, type Message, type Note } from "../workspace/Conversation";
import type { AttachmentSource } from "../workspace/Composer";
import { Workspace } from "../workspace/Workspace";
import type { WorkspaceView } from "../workspace/Workspace";
import { Badge, Button, Icon, PageTab } from "../workspace/ui";
import { fieldCitation, fieldReportPdf, importedSamplePdf, sampleNotebooks, type PreviewPdf } from "./fixtures";

const PdfViewer = lazy(() => import("../components/PdfViewer").then(({ PdfViewer }) => ({ default: PdfViewer })));

interface Thread {
  draft: string;
  attachmentIds: readonly string[];
  messages: readonly Message[];
  status: "idle" | "waiting" | "stopped";
}

const replyDelay = 2400;
const importDelay = 1800;
const scannedAppendix: AttachmentSource = {
  id: "scanned-appendix", title: "ملحق المسح · Scanned survey appendix.pdf", status: "unavailable",
};

export function WorkspacePreview() {
  const [notebookId, setNotebookId] = useState(sampleNotebooks[0].id);
  const [views, setViews] = useState<Record<string, WorkspaceView>>({});
  const [conversationIds, setConversationIds] = useState<Record<string, string>>({});
  const [threads, setThreads] = useState<Record<string, Thread>>({});
  const [imports, setImports] = useState<Record<string, "preparing" | "ready">>({});
  const [notes, setNotes] = useState<Record<string, Note[]>>({});
  const [noteIds, setNoteIds] = useState<Record<string, string>>({});
  const [reader, setReader] = useState<{ pdf: PreviewPdf; page: number; opener: HTMLButtonElement } | null>(null);
  const [notice, setNotice] = useState("");
  const timers = useRef(new Map<string, number>());
  const sequence = useRef(0);
  const notebook = sampleNotebooks.find((item) => item.id === notebookId) ?? sampleNotebooks[0];
  const view = views[notebook.id] ?? "chat";
  const conversation = notebook.conversations.find((item) => item.id === conversationIds[notebook.id]) ?? notebook.conversations[0];
  const threadKey = `${notebook.id}/${conversation.id}`;
  const thread: Thread = threads[threadKey] ?? { draft: "", attachmentIds: [], messages: conversation.messages, status: "idle" };
  const notebookNotes = notes[notebook.id] ?? notebook.notes;
  const importStatus = imports[notebook.id];
  const sources: AttachmentSource[] = notebook.id === "coast"
    ? [{ id: fieldReportPdf.id, title: fieldReportPdf.title, status: "ready" }, scannedAppendix]
    : [];
  if (importStatus) sources.push({
    id: importedSamplePdf.id, title: importedSamplePdf.title, status: importStatus,
  });
  const selectedSources = sources.filter((source) => thread.attachmentIds.includes(source.id));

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
    const id = ++sequence.current;
    const question: Message = {
      id: `preview-question-${id}`, role: "question", paragraphs: [{ text: draft }],
      attachments: selectedSources.map(({ id, title }) => ({ id, title })),
    };
    updateThread((current) => ({ draft: "", attachmentIds: [], status: "waiting", messages: [...current.messages, question] }));
    const timer = window.setTimeout(() => {
      if (timers.current.get(threadKey) !== timer) return;
      timers.current.delete(threadKey);
      const reply: Message = { id: `preview-reply-${id}`, role: "answer", paragraphs: [
        notebook.id === "coast"
          ? { text: "Sample follow-up: the report compares two readings from the north pool at the same depth.", citations: [fieldCitation] }
          : { text: "Sample follow-up: the orchard log only covers the wall-side trees." },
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

  function toggleAttachment(id: string) {
    updateThread((current) => ({
      ...current,
      attachmentIds: current.attachmentIds.includes(id)
        ? current.attachmentIds.filter((selected) => selected !== id)
        : [...current.attachmentIds, id],
    }));
  }

  function importPdf() {
    const importKey = `import:${notebook.id}`;
    updateThread((current) => current.attachmentIds.includes(importedSamplePdf.id)
      ? current : { ...current, attachmentIds: [...current.attachmentIds, importedSamplePdf.id] });
    if (importStatus || timers.current.has(importKey)) return;
    setImports((items) => ({ ...items, [notebook.id]: "preparing" }));
    timers.current.set(importKey, window.setTimeout(() => {
      timers.current.delete(importKey);
      setImports((items) => ({ ...items, [notebook.id]: "ready" }));
    }, importDelay));
  }

  function openCitation(citation: Citation, opener: HTMLButtonElement) {
    setNotice(citation.page === undefined ? "This sample citation is unavailable. No other PDF was opened." : "");
    if (citation.page !== undefined) setReader({ pdf: fieldReportPdf, page: citation.page, opener });
  }

  function saveNote(message: Message) {
    const note = { id: message.id, title: `Saved from: ${conversation.title}`, message };
    setNotes((items) => {
      const current = items[notebook.id] ?? notebook.notes;
      if (current.some((item) => item.id === note.id)) return items;
      return { ...items, [notebook.id]: [...current, note] };
    });
    setNotice("Saved to this notebook’s Notes.");
  }

  return <>
    <Workspace notebooks={sampleNotebooks} notebookId={notebook.id} onNotebookChange={(id) => {
      setNotebookId(id); setNotice("");
    }} view={view} onViewChange={changeView} chatAvailable
      status={<p className="workspace-status" title="Fictional notebook. Changes reset on refresh.">
        <strong>Preview</strong><span> · fictional notebook</span>
      </p>}>
      {view === "chat" ? <Conversation key={notebook.id} title={conversation.title} conversations={notebook.conversations}
        conversationId={conversation.id} onConversationChange={(id) => {
          setConversationIds((items) => ({ ...items, [notebook.id]: id })); setNotice("");
        }}
        messages={thread.messages} draft={thread.draft} onDraftChange={(draft) => updateThread((current) => ({ ...current, draft }))}
        status={thread.status} onSend={send} onStop={stop} onCitation={openCitation}
        onSave={saveNote} savedIds={new Set(notebookNotes.map((note) => note.id))} notice={notice}
        attachments={{
          sources, selected: selectedSources, onToggle: toggleAttachment, onImport: importPdf,
          importLabel: "Import sample PDF",
        }} />
        : view === "notes" ? <>
          {notice ? <p role="status" className="workspace-notice">{notice}</p> : null}
          <Notes notes={notebookNotes} selectedNote={notebookNotes.find((note) => note.id === noteIds[notebook.id])}
            onNoteChange={(id) => setNoteIds((items) => ({ ...items, [notebook.id]: id }))} onCitation={openCitation} />
        </> : <section className="workspace-page">
          <header className="workspace-view-header"><h1>{view === "sources" ? "Sources" : "Find passages"}</h1></header>
          <div className="workspace-page__body">
            {view === "sources" && sources.length ? <ul className="ruled-list" aria-label="Sample PDFs">
              {sources.map((source) => {
                const pdf = source.id === fieldReportPdf.id ? fieldReportPdf
                  : source.id === importedSamplePdf.id ? importedSamplePdf : null;
                const ready = source.status === "ready";
                return <li className="preview-source" key={source.id}>
                  <Icon name="note" />
                  <div>
                    <h2 dir="auto">{source.title}</h2>
                    {source.status === "unavailable" ? <p>Needs extraction review</p> : null}
                    {source.status === "preparing" ? <Badge tone="warning">Preparing</Badge> : null}
                  </div>
                  {pdf ? <Button size="compact" disabled={!ready}
                    onClick={(event) => setReader({ pdf, page: 1, opener: event.currentTarget })}>Open PDF</Button> : null}
                </li>;
              })}
            </ul> : view === "find" && notebook.id === "coast" ? <ol className="ruled-list" aria-label="Sample search result">
              <li className="search-result">
                <header><h2>{fieldReportPdf.title}</h2><small>Current saved version</small></header>
                <div className="message-paragraph">
                  <p>The north pool cooled from 21 to 16 °C.</p>
                  <div className="message-links">
                    <PageTab page={2} aria-label={`Open ${fieldReportPdf.title}, page 2`}
                      onClick={(event) => setReader({ pdf: fieldReportPdf, page: 2, opener: event.currentTarget })} />
                  </div>
                </div>
              </li>
            </ol> : <p className="workspace-caption">No sample PDFs in this view.</p>}
          </div>
        </section>}
    </Workspace>
    {reader ? <Suspense fallback={<p role="status" className="workspace-notice">Loading PDF reader…</p>}>
      <PdfViewer sourceId={`preview-${notebook.id}-${reader.pdf.id}`} importId={reader.pdf.id} filename={reader.pdf.title} loadBytes={reader.pdf.loadBytes}
        initialPage={reader.page} opener={reader.opener} renderedPagePixelLimit={20_000_000} onClose={() => setReader(null)} />
    </Suspense> : null}
  </>;
}
