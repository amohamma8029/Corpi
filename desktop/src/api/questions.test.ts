import { afterEach, expect, it, vi } from "vitest";
import {
  askAgain, createConversation, getQuestionStatus, listConversations, listNotes, listReadyQuestionPdfs,
  openAnswer, openCitation, openConversation, openNote, readCitationPdf, saveNote, savePicker, stopQuestion,
  submitQuestion, type AttemptStatus,
} from "./questions";

const connection = { base_url: "http://127.0.0.1:9", token: "launch-token" };
const address = { notebookId: "notebook/detail", conversationId: "thread?1" };
const citation = { ...address, answerId: "answer#1", ordinal: 0 };
const notebookPath = "/notebooks/notebook%2Fdetail";
const conversationPath = `${notebookPath}/conversations/thread%3F1`;
const answerPath = `${conversationPath}/answers/answer%231`;
const attemptPath = `${conversationPath}/questions/attempt%2F1`;
const selection = [{ source_id: "source", source_version_id: "version" }];
const payload = { submission_id: "submission", picker_revision: 3, selected: selection };
const accepted: AttemptStatus = {
  id: "attempt/1", conversation_id: address.conversationId, question_message_id: "question",
  status: "accepted", reason_code: null, generation_started: false, checking_started: false,
  retry_of_attempt_id: null, may_have_prior_charge: false, retry_may_repeat_charge: false, updated_at: "now",
};

afterEach(() => vi.unstubAllGlobals());

it("uses authenticated notebook routes for stored conversations, attempts, Notes and exact citation bytes", async () => {
  const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
  vi.stubGlobal("fetch", fetchMock);
  const signal = new AbortController().signal;
  const picker = { expected_revision: 2, source_ids: ["source"] };
  const calls = [
    { invoke: () => listConversations(connection, address.notebookId, signal), path: `${notebookPath}/conversations`, signal },
    { invoke: () => createConversation(connection, address.notebookId, "Real title"), path: `${notebookPath}/conversations`, method: "POST", body: { title: "Real title" } },
    { invoke: () => openConversation(connection, address), path: conversationPath },
    { invoke: () => listReadyQuestionPdfs(connection, address.notebookId), path: `${notebookPath}/questions/ready-pdfs` },
    { invoke: () => savePicker(connection, address, picker), path: `${conversationPath}/picker`, method: "PUT", body: picker },
    { invoke: () => getQuestionStatus(connection, address, accepted.id, signal), path: attemptPath, signal },
    { invoke: () => stopQuestion(connection, address, accepted.id), path: `${attemptPath}/stop`, method: "POST" },
    { invoke: () => openAnswer(connection, address, citation.answerId), path: answerPath },
    { invoke: () => saveNote(connection, address, citation.answerId), path: `${answerPath}/note`, method: "POST" },
    { invoke: () => listNotes(connection, address.notebookId), path: `${notebookPath}/notes` },
    { invoke: () => openNote(connection, address.notebookId, "note#1"), path: `${notebookPath}/notes/note%231` },
    { invoke: () => openCitation(connection, citation), path: `${answerPath}/citations/0` },
  ];

  for (const call of calls) {
    fetchMock.mockResolvedValueOnce(Response.json({ saved: call.path }));
    expect(await call.invoke()).toEqual({ saved: call.path });
    const [url, init] = fetchMock.mock.lastCall!;
    expect(url).toBe(`${connection.base_url}${call.path}`);
    expect(init.method ?? "GET").toBe(call.method ?? "GET");
    expect(init.signal).toBe(call.signal);
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer launch-token");
    if (call.body) {
      expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
      expect(JSON.parse(String(init.body))).toEqual(call.body);
    } else expect(init.body).toBeUndefined();
  }

  const bytes = new Uint8Array([37, 80, 68, 70]);
  fetchMock.mockResolvedValueOnce(new Response(bytes, { headers: { "Content-Type": "application/pdf" } }));
  expect(await readCitationPdf(connection, citation, signal)).toEqual(bytes);
  expect(fetchMock.mock.lastCall?.[0]).toBe(`${connection.base_url}${answerPath}/citations/0/pdf`);
  expect(fetchMock.mock.lastCall?.[1].signal).toBe(signal);
});

it("delivers each status before EOF across arbitrary UTF-8 chunk boundaries", async () => {
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) { stream = controller; },
  }), { headers: { "Content-Type": "application/x-ndjson; charset=utf-8" } });
  const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>().mockResolvedValue(response);
  vi.stubGlobal("fetch", fetchMock);
  let first!: () => void;
  const firstStatus = new Promise<void>(resolve => { first = resolve; });
  const status = vi.fn(first);
  const question = { ...payload, text: "Question?" };
  const signal = new AbortController().signal;
  const done = submitQuestion(connection, address, question, status, signal);
  const encoder = new TextEncoder();
  const terminal = { ...accepted, status: "failed", reason_code: "test_échec" };
  for (const byte of encoder.encode(`${JSON.stringify(accepted)}\r\n`)) stream.enqueue(Uint8Array.of(byte));
  await firstStatus;
  expect(status.mock.calls).toEqual([[accepted]]);
  for (const byte of encoder.encode(`\n${JSON.stringify(terminal)}\n`)) stream.enqueue(Uint8Array.of(byte));
  stream.close();
  await done;
  expect(status.mock.calls).toEqual([[accepted], [terminal]]);
  const [url, init] = fetchMock.mock.lastCall!;
  expect(url).toBe(`${connection.base_url}${conversationPath}/questions`);
  expect(init.method).toBe("POST");
  expect(init.signal).toBe(signal);
  expect(new Headers(init.headers).get("Authorization")).toBe("Bearer launch-token");
  expect(JSON.parse(String(init.body))).toEqual(question);
});

it("uses Ask again without resending question text and preserves typed HTTP errors", async () => {
  const status = vi.fn();
  const signal = new AbortController().signal;
  const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()
    .mockResolvedValueOnce(Response.json({ detail: { code: "selected_version_changed", source_id: "source" } }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ detail: "Question processing is not available." }, { status: 503 }));
  vi.stubGlobal("fetch", fetchMock);
  await expect(askAgain(connection, address, accepted.id, payload, status, signal))
    .rejects.toMatchObject({ name: "CoreApiError", status: 409, code: "selected_version_changed" });
  const [url, init] = fetchMock.mock.lastCall!;
  expect(url).toBe(`${connection.base_url}${attemptPath}/ask-again`);
  expect(init.method).toBe("POST");
  expect(JSON.parse(String(init.body))).toEqual(payload);
  await expect(submitQuestion(connection, address, { ...payload, text: "Question?" }, status, signal))
    .rejects.toMatchObject({ status: 503, message: "Question processing is not available." });
  expect(status).not.toHaveBeenCalled();
});

it("rejects invalid stream records and non-NDJSON without interpreting answer text", async () => {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(new Response(`${JSON.stringify({ ...accepted, status: "answer", text: "<a>unchecked</a>" })}\n`, {
      headers: { "Content-Type": "application/x-ndjson" },
    }))
    .mockResolvedValueOnce(Response.json(accepted));
  vi.stubGlobal("fetch", fetchMock);
  const status = vi.fn();
  const signal = new AbortController().signal;
  const submit = () => submitQuestion(connection, address, { ...payload, text: "Question?" }, status, signal);
  await expect(submit()).rejects.toThrow("invalid question status");
  await expect(submit()).rejects.toThrow("did not return a question status stream");
  expect(status).not.toHaveBeenCalled();
});
