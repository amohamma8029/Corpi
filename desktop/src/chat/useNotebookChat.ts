import { useEffect, useReducer, useRef, type RefObject } from "react";
import { CoreApiError, type CoreConnection, type NotebookSource } from "../api/client";
import {
  createConversation, listConversations, listReadyQuestionPdfs, openConversation, savePicker,
  type ConversationAddress, type ConversationRecord, type ConversationView, type SelectedPdf,
} from "../api/questions";
import type { AttachmentSource } from "../workspace/Composer";
import type { Message } from "../workspace/Conversation";

export interface NotebookVisit { id: string }

interface Thread {
  address: ConversationAddress;
  draft: string;
  saved: ConversationView | null;
  read: number;
  reading: boolean;
  pickerWriting: boolean;
  pickerChoices: string[] | null;
  error: string | null;
}

interface ChatSession {
  conversations: ConversationRecord[] | null;
  conversationId: string;
  threads: Map<string, Thread>;
  scrollPositions: Map<string, number>;
  ready: SelectedPdf[] | null;
  readyRead: number;
  listRead: number;
  creating: boolean;
  error: string | null;
  readyError: string | null;
}

function threadFor(session: ChatSession, address: ConversationAddress): Thread {
  let thread = session.threads.get(address.conversationId);
  if (!thread) {
    thread = {
      address, draft: "", saved: null, read: 0, reading: false, pickerWriting: false, pickerChoices: null, error: null,
    };
    session.threads.set(address.conversationId, thread);
  }
  return thread;
}

function errorMessage(cause: unknown) {
  return cause instanceof Error ? cause.message : String(cause);
}

