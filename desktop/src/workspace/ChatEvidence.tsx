import { useState } from "react";
import type { CitationAddress } from "../api/questions";
import type { components } from "../api/generated/schema";
import { Button, PageTab } from "./ui";

export interface Citation {
  id: string;
  title: string;
  page?: number;
  excerpt?: string;
  saved?: { address: CitationAddress; reference: components["schemas"]["SavedPassageRef"] };
}

export interface Message {
  id: string;
  role: "question" | "answer";
  paragraphs: readonly {
    text: string;
    lead?: string;
    citations?: readonly Citation[];
    support?: "fully_supported" | "partially_supported" | "conflicting";
  }[];
  attachments?: readonly { id: string; title: string }[];
  checked?: { answerId: string; coverage: "full" | "partial" | "no_answer"; caveats: readonly string[] };
  unavailable?: string;
  savedReferences?: readonly Citation[];
}

export type OpenCitation = (citation: Citation, opener: HTMLButtonElement) => void;

const coverageLabels = { full: "Full answer", partial: "Partial answer", no_answer: "No answer" };
const supportLabels = {
  fully_supported: "Fully supported",
  partially_supported: "Partly supported",
  conflicting: "Sources disagree",
};

function citationLabel(citation: Citation) {
  if (citation.saved) return `Open citation ${citation.saved.address.ordinal + 1}`;
  return citation.page === undefined ? `Citation unavailable: ${citation.title}`
    : `Open citation: ${citation.title}, page ${citation.page}`;
}

function savedPdfLabel(citation: Citation) {
  return citation.saved ? `Open cited PDF ${citation.saved.address.ordinal + 1}` : citation.title;
}

export function MessageContent({ message, onCitation }: {
  message: Message;
  onCitation: OpenCitation;
}) {
  if (message.unavailable) return <>
    <p className="chat-status">{message.unavailable}</p>
    {message.savedReferences?.length ? <ul className="chat-files" aria-label="Saved PDF references">
      {message.savedReferences.map(citation => <li key={citation.id}>
        <Button variant="quiet" size="compact" onClick={event => onCitation(citation, event.currentTarget)}>
          {savedPdfLabel(citation)}
        </Button>
      </li>)}
    </ul> : null}
  </>;

  const citations = [...new Map(message.paragraphs.flatMap(
    (paragraph) => (paragraph.citations ?? []).map((citation) => [citation.id, citation] as const),
  )).values()];
  const numbers = new Map(citations.map((citation, index) => [
    citation.id, citation.saved ? citation.saved.address.ordinal + 1 : index + 1,
  ]));
  const checked = message.checked;
  return <div className="chat-message-content">
    {checked ? <p className="chat-coverage">{coverageLabels[checked.coverage]}</p> : null}
    {message.paragraphs.map(({ lead, text, citations: refs, support }, index) => {
      const lastWord = refs?.length ? text.trimEnd().split(/\s+/u).at(-1) : undefined;
      const tailStart = lastWord ? text.lastIndexOf(lastWord) : text.length;
      return <p className="chat-claim" key={index} dir="auto">
        {support ? <bdi className="chat-claim__support" data-support={support}>{supportLabels[support]}</bdi> : null}
        {lead ? `${lead} ` : null}{text.slice(0, tailStart)}
        {refs?.length ? <span className="chat-claim__tail">
          {text.slice(tailStart)}
          {refs.map((citation) => <button key={citation.id} type="button" data-ui="citation" className="chat-citation"
            aria-label={citationLabel(citation)} title={citationLabel(citation)} data-cited="true"
            onClick={(event) => onCitation(citation, event.currentTarget)}>
            <bdi>{numbers.get(citation.id)}</bdi>
          </button>)}
        </span> : null}
      </p>;
    })}
    {checked?.caveats.length ? <ul className="chat-caveats" aria-label="Caveats">
      {checked.caveats.map((caveat, index) => <li key={index} dir="auto">{caveat}</li>)}
    </ul> : null}
    {citations.length ? <CitationSources citations={citations} onCitation={onCitation} /> : null}
  </div>;
}

function CitationSources({ citations, onCitation }: {
  citations: readonly Citation[];
  onCitation: OpenCitation;
}) {
  const [selected, setSelected] = useState(citations[0].id);
  const citation = citations.find((item) => item.id === selected) ?? citations[0];
  return <details className="chat-sources">
    <summary>Sources ({citations.length})</summary>
    <div className="chat-sources__choices" role="group" aria-label="Cited sources">
      {citations.map((item, index) => <button key={item.id} type="button" data-ui="source-choice" dir="auto" aria-pressed={item.id === citation.id}
        onClick={() => setSelected(item.id)}>
        <span>{index + 1}</span> <bdi>{item.title}</bdi>
      </button>)}
    </div>
    <div className="chat-sources__passage">
      {citation.excerpt ? <blockquote dir="auto">{citation.excerpt}</blockquote> : null}
      {citation.saved ? <Button variant="quiet" size="compact" onClick={(event) => onCitation(citation, event.currentTarget)}>
        {savedPdfLabel(citation)}
      </Button> : <PageTab page={citation.page} cited reference={citation.title}
        aria-label={citation.page === undefined ? citationLabel(citation) : `Open cited PDF: ${citation.title}, page ${citation.page}`}
        onClick={(event) => onCitation(citation, event.currentTarget)} />}
    </div>
  </details>;
}
