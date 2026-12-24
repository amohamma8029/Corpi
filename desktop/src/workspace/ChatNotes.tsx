import { useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { MessageContent, type CitationAttachments, type Message, type OpenCitation } from "./ChatEvidence";
import { ChatIcon } from "./ChatIcons";
import { Button, Icon } from "./ui";

export interface Note {
  id: string;
  title: string;
  origin?: { id: string; title: string };
  message: Message;
}

export function ChatNotes({ id, notes, selected, onSelect, onCitation, draftSources, onSavedChange, onReturn, onClose, search }: {
  id: string;
  notes: readonly Note[];
  selected: Note | undefined;
  onSelect: (note: Note | undefined) => void;
  onCitation: OpenCitation;
  draftSources: CitationAttachments;
  onSavedChange: (note: Note, saved: boolean) => void;
  onReturn: (note: Note) => void;
  onClose: () => void;
  search: RefObject<HTMLInputElement | null>;
}) {
  const headingId = useId();
  const [query, setQuery] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const lastListScroll = useRef(0);
  const listOpener = useRef<string>(null);
  const term = query.trim().toLocaleLowerCase();
  const results = notes.filter((note) => [note.title, note.origin?.title, ...note.message.paragraphs.flatMap(
    ({ lead, text, citations }) => [lead, text, ...(citations ?? []).map((citation) => citation.title)],
  )].some((text) => text?.toLocaleLowerCase().includes(term)));
  const saved = selected ? notes.some((note) => note.id === selected.id) : false;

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
      <h2 id={headingId}>Notes <span>({notes.length})</span></h2>
      <Button variant="quiet" size="icon" aria-label="Close notes" title="Close notes" onClick={onClose}>
        <Icon name="close" />
      </Button>
    </header>
    <div className="chat-notes__scroll" ref={scroller}>
      {selected ? <article className="chat-note">
        <div className="chat-note__tools">
          <Button variant="quiet" size="compact" onClick={() => {
            listOpener.current = selected.id;
            onSelect(undefined);
          }}><ChatIcon name="back" /> All notes</Button>
          <Button variant="quiet" size="icon" className="chat-bookmark" data-saved={saved}
            aria-label={saved ? "Remove note" : "Restore note"} title={saved ? "Remove note" : "Restore note"}
            onClick={() => onSavedChange(selected, !saved)}>
            <Icon name="bookmark" />
          </Button>
        </div>
        <h3 ref={heading} tabIndex={-1} dir="auto">{selected.title}</h3>
        <p className="chat-note__origin">{selected.origin ? <>Saved from <bdi>{selected.origin.title}</bdi></> : "Example note"}</p>
        {!saved ? <p className="chat-note__origin" role="status">Note removed.</p> : null}
        <MessageContent key={selected.id} message={selected.message} onCitation={onCitation} draftSources={draftSources} />
        {selected.origin ? <Button variant="quiet" size="compact" className="chat-note__return" onClick={() => onReturn(selected)}>
          <Icon name="chat" /> Show answer in Chat
        </Button> : null}
      </article> : <>
        <label className="chat-notes__search">
          <Icon name="search" />
          <input type="search" ref={search} aria-label="Search notes" placeholder="Search notes" dir="auto"
            value={query} onChange={(event) => { setQuery(event.currentTarget.value); }} />
        </label>
        {results.length ? <ul className="chat-notes__list" aria-label="Notebook notes">
          {results.map((note) => <li key={note.id}>
            <button type="button" data-ui="note-choice" data-note-id={note.id} onClick={() => {
              lastListScroll.current = scroller.current?.scrollTop ?? 0;
              onSelect(note);
            }}>
              <strong dir="auto">{note.title}</strong>
              <span className="chat-notes__excerpt" dir="auto">{note.message.paragraphs[0]?.lead ?? note.message.paragraphs[0]?.text}</span>
              {!note.origin ? <small>Example note</small> : null}
            </button>
          </li>)}
        </ul> : <p className="chat-note__origin" role="status">
          {term ? "No notes match this search." : "Save a reply to keep it here."}
        </p>}
      </>}
    </div>
  </aside>;
}
