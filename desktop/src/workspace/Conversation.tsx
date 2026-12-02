import { useLayoutEffect, useRef } from "react";
import { Composer, type AttachmentPicker } from "./Composer";
import { Button, Icon, PageTab } from "./ui";

export interface Citation {
  id: string;
  title: string;
  page?: number;
}

export interface Message {
  id: string;
  role: "question" | "answer";
  paragraphs: readonly { text: string; citations?: readonly Citation[] }[];
  attachments?: readonly { id: string; title: string }[];
}

export function MessageContent({ message, onCitation }: {
  message: Message;
  onCitation: (citation: Citation, opener: HTMLButtonElement) => void;
}) {
  return <div className="message-content">
    {message.paragraphs.map((paragraph, index) => <div className="message-paragraph" key={index}>
      <p dir="auto">{paragraph.text}</p>
      {paragraph.citations?.length ? <div className="message-links">
        {paragraph.citations.map((citation) => <PageTab key={citation.id} page={citation.page} cited
          aria-label={citation.page === undefined ? `Citation unavailable: ${citation.title}`
            : `Open citation: ${citation.title}, page ${citation.page}`}
          onClick={(event) => onCitation(citation, event.currentTarget)} />)}
      </div> : null}
    </div>)}
  </div>;
}

export function Conversation({ title, conversations, conversationId, onConversationChange, messages, draft, onDraftChange,
  status, onSend, onStop, onCitation, onSave, savedIds, attachments, notice }: {
  title: string;
  conversations: readonly { id: string; title: string }[];
  conversationId: string;
  onConversationChange: (id: string) => void;
  messages: readonly Message[];
  draft: string;
  onDraftChange: (value: string) => void;
  status: "idle" | "waiting" | "stopped";
  onSend: () => void;
  onStop: () => void;
  onCitation: (citation: Citation, opener: HTMLButtonElement) => void;
  onSave: (message: Message) => void;
  savedIds: ReadonlySet<string>;
  attachments: AttachmentPicker;
  notice?: string;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const atEnd = useRef(false);
  const shownConversation = useRef("");

  useLayoutEffect(() => {
    const area = scroller.current;
    if (!area) return;
    if (shownConversation.current !== conversationId) {
      area.scrollTop = 0;
      shownConversation.current = conversationId;
      atEnd.current = area.scrollHeight <= area.clientHeight;
    } else if (atEnd.current) {
      area.scrollTop = area.scrollHeight;
    }
  }, [conversationId, messages, status]);

  return <section className="conversation" aria-label="Conversation">
    <header className="workspace-view-header">
      <h1 className="conversation-switcher" aria-label={title} title={title}>
        <span aria-hidden="true" dir="auto">{title}</span>
        <Icon name="chevron" />
        <select aria-label="Switch conversation" dir="auto" value={conversationId}
          onChange={(event) => onConversationChange(event.currentTarget.value)}>
          {conversations.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
        </select>
      </h1>
    </header>
    <div className="conversation-scroll" ref={scroller} onScroll={(event) => {
      const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
      atEnd.current = scrollHeight - scrollTop - clientHeight < 32;
    }}>
      <div className="conversation-measure">
        {messages.map((message) => <article key={message.id} className={`conversation-message conversation-message--${message.role}`}
          aria-label={message.role === "question" ? "Your message" : "Corpi reply"}>
          <div className="message-author">{message.role === "question" ? "You" : "Corpi"}</div>
          <MessageContent message={message} onCitation={onCitation} />
          {message.attachments?.length ? <ul className="composer-files" aria-label="Attached PDFs">
            {message.attachments.map((source) => <li key={source.id}><Icon name="note" /> <bdi>{source.title}</bdi></li>)}
          </ul> : null}
          {message.role === "answer" ? <Button variant="quiet" disabled={savedIds.has(message.id)} onClick={() => onSave(message)}>
            <Icon name={savedIds.has(message.id) ? "check" : "bookmark"} /> {savedIds.has(message.id) ? "Saved to Notes" : "Save to Notes"}
          </Button> : null}
        </article>)}
        {status === "waiting" ? <p className="conversation-status" role="status">Waiting for a reply…</p> : null}
        {status === "stopped" ? <p className="conversation-status" role="status">Reply stopped.</p> : null}
      </div>
    </div>
    <div className="conversation-bottom">
      {notice ? <p className="conversation-status" role="status">{notice}</p> : null}
      <Composer key={conversationId} draft={draft} onDraftChange={onDraftChange} attachments={attachments}
        waiting={status === "waiting"} onSend={() => { atEnd.current = true; onSend(); }} onStop={onStop} />
    </div>
  </section>;
}

export interface Note {
  id: string;
  title: string;
  message: Message;
}

export function Notes({ notes, selectedNote, onNoteChange, onCitation }: {
  notes: readonly Note[];
  selectedNote?: Note;
  onNoteChange: (id: string) => void;
  onCitation: (citation: Citation, opener: HTMLButtonElement) => void;
}) {
  return <section className="workspace-page">
    <header className="workspace-view-header">
      <h1>Notes</h1>
    </header>
    <div className="workspace-page__body">
      {notes.length ? <ul className="notes-list ruled-list" aria-label="Saved notes">
        {notes.map((note) => <li key={note.id}><button type="button" data-ui="note-row"
          aria-pressed={selectedNote?.id === note.id} onClick={() => onNoteChange(note.id)}>
          <Icon name="bookmark" /> <bdi>{note.title}</bdi>
        </button></li>)}
      </ul> : <p className="workspace-caption">Save an answer from a conversation to keep it here.</p>}
      {selectedNote ? <article className="saved-note">
        <h2 dir="auto">{selectedNote.title}</h2>
        <MessageContent message={selectedNote.message} onCitation={onCitation} />
      </article> : null}
    </div>
  </section>;
}
