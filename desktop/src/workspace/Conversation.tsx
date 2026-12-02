import { useLayoutEffect, useRef } from "react";
import { Composer, type AttachmentPicker } from "./Composer";
import { Button, CorpiMark, Icon, PageTab } from "./ui";

export interface Citation {
  id: string;
  title: string;
  page?: number;
}

export interface Message {
  id: string;
  role: "question" | "answer";
  paragraphs: readonly { text: string; lead?: string; citations?: readonly Citation[] }[];
  attachments?: readonly { id: string; title: string }[];
}

function CitationTab({ citation, onOpen, cited = true, showTitle = false }: {
  citation: Citation;
  cited?: boolean;
  showTitle?: boolean;
  onOpen: (citation: Citation, opener: HTMLButtonElement) => void;
}) {
  return <PageTab page={citation.page} cited={cited} reference={showTitle ? citation.title : undefined}
    aria-label={citation.page === undefined ? `Citation unavailable: ${citation.title}`
      : `Open citation: ${citation.title}, page ${citation.page}`}
    onClick={(event) => onOpen(citation, event.currentTarget)} />;
}

function MessageContent({ message, onCitation, cited = true }: {
  message: Message;
  onCitation: (citation: Citation, opener: HTMLButtonElement) => void;
  cited?: boolean;
}) {
  return <div className="message-content">
    {message.paragraphs.map((paragraph, index) => <div className="message-paragraph" key={index}>
      <p dir="auto">{paragraph.lead ? <><strong>{paragraph.lead}</strong>{" "}</> : null}{paragraph.text}</p>
      {paragraph.citations?.length ? <div className="message-links">
        {paragraph.citations.map((citation) => <CitationTab key={citation.id} citation={citation}
          onOpen={onCitation} cited={cited} showTitle />)}
      </div> : null}
    </div>)}
  </div>;
}

function ReplySources({ message, onCitation }: {
  message: Message;
  onCitation: (citation: Citation, opener: HTMLButtonElement) => void;
}) {
  const citations = [...new Map(message.paragraphs.flatMap(
    (paragraph) => (paragraph.citations ?? []).map((citation) => [citation.id, citation] as const),
  )).values()];
  if (!citations.length) return null;
  return <details className="reply-sources workspace-disclosure">
    <summary>Sources for this reply <span>{citations.length}</span></summary>
    <ul className="ruled-list" aria-label="Sources for this reply">
      {citations.map((citation) => <li key={citation.id}>
        <bdi>{citation.title}</bdi>
        <CitationTab citation={citation} onOpen={onCitation} />
      </li>)}
    </ul>
  </details>;
}

export function Conversation({ title, conversations, conversationId, onConversationChange, messages, draft, onDraftChange,
  status, onSend, onStop, onCitation, onSave, onOpenNote, savedIds, attachments, notice }: {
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
  onOpenNote: (messageId: string) => void;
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
    <header className="workspace-view-header conversation-header">
      <div>
        <span className="workspace-eyebrow">Conversation</span>
        <h1 className="conversation-switcher" aria-label={title} title={title}>
          <span aria-hidden="true" dir="auto">{title}</span>
          <Icon name="chevron" />
          <select aria-label="Switch conversation" dir="auto" value={conversationId}
            onChange={(event) => onConversationChange(event.currentTarget.value)}>
            {conversations.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
          </select>
        </h1>
      </div>
    </header>
    <div className="conversation-scroll" ref={scroller} onScroll={(event) => {
      const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
      atEnd.current = scrollHeight - scrollTop - clientHeight < 32;
    }}>
      <div className="conversation-measure">
        {messages.map((message) => {
          const isSaved = savedIds.has(message.id);
          return <article key={message.id} className={`conversation-message conversation-message--${message.role}`}
            aria-label={message.role === "question" ? "Your message" : "Corpi reply"}>
            <div className="message-author">{message.role === "answer" ? <CorpiMark /> : null}
              {message.role === "question" ? "You" : "Corpi"}
            </div>
            <MessageContent message={message} onCitation={onCitation} />
            {message.attachments?.length ? <ul className="composer-files" aria-label="Attached PDFs">
              {message.attachments.map((source) => <li key={source.id}><Icon name="note" /> <bdi>{source.title}</bdi></li>)}
            </ul> : null}
            {message.role === "answer" ? <div className="reply-actions">
              <ReplySources message={message} onCitation={onCitation} />
              <Button className="reply-note" size="compact" variant="quiet" data-saved={isSaved}
                onClick={() => isSaved ? onOpenNote(message.id) : onSave(message)}>
                <Icon name="bookmark" /> {isSaved ? "View saved note" : "Save to Notes"}
              </Button>
            </div> : null}
          </article>;
        })}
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
  fromConversation?: string;
  message: Message;
}

export function Notes({ notes, focusedNoteId, onCitation }: {
  notes: readonly Note[];
  focusedNoteId?: string;
  onCitation: (citation: Citation, opener: HTMLButtonElement) => void;
}) {
  const target = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    if (!target.current) return;
    target.current.scrollIntoView({ block: "nearest", inline: "nearest" });
    target.current.focus({ preventScroll: true });
  }, [focusedNoteId]);
  const saved = notes.filter((note) => note.fromConversation).length;
  return <section className="workspace-page notes-view" aria-label="Notes">
    <header className="workspace-view-header">
      <div><h1>Notes</h1>
        {notes.length ? <p className="summary-detail">{notes.length} {notes.length === 1 ? "note" : "notes"}
          {saved ? ` · ${saved} saved from chat` : ""}</p> : null}
      </div>
    </header>
    <div className="workspace-page__body">
      {notes.length ? <ul className="notes-list" aria-label="Notebook notes">
        {notes.map((note) => <li key={note.id} data-saved={Boolean(note.fromConversation)}>
          <article className="notebook-note">
            <header className="notebook-note__heading">
              <span className="notebook-note__kind"><Icon name={note.fromConversation ? "chat" : "bookmark"} />
                {note.fromConversation ? "From chat" : "Personal note"}
              </span>
              <h2 dir="auto" tabIndex={-1} ref={note.id === focusedNoteId ? target : undefined}>{note.title}</h2>
              {note.fromConversation && note.title !== note.fromConversation ? (
                <p className="notebook-note__origin">Saved from “<bdi>{note.fromConversation}</bdi>”</p>
              ) : null}
            </header>
            <div className="notebook-note__body">
              <MessageContent message={note.message} onCitation={onCitation} cited={Boolean(note.fromConversation)} />
            </div>
          </article>
        </li>)}
      </ul> : <p className="workspace-caption">Save an answer from a conversation to keep it here.</p>}
    </div>
  </section>;
}
