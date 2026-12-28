import { expect, it } from "vitest";
import type { SavedAnswer } from "../api/questions";
import { savedReply } from "./savedReply";

const address = { notebookId: "book", conversationId: "thread" };
const passage = { source_id: "source", source_version_id: "old-version", passage_id: "passage" };
const claim = {
  claim_id: "first", text: "Rain fell in May.", support: "fully_supported", citations: [passage],
};
const payload = {
  schema_version: 1,
  rendering_version: 1,
  answer_coverage: "full",
  answer: claim.text,
  claims: [claim],
  caveats: [],
  source_conflicts: [],
};

function saved(payloadJson: string, changes?: Partial<SavedAnswer["checked"]>): SavedAnswer {
  return {
    id: "answer", message_id: "reply",
    checked: {
      attempt_id: "attempt", schema_version: 1, rendering_version: 1,
      payload_json: payloadJson, retrieval_settings_json: "{}",
      citations: [{ ...passage, text_range: null }],
      ...changes,
    },
  };
}

it("recognizes the checked full and no-answer outcomes", () => {
  const full = savedReply(saved(JSON.stringify(payload)), address);
  expect(full.checked).toEqual({ answerId: "answer", coverage: "full", caveats: [] });
  expect(full.paragraphs[0]).toMatchObject({ text: claim.text, support: "fully_supported" });
  expect(full.paragraphs[0].citations?.[0].saved).toEqual({
    address: { ...address, answerId: "answer", ordinal: 0 }, reference: { ...passage, text_range: null },
  });
  const text = "I couldn't find enough evidence to give a checked answer.";
  const caveats = ["The selected sources do not provide enough evidence to answer the question."];
  const empty = savedReply(saved(JSON.stringify({
    ...payload, answer_coverage: "no_answer", answer: text, claims: [], caveats,
  }), { citations: [] }), address);
  expect(empty.checked).toEqual({ answerId: "answer", coverage: "no_answer", caveats });
  expect(empty.paragraphs).toEqual([{ text }]);
});

it.each([
  ["unreadable JSON", "{"],
  ["version mismatch", JSON.stringify({ ...payload, rendering_version: 2 })],
  ["unclaimed answer text", JSON.stringify({ ...payload, answer: "Extra model text." })],
  ["coverage mismatch", JSON.stringify({ ...payload, answer_coverage: "no_answer" })],
  ["unvalidated claim", JSON.stringify({ ...payload, claims: [{ ...claim, support: "unsupported" }] })],
  ["wrong PDF version", JSON.stringify({ ...payload, claims: [{ ...claim, citations: [{ ...passage, source_version_id: "replacement" }] }] })],
  ["wrong passage range", JSON.stringify({ ...payload, claims: [{ ...claim, citations: [{ ...passage, text_range: [0, 4] }] }] })],
  ["embedded citation link", JSON.stringify({ ...payload, claims: [{ ...claim, citations: [{ ...passage, url: "https://example.invalid" }] }] })],
  ["missing conflict", JSON.stringify({ ...payload, claims: [{ ...claim, support: "conflicting" }] })],
  ["different conflict", JSON.stringify({ ...payload, claims: [{ ...claim, support: "conflicting" }],
    source_conflicts: [{ claim_id: claim.claim_id, text: "Extra text.", citations: [passage] }] })],
])("rejects a saved v1 payload with %s", (_, json) => {
  expect(savedReply(saved(json), address, true)).toMatchObject({
    unavailable: "This saved reply is invalid and can’t be displayed.", paragraphs: [],
  });
  expect(savedReply(saved(json), address, true).checked).toBeUndefined();
  expect(savedReply(saved(json), address, true).savedReferences).toBeUndefined();
});

it("requires exactly the unique v1 references but preserves independent ordinals for unsupported Notes", () => {
  const duplicate = [{ ...passage, text_range: null }, { ...passage, text_range: null }];
  expect(savedReply(saved(JSON.stringify(payload), { citations: duplicate }), address).checked).toBeUndefined();
  expect(savedReply(saved(JSON.stringify(payload), {
    citations: [...duplicate.slice(0, 1), { ...passage, passage_id: "unused" }],
  }), address).checked).toBeUndefined();
  const unsupported = saved("unreadable legacy body", { rendering_version: 9, citations: duplicate });
  expect(savedReply(unsupported, address).savedReferences).toBeUndefined();
  expect(savedReply(unsupported, address, true).savedReferences?.map(citation => citation.saved?.address.ordinal))
    .toEqual([0, 1]);
});
