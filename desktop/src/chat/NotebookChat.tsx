import { useState } from "react";
import type { ConversationAddress } from "../api/questions";
import { Conversation } from "../workspace/Conversation";
import { Button, Icon } from "../workspace/ui";
import { savedMessages, type useNotebookChat } from "./useNotebookChat";

export function NotebookChat({ chat, active, onImport }: {
  chat: ReturnType<typeof useNotebookChat>;
  active: boolean;
  onImport?: (address: ConversationAddress) => void;
}) {
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  const { book, thread, conversationId } = chat;
  if (!book) return null;
  const record = book.conversations?.find(conversation => conversation.id === conversationId);
  const notice = thread?.error ?? book.error ?? book.readyError ?? undefined;

  return <Conversation active={active} positions={book.scrollPositions}
    title={record?.title ?? "Chat"} conversations={book.conversations ?? []}
    conversationId={conversationId} onConversationChange={chat.switchConversation}
    messages={savedMessages(thread?.saved ?? null)} draft={thread?.draft ?? ""} onDraftChange={chat.changeDraft}
    status="idle" onSend={() => {}} onStop={() => {}} sendDisabled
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
    composerTools={creating ? <form className="workspace-actions chat-create" onSubmit={async event => {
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
    </form> : null} />;
}
