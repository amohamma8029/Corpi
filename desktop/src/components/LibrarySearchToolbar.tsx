import { useLayoutEffect, useRef, type ComponentProps, type ReactNode, type RefObject } from "react";
import { Button, Icon } from "../workspace/ui";
import "./NotebookSearch.css";

export function LibrarySearchToolbar({
  inputRef, inputLabel = "Find passages in PDFs", query, onQueryChange, onSubmit, busy,
  onCompositionStart, onCompositionEnd, optionsOpen, onOptionsChange, matchingModeActive,
  addPdf, children,
}: {
  inputRef: RefObject<HTMLInputElement | null>;
  inputLabel?: string;
  query: string;
  onQueryChange: (query: string) => void;
  onSubmit: () => void;
  busy?: boolean;
  onCompositionStart?: ComponentProps<"input">["onCompositionStart"];
  onCompositionEnd?: ComponentProps<"input">["onCompositionEnd"];
  optionsOpen: boolean;
  onOptionsChange: (open: boolean) => void;
  matchingModeActive: boolean;
  addPdf?: ReactNode;
  children: ReactNode;
}) {
  const optionsButton = useRef<HTMLButtonElement>(null);
  const optionsHeading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    if (optionsOpen) optionsHeading.current?.focus({ preventScroll: true });
  }, [optionsOpen]);

  function closeOptions() {
    onOptionsChange(false);
    optionsButton.current?.focus({ preventScroll: true });
  }

  return <>
    <div className="notebook-search__toolbar">
      <form className="notebook-search__bar" onSubmit={(event) => {
        event.preventDefault();
        if (query.trim() && !busy) onSubmit();
      }}>
        <Icon name="search" />
        <label htmlFor="notebook-search-query" className="visually-hidden">{inputLabel}</label>
        <input ref={inputRef} id="notebook-search-query" type="search" placeholder="Find passages in PDFs"
          dir="auto" autoComplete="off" maxLength={8192} value={query}
          onChange={event => onQueryChange(event.currentTarget.value)}
          onCompositionStart={onCompositionStart} onCompositionEnd={onCompositionEnd} />
        {query ? <Button size="icon" variant="quiet" className="notebook-search__tool"
          aria-label="Clear search" title="Clear search" onClick={() => {
            onQueryChange("");
            inputRef.current?.focus({ preventScroll: true });
          }}><Icon name="close" /></Button> : null}
        <Button ref={optionsButton} size="icon" variant="quiet" id="search-settings-toggle"
          className="notebook-search__tool notebook-search__options-toggle" aria-label="Search options"
          aria-expanded={optionsOpen} aria-controls="notebook-search-options" title="Search options"
          data-matching-mode={matchingModeActive || undefined}
          onClick={() => optionsOpen ? closeOptions() : onOptionsChange(true)} onKeyDown={event => {
            if (optionsOpen && event.key === "Escape") {
              event.preventDefault();
              closeOptions();
            }
          }}>
          <svg aria-hidden="true" width="18" height="18" viewBox="0 0 20 20" fill="none"
            stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
            <path d="M2 6h3m4 0h9M2 14h9m4 0h3" /><circle cx="7" cy="6" r="2" /><circle cx="13" cy="14" r="2" />
          </svg>
        </Button>
        <Button size="icon" variant="quiet" className="notebook-search__tool notebook-search__submit"
          type="submit" aria-label="Search" title="Search (Enter)" disabled={busy || !query.trim()}>
          <svg aria-hidden="true" width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor"
            strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
            <path d="M16 4v8H4m5-5-5 5 5 5" />
          </svg>
        </Button>
      </form>
      {addPdf}
    </div>
    <section id="notebook-search-options" className="notebook-search__options"
      aria-labelledby="notebook-search-options-title" hidden={!optionsOpen} onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented) {
          event.preventDefault();
          event.stopPropagation();
          closeOptions();
        }
      }}>
      {optionsOpen ? <>
        <div className="notebook-search__options-header">
          <h2 ref={optionsHeading} id="notebook-search-options-title" tabIndex={-1}>Search options</h2>
          <Button size="icon" variant="quiet" className="notebook-search__tool" aria-label="Close search options"
            onClick={closeOptions}><Icon name="close" /></Button>
        </div>
        {children}
      </> : null}
    </section>
  </>;
}
