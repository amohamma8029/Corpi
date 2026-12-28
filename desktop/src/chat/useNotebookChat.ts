import { useEffect, useReducer, useRef, type RefObject } from "react";
import { CoreApiError, type CoreConnection, type NotebookSource } from "../api/client";
import {
  createConversation, getQuestionStatus, listConversations, listReadyQuestionPdfs, openAnswer, openConversation, savePicker, stopQuestion,
  type AttemptStatus, type ConversationAddress, type ConversationRecord, type ConversationView, type SelectedPdf,
} from "../api/questions";
import type { AttachmentSource } from "../workspace/Composer";
import type { Message } from "../workspace/Conversation";
import { isPendingQuestion, QuestionRun } from "./questionRun";
import { savedReply, unavailableReply } from "./savedReply";

export interface NotebookVisit { id: string }

interface Thread {
  address: ConversationAddress;
  draft: string;
  draftRevision: number;
  saved: ConversationView | null;
  replies: ReadonlyMap<string, Message>;
  read: number;
  reading: boolean;
  pickerWriting: boolean;
  pickerChoices: string[] | null;
  error: string | null;
  run?: QuestionRun;
  submitted?: { text: string; attachments: NonNullable<Message["attachments"]> };
  terminal?: AttemptStatus;
  questionError?: string;
  uncertain?: "unchecked" | "reviewed";
  control?: "retry" | "stop";
  retryWarning?: string;
}