function sameIds(a: string[], b: string[]) {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

export function savedMessages(thread: ConversationView | null): Message[] {
  return (thread?.messages ?? []).flatMap((message): Message[] => {
    if (message.role === "user" && message.user_text !== null) {
      return [{ id: message.id, role: "question", paragraphs: [{ text: message.user_text }] }];
    }
    if (message.role === "assistant" && message.answer_id) {
      return [{
        id: message.id, role: "answer", paragraphs: [],
        unavailable: "This saved reply uses a format this version of Corpi can’t display.",
      }];
    }
    return [];
  });
}

export function useNotebookChat(
  connection: CoreConnection | null, currentNotebook: RefObject<NotebookVisit>, notebookId: string,
  active: boolean, sources: readonly NotebookSource[], sourceRevision: number,
) {
  // The App owns sessions; entering Library or Settings does not dispose a thread.
  const sessions = useRef(new Map<string, ChatSession>());
  const [, redraw] = useReducer((value: number) => value + 1, 0);
  let session = sessions.current.get(notebookId);
  if (notebookId && !session) {
    session = {
      conversations: null, conversationId: "", threads: new Map(), scrollPositions: new Map(),
      ready: null, readyRead: 0, listRead: 0, creating: false, error: null, readyError: null,
    };
    sessions.current.set(notebookId, session);
  }
  const book = session;
  const conversationId = book?.conversationId ?? "";
  const thread = book?.threads.get(conversationId);
  const sourceKey = sources.map(source =>
    `${source.id}:${source.current_import_id}:${source.pending_import_id}:${source.current_import_processing}`,
  ).join("|");

  async function refreshConversations(owner: ChatSession, id: string, signal?: AbortSignal) {
    if (!connection) return;
    const request = ++owner.listRead;
    const current = () => !signal?.aborted && request === owner.listRead;
    try {
      const records = await listConversations(connection, id, signal);
      if (!current()) return;
      owner.conversations = records.filter(item => item.notebook_id === id);
      if (!owner.conversations.some(item => item.id === owner.conversationId)) {
        selectConversation(owner, id, owner.conversations[0]?.id ?? "");
      }
      owner.error = null;
    } catch (cause) {
      if (current()) owner.error = `Couldn’t load conversations. ${errorMessage(cause)}`;
    } finally {
      if (current()) redraw();
    }
  }

  async function refreshThread(owner: Thread, signal?: AbortSignal) {
    if (!connection) return;
    const request = ++owner.read;
    const current = () => !signal?.aborted && request === owner.read;
    owner.reading = true;
    redraw();
    try {
      const saved = await openConversation(connection, owner.address, signal);
      if (!current()) return;
      if (saved.conversation.id !== owner.address.conversationId || saved.conversation.notebook_id !== owner.address.notebookId) {
        throw new Error("Core returned a different conversation.");
      }
      // A read can finish after a picker write. Keep the newer saved revision and its exact IDs.
      if (owner.saved && saved.conversation.picker_revision < owner.saved.conversation.picker_revision) {
        owner.saved = { ...owner.saved, messages: saved.messages };
      } else owner.saved = saved;
      owner.error = null;
    } catch (cause) {
      if (current()) owner.error = `Couldn’t open this conversation. ${errorMessage(cause)}`;
    } finally {
      if (request === owner.read) {
        owner.reading = false;
        if (!signal?.aborted) redraw();
      }
    }
  }

  async function refreshReady(owner: ChatSession, id: string, signal?: AbortSignal) {
    if (!connection) return;
    const request = ++owner.readyRead;
    const current = () => !signal?.aborted && request === owner.readyRead;
    try {
      const items = await listReadyQuestionPdfs(connection, id, signal);
      if (!current()) return;
      owner.ready = items;
      owner.readyError = null;
    } catch (cause) {
      if (!current()) return;
      owner.ready = null;
      owner.readyError = `Couldn’t check which PDFs are ready. ${errorMessage(cause)}`;
    } finally {
      if (current()) redraw();
    }
  }

  useEffect(() => {
    if (!active || !book || !connection) return;
    const controller = new AbortController();
    void refreshConversations(book, notebookId, controller.signal);
    return () => controller.abort();
  }, [active, book, connection, notebookId]);

  useEffect(() => {
    if (!active || !book || !connection || !thread) return;
    const controller = new AbortController();
    void refreshThread(thread, controller.signal);
    return () => controller.abort();
  }, [active, book, connection, thread]);

  useEffect(() => {
    if (!active || !book || !connection) return;
    const controller = new AbortController();
    let timer: number | undefined;
    const processing = sources.some(source => source.current_import_processing || source.pending_import_id);
    async function check() {
      await refreshReady(book!, notebookId, controller.signal);
      if (processing && !controller.signal.aborted) timer = window.setTimeout(check, 2000);
    }
    void check();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [active, book, connection, notebookId, sourceKey, sourceRevision]);

  function selectConversation(owner: ChatSession, id: string, target: string) {
    if (target) threadFor(owner, { notebookId: id, conversationId: target });
    owner.conversationId = target;
  }

  function switchConversation(id: string) {
    if (!book?.conversations?.some(item => item.id === id) || currentNotebook.current.id !== notebookId) return;
    selectConversation(book, notebookId, id);
    redraw();
  }

  async function create(title: string) {
    if (!connection || !book || book.creating || currentNotebook.current.id !== notebookId) return false;
    const visit = currentNotebook.current;
    book.creating = true;
    book.error = null;
    redraw();
    try {
      const created = await createConversation(connection, notebookId, title);
      if (created.notebook_id !== notebookId) throw new Error("Core returned a conversation from another notebook.");
      ++book.listRead; // Do not replace the newly written entry with a list read started before the write.
      book.conversations = [created, ...(book.conversations ?? []).filter(item => item.id !== created.id)];
      if (currentNotebook.current === visit) selectConversation(book, notebookId, created.id);
      return true;
    } catch (cause) {
      book.error = `Couldn’t create the conversation. ${errorMessage(cause)}`;
      return false;
    } finally {
      book.creating = false;
      redraw();
    }
  }

  async function changeAttachment(owner: Thread, id: string, selected: boolean) {
    if (!connection || !owner.saved) return;
    const ids = owner.pickerChoices ?? owner.saved.selected_source_ids;
    if (ids.includes(id) === selected) return;
    owner.pickerChoices = selected ? [...ids, id] : ids.filter(item => item !== id);
    redraw();
    if (owner.pickerWriting) return;
    owner.pickerWriting = true;
    owner.error = null;
    try {
      // Another checkbox can change while the write is pending; the next write
      // uses the revision returned by this write and the latest explicit choice.
      while (owner.pickerChoices && !sameIds(owner.saved.selected_source_ids, owner.pickerChoices)) {
        const sourceIds = owner.pickerChoices;
        const conversation = await savePicker(connection, owner.address, {
          expected_revision: owner.saved.conversation.picker_revision, source_ids: sourceIds,
        });
        if (conversation.id !== owner.address.conversationId || conversation.notebook_id !== owner.address.notebookId) {
          throw new Error("Core returned a picker from another conversation.");
        }
        if (conversation.picker_revision >= owner.saved.conversation.picker_revision) {
          owner.saved = { ...owner.saved, conversation, selected_source_ids: sourceIds };
        }
      }
    } catch (cause) {
      owner.pickerChoices = null;
      await refreshThread(owner);
      owner.error = cause instanceof CoreApiError && cause.status === 409
        ? "PDF choices changed. Check the saved choices before trying again."
        : `Couldn’t save PDF choices. ${errorMessage(cause)}`;
    } finally {
      owner.pickerWriting = false;
      owner.pickerChoices = null;
      redraw();
    }
  }

  function attachImported(address: ConversationAddress, id: string) {
    const owner = sessions.current.get(address.notebookId)?.threads.get(address.conversationId);
    if (owner) void changeAttachment(owner, id, true);
  }

  function refresh() {
    if (!book || !active) return;
    void refreshConversations(book, notebookId);
    void refreshReady(book, notebookId);
    if (thread) void refreshThread(thread);
  }

  const ready = new Map(book?.ready?.map(pdf => [pdf.source_id, pdf]));
  const options = sources.filter(source => source.notebook_id === notebookId).map((source): AttachmentSource => ({
    id: source.id, title: source.current_import_filename ?? source.display_name,
    status: ready.has(source.id) ? "ready"
      : source.current_import_processing || source.pending_import_id || book?.ready === null ? "preparing" : "unavailable",
  }));
  const optionsById = new Map(options.map(source => [source.id, source]));
  const selected = (thread?.pickerChoices ?? thread?.saved?.selected_source_ids ?? []).map(id =>
    optionsById.get(id) ?? { id, title: "Unavailable PDF", status: "unavailable" } as const);

  return {
    book, thread, conversationId, options, selected, attachImported, refresh, create, switchConversation,
    changeAttachment: (id: string, selected: boolean) => {
      if (thread && currentNotebook.current.id === notebookId) void changeAttachment(thread, id, selected);
    },
    changeDraft: (value: string) => {
      if (!thread || currentNotebook.current.id !== notebookId) return;
      thread.draft = value;
      redraw();
    },
  };
}
