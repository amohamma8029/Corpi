import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { ChatIcon } from "./ChatIcons";
import { ComposerModel, type ComposerModels } from "./ComposerModel";
import { Button, Icon, Textarea } from "./ui";

export interface AttachmentSource {
  id: string;
  title: string;
  status: "ready" | "preparing" | "unavailable";
}

export interface AttachmentPicker {
  sources: readonly AttachmentSource[];
  selected: readonly AttachmentSource[];
  onSelectionChange: (id: string, selected: boolean) => void;
  onRemoveUnavailable?: () => void;
  onImport?: () => void;
  importLabel?: string;
}

export function Composer({ draft, onDraftChange, attachments, models, waiting, onSend, onStop, editor,
  sendDisabled, stopDisabled, providerSettings, maxLength }: {
  draft: string;
  onDraftChange: (draft: string) => void;
  attachments: AttachmentPicker;
  models?: ComposerModels;
  waiting: boolean;
  onSend: () => void;
  onStop: () => void;
  editor: RefObject<HTMLTextAreaElement | null>;
  sendDisabled?: boolean;
  stopDisabled?: boolean;
  providerSettings?: ReactNode;
  maxLength?: number;
}) {
  const id = useId();
  const [pickerOpen, setPickerOpen] = useState(false);
  const picker = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const unready = attachments.selected.find((source) => source.status !== "ready");
  const hasMultipleUnavailable = attachments.selected.filter(source => source.status === "unavailable").length > 1;
  const choices = attachments.sources.filter((source) => source.status !== "unavailable");
  const hasText = Boolean(draft.trim());
  const canSend = !waiting && hasText && !unready && !sendDisabled;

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
    <form className="chat-composer" onSubmit={(event) => {
      event.preventDefault();
      submitDraft();
    }}>
      <label htmlFor={id} className="visually-hidden">Message Corpi</label>
      <Textarea ref={editor} id={id} rows={1} value={draft} placeholder="Message Corpi…" dir="auto" maxLength={maxLength}
        onChange={(event) => onDraftChange(event.currentTarget.value)} onKeyDown={(event) => {
          if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
            event.preventDefault();
            submitDraft();
          }
        }} />
      {attachments.selected.length ? <ul className="chat-files chat-composer__files" aria-label="Attached PDFs">
        {attachments.selected.map((source) => <li key={source.id} data-status={source.status}>
          <Icon name="note" />
          <bdi>{source.title}</bdi>
          {source.status === "preparing" ? <small>Preparing</small> : null}
          {source.status === "unavailable" ? <small>Unavailable</small> : null}
          <Button variant="quiet" className="chat-composer__remove" aria-label={`Remove ${source.title} from this message`}
            onClick={(event) => {
              const chip = event.currentTarget.closest("li");
              const neighbor = chip?.nextElementSibling ?? chip?.previousElementSibling;
              const remove = neighbor?.querySelector<HTMLButtonElement>("button");
              if (remove) remove.focus();
              else editor.current?.focus({ preventScroll: true });
              attachments.onSelectionChange(source.id, false);
            }}>
            <Icon name="close" />
          </Button>
        </li>)}
      </ul> : null}
      {hasMultipleUnavailable && attachments.onRemoveUnavailable ? <Button variant="quiet" size="compact"
        className="justify-self-start" onClick={() => {
          editor.current?.focus({ preventScroll: true });
          attachments.onRemoveUnavailable?.();
        }}>Remove unavailable PDFs</Button> : null}
      <div className="chat-composer__actions">
        <div ref={picker} onBlur={(event) => {
          if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setPickerOpen(false);
        }} onKeyDown={(event) => {
          if (event.key !== "Escape" || !pickerOpen) return;
          event.stopPropagation();
          trigger.current?.focus();
          setPickerOpen(false);
        }}>
          <Button ref={trigger} variant="quiet" size="icon" className="chat-composer__attach" aria-label="Attach PDFs" title="Attach PDFs"
            aria-haspopup="dialog" aria-expanded={pickerOpen} aria-controls={pickerOpen ? `${id}-picker` : undefined}
            onClick={() => setPickerOpen(!pickerOpen)}><Icon name="paperclip" /></Button>
          {pickerOpen ? <div ref={panel} id={`${id}-picker`} className="chat-attachment-picker" role="dialog" aria-label="Notebook PDFs">
            <div className="chat-attachment-picker__heading">Attach from this notebook</div>
            <div className="chat-attachment-picker__choices">
              {choices.length ? choices.map((source) => <label key={source.id}>
                <input type="checkbox" checked={attachments.selected.some((selected) => selected.id === source.id)}
                  onChange={(event) => attachments.onSelectionChange(source.id, event.currentTarget.checked)} />
                <bdi>{source.title}</bdi>
                {source.status === "preparing" ? <small>Preparing</small> : null}
              </label>) : <p>No ready PDFs yet.</p>}
            </div>
            {attachments.onImport ? <Button variant="quiet" className="chat-attachment-picker__import" onClick={() => {
              attachments.onImport?.();
              setPickerOpen(false);
              editor.current?.focus();
            }}>
              <Icon name="plus" /> {attachments.importLabel ?? "Import PDF…"}
            </Button> : null}
          </div> : null}
        </div>
        {models ? <ComposerModel {...models} /> : providerSettings}
        {waiting ? <Button size="icon" className="chat-composer__submit" aria-label="Stop" title="Stop" disabled={stopDisabled} onClick={() => {
          editor.current?.focus({ preventScroll: true });
          onStop();
        }}><ChatIcon name="stop" /></Button>
          : <Button variant="primary" size="icon" className="chat-composer__submit" type="submit" aria-label="Send" title="Send"
            aria-keyshortcuts="Control+Enter Meta+Enter" disabled={!canSend}><ChatIcon name="send" /></Button>}
      </div>
    </form>
    <p className={unready?.status === "unavailable" && hasText ? "chat-composer__wait" : "visually-hidden"} role="status">
      {unready ? (
        unready.status === "preparing" ? <>Preparing <bdi>{unready.title}</bdi> for search.</>
          : hasMultipleUnavailable && attachments.onRemoveUnavailable ? "Remove the unavailable PDFs to send this message."
            : <>Remove <bdi>{unready.title}</bdi> to send this message.</>
      ) : attachments.selected.length ? "Attached PDFs are ready." : null}
    </p>
  </>;
}
