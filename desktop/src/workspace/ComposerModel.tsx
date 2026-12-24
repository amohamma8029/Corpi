import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Button, Icon } from "./ui";

export interface ComposerModelChoice {
  id: string;
  label: string;
  efforts: readonly string[];
}

export interface ComposerModelSelection {
  modelId: string;
  effort: string;
}

export interface ComposerModels {
  choices: readonly ComposerModelChoice[];
  selection: ComposerModelSelection;
  onChange: (selection: ComposerModelSelection) => void;
}

export function ComposerModel({ choices, selection, onChange }: ComposerModels) {
  const id = useId();
  const [pending, setPending] = useState<ComposerModelSelection>();
  const anchor = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLSelectElement>(null);
  const active = choices.find((choice) => choice.id === selection.modelId);
  const editing = choices.find((choice) => choice.id === pending?.modelId);
  const open = Boolean(pending && editing);

  useLayoutEffect(() => {
    if (open) field.current?.focus({ preventScroll: true });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !anchor.current?.contains(event.target)) setPending(undefined);
    }
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);

  function close() {
    trigger.current?.focus({ preventScroll: true });
    setPending(undefined);
  }

  if (!active) return null;
  return <div className="chat-model" ref={anchor} onBlur={(event) => {
    if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setPending(undefined);
  }} onKeyDown={(event) => {
    if (pending && event.key === "Escape") { event.stopPropagation(); close(); }
  }}>
    <Button ref={trigger} variant="quiet" size="compact" aria-label="Model and effort" aria-haspopup="dialog"
      aria-expanded={Boolean(pending)} aria-controls={pending ? id : undefined}
      onClick={() => pending ? close() : setPending(selection)}>
      <bdi>{active.label}</bdi>{selection.effort ? <small>{selection.effort}</small> : null}<Icon name="chevron" />
    </Button>
    {pending && editing ? <div className="chat-model__picker" id={id} role="dialog" aria-label="Model and effort">
      <label className="chat-model__field">
        Model
        <select value={pending.modelId} ref={field}
          onChange={(event) => {
            const model = choices.find((choice) => choice.id === event.currentTarget.value);
            if (model) setPending({ modelId: model.id, effort: model.efforts.includes(pending.effort) ? pending.effort : model.efforts[0] ?? "" });
          }}>
          {choices.map((choice) => <option key={choice.id} value={choice.id}>{choice.label}</option>)}
        </select>
      </label>
      {editing.efforts.length ? <fieldset>
        <legend>Reasoning effort</legend>
        <div className="chat-model__efforts">
          {editing.efforts.map((effort) => <label key={effort}>
            <input type="radio" name={`${id}-effort`} value={effort} checked={effort === pending.effort}
              onChange={() => setPending({ ...pending, effort })} />
            <span>{effort}</span>
          </label>)}
        </div>
      </fieldset> : null}
      <Button variant="primary" size="compact" onClick={() => { onChange(pending); close(); }}>Use model</Button>
    </div> : null}
  </div>;
}
