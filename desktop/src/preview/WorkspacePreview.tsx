import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Conversation, Notes, type Citation, type Message, type Note } from "../workspace/Conversation";
import { IndexGroup, PdfGlyph, SourceState } from "../workspace/SourceIndex";
import { Workspace } from "../workspace/Workspace";
import type { WorkspaceView } from "../workspace/Workspace";
import { Button, Icon, PageTab } from "../workspace/ui";
import { citationPdfs, coastalSources, fieldCitation, importedSamplePdf, sampleMatches, sampleNotebooks, type PreviewPdf, type PreviewSource } from "./fixtures";

const PdfViewer = lazy(() => import("../components/PdfViewer").then(({ PdfViewer }) => ({ default: PdfViewer })));

interface Thread {
  draft: string;
  attachmentIds: readonly string[];
  messages: readonly Message[];
  status: "idle" | "waiting" | "stopped";
}

const replyDelay = 2400;
const importDelay = 1800;

export function WorkspacePreview() {
  const [notebookId, setNotebookId] = useState(sampleNotebooks[0].id);
  const [views, setViews] = useState<Record<string, WorkspaceView>>({});
  const [conversationIds, setConversationIds] = useState<Record<string, string>>({});
  const [threads, setThreads] = useState<Record<string, Thread>>({});
  const [imports, setImports] = useState<Record<string, "preparing" | "ready">>({});
  const [notes, setNotes] = useState<Record<string, Note[]>>({});
  const [focusedNoteId, setFocusedNoteId] = useState<string>();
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
  const sources: PreviewSource[] = notebook.id === "coast" ? [...coastalSources] : [];
  if (importStatus) sources.push({
    id: importedSamplePdf.id, title: importedSamplePdf.title, status: importStatus,
    pdf: importedSamplePdf, detail: importStatus === "ready" ? "2 pages · Sample import" : "Finishing search preparation",
  });
  const selectedSources = sources.filter((source) => thread.attachmentIds.includes(source.id));
  const needsAttention = sources.filter((source) => source.status === "unavailable");
  const readySources = sources.filter((source) => source.status === "ready");
  const sourceGroups = [
    { label: "Needs attention", rows: needsAttention },
    { label: "In progress", rows: sources.filter((source) => source.status === "preparing") },
    { label: "Ready", rows: readySources },
  ];

  useEffect(() => {
    const pending = timers.current;
    return () => { pending.forEach(window.clearTimeout); pending.clear(); };
  }, []);

  function changeView(next: WorkspaceView) {
    setViews((items) => ({ ...items, [notebook.id]: next }));
    setNotice("");
    setFocusedNoteId(undefined);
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

  function importPdf(attach: boolean) {
    const importKey = `import:${notebook.id}`;
    if (attach) updateThread((current) => current.attachmentIds.includes(importedSamplePdf.id)
      ? current : { ...current, attachmentIds: [...current.attachmentIds, importedSamplePdf.id] });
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
    setNotice("");
    setReader({ pdf, page: citation.page, opener });
  }

  function saveNote(message: Message) {
    const note = { id: message.id, title: conversation.title, fromConversation: conversation.title, message };
    setNotes((items) => {
      const current = items[notebook.id] ?? notebook.notes;
      if (current.some((item) => item.id === note.id)) return items;
      return { ...items, [notebook.id]: [...current, note] };
    });
  }

  return <>
    <Workspace notebooks={sampleNotebooks} notebookId={notebook.id} onNotebookChange={(id) => {
      setNotebookId(id); setNotice(""); setFocusedNoteId(undefined);
    }} view={view} onViewChange={changeView} chatAvailable sourceCount={sources.length} noteCount={notebookNotes.length}
      status={<p className="workspace-status" title="Fictional notebook. Changes reset on refresh.">
        <strong>Preview</strong><span> · fictional notebook</span>
      </p>}>
      {view === "chat" ? <Conversation key={notebook.id} title={conversation.title} conversations={notebook.conversations}
        conversationId={conversation.id} onConversationChange={(id) => {
          setConversationIds((items) => ({ ...items, [notebook.id]: id })); setNotice("");
        }}
        messages={thread.messages} draft={thread.draft} onDraftChange={(draft) => updateThread((current) => ({ ...current, draft }))}
        status={thread.status} onSend={send} onStop={stop} onCitation={openCitation}
        onSave={saveNote} onOpenNote={(id) => { changeView("notes"); setFocusedNoteId(id); }}
        savedIds={new Set(notebookNotes.map((note) => note.id))} notice={notice}
        attachments={{
          sources, selected: selectedSources, onToggle: toggleAttachment, onImport: () => importPdf(true),
          importLabel: "Import sample PDF",
        }} />
        : view === "notes" ? <>
          {notice ? <p role="status" className="workspace-notice">{notice}</p> : null}
          <Notes notes={notebookNotes} focusedNoteId={focusedNoteId} onCitation={openCitation} />
        </> : view === "sources" ? <section className="workspace-page" aria-label="Sources">
          <header className="workspace-view-header">
            <h1>{sources.length ? `${sources.length} ${sources.length === 1 ? "PDF" : "PDFs"}` : "Sources"}
              {readySources.length ? <span className="summary-detail"> · {readySources.length} ready to search</span> : null}
              {needsAttention.length ? <span className="summary-detail"> · {needsAttention.length} need attention</span> : null}
            </h1>
            <Button variant="primary" onClick={() => importPdf(false)} disabled={Boolean(importStatus)}>
              <Icon name="plus" /> Add sample PDF
            </Button>
          </header>
          <div className="workspace-page__body">
            {sourceGroups.filter(({ rows }) => rows.length).map(({ label, rows }) => <IndexGroup key={label} label={label} count={rows.length}>
              <ul className="ruled-list" aria-label={`${label} sample PDFs`}>
                {rows.map((source) => <li className="source-row" key={source.id}>
                  <PdfGlyph />
                  <div className="source-row__text">
                    <h3><bdi>{source.title}</bdi></h3>
                    <p>{source.detail}</p>
                  </div>
                  <div className="source-row__end">
                    <SourceState tone={source.status === "ready" ? "ready" : source.status === "preparing" ? "working" : "attention"}>
                      {source.status === "unavailable" ? source.issue : source.status === "ready" ? "Ready" : "Preparing"}
                    </SourceState>
                    {source.status === "ready" ? <Button variant="quiet" size="icon" aria-label={`Open ${source.title}`} title="Open PDF"
                      onClick={(event) => setReader({ pdf: source.pdf, page: 1, opener: event.currentTarget })}>
                      <Icon name="read" />
                    </Button> : null}
                  </div>
                </li>)}
              </ul>
            </IndexGroup>)}
            {!sources.length ? <p className="workspace-caption">No sample PDFs yet.</p> : null}
          </div>
        </section> : <section className="workspace-page notebook-search" aria-label="Find passages">
          <header className="workspace-view-header"><h1>Sample passages</h1></header>
          <div className="workspace-page__body">
            {notebook.id === "coast" ? <ol className="ruled-list search-results" aria-label="Sample search results">
              {sampleMatches.map(({ citation, text }) => (
                <li className="search-result" key={citation.id}>
                  <header><h2>{citation.title}</h2><small>Current saved version</small></header>
                  <div className="message-paragraph">
                    <p>{text}</p>
                    <div className="message-links">
                      <PageTab page={citation.page} aria-label={`Open ${citation.title}, page ${citation.page}`}
                        onClick={(event) => openCitation(citation, event.currentTarget)} />
                    </div>
                  </div>
                </li>
              ))}
            </ol> : <p className="workspace-caption">No sample passages in this notebook.</p>}
          </div>
        </section>}
    </Workspace>
    {reader ? <Suspense fallback={<p role="status" className="workspace-notice">Loading PDF reader…</p>}>
      <PdfViewer sourceId={`preview-${notebook.id}-${reader.pdf.id}`} importId={reader.pdf.id} filename={reader.pdf.title} loadBytes={reader.pdf.loadBytes}
        initialPage={reader.page} opener={reader.opener} renderedPagePixelLimit={20_000_000} onClose={() => setReader(null)} />
    </Suspense> : null}
  </>;
}
