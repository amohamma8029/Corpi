import { useLayoutEffect, useRef, useState } from "react";
import type { Message } from "./ChatEvidence";
import { ChatIcon } from "./ChatIcons";
import { Button, Icon } from "./ui";

export function CopyAnswer({ message }: { message: Message }) {
  const [state, setState] = useState<"idle" | "writing" | "copied" | "manual">("idle");
  const opener = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const text = message.paragraphs.map(({ lead, text }) => lead ? `${lead} ${text}` : text).join("\n\n");

  useLayoutEffect(() => {
    if (state === "copied") {
      const timer = window.setTimeout(() => setState("idle"), 1600);
      return () => window.clearTimeout(timer);
    }
    if (state === "manual") {
      dialog.current?.showModal();
      field.current?.focus();
      field.current?.select();
    }
  }, [state]);

  async function copy() {
    if (state !== "idle") return;
    setState("writing");
    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
    } catch {
      setState("manual");
    }
  }

  function close() {
    dialog.current?.close();
    setState("idle");
    opener.current?.focus({ preventScroll: true });
  }

  const label = state === "copied" ? "Copied" : "Copy answer";
  return <>
    <Button ref={opener} variant="quiet" size="icon" aria-label={label} title={label}
      aria-busy={state === "writing"} onClick={copy}>
      {state === "copied" ? <Icon name="check" /> : <ChatIcon name="copy" />}
    </Button>
    <span className="visually-hidden" role="status">{state === "copied" ? "Copied" : ""}</span>
    {state === "manual" ? <dialog ref={dialog} className="chat-copy" aria-label="Copy answer"
      onCancel={(event) => { event.preventDefault(); close(); }}>
      <header><h2>Copy answer</h2><Button variant="quiet" size="icon" aria-label="Close copy answer"
        onClick={close}><Icon name="close" /></Button></header>
      <p>Couldn’t copy automatically. Use your device’s copy shortcut to copy the selected answer.</p>
      <textarea ref={field} aria-label="Answer text" readOnly rows={7} dir="auto" value={text} />
    </dialog> : null}
  </>;
}
