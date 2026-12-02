import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button, Icon, NotebookSelect } from "./ui";

export type WorkspaceView = "sources" | "find" | "chat" | "notes" | "settings";

export function Workspace({ notebooks, notebookId, onNotebookChange, switchingDisabled, view, onViewChange,
  chatAvailable = false, settingsAvailable = false, sourceCount, noteCount, notebookAction, status, children }: {
  notebooks: readonly { id: string; title: string }[];
  notebookId: string;
  onNotebookChange: (id: string) => void;
  switchingDisabled?: boolean;
  view: WorkspaceView;
  onViewChange: (view: WorkspaceView) => void;
  chatAvailable?: boolean;
  settingsAvailable?: boolean;
  sourceCount?: number;
  noteCount?: number;
  notebookAction?: ReactNode;
  status?: ReactNode;
  children: ReactNode;
}) {
  const [navigationOpen, setNavigationOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const navigation = useRef<HTMLElement>(null);
  const hasNavigation = Boolean(notebookId) || settingsAvailable;

  useEffect(() => {
    if (!navigationOpen) return;
    const nav = navigation.current;
    nav?.querySelector("button")?.focus();
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !nav?.contains(event.target) && !toggle.current?.contains(event.target)) {
        setNavigationOpen(false);
      }
    };
    const compact = window.matchMedia?.("(max-width: 850px)");
    const expand = (event: MediaQueryListEvent) => { if (!event.matches) setNavigationOpen(false); };
    document.addEventListener("pointerdown", dismiss);
    compact?.addEventListener("change", expand);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      compact?.removeEventListener("change", expand);
    };
  }, [navigationOpen]);

  function closeMenu() {
    if (!navigationOpen) return;
    setNavigationOpen(false);
    toggle.current?.focus();
  }

  function openView(target: WorkspaceView) {
    onViewChange(target);
    closeMenu();
  }

  return <div className="corpi-workspace" data-navigation-open={navigationOpen}>
    <header className="workspace-header">
      <div className="workspace-header__inner">
        <div className="workspace-top">
          <NotebookSelect items={notebooks} value={notebookId} disabled={switchingDisabled} onChange={onNotebookChange} />
          <div className="workspace-top__tools">
            {status}
            <div className="workspace-brand">
              <svg aria-hidden="true" viewBox="0 0 32 32">
                <path fill="currentColor" d="M3 8 20 2l9 4-17 6v14l-9-4zM15 14l14-5v5l-9 3v6l9-3v5l-14 5z" />
              </svg>
              <span>Corpi</span>
            </div>
            {notebookAction}
            {hasNavigation ? <Button ref={toggle} className="workspace-menu-toggle" size="compact"
              aria-expanded={navigationOpen} aria-controls="workspace-navigation"
              onClick={() => navigationOpen ? closeMenu() : setNavigationOpen(true)}
              onKeyDown={(event) => { if (event.key === "Escape") closeMenu(); }}>
              <Icon name="menu" /> Menu
            </Button> : null}
          </div>
        </div>
        {hasNavigation ? <nav ref={navigation} className="workspace-nav" id="workspace-navigation" aria-label="Notebook views"
          onKeyDown={(event) => {
            if (event.key === "Escape" && navigationOpen) { event.stopPropagation(); closeMenu(); }
          }}
          onBlur={(event) => {
            if (navigationOpen && event.relatedTarget && event.relatedTarget !== toggle.current
              && !event.currentTarget.contains(event.relatedTarget)) setNavigationOpen(false);
          }}>
          {notebookId && chatAvailable ? <button type="button" data-ui="navigation" aria-current={view === "chat" ? "page" : undefined}
            onClick={() => openView("chat")}><Icon name="chat" /> Chat</button> : null}
          <button type="button" data-ui="navigation" data-view="sources" aria-current={view === "sources" ? "page" : undefined}
            onClick={() => openView("sources")}><Icon name="note" /> Sources
            {sourceCount !== undefined ? <span className="workspace-nav__count" aria-hidden="true">{sourceCount}</span> : null}
          </button>
          {notebookId ? <button type="button" data-ui="navigation" aria-current={view === "find" ? "page" : undefined}
            onClick={() => openView("find")}><Icon name="search" /> Find passages</button> : null}
          {notebookId && chatAvailable ? <button type="button" data-ui="navigation" aria-current={view === "notes" ? "page" : undefined}
            onClick={() => openView("notes")}><Icon name="bookmark" /> Notes
            {noteCount !== undefined ? <span className="workspace-nav__count" aria-hidden="true">{noteCount}</span> : null}
          </button> : null}
          {settingsAvailable ? <button type="button" data-ui="navigation" aria-current={view === "settings" ? "page" : undefined}
            onClick={() => openView("settings")}>Settings</button> : null}
        </nav> : null}
      </div>
    </header>
    <main className="workspace-main" aria-label="Active workspace">{children}</main>
  </div>;
}
