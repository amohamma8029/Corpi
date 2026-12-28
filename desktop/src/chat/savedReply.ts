import type { ConversationAddress, SavedAnswer } from "../api/questions";
import type { Citation, Message } from "../workspace/ChatEvidence";

// Schema/rendering v1 in core/questions/answering.py. History only carries
// answer IDs; the checked payload and ordered references come from Core.
const noAnswer = "I couldn't find enough evidence to give a checked answer.";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasKeys(value: Record<string, unknown>, keys: readonly string[]) {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function nonblank(value: unknown): value is string {
  return typeof value === "string" && /[^\p{White_Space}\u001c-\u001f]/u.test(value);
}

function trimmed(value: unknown): value is string {
  return nonblank(value) && !/^[\p{White_Space}\u001c-\u001f]|[\p{White_Space}\u001c-\u001f]$/u.test(value);
}

function identifier(value: unknown, limit: number): value is string {
  return nonblank(value) && Array.from(value).length <= limit && !/[\p{C}\p{Z}]/u.test(value.replaceAll(" ", ""));
}

function parseReference(value: unknown, envelope: boolean): NonNullable<Citation["saved"]>["reference"] | null {
  if (!record(value)) return null;
  const { source_id, source_version_id, passage_id, text_range } = value;
  const keys = ["source_id", "source_version_id", "passage_id"];
  if (Object.hasOwn(value, "text_range")) keys.push("text_range");
  if (!hasKeys(value, keys) || !identifier(source_id, 512) || !identifier(source_version_id, 512)
    || !identifier(passage_id, 512)) return null;
  if (text_range === undefined || (envelope && text_range === null)) {
    return { source_id, source_version_id, passage_id, text_range: null };
  }
  if (!Array.isArray(text_range) || text_range.length !== 2) return null;
  const [start, end] = text_range;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= end) return null;
  return { source_id, source_version_id, passage_id, text_range: [start, end] };
}

function referenceKey(reference: NonNullable<Citation["saved"]>["reference"]) {
  return JSON.stringify([reference.source_id, reference.source_version_id, reference.passage_id, reference.text_range]);
}

export function unavailableReply(id: string, reason = "This saved reply uses a format this version of Corpi can’t display."): Message {
  return { id, role: "answer", paragraphs: [], unavailable: reason };
}

export function savedReply(answer: SavedAnswer, address: ConversationAddress, keepSavedReferences = false): Message {
  const { id, checked, message_id: messageId } = answer;
  const invalid = unavailableReply(messageId, "This saved reply is invalid and can’t be displayed.");
  if (!record(checked) || !identifier(checked.attempt_id, 512) || !Array.isArray(checked.citations)) return invalid;
  const supported = checked.schema_version === 1 && checked.rendering_version === 1;
  if (!supported && !keepSavedReferences) return unavailableReply(messageId);
  const savedReferences: Citation[] = [];
  const citations = new Map<string, Citation>();
  for (const [ordinal, raw] of checked.citations.entries()) {
    const reference = parseReference(raw, true);
    if (!reference) return invalid;
    const citation = {
      id: `${id}:${ordinal}`,
      title: `Cited PDF ${ordinal + 1}`,
      saved: { address: { ...address, answerId: id, ordinal }, reference },
    };
    if (supported) {
      const key = referenceKey(reference);
      if (citations.has(key)) return invalid;
      citations.set(key, citation);
    } else savedReferences.push(citation);
  }
  if (!supported) {
    // Old Notes can still open the exact references in their separate envelope.
    return { ...unavailableReply(messageId), savedReferences };
  }

  let payload: unknown;
  try {
    if (typeof checked.payload_json !== "string") return invalid;
    payload = JSON.parse(checked.payload_json);
  } catch {
    return invalid;
  }
  if (!record(payload) || !hasKeys(payload, [
    "schema_version", "rendering_version", "answer_coverage", "answer", "claims", "caveats", "source_conflicts",
  ]) || payload.schema_version !== checked.schema_version || payload.rendering_version !== checked.rendering_version) {
    return invalid;
  }
  const { answer_coverage: coverage, claims, caveats, source_conflicts: conflicts } = payload;
  if ((coverage !== "full" && coverage !== "partial" && coverage !== "no_answer")
    || !Array.isArray(claims) || (coverage === "no_answer") !== (claims.length === 0)
    || !Array.isArray(caveats) || !caveats.every(nonblank) || !Array.isArray(conflicts)) return invalid;

  const paragraphs: Message["paragraphs"][number][] = [];
  const claimIds = new Set<string>();
  const used = new Set<string>();
  const conflictingClaims = new Map<string, { text: string; keys: string[] }>();
  for (const claim of claims) {
    if (!record(claim) || !hasKeys(claim, ["claim_id", "text", "support", "citations"])) return invalid;
    const { claim_id: claimId, text, support } = claim;
    if (!identifier(claimId, 200) || !trimmed(claimId) || claimIds.has(claimId) || !trimmed(text)
      || (support !== "fully_supported" && support !== "partially_supported" && support !== "conflicting")
      || !Array.isArray(claim.citations) || !claim.citations.length) return invalid;
    claimIds.add(claimId);
    const keys: string[] = [];
    const references = new Set<Citation>();
    for (const raw of claim.citations) {
      const reference = parseReference(raw, false);
      if (!reference) return invalid;
      const key = referenceKey(reference);
      const citation = citations.get(key);
      // Core deduplicates by exact passage and range, in first-use order.
      if (!citation?.saved || (!used.has(key) && citation.saved.address.ordinal !== used.size)) return invalid;
      used.add(key);
      keys.push(key);
      references.add(citation);
    }
    paragraphs.push({ text, support, citations: [...references] });
    if (support === "conflicting") conflictingClaims.set(claimId, { text, keys });
  }
  if (used.size !== citations.size || conflicts.length !== conflictingClaims.size) return invalid;
  for (const conflict of conflicts) {
    if (!record(conflict) || !hasKeys(conflict, ["claim_id", "text", "citations"])
      || typeof conflict.claim_id !== "string") return invalid;
    const claim = conflictingClaims.get(conflict.claim_id);
    if (!claim || claim.text !== conflict.text || !Array.isArray(conflict.citations)
      || conflict.citations.length !== claim.keys.length) return invalid;
    if (!conflict.citations.every((raw, index) => {
      const reference = parseReference(raw, false);
      return reference && referenceKey(reference) === claim.keys[index];
    })) return invalid;
    conflictingClaims.delete(conflict.claim_id);
  }
  const text = paragraphs.length ? paragraphs.map(paragraph => paragraph.text).join(" ") : noAnswer;
  if (payload.answer !== text) return invalid;
  return {
    id: messageId, role: "answer",
    checked: { answerId: id, coverage, caveats },
    paragraphs: paragraphs.length ? paragraphs : [{ text }],
  };
}
