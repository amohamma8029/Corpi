import { useState } from "react";
import type { AttachmentPicker, AttachmentSource } from "./Composer";
import { Button, Icon, PageTab } from "./ui";

export interface Citation {
  id: string;
  // The notebook source for the draft; the citation ID still identifies the reader destination.
  sourceId?: string;
  title: string;
  page?: number;
  excerpt?: string;
}

export interface Message {
  id: string;
  role: "question" | "answer";
  paragraphs: readonly { text: string; lead?: string; citations?: readonly Citation[] }[];
  attachments?: readonly { id: string; title: string }[];
}

export type OpenCitation = (citation: Citation, opener: HTMLButtonElement) => void;

export type CitationAttachments = Pick<AttachmentPicker, "sources" | "selected"> & {
  onAttach: (source: AttachmentSource) => void;
};

function citationLabel(citation: Citation) {
  return citation.page === undefined ? `Citation unavailable: ${citation.title}`
    : `Open citation: ${citation.title}, page ${citation.page}`;
}

export function MessageContent({ message, onCitation, draftSources }: {
  message: Message;
  onCitation: OpenCitation;
  draftSources: CitationAttachments;
}) {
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
    {citations.length ? <CitationSources citations={citations} onCitation={onCitation} draftSources={draftSources} /> : null}
  </div>;
}

function CitationSources({ citations, onCitation, draftSources }: {
  citations: readonly Citation[];
  onCitation: OpenCitation;
  draftSources: CitationAttachments;
}) {
  const [selected, setSelected] = useState(citations[0].id);
  const citation = citations.find((item) => item.id === selected) ?? citations[0];
  const source = draftSources.sources.find((item) => item.id === citation.sourceId);
  const attached = source?.status === "ready" && draftSources.selected.some((item) => item.id === source.id);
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
      <div className="chat-sources__actions">
        <PageTab page={citation.page} cited reference={citation.title}
          aria-label={citation.page === undefined ? citationLabel(citation) : `Open cited PDF: ${citation.title}, page ${citation.page}`}
          onClick={(event) => onCitation(citation, event.currentTarget)} />
        {source?.status === "ready" ? <Button variant="quiet" size="compact" className="chat-sources__attach"
          aria-label={attached ? `${source.title} attached to draft` : `Attach ${source.title} to draft`}
          disabled={attached} onClick={() => draftSources.onAttach(source)}>
          <Icon name={attached ? "check" : "paperclip"} /> {attached ? "Attached" : "Attach PDF"}
        </Button> : <span className="chat-sources__attachment-state">
          {source?.status === "preparing" ? "PDF preparing" : "PDF unavailable for attachment"}
        </span>}
      </div>
    </div>
  </details>;
}
