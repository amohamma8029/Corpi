import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ConversationAddress } from "../api/questions";
import type { CoreConnection } from "../api/client";
import type { OpenCitation } from "../workspace/ChatEvidence";
import { Conversation } from "../workspace/Conversation";
import { Button, Icon } from "../workspace/ui";
import { displayedMessages, type useNotebookChat } from "./useNotebookChat";
import { questionProblem } from "./questionRun";
import { useSavedNotes } from "./useSavedNotes";

export function NotebookChat({ chat, connection, notebookId, active, onImport, onSettings, onCitation }: {
  chat: ReturnType<typeof useNotebookChat>;
  connection: CoreConnection;
  notebookId: string;
  active: boolean;
  onImport?: (address: ConversationAddress) => void;
  onSettings: () => void;
  onCitation: OpenCitation;
}) {
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  const settingsOpener = useRef<HTMLButtonElement>(null);
  const returnFromSettings = useRef(false);
  useLayoutEffect(() => {
    if (active && returnFromSettings.current) {
      returnFromSettings.current = false;
      settingsOpener.current?.focus({ preventScroll: true });
    }
  }, [active]);
  const { book, thread, conversationId } = chat;
  const notes = useSavedNotes(connection, notebookId, active, book?.conversations ?? []);
  const saved = thread?.saved?.messages;
  const replies = thread?.replies;
  const attempt = thread?.run?.attempt ?? thread?.terminal;
  const submitted = thread?.submitted;
  const messages = useMemo(() => displayedMessages(saved, replies, attempt, submitted), [saved, replies, attempt, submitted]);
  const history = useMemo(() => new Map(saved?.map(message => [message.id, message])), [saved]);
  if (!book) return null;
  const record = book.conversations?.find(conversation => conversation.id === conversationId);
  const notice = thread?.questionError ?? thread?.error ?? book.error ?? book.readyError
    ?? (thread?.run?.needsStatus ? "The reply’s status is uncertain. Check its status before sending again."
      : thread?.pickerWriting ? "Saving PDF choices…"
        : thread?.terminal?.status === "completed" && thread.reading ? "Loading saved reply…"
        : thread?.saved && thread.draft.trim() && !chat.selected.length ? "Attach a ready PDF before sending." : undefined);

  return <Conversation active={active} positions={book.scrollPositions}
    title={record?.title ?? "Chat"} conversations={book.conversations ?? []}
    conversationId={conversationId} onConversationChange={chat.switchConversation}
    messages={messages} draft={thread?.draft ?? ""} onDraftChange={chat.changeDraft}
    status={chat.waiting ? "waiting" : "idle"} onSend={chat.send} onStop={() => void chat.stop()}
    sendDisabled={!chat.sendReady} maxDraftLength={8192}
    stopDisabled={Boolean(thread?.control || thread?.run?.stopRequested)}
    waitingText={thread?.run?.stopRequested || thread?.control === "stop" ? "Stopping the question…"
      : thread?.run?.needsStatus ? "Waiting to confirm the question’s status." : "Waiting for a checked reply…"}
    providerSettings={<Button ref={settingsOpener} variant="quiet" size="compact" onClick={() => {
      returnFromSettings.current = true;
      onSettings();
    }}>Provider settings</Button>}
    messageActions={message => {
      if (message.role !== "question") return null;
      const saved = history.get(message.id);
      const terminal = thread?.terminal?.question_message_id === message.id ? thread.terminal : undefined;
      const id = terminal?.id ?? saved?.attempt_id;
      const status = terminal?.status ?? saved?.attempt_status;
      const reason = terminal ? terminal.reason_code : saved?.attempt_reason_code ?? null;
      if (!id || (status !== "failed" && status !== "stopped" && status !== "interrupted")) return null;
      const confirm = thread?.retryWarning === id;
      return <div>
        <p className="chat-status" role="status">{questionProblem(reason)}</p>
        {confirm ? <p className="chat-status chat-status--notice" role="alert">The provider may have charged for the earlier attempt. Asking again may repeat the charge.</p> : null}
        <Button variant="quiet" size="compact" disabled={!chat.sendReady}
          onClick={() => void chat.retry(id, message.id, message.paragraphs[0].text, confirm)}>
          {confirm ? "Ask again and accept possible charge" : "Ask again"}
        </Button>
      </div>;
    }}
    onCitation={onCitation} notes={notes.notes} notesOpen={notes.open}
    noteAction={message => {
      if (!thread || !message.checked) return null;
      const { answerId } = message.checked;
      const saved = notes.byAnswer.get(answerId);
      const status = notes.saveStatus.get(answerId);
      return <>
        <Button className="chat-bookmark chat-note-save" variant="quiet" size="compact" data-saved={Boolean(saved)}
          aria-disabled={status?.saving || undefined} onClick={() => {
            if (status?.saving) return;
            if (saved) {
              notes.setOpen(true);
              notes.selection.onSelect(saved);
            } else void notes.save(thread.address, answerId);
          }}>
          <Icon name="bookmark" /> {saved ? "View saved note" : status?.saving ? "Saving…" : "Save to Notes"}
        </Button>
        <span className={saved && status?.success ? "chat-status chat-note-save__status" : "visually-hidden"} role="status">
          {saved && status?.success ? "Saved to Notes." : ""}
        </span>
        {status?.error && !saved ? <p className="chat-status chat-status--notice chat-note-save__status" role="alert">{status.error}</p> : null}
      </>;
    }}
    onNotesOpenChange={notes.setOpen} noteSelection={notes.selection} onNoteOrigin={chat.openNoteOrigin} notice={notice}
    loadingHistory={Boolean(thread && (thread.reading || !thread.saved && !thread.error))}
    attachments={{
      sources: thread?.saved ? chat.options : [], selected: chat.selected, onSelectionChange: chat.changeAttachment,
      onRemoveUnavailable: chat.removeUnavailable,
      onImport: onImport && thread?.saved ? () => onImport(thread.address) : undefined,
    }}
    emptyMessage={book.error || thread?.error ? "Chat could not load all saved data."
      : thread?.reading || book.conversations === null ? "Loading conversations…"
      : conversationId ? undefined : "Create a conversation to ask about your notebook."}
    controls={<>
      <Button variant="quiet" size="compact" aria-label="Refresh Chat" onClick={() => {
        chat.refresh();
        notes.refresh();
      }}>Refresh</Button>
      <Button variant="quiet" size="icon" title="New conversation" aria-label="New conversation"
        aria-expanded={creating} onClick={() => setCreating(!creating)}><Icon name="plus" /></Button>
    </>}
    composerTools={<>
      {thread?.run?.needsStatus ? <Button variant="quiet" size="compact" onClick={chat.refresh}>Check question status</Button> : null}
      {thread?.uncertain === "reviewed" ? <Button variant="quiet" size="compact" onClick={chat.acknowledgeUncertain}>
        Keep draft for a new question
      </Button> : null}
      {creating ? <form className="workspace-actions chat-create" onSubmit={async event => {
        event.preventDefault();
        if (title.trim() && await chat.create(title.trim())) {
          setCreating(false);
          setTitle("");
        }
      }}>
        <label>Conversation title <input autoFocus maxLength={200} value={title}
          onChange={event => setTitle(event.currentTarget.value)} required /></label>
        <Button type="submit" variant="primary" size="compact" disabled={book.creating || !title.trim()}>Create conversation</Button>
        <Button variant="quiet" size="compact" onClick={() => setCreating(false)}>Cancel</Button>
      </form> : null}
    </>} />;
}
