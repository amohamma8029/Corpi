import { useLayoutEffect, useRef, useState } from "react";
import type { ConversationAddress } from "../api/questions";
import { Conversation } from "../workspace/Conversation";
import { Button, Icon } from "../workspace/ui";
import { displayedMessages, type useNotebookChat } from "./useNotebookChat";
import { questionProblem } from "./questionRun";

export function NotebookChat({ chat, active, onImport, onSettings }: {
  chat: ReturnType<typeof useNotebookChat>;
  active: boolean;
  onImport?: (address: ConversationAddress) => void;
  onSettings: () => void;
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
  if (!book) return null;
  const record = book.conversations?.find(conversation => conversation.id === conversationId);
  const notice = thread?.questionError ?? thread?.error ?? book.error ?? book.readyError
    ?? (thread?.run?.needsStatus ? "The reply’s status is uncertain. Check its status before sending again."
      : thread?.pickerWriting ? "Saving PDF choices…"
        : thread?.saved && thread.draft.trim() && !chat.selected.length ? "Attach a ready PDF before sending." : undefined);
  const history = new Map(thread?.saved?.messages.map(message => [message.id, message]));

  return <Conversation active={active} positions={book.scrollPositions}
    title={record?.title ?? "Chat"} conversations={book.conversations ?? []}
    conversationId={conversationId} onConversationChange={chat.switchConversation}
    messages={displayedMessages(thread)} draft={thread?.draft ?? ""} onDraftChange={chat.changeDraft}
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
    onCitation={() => {}} notesAvailable={false} notes={[]} notesOpen={false}
    onNotesOpenChange={() => {}} onNoteSavedChange={() => {}} notice={notice}
    attachments={{
      sources: thread?.saved ? chat.options : [], selected: chat.selected, onSelectionChange: chat.changeAttachment,
      onImport: onImport && thread?.saved ? () => onImport(thread.address) : undefined,
    }}
    emptyMessage={book.error || thread?.error ? "Chat could not load all saved data."
      : thread?.reading || book.conversations === null ? "Loading conversations…"
      : conversationId ? undefined : "Create a conversation to ask about your notebook."}
    controls={<>
      <Button variant="quiet" size="compact" aria-label="Refresh Chat" onClick={chat.refresh}>Refresh</Button>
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