interface ChatSession {
  opened: boolean;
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

const PICKER_CHANGED = "PDF choices changed. Check the saved choices before trying again.";

function threadFor(session: ChatSession, address: ConversationAddress): Thread {
  let thread = session.threads.get(address.conversationId);
  if (!thread) {
    thread = {
      address, draft: "", draftRevision: 0, saved: null, replies: new Map(), read: 0, reading: false,
      pickerWriting: false, pickerChoices: null, error: null,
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

export function displayedMessages(
  saved: ConversationView["messages"] | undefined, replies: Thread["replies"] | undefined,
  attempt: AttemptStatus | undefined, submitted: Thread["submitted"],
): Message[] {
  const messages = (saved ?? []).flatMap((message): Message[] => {
    if (message.role === "user" && message.user_text !== null) {
      return [{
        id: message.id, role: "question", paragraphs: [{ text: message.user_text }],
        attachments: message.id === attempt?.question_message_id ? submitted?.attachments : undefined,
      }];
    }
    if (message.role === "assistant" && message.answer_id) {
      const reply = replies?.get(message.id);
      return reply ? [reply] : [];
    }
    return [];
  });
  if (attempt && submitted && !messages.some(message => message.id === attempt.question_message_id)) {
    messages.push({
      id: attempt.question_message_id, role: "question", paragraphs: [{ text: submitted.text }],
      attachments: submitted.attachments,
    });
  }
  return messages;
}

function savedPending(thread: Thread) {
  return thread.saved?.messages.find(message =>
    message.attempt_id && message.attempt_id !== thread.terminal?.id && isPendingQuestion(message.attempt_status));
}

function matchesStatus(status: AttemptStatus, thread: Thread, id: string, messageId: string) {
  return status.conversation_id === thread.address.conversationId && status.id === id
    && status.question_message_id === messageId;
}

function rememberTerminal(thread: Thread, attempt: AttemptStatus) {
  thread.terminal = attempt;
  if (!thread.saved) return;
  thread.saved = {
    ...thread.saved,
    messages: thread.saved.messages.map(message => message.id === attempt.question_message_id ? {
      ...message, attempt_id: attempt.id, attempt_status: attempt.status, attempt_reason_code: attempt.reason_code,
    } : message),
  };
}

export function useNotebookChat(
  connection: CoreConnection | null, currentNotebook: RefObject<NotebookVisit>, notebookId: string,
  active: boolean, sources: readonly NotebookSource[], sourcesKnown: boolean, sourceRevision: number,
) {
  // The App owns sessions; entering Library or Settings does not dispose a thread.
  const sessions = useRef(new Map<string, ChatSession>());
  const [, redraw] = useReducer((value: number) => value + 1, 0);
  let session = sessions.current.get(notebookId);
  if (notebookId && !session) {
    session = {
      opened: false, conversations: null, conversationId: "", threads: new Map(), scrollPositions: new Map(),
      ready: null, readyRead: 0, listRead: 0, creating: false, error: null, readyError: null,
    };
    sessions.current.set(notebookId, session);
  }
  const book = session;
  if (active && book) book.opened = true;
  const conversationId = book?.conversationId ?? "";
  const thread = book?.threads.get(conversationId);
  const sourceKey = sources.map(source =>
    `${source.id}:${source.current_import_id}:${source.pending_import_id}:${source.current_import_processing}`,
  ).join("|");

  useEffect(() => {
    const notebooks = sessions.current;
    return () => {
      for (const book of notebooks.values()) {
        for (const thread of book.threads.values()) thread.run?.controller.abort();
      }
    };
  }, []);

  function readVisit(id: string, signal?: AbortSignal) {
    const visit = currentNotebook.current;
    // Effect reads belong to a single visit. Write reconciliation can update
    // its own numbered session while the user is looking at another notebook.
    return () => !signal || (!signal.aborted && visit.id === id && currentNotebook.current === visit);
  }

  async function refreshConversations(owner: ChatSession, id: string, signal?: AbortSignal) {
    if (!connection) return;
    const request = ++owner.listRead;
    const ownsVisit = readVisit(id, signal);
    const current = () => ownsVisit() && request === owner.listRead;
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
    const ownsVisit = readVisit(owner.address.notebookId, signal);
    const current = () => ownsVisit() && request === owner.read;
    owner.reading = true;
    redraw();
    try {
      const saved = await openConversation(connection, owner.address, signal);
      if (!current()) return;
      if (saved.conversation.id !== owner.address.conversationId || saved.conversation.notebook_id !== owner.address.notebookId) {
        throw new Error("Core returned a different conversation.");
      }
      const replies = new Map(await Promise.all(saved.messages.flatMap(message => {
        const answerId = message.answer_id;
        if (message.role !== "assistant" || !answerId) return [];
        return [openAnswer(connection, owner.address, answerId, signal).then((answer): readonly [string, Message] => {
          if (answer?.id !== answerId || answer.message_id !== message.id) {
            return [message.id, unavailableReply(message.id, "This saved reply doesn’t match its message.")];
          }
          return [message.id, savedReply(answer, owner.address)];
        }).catch((cause): readonly [string, Message] => [
          message.id,
          unavailableReply(message.id, cause instanceof CoreApiError && cause.status === 404
            ? "This saved reply is no longer available." : "Couldn’t load this saved reply. Refresh Chat to try again."),
        ])];
      })));
      if (!current()) return;
      // A read can finish after a picker write. Keep the newer saved revision and its exact IDs.
      if (owner.saved && saved.conversation.picker_revision < owner.saved.conversation.picker_revision) {
        owner.saved = { ...owner.saved, messages: saved.messages };
      } else owner.saved = saved;
      owner.replies = replies;
      if (owner.terminal) rememberTerminal(owner, owner.terminal);
      if (owner.uncertain === "unchecked") owner.uncertain = "reviewed";
      owner.error = null;
    } catch (cause) {
      if (current()) owner.error = `Couldn’t open this conversation. ${errorMessage(cause)}`;
    } finally {
      if (request === owner.read) {
        owner.reading = false;
        if (ownsVisit()) redraw();
      }
    }
  }

  async function refreshReady(owner: ChatSession, id: string, signal?: AbortSignal) {
    if (!connection) return;
    const request = ++owner.readyRead;
    const ownsVisit = readVisit(id, signal);
    const current = () => ownsVisit() && request === owner.readyRead;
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
    book.ready = null;
    redraw();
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

  function changeAttachment(owner: Thread, id: string, selected: boolean) {
    if (!owner.saved) return;
    const ids = owner.pickerChoices ?? owner.saved.selected_source_ids;
    if (ids.includes(id) === selected) return;
    void saveAttachments(owner, selected ? [...ids, id] : ids.filter(item => item !== id));
  }

  async function saveAttachments(owner: Thread, ids: string[]) {
    if (!connection || !owner.saved) return;
    owner.pickerChoices = ids;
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
        if (conversation.picker_revision < owner.saved.conversation.picker_revision) {
          // A refresh already saw a newer external write. Do not rebase our
          // queued checkbox changes over a selection the user hasn't seen.
          owner.error = PICKER_CHANGED;
          return;
        }
        owner.saved = { ...owner.saved, conversation, selected_source_ids: sourceIds };
      }
    } catch (cause) {
      owner.pickerChoices = null;
      await refreshThread(owner);
      owner.error = cause instanceof CoreApiError && cause.status === 409
        ? PICKER_CHANGED
        : `Couldn’t save PDF choices. ${errorMessage(cause)}`;
    } finally {
      owner.pickerWriting = false;
      owner.pickerChoices = null;
      redraw();
    }
  }

  function attachImported(address: ConversationAddress, id: string) {
    const owner = sessions.current.get(address.notebookId)?.threads.get(address.conversationId);
    if (owner) changeAttachment(owner, id, true);
  }

  function refresh() {
    if (!book || !active) return;
    void refreshConversations(book, notebookId);
    void refreshReady(book, notebookId);
    if (thread) {
      void refreshThread(thread);
      if (thread.run?.needsStatus) void thread.run.reconcile();
    }
  }

  const ready = new Map(book?.ready?.map(pdf => [pdf.source_id, pdf]));
  const options = sources.filter(source => source.notebook_id === notebookId).map((source): AttachmentSource => ({
    id: source.id, title: source.current_import_filename ?? source.display_name,
    status: ready.has(source.id) ? "ready"
      : source.current_import_processing || source.pending_import_id || book?.ready === null ? "preparing" : "unavailable",
  }));
  const optionsById = new Map(options.map(source => [source.id, source]));
  const selected = (thread?.pickerChoices ?? thread?.saved?.selected_source_ids ?? []).map(id =>
    optionsById.get(id) ?? (sourcesKnown
      ? { id, title: "Unavailable PDF", status: "unavailable" } as const
      : { id, title: "Notebook PDF", status: "preparing" } as const));

  function freezeSelection(owner: Thread) {
    if (!book?.ready || !owner.saved || owner.error || owner.reading || owner.pickerWriting) return null;
    const ids = owner.saved.selected_source_ids;
    const pdfs = new Map(book.ready.map(pdf => [pdf.source_id, pdf]));
    const selected: SelectedPdf[] = [];
    const attachments: NonNullable<Message["attachments"]>[number][] = [];
    for (const id of ids) {
      const pdf = pdfs.get(id);
      const source = optionsById.get(id);
      if (!pdf || !source) return null;
      selected.push(pdf);
      attachments.push({ id, title: source.title });
    }
    return selected.length ? { revision: owner.saved.conversation.picker_revision, selected, attachments } : null;
  }

  function canStart(owner: Thread) {
    return active && currentNotebook.current.id === notebookId && owner.address.conversationId === book?.conversationId
      && !owner.run && !owner.control && !owner.uncertain && !savedPending(owner) && freezeSelection(owner);
  }

  function start(owner: Thread, text: string, retryId?: string) {
    const picker = canStart(owner);
    if (!picker || !connection || !book || !text.trim() || Array.from(text).length > 8192) return;
    const submittedRevision = owner.draftRevision;
    const payload = { submission_id: crypto.randomUUID(), picker_revision: picker.revision, selected: picker.selected };
    owner.questionError = undefined;
    owner.retryWarning = undefined;
    owner.terminal = undefined;
    owner.submitted = { text, attachments: picker.attachments };
    const run = new QuestionRun(connection, owner.address, retryId, redraw, outcome => {
      if (owner.run !== run) return;
      owner.run = undefined;
      if ("attempt" in outcome) {
        rememberTerminal(owner, outcome.attempt);
        if (outcome.attempt.status === "completed" && !retryId && owner.draftRevision === submittedRevision) owner.draft = "";
        void refreshThread(owner);
        if (outcome.attempt.reason_code === "source_changed") void refreshReady(book, notebookId);
      } else {
        owner.submitted = undefined;
        owner.questionError = outcome.error;
        if (outcome.uncertain) owner.uncertain = "unchecked";
        void refreshThread(owner);
        void refreshReady(book, notebookId);
      }
      redraw();
    });
    owner.run = run;
    redraw();
    void run.start(payload, text);
  }

  async function retry(id: string, messageId: string, text: string, confirmed = false) {
    if (!thread || !connection || !canStart(thread)) return;
    const visit = currentNotebook.current;
    thread.control = "retry";
    thread.questionError = undefined;
    redraw();
    try {
      const status = await getQuestionStatus(connection, thread.address, id);
      if (!matchesStatus(status, thread, id, messageId) || typeof status.retry_may_repeat_charge !== "boolean"
        || !["stopped", "failed", "interrupted"].includes(status.status)) {
        throw new Error("This question is not available to ask again.");
      }
      if (status.retry_may_repeat_charge && (!confirmed || thread.retryWarning !== id)) {
        thread.retryWarning = id;
      } else {
        thread.control = undefined;
        if (currentNotebook.current === visit) start(thread, text, id);
      }
    } catch {
      thread.questionError = "Couldn’t verify whether asking again might repeat a provider charge. Check Chat and try again.";
    } finally {
      thread.control = undefined;
      redraw();
    }
  }

  async function stop() {
    if (!thread || !connection || currentNotebook.current.id !== notebookId || thread.control) return;
    if (thread.run) return thread.run.stop();
    const pending = savedPending(thread);
    if (!pending?.attempt_id) return;
    const id = pending.attempt_id;
    thread.control = "stop";
    thread.questionError = undefined;
    redraw();
    try {
      let attempt: AttemptStatus;
      try {
        attempt = await stopQuestion(connection, thread.address, id);
      } catch {
        attempt = await getQuestionStatus(connection, thread.address, id);
      }
      if (!matchesStatus(attempt, thread, id, pending.id) || isPendingQuestion(attempt.status)) {
        throw new Error("Question may still be running.");
      }
      rememberTerminal(thread, attempt);
      thread.submitted = undefined;
    } catch {
      thread.questionError = "Couldn’t confirm Stop. Check Chat before sending another question.";
    } finally {
      await refreshThread(thread);
      thread.control = undefined;
      redraw();
    }
  }

  return {
    book, thread, conversationId, options, selected, attachImported, refresh, create, switchConversation,
    openNoteOrigin: (id: string) => {
      if (!book || currentNotebook.current.id !== notebookId) return;
      selectConversation(book, notebookId, id);
      redraw();
    },
    waiting: Boolean(thread && (thread.run || savedPending(thread))),
    sendReady: Boolean(thread && canStart(thread)),
    send: () => { if (thread) start(thread, thread.draft); },
    retry, stop,
    acknowledgeUncertain: () => {
      if (!thread || thread.uncertain !== "reviewed") return;
      thread.uncertain = undefined;
      thread.questionError = undefined;
      redraw();
    },
    changeAttachment: (id: string, selected: boolean) => {
      if (thread && currentNotebook.current.id === notebookId) changeAttachment(thread, id, selected);
    },
    removeUnavailable: () => {
      if (!thread?.saved || currentNotebook.current.id !== notebookId) return;
      const unavailable = new Set(selected.filter(source => source.status === "unavailable").map(source => source.id));
      const ids = thread.pickerChoices ?? thread.saved.selected_source_ids;
      void saveAttachments(thread, ids.filter(id => !unavailable.has(id)));
    },
    changeDraft: (value: string) => {
      if (!thread || currentNotebook.current.id !== notebookId) return;
      thread.draft = value;
      ++thread.draftRevision;
      redraw();
    },
  };
}
