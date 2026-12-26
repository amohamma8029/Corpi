import { useCallback, useRef, useState, type RefObject } from "react";
import { LibrarySearchToolbar } from "../components/LibrarySearchToolbar";
import { Library, type FileOrder, type Reading } from "../workspace/Library";
import { Button, Icon, PageTab } from "../workspace/ui";
import { samplePassages, type PreviewPdf, type PreviewSource } from "./fixtures";
import "./preview.css";

export interface LibrarySearch {
  query: string;
  exact: boolean;
}

export function PreviewLibrary({ notebookId, sources, selected, onSelect, search, onSearch, searchField, order, onOrder,
  history, onOpen, onAdd, canAdd }: {
  notebookId: string;
  sources: readonly PreviewSource[];
  selected: string;
  onSelect: (id: string) => void;
  search: LibrarySearch;
  onSearch: (search: LibrarySearch) => void;
  searchField: RefObject<HTMLInputElement | null>;
  order: FileOrder;
  onOrder: (order: FileOrder) => void;
  history: Reading[];
  onOpen: (pdf: PreviewPdf, page: number, opener: HTMLElement) => void;
  onAdd: () => void;
  canAdd: boolean;
}) {
  const [optionsOpen, setOptionsOpen] = useState(false);
  const passageHeading = useRef<HTMLHeadingElement>(null);
  const query = search.query.trim();
  const wordPattern = /[\p{L}\p{N}\p{M}]+/gu;
  const words = query.toLocaleLowerCase().match(wordPattern) ?? [];
  const phrase = words.join(" ");
  const matches = (text: string) => {
    if (!words.length) return false;
    const folded = text.toLocaleLowerCase();
    if (!search.exact) return words.every((word) => folded.includes(word));
    const textWords = folded.match(wordPattern)?.join(" ") ?? "";
    return ` ${textWords} `.includes(` ${phrase} `);
  };
  const ready = sources.filter((source) => source.status === "ready");
  const passages = samplePassages.filter(({ sourceId, text }) => ready.some((source) => source.id === sourceId) && matches(text));
  const available = sources.filter((source) => source.status !== "unavailable");
  const files = available.map((source, index) => {
    const date = new Date(Date.UTC(2026, 2, 1 + index)).toISOString();
    return {
      id: source.id, notebook_id: notebookId, display_name: source.title, created_at: date, updated_at: date,
      current_import_id: source.status === "ready" ? source.pdf.id : null,
      pending_import_id: source.status === "preparing" ? source.id : null,
      page_count: source.status === "ready" ? 2 : null,
      description: source.detail.replace(/^2 pages · /, ""),
    };
  });
  const filteredFiles = query ? files.filter((file) => matches(file.display_name)) : files;
  const details = available.find((source) => source.id === selected);
  const localPdf = useCallback((sourceId: string, importId: string) => {
    const source = sources.find((item) => item.id === sourceId);
    return source?.status === "ready" && source.pdf.id === importId ? source.pdf : undefined;
  }, [sources]);
  const load = useCallback((sourceId: string, importId: string, signal: AbortSignal) => {
    const pdf = localPdf(sourceId, importId);
    if (!pdf) return Promise.reject(new Error("This sample PDF is unavailable."));
    return pdf.loadBytes(signal);
  }, [localPdf]);

  return <section className="workspace-page native-sources preview-library" aria-label="Library">
    <header className="workspace-view-header"><h1>Library</h1></header>
    <LibrarySearchToolbar inputRef={searchField} inputLabel="Search files and passages"
      query={search.query} onQueryChange={query => onSearch({ ...search, query })}
      onSubmit={() => passageHeading.current?.focus({ preventScroll: true })}
      optionsOpen={optionsOpen} onOptionsChange={setOptionsOpen} matchingModeActive={search.exact}
      addPdf={<Button variant="primary" id="add-pdf" aria-label="Add sample PDF" onClick={onAdd} disabled={!canAdd}>
        <Icon name="plus" /> Add PDF
      </Button>}>
      <div className="notebook-search__match-options">
        <label><input type="checkbox" checked={search.exact} aria-describedby="preview-search-mode-help"
          onChange={event => onSearch({ ...search, exact: event.currentTarget.checked })} /> Exact words only</label>
        <p id="preview-search-mode-help">Match words together, in order. Ignore case and punctuation.</p>
      </div>
      <div className="notebook-search__model-row preview-library__model">
        <label htmlFor="search-model">Local model</label>
        <select id="search-model" disabled>
          <option>Bekko A8M (quint8 AVX2) · English, French and Arabic · 140.6 MB</option>
        </select>
        <Button size="compact" variant="primary" disabled>Download</Button>
        <p>Model downloads are available in the desktop app.</p>
      </div>
    </LibrarySearchToolbar>
    <div className="workspace-page__body library-body">
      {query ? <section className="preview-library__passages" aria-label="Sample passages">
        <h2 ref={passageHeading} tabIndex={-1}>Sample passages ({passages.length})</h2>
        {passages.length ? <ol className="ruled-list">
          {passages.map(({ sourceId, citation, text }) => <li key={citation.id}>
            <strong><bdi>{citation.title}</bdi></strong>
            <p dir="auto">{text}</p>
            <PageTab page={citation.page} aria-label={`Open ${citation.title}, page ${citation.page}`}
              onClick={(event) => {
                const pdf = localPdf(sourceId, sourceId);
                if (pdf && citation.page !== undefined) onOpen(pdf, citation.page, event.currentTarget);
              }} />
          </li>)}
        </ol> : <p className="workspace-caption" role="status">
          {words.length ? "No sample passages match this search." : "Enter a word or phrase to search."}
        </p>}
      </section> : null}
      {filteredFiles.length ? <Library sources={filteredFiles} history={query ? [] : history} order={order} onOrder={onOrder}
        selected={selected} onSelect={onSelect} load={load} pixelLimit={20_000_000}
        onRead={(sourceId, importId, page, opener) => {
          const pdf = localPdf(sourceId, importId);
          if (pdf) onOpen(pdf, page, opener);
        }}
        details={details ? <div id="source-details" className="source-details"><p>{details.detail}</p></div> : null}
      /> : <p className="workspace-caption">{query ? "No sample file names match this search." : "No sample PDFs yet."}</p>}
    </div>
  </section>;
}
