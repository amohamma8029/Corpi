import { useId, useLayoutEffect, useRef, useState } from "react";
import { MessageContent, type CitationAttachments, type Message, type OpenCitation } from "./ChatEvidence";
import { ChatIcon } from "./ChatIcons";
import { ChatNotes, type Note } from "./ChatNotes";
import { Composer, type AttachmentPicker } from "./Composer";
import type { ComposerModels } from "./ComposerModel";
import { Button, CorpiMark, Icon } from "./ui";
import "./chat.css";

export type { Citation, Message } from "./ChatEvidence";
export type { Note } from "./ChatNotes";

export function Conversation({ title, conversations, conversationId, onConversationChange, messages, draft, onDraftChange,
  status, onSend, onStop, onCitation, notes, notesOpen, onNotesOpenChange, onNoteSavedChange, attachments, models, notice }: {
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
  onCitation: OpenCitation;
  notes: readonly Note[];
  notesOpen: boolean;
  onNotesOpenChange: (open: boolean) => void;
  onNoteSavedChange: (note: Note, saved: boolean) => void;
  attachments: AttachmentPicker;
  models?: ComposerModels;
  notice?: string;
}) {
  const notesId = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const focusNotesSearch = useRef(false);
  const scroller = useRef<HTMLDivElement>(null);
  const atEnd = useRef(false);
  const shownConversation = useRef("");
  const scrollPositions = useRef(new Map<string, number>());
  const answerTarget = useRef<string>(null);
  const [selectedNote, setSelectedNote] = useState<Note>();
  const [copyMessage, setCopyMessage] = useState<Message>();
  const copyOpener = useRef<HTMLButtonElement>(null);
  const copyDialog = useRef<HTMLDialogElement>(null);
  const copyField = useRef<HTMLTextAreaElement>(null);
  const savedNotes = new Map(notes.map((note) => [note.id, note]));
  const [announcement, setAnnouncement] = useState("");
  const draftSources: CitationAttachments = {
    sources: attachments.sources,
    selected: attachments.selected,
    onAttach: (source) => {
      attachments.onSelectionChange(source.id, true);
      setAnnouncement(`${source.title} added to draft.`);
      editor.current?.focus({ preventScroll: true });
    },
  };

  useLayoutEffect(() => {
    const area = scroller.current;
    if (!area) return;
    if (shownConversation.current !== conversationId) {
      area.scrollTop = scrollPositions.current.get(conversationId) ?? 0;
      shownConversation.current = conversationId;
      atEnd.current = area.scrollHeight - area.scrollTop <= area.clientHeight + 1;
    } else if (atEnd.current && !answerTarget.current) {
      area.scrollTop = area.scrollHeight;
    }
    if (answerTarget.current) {
      const answer = Array.from(area.querySelectorAll<HTMLElement>("[data-message-id]"))
        .find((article) => article.dataset.messageId === answerTarget.current);
      answerTarget.current = null;
      if (answer) {
        answer.scrollIntoView({ block: "nearest", inline: "nearest" });
        answer.focus({ preventScroll: true });
      } else toggle.current?.focus({ preventScroll: true });
    }
  }, [conversationId, messages, status, notesOpen]);

  useLayoutEffect(() => {
    if (notesOpen && focusNotesSearch.current) {
      focusNotesSearch.current = false;
      search.current?.focus({ preventScroll: true });
    }
  }, [notesOpen]);

  useLayoutEffect(() => {
    if (!copyMessage || !copyDialog.current) return;
    copyDialog.current.showModal();
    copyField.current?.focus();
    copyField.current?.select();
  }, [copyMessage]);

  function closeNotes() {
    setSelectedNote(undefined);
    onNotesOpenChange(false);
    toggle.current?.focus({ preventScroll: true });
  }

  function switchConversation(id: string) {
    if (scroller.current) scrollPositions.current.set(conversationId, scroller.current.scrollTop);
    setAnnouncement("");
    onConversationChange(id);
  }

  function returnToAnswer(note: Note) {
    if (!note.origin) return;
    answerTarget.current = note.message.id;
    setSelectedNote(undefined);
    onNotesOpenChange(false);
    if (note.origin.id !== conversationId) switchConversation(note.origin.id);
  }

  function closeCopyDialog() {
    copyDialog.current?.close();
    setCopyMessage(undefined);
    copyOpener.current?.focus({ preventScroll: true });
  }

  return <section className="notebook-chat" aria-label="Conversation" data-notes-open={notesOpen}>
    <header className="notebook-chat__header">
      <h1 className="notebook-chat__subject" title={title}>
        <span dir="auto">{title}</span>
        {conversations.length > 1 ? <>
          <Icon name="chevron" />
          <select aria-label="Switch conversation" dir="auto" value={conversationId}
            onChange={(event) => switchConversation(event.currentTarget.value)}>
            {conversations.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
          </select>
        </> : null}
      </h1>
      <Button ref={toggle} className="notebook-chat__notes-toggle" variant="quiet" size="icon" title="Notes"
        aria-label="Notes" aria-expanded={notesOpen} aria-controls={notesOpen ? notesId : undefined}
        onClick={() => {
          if (notesOpen) closeNotes();
          else {
            focusNotesSearch.current = true;
            onNotesOpenChange(true);
          }
        }}>
        <ChatIcon name="pane" />
      </Button>
    </header>
    <div className="notebook-chat__scroll" ref={scroller} role="region" aria-label="Messages" tabIndex={0} onScroll={(event) => {
      const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
      atEnd.current = scrollHeight - scrollTop - clientHeight < 32;
      scrollPositions.current.set(conversationId, scrollTop);
    }}>
      <div className="notebook-chat__messages">
        {messages.map((message) => {
          const saved = savedNotes.get(message.id);
          return <article key={message.id} className={`chat-message chat-message--${message.role}`}
            aria-label={message.role === "question" ? "Your message" : "Corpi reply"}
            data-message-id={message.id} tabIndex={message.role === "answer" ? -1 : undefined}>
            <div className="chat-message__author">{message.role === "answer" ? <CorpiMark /> : null}
              {message.role === "question" ? "You" : "Corpi"}
            </div>
            <MessageContent message={message} onCitation={onCitation} draftSources={draftSources} />
            {message.attachments?.length ? <ul className="chat-files" aria-label="Attached PDFs">
              {message.attachments.map((source) => <li key={source.id}><Icon name="note" /> <bdi>{source.title}</bdi></li>)}
            </ul> : null}
            {message.role === "answer" ? <div className="chat-message__actions">
              <Button className="chat-bookmark" variant="quiet" size="icon" data-saved={Boolean(saved)}
                aria-label={saved ? "View saved note" : "Save to Notes"} title={saved ? "View saved note" : "Save to Notes"}
                onClick={() => {
                  if (saved) {
                    setSelectedNote(saved);
                    onNotesOpenChange(true);
                  } else {
                    onNoteSavedChange({ id: message.id, title, origin: { id: conversationId, title }, message }, true);
                    setAnnouncement("Saved to Notes.");
                  }
                }}>
                <Icon name="bookmark" />
              </Button>
              <Button variant="quiet" size="icon" aria-label="Copy answer" title="Copy answer" onClick={(event) => {
                copyOpener.current = event.currentTarget;
                setCopyMessage(message);
              }}><ChatIcon name="copy" /></Button>
            </div> : null}
          </article>;
        })}
        {!messages.length ? <p className="chat-status">Start a conversation with your notebook.</p> : null}
        {status === "waiting" ? <p className="chat-status" role="status">Waiting for a reply…</p> : null}
        {status === "stopped" ? <p className="chat-status" role="status">Reply stopped.</p> : null}
      </div>
    </div>
    <div className="notebook-chat__bottom">
      {notice ? <p className="chat-status chat-status--notice" role="status">{notice}</p> : null}
      <p className="visually-hidden" role="status">{announcement}</p>
      <Composer key={conversationId} editor={editor} draft={draft} onDraftChange={onDraftChange} attachments={attachments} models={models}
        waiting={status === "waiting"} onSend={() => { atEnd.current = true; onSend(); }} onStop={onStop} />
    </div>
    {notesOpen ? <ChatNotes id={notesId} notes={notes} selected={selectedNote} onSelect={setSelectedNote} onCitation={onCitation}
      search={search} draftSources={draftSources}
      onSavedChange={(note, saved) => { setAnnouncement(""); onNoteSavedChange(note, saved); }}
      onReturn={returnToAnswer} onClose={closeNotes} /> : null}
    {copyMessage ? <dialog ref={copyDialog} className="chat-copy" aria-label="Copy answer" onCancel={(event) => {
      event.preventDefault();
      closeCopyDialog();
    }}>
      <header><h2>Copy answer</h2><Button variant="quiet" size="icon" aria-label="Close copy answer"
        onClick={closeCopyDialog}><Icon name="close" /></Button></header>
      <p>The answer is selected. Use your device’s copy shortcut to copy it.</p>
      <textarea ref={copyField} aria-label="Answer text" readOnly rows={7} dir="auto"
        value={copyMessage.paragraphs.map(({ lead, text }) => lead ? `${lead} ${text}` : text).join("\n\n")} />
    </dialog> : null}
  </section>;
}
