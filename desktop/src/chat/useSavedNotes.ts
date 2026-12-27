import { useEffect, useRef, useState } from "react";
import { CoreApiError, type CoreConnection } from "../api/client";
import { listNotes, openNote, type ConversationRecord } from "../api/questions";
import type { Note } from "../workspace/Conversation";
import { unavailableReply } from "./useNotebookChat";

export function useSavedNotes(
  connection: CoreConnection, notebookId: string, active: boolean, conversations: readonly ConversationRecord[],
) {
  const [open, setOpen] = useState(false);
  const [notes, setNotes] = useState<Note[]>([]);
  const [selected, setSelected] = useState<Note>();
  const [loadingList, setLoadingList] = useState(false);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const selection = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!open || !active) {
      selection.current?.abort();
      setSelected(undefined);
      setOpening(false);
      setError(null);
      return;
    }
    const controller = new AbortController();
    selection.current?.abort();
    setOpening(false);
    setLoadingList(true);
    setError(null);
    void listNotes(connection, notebookId, controller.signal).then(items => {
      if (controller.signal.aborted) return;
      setNotes(items.map(note => ({
        id: note.id,
        title: "Saved reply",
        savedAt: new Date(note.created_at).toLocaleString(),
      })));
      setSelected(current => items.some(note => note.id === current?.id) ? current : undefined);
    }).catch(() => {
      if (!controller.signal.aborted) {
        setNotes([]);
        setSelected(undefined);
        setError("Couldn’t load saved notes. Refresh Chat to try again.");
      }
    }).finally(() => {
      if (!controller.signal.aborted) setLoadingList(false);
    });
    return () => controller.abort();
  }, [active, connection, notebookId, open, revision]);

  useEffect(() => () => selection.current?.abort(), []);

  async function select(note: Note | undefined) {
    selection.current?.abort();
    setSelected(undefined);
    setError(null);
    setOpening(Boolean(note));
    if (!note) return;
    const controller = new AbortController();
    selection.current = controller;
    try {
      const saved = await openNote(connection, notebookId, note.id, controller.signal);
      if (controller.signal.aborted) return;
      if (saved.note.id !== note.id || saved.note.answer_id !== saved.answer.id || !saved.conversation_id || !saved.answer.message_id) {
        throw new Error("Core returned a different saved note.");
      }
      const { answer, conversation_id: conversationId } = saved;
      const origin = conversations.find(item => item.id === conversationId);
      // The references live in the saved answer envelope. They are independent
      // of the versioned reply body and can be opened by their saved ordinals.
      const message = unavailableReply(answer.message_id);
      message.savedReferences = answer.checked.citations.map((reference, ordinal) => ({
        id: `${answer.id}:${ordinal}`,
        title: `Open cited PDF ${ordinal + 1}`,
        saved: { address: { notebookId, conversationId, answerId: answer.id, ordinal }, reference },
      }));
      setSelected({ ...note, origin: { id: conversationId, title: origin?.title ?? "Another conversation" }, message });
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(cause instanceof CoreApiError && cause.status === 404
          ? "This saved note is no longer available." : "Couldn’t open this saved note. Try it again.");
      }
    } finally {
      if (!controller.signal.aborted) {
        selection.current = null;
        setOpening(false);
      }
    }
  }

  return {
    open, setOpen, notes,
    selection: { selected, onSelect: (note: Note | undefined) => { void select(note); }, loading: loadingList || opening, error },
    refresh: () => { if (open) setRevision(value => value + 1); },
  };
}
