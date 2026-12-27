import { coreBinary, coreRequest, coreResponse, type CoreConnection } from "./client";
import type { components } from "./generated/schema";

type Questions = components["schemas"];
export type ConversationRecord = Questions["Conversation"];
export type ConversationView = Questions["ConversationView"];
export type SelectedPdf = Questions["SelectedPdf"];
export type AttemptStatus = Questions["AttemptStatus"];
export type QuestionSubmit = Questions["QuestionSubmit"];
export type QuestionRetry = Questions["QuestionRetry"];
export type SavedAnswer = Questions["SavedAnswer"];
export type NoteRecord = Questions["Note"];
export type OpenNote = Questions["OpenNote"];
export type SavedPdfPassage = Questions["SavedPdfPassage"];

export interface ConversationAddress {
  notebookId: string;
  conversationId: string;
}

export interface CitationAddress extends ConversationAddress {
  answerId: string;
  ordinal: number;
}

const segment = encodeURIComponent;
const notebookPath = (id: string) => `/notebooks/${segment(id)}`;
const conversationsPath = (id: string) => `${notebookPath(id)}/conversations`;
const conversationPath = ({ notebookId, conversationId }: ConversationAddress) =>
  `${conversationsPath(notebookId)}/${segment(conversationId)}`;
const attemptPath = (address: ConversationAddress, id: string) =>
  `${conversationPath(address)}/questions/${segment(id)}`;
const answerPath = (address: ConversationAddress, id: string) =>
  `${conversationPath(address)}/answers/${segment(id)}`;
const citationPath = (citation: CitationAddress) =>
  `${answerPath(citation, citation.answerId)}/citations/${segment(citation.ordinal)}`;

function jsonWrite(method: "POST" | "PUT", payload: unknown): RequestInit {
  return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) };
}

export function listConversations(connection: CoreConnection, notebookId: string, signal?: AbortSignal) {
  return coreRequest<ConversationRecord[]>(connection, conversationsPath(notebookId), { signal });
}

export function createConversation(connection: CoreConnection, notebookId: string, title: string) {
  return coreRequest<ConversationRecord>(connection, conversationsPath(notebookId), jsonWrite("POST", { title }));
}

export function openConversation(connection: CoreConnection, address: ConversationAddress, signal?: AbortSignal) {
  return coreRequest<ConversationView>(connection, conversationPath(address), { signal });
}

export function listReadyQuestionPdfs(connection: CoreConnection, notebookId: string, signal?: AbortSignal) {
  return coreRequest<SelectedPdf[]>(connection, `${notebookPath(notebookId)}/questions/ready-pdfs`, { signal });
}

export function savePicker(connection: CoreConnection, address: ConversationAddress, payload: Questions["PickerUpdate"]) {
  return coreRequest<ConversationRecord>(connection, `${conversationPath(address)}/picker`, jsonWrite("PUT", payload));
}

export function getQuestionStatus(connection: CoreConnection, address: ConversationAddress, id: string, signal?: AbortSignal) {
  return coreRequest<AttemptStatus>(connection, attemptPath(address, id), { signal });
}

export function stopQuestion(connection: CoreConnection, address: ConversationAddress, id: string) {
  return coreRequest<AttemptStatus>(connection, `${attemptPath(address, id)}/stop`, { method: "POST" });
}

export function openAnswer(connection: CoreConnection, address: ConversationAddress, id: string, signal?: AbortSignal) {
  return coreRequest<SavedAnswer>(connection, answerPath(address, id), { signal });
}

export function saveNote(connection: CoreConnection, address: ConversationAddress, answerId: string) {
  return coreRequest<NoteRecord>(connection, `${answerPath(address, answerId)}/note`, { method: "POST" });
}

export function listNotes(connection: CoreConnection, notebookId: string, signal?: AbortSignal) {
  return coreRequest<NoteRecord[]>(connection, `${notebookPath(notebookId)}/notes`, { signal });
}

export function openNote(connection: CoreConnection, notebookId: string, noteId: string, signal?: AbortSignal) {
  return coreRequest<OpenNote>(connection, `${notebookPath(notebookId)}/notes/${segment(noteId)}`, { signal });
}

export function openCitation(connection: CoreConnection, address: CitationAddress, signal?: AbortSignal) {
  return coreRequest<SavedPdfPassage>(connection, citationPath(address), { signal });
}

export function readCitationPdf(connection: CoreConnection, address: CitationAddress, signal?: AbortSignal) {
  return coreBinary(connection, `${citationPath(address)}/pdf`, signal);
}

export function submitQuestion(
  connection: CoreConnection, address: ConversationAddress, payload: QuestionSubmit,
  onStatus: (status: AttemptStatus) => void, signal: AbortSignal,
) {
  return streamQuestion(connection, `${conversationPath(address)}/questions`, payload, onStatus, signal);
}

export function askAgain(
  connection: CoreConnection, address: ConversationAddress, id: string, payload: QuestionRetry,
  onStatus: (status: AttemptStatus) => void, signal: AbortSignal,
) {
  return streamQuestion(connection, `${attemptPath(address, id)}/ask-again`, payload, onStatus, signal);
}

const statuses = new Set(["accepted", "running", "completed", "stopped", "interrupted", "failed"]);

function readStatus(line: string): AttemptStatus {
  const status: Partial<AttemptStatus> | null = JSON.parse(line);
  if (!status || typeof status.id !== "string" || !status.id
    || typeof status.conversation_id !== "string" || !status.conversation_id
    || typeof status.question_message_id !== "string" || !status.question_message_id
    || typeof status.status !== "string" || !statuses.has(status.status)
    || (status.reason_code !== null && typeof status.reason_code !== "string")
    || (status.retry_of_attempt_id !== null && typeof status.retry_of_attempt_id !== "string")
    || typeof status.generation_started !== "boolean" || typeof status.checking_started !== "boolean"
    || typeof status.may_have_prior_charge !== "boolean" || typeof status.retry_may_repeat_charge !== "boolean"
    || typeof status.updated_at !== "string") {
    throw new Error("Core returned an invalid question status.");
  }
  return status as AttemptStatus;
}

async function streamQuestion(
  connection: CoreConnection, path: string, payload: QuestionRetry,
  onStatus: (status: AttemptStatus) => void, signal: AbortSignal,
): Promise<void> {
  const response = await coreResponse(connection, path, { ...jsonWrite("POST", payload), signal });
  const mediaType = response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  if (mediaType !== "application/x-ndjson" || !response.body) {
    await response.body?.cancel();
    throw new Error("Core did not return a question status stream.");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) onStatus(readStatus(line));
      }
      if (done) {
        if (pending.trim()) onStatus(readStatus(pending));
        return;
      }
    }
  } finally {
    // A malformed response must release the request so the core can fence its worker.
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
