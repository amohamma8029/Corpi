import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Button, Icon, Textarea } from "./ui";

export interface AttachmentSource {
  id: string;
  title: string;
  status: "ready" | "preparing" | "unavailable";
}

export interface AttachmentPicker {
  sources: readonly AttachmentSource[];
  selected: readonly AttachmentSource[];
  onToggle: (id: string) => void;
  onImport: () => void;
  importLabel?: string;
}

export function Composer({ draft, onDraftChange, attachments, waiting, onSend, onStop }: {
  draft: string;
  onDraftChange: (draft: string) => void;
  attachments: AttachmentPicker;
  waiting: boolean;
  onSend: () => void;
  onStop: () => void;
}) {
  const id = useId();
  const [pickerOpen, setPickerOpen] = useState(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const unready = attachments.selected.find((source) => source.status !== "ready");
  const choices = attachments.sources.filter((source) => source.status !== "unavailable");
  const hasText = Boolean(draft.trim());
  const canSend = !waiting && hasText && !unready;

  useLayoutEffect(() => {
    const field = editor.current;
    if (!field) return;
    const resize = () => {
      field.style.height = "auto";
      field.style.height = `${field.scrollHeight + field.offsetHeight - field.clientHeight}px`;
    };
    resize();
    let width = field.clientWidth;
    const observer = new ResizeObserver(() => {
      if (width === field.clientWidth) return;
      width = field.clientWidth;
      resize();
    });
    observer.observe(field);
    return () => observer.disconnect();
  }, [draft]);

  useLayoutEffect(() => {
    if (pickerOpen) panel.current?.querySelector<HTMLElement>("input, button")?.focus();
  }, [pickerOpen]);

  useEffect(() => {
    if (!pickerOpen) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !picker.current?.contains(event.target)) setPickerOpen(false);
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [pickerOpen]);

  function submitDraft() {
    if (!canSend) return;
    editor.current?.focus({ preventScroll: true });
    onSend();
  }

  return <>
    <form className="composer" onSubmit={(event) => {
      event.preventDefault();
      submitDraft();
    }}>
      <label htmlFor={id} className="visually-hidden">Message Corpi</label>
      <Textarea ref={editor} id={id} rows={1} value={draft} placeholder="Message Corpi…" dir="auto"
        onChange={(event) => onDraftChange(event.currentTarget.value)} onKeyDown={(event) => {
          if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
            event.preventDefault();
            submitDraft();
          }
        }} />
      <div className="composer-actions">
        <div ref={picker} onBlur={(event) => {
          if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setPickerOpen(false);
        }} onKeyDown={(event) => {
          if (event.key !== "Escape" || !pickerOpen) return;
          event.stopPropagation();
          trigger.current?.focus();
          setPickerOpen(false);
        }}>
          <Button ref={trigger} variant="quiet" size="icon" className="composer-attach" aria-label="Attach PDFs" title="Attach PDFs"
            aria-haspopup="dialog" aria-expanded={pickerOpen} aria-controls={pickerOpen ? `${id}-picker` : undefined}
            onClick={() => setPickerOpen(!pickerOpen)}><Icon name="paperclip" /></Button>
          {pickerOpen ? <div ref={panel} id={`${id}-picker`} className="composer-picker" role="dialog" aria-label="Notebook PDFs">
            <div className="composer-picker__heading">Attach from this notebook</div>
            <div className="composer-choices">
              {choices.length ? choices.map((source) => <label key={source.id}>
                <input type="checkbox" checked={attachments.selected.some((selected) => selected.id === source.id)}
                  onChange={() => attachments.onToggle(source.id)} />
                <bdi>{source.title}</bdi>
                {source.status === "preparing" ? <small>Preparing</small> : null}
              </label>) : <p>No ready PDFs yet.</p>}
            </div>
            <Button variant="quiet" className="composer-import" onClick={() => {
              attachments.onImport();
              setPickerOpen(false);
              editor.current?.focus();
            }}>
              <Icon name="plus" /> {attachments.importLabel ?? "Import PDF…"}
            </Button>
          </div> : null}
        </div>
        {attachments.selected.length ? <ul className="composer-files" aria-label="Attached PDFs">
          {attachments.selected.map((source) => <li key={source.id} data-status={source.status}>
            <Icon name="note" />
            <bdi>{source.title}</bdi>
            {source.status === "preparing" ? <small>Preparing</small> : null}
            {source.status === "unavailable" ? <small>Unavailable</small> : null}
            <Button variant="quiet" className="composer-remove" aria-label={`Remove ${source.title} from this message`}
              onClick={(event) => {
                const chip = event.currentTarget.closest("li");
                const neighbor = chip?.nextElementSibling ?? chip?.previousElementSibling;
                const remove = neighbor?.querySelector<HTMLButtonElement>("button");
                if (remove) remove.focus();
                else editor.current?.focus({ preventScroll: true });
                attachments.onToggle(source.id);
              }}>
              <Icon name="close" />
            </Button>
          </li>)}
        </ul> : null}
        {waiting ? <Button size="compact" onClick={() => {
          editor.current?.focus({ preventScroll: true });
          onStop();
        }}>Stop</Button>
          : <Button variant="primary" size="compact" type="submit" aria-keyshortcuts="Control+Enter Meta+Enter" disabled={!canSend}>Send</Button>}
      </div>
    </form>
    <p className={unready?.status === "unavailable" && hasText ? "composer-wait" : "visually-hidden"} role="status">
      {unready ? (
        unready.status === "preparing" ? <>Waiting for <bdi>{unready.title}</bdi> to be ready.</>
          : <>Remove <bdi>{unready.title}</bdi> to send this message.</>
      ) : attachments.selected.length ? "Attached PDFs are ready." : null}
    </p>
  </>;
}
