import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { MessageContent, type Message, type OpenCitation } from "./ChatEvidence";
import { ChatBookAvatar, ChatIcon } from "./ChatIcons";
import { CopyAnswer } from "./CopyAnswer";
import { ChatNotes, type Note } from "./ChatNotes";
import { Composer, type AttachmentPicker } from "./Composer";
import type { ComposerModels } from "./ComposerModel";
import { Button, Icon } from "./ui";
import "./chat.css";

export type { Citation, Message } from "./ChatEvidence";
export type { Note } from "./ChatNotes";

export function Conversation({ title, conversations, conversationId, onConversationChange, messages, draft, onDraftChange,
  status, onSend, onStop, onCitation, notes, notesOpen, onNotesOpenChange, onNoteSavedChange, attachments, models, notice,
  active = true, positions, controls, emptyMessage, sendDisabled, composerTools,
  stopDisabled, messageActions, waitingText = "Waiting for a reply…", providerSettings, maxDraftLength,
  loadingHistory = false, noteAction, noteSelection, onNoteOrigin }: {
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
  onNoteSavedChange?: (note: Note, saved: boolean) => void;
  attachments: AttachmentPicker;
  models?: ComposerModels;
  notice?: string;
  active?: boolean;
  positions?: Map<string, number>;
  controls?: ReactNode;
  emptyMessage?: ReactNode;
  sendDisabled?: boolean;
  composerTools?: ReactNode;
  stopDisabled?: boolean;
  messageActions?: (message: Message) => ReactNode;
  waitingText?: string;
  providerSettings?: ReactNode;
  maxDraftLength?: number;
  loadingHistory?: boolean;
  noteAction?: (message: Message) => ReactNode;
  noteSelection?: {
    selected: Note | undefined;
    onSelect: (note: Note | undefined) => void;
    loading: boolean;
    error: string | null;
  };
  onNoteOrigin?: (id: string) => void;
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
  const scrollByConversation = positions ?? scrollPositions.current;
  const answerTarget = useRef<{ conversationId: string; messageId: string }>(null);
  const [previewNote, setPreviewNote] = useState<Note>();
  const selectedNote = noteSelection ? noteSelection.selected : previewNote;
  const setSelectedNote = noteSelection?.onSelect ?? setPreviewNote;
  const savedNotes = new Map(notes.map((note) => [note.message?.id ?? note.id, note]));
  const [announcement, setAnnouncement] = useState("");
  const [returnNotice, setReturnNotice] = useState("");

  useLayoutEffect(() => {
    const area = scroller.current;
    if (!area) return;
    if (!active) {
      shownConversation.current = "";
      return;
    }
    if (shownConversation.current !== conversationId) {
      area.scrollTop = scrollByConversation.get(conversationId) ?? 0;
      shownConversation.current = conversationId;
      atEnd.current = area.scrollHeight - area.scrollTop <= area.clientHeight + 1;
    } else if (atEnd.current && !answerTarget.current) {
      area.scrollTop = area.scrollHeight;
    }
    const target = answerTarget.current;
    if (target?.conversationId === conversationId && !loadingHistory) {
      const answer = Array.from(area.querySelectorAll<HTMLElement>("[data-message-id]"))
        .find((article) => article.dataset.messageId === target.messageId);
      answerTarget.current = null;
      if (answer) {
        answer.scrollIntoView({ block: "nearest", inline: "nearest" });
        answer.focus({ preventScroll: true });
      } else {
        setReturnNotice("The original reply is no longer available in Chat.");
        toggle.current?.focus({ preventScroll: true });
      }
    }
  }, [active, conversationId, loadingHistory, messages, status, notesOpen, scrollByConversation]);

  useLayoutEffect(() => {
    if (notesOpen && focusNotesSearch.current) {
      focusNotesSearch.current = false;
      search.current?.focus({ preventScroll: true });
    }
  }, [notesOpen]);

  function closeNotes() {
    setSelectedNote(undefined);
    onNotesOpenChange(false);
    toggle.current?.focus({ preventScroll: true });
  }

  function switchConversation(id: string) {
    answerTarget.current = null;
    setReturnNotice("");
    if (scroller.current && active) scrollByConversation.set(conversationId, scroller.current.scrollTop);
    setAnnouncement("");
    onConversationChange(id);
  }

  function returnToAnswer(note: Note) {
    if (!note.origin || !note.message) return;
    const originId = note.origin.id;
    setReturnNotice("");
    answerTarget.current = { conversationId: originId, messageId: note.message.id };
    setSelectedNote(undefined);
    onNotesOpenChange(false);
    if (originId !== conversationId) {
      if (scroller.current) scrollByConversation.set(conversationId, scroller.current.scrollTop);
      setAnnouncement("");
      (onNoteOrigin ?? onConversationChange)(originId);
    }
  }

  return <section className="notebook-chat" aria-label="Conversation" data-notes-open={notesOpen} hidden={!active}>
    <header className="notebook-chat__header">
      <h1 className="notebook-chat__subject" title={title} aria-label={title}>
        <span dir="auto">{title}</span>
        {conversations.length > 1 ? <>
          <Icon name="chevron" />
          <select aria-label="Switch conversation" dir="auto" value={conversationId}
            onChange={(event) => switchConversation(event.currentTarget.value)}>
            {conversations.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
          </select>
        </> : null}
      </h1>
      <div className="workspace-actions">{controls}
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
      </div>
    </header>
    <div className="notebook-chat__scroll" ref={scroller} role="region" aria-label="Messages" tabIndex={0} onScroll={(event) => {
      const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
      if (!active) return;
      atEnd.current = scrollHeight - scrollTop - clientHeight < 32;
      scrollByConversation.set(conversationId, scrollTop);
    }}>
      <div className="notebook-chat__messages">
        {messages.map((message) => {
          const saved = savedNotes.get(message.id);
          return <article key={message.id} className={`chat-message chat-message--${message.role}`}
            aria-label={message.role === "question" ? "Your message" : message.unavailable ? "Saved reply unavailable" : "Corpi reply"}
            data-message-id={message.id} tabIndex={message.role === "answer" ? -1 : undefined}>
            {message.role === "answer" && !message.unavailable ? <div className="chat-message__author"><ChatBookAvatar /> Corpi</div> : null}
            <MessageContent message={message} onCitation={onCitation} />
            {message.attachments?.length ? <ul className="chat-files" aria-label="Attached PDFs">
              {message.attachments.map((source) => <li key={source.id}><Icon name="note" /> <bdi>{source.title}</bdi></li>)}
            </ul> : null}
            {messageActions?.(message)}
            {message.role === "answer" && !message.unavailable ? <div className="chat-message__actions">
              {onNoteSavedChange ? <Button className="chat-bookmark" variant="quiet" size="icon" data-saved={Boolean(saved)}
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
              </Button> : null}
              {noteAction?.(message)}
              <CopyAnswer message={message} />
            </div> : null}
          </article>;
        })}
        {!messages.length ? <p className="chat-status">{emptyMessage ?? "Start a conversation with your notebook."}</p> : null}
        {status === "waiting" ? <p className="chat-status" role="status">{waitingText}</p> : null}
        {status === "stopped" ? <p className="chat-status" role="status">Reply stopped.</p> : null}
      </div>
    </div>
    <div className="notebook-chat__bottom">
      {notice || returnNotice ? <p className="chat-status chat-status--notice" role="status">{notice ?? returnNotice}</p> : null}
      <p className="visually-hidden" role="status">{announcement}</p>
      {conversationId ? <Composer key={conversationId} editor={editor} draft={draft} onDraftChange={onDraftChange} attachments={attachments} models={models}
        waiting={status === "waiting"} sendDisabled={sendDisabled} stopDisabled={stopDisabled}
        providerSettings={providerSettings} maxLength={maxDraftLength}
        onSend={() => { atEnd.current = true; onSend(); }} onStop={onStop} /> : null}
      {composerTools}
    </div>
    {notesOpen ? <ChatNotes id={notesId} notes={notes} selected={selectedNote} onSelect={setSelectedNote} onCitation={onCitation}
      search={search}
      loading={noteSelection?.loading} error={noteSelection?.error}
      onSavedChange={onNoteSavedChange ? (note, saved) => { setAnnouncement(""); onNoteSavedChange(note, saved); } : undefined}
      onReturn={returnToAnswer} onClose={closeNotes} /> : null}
  </section>;
}
