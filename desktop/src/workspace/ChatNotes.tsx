import { useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { MessageContent, type Message, type OpenCitation } from "./ChatEvidence";
import { ChatIcon } from "./ChatIcons";
import { Button, Icon } from "./ui";

export interface Note {
  id: string;
  title: string;
  example?: boolean;
  origin?: { id: string; title: string };
  message?: Message;
  savedAt?: string;
}

export function ChatNotes({ id, notes, selected, onSelect, onCitation, onSavedChange, onReturn, onClose, search, loading, error }: {
  id: string;
  notes: readonly Note[];
  selected: Note | undefined;
  onSelect: (note: Note | undefined) => void;
  onCitation: OpenCitation;
  onSavedChange?: (note: Note, saved: boolean) => void;
  onReturn: (note: Note) => void;
  onClose: () => void;
  search: RefObject<HTMLInputElement | null>;
  loading?: boolean;
  error?: string | null;
}) {
  const headingId = useId();
  const [query, setQuery] = useState("");
  const [lastReadId, setLastReadId] = useState<string>();
  const heading = useRef<HTMLHeadingElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const lastListScroll = useRef(0);
  const listOpener = useRef<string>(null);
  const term = query.trim().toLocaleLowerCase();
  const results = notes.filter((note) => [note.title, note.origin?.title, note.savedAt, ...(note.message?.paragraphs ?? []).flatMap(
    ({ lead, text, citations }) => [lead, text, ...(citations ?? []).map((citation) => citation.title)],
  )].some((text) => text?.toLocaleLowerCase().includes(term)));
  const saved = selected ? notes.some((note) => note.id === selected.id) : false;
  const currentNoteId = notes.find((note) => note.id === lastReadId)?.id ?? notes[0]?.id;

  useLayoutEffect(() => {
    if (selected) {
      if (scroller.current) scroller.current.scrollTop = 0;
      heading.current?.focus({ preventScroll: true });
    } else if (listOpener.current) {
      const opener = Array.from(scroller.current?.querySelectorAll<HTMLButtonElement>("[data-note-id]") ?? [])
        .find((button) => button.dataset.noteId === listOpener.current);
      if (scroller.current) scroller.current.scrollTop = lastListScroll.current;
      (opener ?? search.current)?.focus({ preventScroll: true });
      listOpener.current = null;
    }
  }, [selected, search]);

  return <aside className="chat-notes" id={id} aria-labelledby={headingId} onKeyDown={(event) => {
    if (event.key === "Escape") { event.stopPropagation(); onClose(); }
  }}>
    <header className="chat-notes__header">
      <h2 id={headingId}>Notebook notes <span>{notes.length}</span></h2>
    </header>
    <div className="chat-notes__scroll" ref={scroller}>
      {error ? <p className="chat-status chat-status--notice" role="alert">{error}</p> : null}
      {loading ? <p className="chat-status" role="status">Loading saved notes…</p> : null}
      {selected ? <article className="chat-note">
        <div className="chat-note__tools">
          <Button variant="quiet" size="compact" onClick={() => {
            listOpener.current = selected.id;
            setLastReadId(selected.id);
            onSelect(undefined);
          }}><ChatIcon name="back" /> All notes</Button>
          {onSavedChange ? <Button variant="quiet" size="icon" className="chat-bookmark" data-saved={saved}
            aria-label={saved ? "Remove note" : "Restore note"} title={saved ? "Remove note" : "Restore note"}
            onClick={() => onSavedChange(selected, !saved)}>
            <Icon name="bookmark" />
          </Button> : null}
        </div>
        <h3 ref={heading} tabIndex={-1} dir="auto">{selected.title}</h3>
        {selected.origin ? <p className="chat-note__origin">Saved from <bdi>{selected.origin.title}</bdi></p>
          : selected.example ? <p className="chat-note__origin">Sample note</p> : null}
        {!saved && onSavedChange ? <p className="chat-note__origin" role="status">Note removed.</p> : null}
        {selected.message ? <MessageContent key={selected.id} message={selected.message} onCitation={onCitation} /> : null}
        {selected.origin && selected.message ? <Button variant="quiet" size="compact" className="chat-note__return" onClick={() => onReturn(selected)}>
          <Icon name="chat" /> Show answer in Chat
        </Button> : null}
      </article> : <>
        <input className="chat-notes__search" type="search" ref={search} aria-label="Find a note" placeholder="Find a note" dir="auto"
          value={query} onChange={(event) => setQuery(event.currentTarget.value)} />
        {results.length ? <ul className="chat-notes__list" aria-label="Notebook notes">
          {results.map((note) => <li key={note.id}>
            <button type="button" data-ui="note-choice" data-note-id={note.id}
              aria-current={note.id === currentNoteId || undefined} onClick={() => {
              lastListScroll.current = scroller.current?.scrollTop ?? 0;
              onSelect(note);
            }}>
              <strong dir="auto">{note.title}</strong>
              {note.example ? <span className="chat-notes__sample">Sample note</span> : null}
              <small className="chat-notes__excerpt" dir="auto">{note.message?.paragraphs[0]?.text ?? note.savedAt}</small>
            </button>
          </li>)}
        </ul> : !loading && !error ? <p className="chat-note__origin" role="status">
          {term ? "No notes match this search." : onSavedChange ? "Save a reply to keep it here." : "No saved notes yet."}
        </p> : null}
      </>}
    </div>
  </aside>;
}
