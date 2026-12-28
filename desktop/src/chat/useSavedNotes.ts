import { useEffect, useRef, useState } from "react";
import { CoreApiError, type CoreConnection } from "../api/client";
import { listNotes, openNote, saveNote, type ConversationAddress, type ConversationRecord, type NoteRecord } from "../api/questions";
import type { Note } from "../workspace/Conversation";
import { savedReply } from "./savedReply";

type SaveStatus = { saving?: boolean; success?: boolean; error?: string };

function isNoteRecord(value: unknown): value is NoteRecord {
  if (!value || typeof value !== "object") return false;
  const note = value as Partial<NoteRecord>;
  return typeof note.id === "string" && Boolean(note.id)
    && typeof note.answer_id === "string" && Boolean(note.answer_id)
    && typeof note.created_at === "string" && Number.isFinite(Date.parse(note.created_at));
}

function noteEntry(note: NoteRecord): Note {
  return { id: note.id, title: "Saved reply", savedAt: new Date(note.created_at).toLocaleString() };
}

export function useSavedNotes(
  connection: CoreConnection, notebookId: string, active: boolean, conversations: readonly ConversationRecord[],
) {
  const [open, setOpen] = useState(false);
  const [records, setRecords] = useState<NoteRecord[]>([]);
  const [selected, setSelected] = useState<Note>();
  const [loadingList, setLoadingList] = useState(false);
  const [opening, setOpening] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const [saveStatus, setSaveStatus] = useState<ReadonlyMap<string, SaveStatus>>(new Map());
  const [revision, setRevision] = useState(0);
  const listRead = useRef<AbortController>(null);
  const selection = useRef<{ noteId: string; controller: AbortController }>(null);
  const saving = useRef(new Set<string>());

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    listRead.current = controller;
    setLoadingList(true);
    setListError(null);
    void listNotes(connection, notebookId, controller.signal).then(items => {
      if (controller.signal.aborted) return;
      if (!Array.isArray(items) || !items.every(isNoteRecord)) throw new Error("Core returned invalid saved notes.");
      setRecords(items);
      setSelected(current => items.some(note => note.id === current?.id) ? current : undefined);
      const pending = selection.current;
      if (pending && !items.some(note => note.id === pending.noteId)) {
        pending.controller.abort();
        selection.current = null;
        setOpening(false);
        setOpenError("This saved note is no longer available.");
      }
    }).catch(() => {
      if (!controller.signal.aborted) {
        setListError("Couldn’t load saved notes. Refresh Chat to try again.");
      }
    }).finally(() => {
      if (!controller.signal.aborted) setLoadingList(false);
    });
    return () => controller.abort();
  }, [active, connection, notebookId, revision]);

  useEffect(() => {
    if (open && active) return;
    selection.current?.controller.abort();
    selection.current = null;
    setSelected(undefined);
    setOpening(false);
    setOpenError(null);
  }, [open, active]);

  useEffect(() => () => selection.current?.controller.abort(), [connection, notebookId]);

  async function select(note: Note | undefined) {
    selection.current?.controller.abort();
    selection.current = null;
    setSelected(undefined);
    setOpenError(null);
    setOpening(Boolean(note));
    if (!note) return;
    const controller = new AbortController();
    selection.current = { noteId: note.id, controller };
    try {
      const saved = await openNote(connection, notebookId, note.id, controller.signal);
      if (controller.signal.aborted) return;
      if (saved.note.id !== note.id || saved.note.answer_id !== saved.answer.id
        || saved.note.answer_id !== records.find(item => item.id === note.id)?.answer_id
        || typeof saved.conversation_id !== "string" || !saved.conversation_id
        || typeof saved.answer.message_id !== "string" || !saved.answer.message_id) {
        throw new Error("Core returned a different saved note.");
      }
      const { answer, conversation_id: conversationId } = saved;
      const origin = conversations.find(item => item.id === conversationId);
      const message = savedReply(answer, { notebookId, conversationId }, true);
      setSelected({ ...note, origin: { id: conversationId, title: origin?.title ?? "Another conversation" }, message });
    } catch (cause) {
      if (!controller.signal.aborted) {
        setOpenError(cause instanceof CoreApiError && cause.status === 404
          ? "This saved note is no longer available." : "Couldn’t open this saved note. Try it again.");
      }
    } finally {
      if (!controller.signal.aborted) {
        selection.current = null;
        setOpening(false);
      }
    }
  }

  function refresh() {
    listRead.current?.abort();
    setRevision(value => value + 1);
  }

  async function save(address: ConversationAddress, answerId: string) {
    if (!active || address.notebookId !== notebookId || saving.current.has(answerId)) return;
    saving.current.add(answerId);
    const report = (status: SaveStatus) => {
      setSaveStatus(current => new Map(current).set(answerId, status));
    };
    report({ saving: true });
    try {
      const note = await saveNote(connection, address, answerId);
      if (!isNoteRecord(note) || note.answer_id !== answerId) {
        throw new Error("Core returned a different saved note.");
      }
      setRecords(current => [note, ...current.filter(item => item.answer_id !== answerId)]);
      report({ success: true });
      refresh();
    } catch (cause) {
      report({ error: cause instanceof CoreApiError && cause.status === 404
        ? "This reply is no longer available to save. Refresh Chat."
        : "Couldn’t save to Notes. Try Save to Notes again." });
    } finally {
      saving.current.delete(answerId);
    }
  }

  const byAnswer = new Map(records.map(record => [record.answer_id, noteEntry(record)]));
  return {
    open, setOpen, notes: [...byAnswer.values()],
    selection: { selected, onSelect: (note: Note | undefined) => { void select(note); },
      loading: loadingList || opening, error: openError ?? listError },
    byAnswer,
    save, saveStatus, refresh,
  };
}
