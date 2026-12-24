import type { FormEvent, ReactNode } from "react";
import { Button, Icon, NotebookSelect } from "./ui";

export function NotebookForm({ title, onTitle, onSubmit, busy, disabled, onDismiss }: {
  title: string; onTitle: (title: string) => void; onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  busy?: boolean; disabled?: boolean; onDismiss?: () => void;
}) {
  const form = <form onSubmit={onSubmit} className="create-notebook">
    <label htmlFor="new-notebook-title">Notebook title</label>
    <input id="new-notebook-title" value={title} dir="auto" required maxLength={200} autoFocus={!!onDismiss}
      onChange={event => onTitle(event.currentTarget.value)} />
    <Button id="create-notebook" variant="primary" type="submit" disabled={busy || disabled}>
      {busy ? "Creating…" : "Create notebook"}
    </Button>
  </form>;
  if (!onDismiss) return form;
  return <div className="workspace-create" onKeyDown={event => {
    if (event.key !== "Escape") return;
    onDismiss();
    document.getElementById("notebook-select")?.focus();
  }} onBlur={event => {
    if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) onDismiss();
  }}>{form}</div>;
}

export type WorkspaceView = "sources" | "chat" | "settings";

export function Workspace({ notebooks, notebookId, onNotebookChange, switchingDisabled, view, onViewChange,
  chatAvailable = false, settingsAvailable = false, notebookAction, onCreate, notifications, status, children }: {
  notebooks: readonly { id: string; title: string }[];
  notebookId: string;
  onNotebookChange: (id: string) => void;
  switchingDisabled?: boolean;
  view: WorkspaceView;
  onViewChange: (view: WorkspaceView) => void;
  chatAvailable?: boolean;
  settingsAvailable?: boolean;
  notebookAction?: ReactNode;
  onCreate?: () => void;
  notifications?: ReactNode;
  status?: ReactNode;
  children: ReactNode;
}) {
  return <div className="corpi-workspace">
    <header className="workspace-header">
      <div className="workspace-header__inner">
        <NotebookSelect items={notebooks} value={notebookId} disabled={switchingDisabled} onChange={onNotebookChange} onCreate={onCreate} />
        {notifications}
        {notebookAction}
        {status}
        <nav className="workspace-nav" id="workspace-navigation" aria-label="Notebook views">
          <button type="button" data-ui="navigation" data-view="sources" aria-current={view === "sources" ? "page" : undefined}
            onClick={() => onViewChange("sources")}><Icon name="library" /> Library</button>
          {notebookId && chatAvailable ? <button type="button" data-ui="navigation" aria-current={view === "chat" ? "page" : undefined}
            onClick={() => onViewChange("chat")}><Icon name="chat" /> Chat</button> : null}
          {settingsAvailable ? <button type="button" data-ui="navigation" aria-current={view === "settings" ? "page" : undefined}
            onClick={() => onViewChange("settings")}><Icon name="settings" /> Settings</button> : null}
        </nav>
      </div>
    </header>
    <main className="workspace-main" aria-label="Active workspace">{children}</main>
  </div>;
}
