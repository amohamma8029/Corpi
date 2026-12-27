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
  paragraphs: readonly { text: string; lead?: string; citations?: readonly Citation[] }[];
  attachments?: readonly { id: string; title: string }[];
  unavailable?: string;
  savedReferences?: readonly Citation[];
}

export type OpenCitation = (citation: Citation, opener: HTMLButtonElement) => void;

function citationLabel(citation: Citation) {
  return citation.page === undefined ? `Citation unavailable: ${citation.title}`
    : `Open citation: ${citation.title}, page ${citation.page}`;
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
          {citation.title}
        </Button>
      </li>)}
    </ul> : null}
  </>;

  const citations = [...new Map(message.paragraphs.flatMap(
    (paragraph) => (paragraph.citations ?? []).map((citation) => [citation.id, citation] as const),
  )).values()];
  const numbers = new Map(citations.map((citation, index) => [citation.id, index + 1]));
  return <div className="chat-message-content">
    {message.paragraphs.map(({ lead, text, citations: refs }, index) => {
      const lastWord = refs?.length ? text.trimEnd().split(/\s+/u).at(-1) : undefined;
      const tailStart = lastWord ? text.lastIndexOf(lastWord) : text.length;
      return <p className="chat-claim" key={index} dir="auto">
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
      <PageTab page={citation.page} cited reference={citation.title}
        aria-label={citation.page === undefined ? citationLabel(citation) : `Open cited PDF: ${citation.title}, page ${citation.page}`}
        onClick={(event) => onCitation(citation, event.currentTarget)} />
    </div>
  </details>;
}
