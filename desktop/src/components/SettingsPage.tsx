import { useState } from "react";
import type { CoreConnection, StorageReport } from "../api/client";
import { Button } from "../workspace/ui";
import { ProviderSettings } from "./ProviderSettings";
import "./settings.css";

const settingsSections = [
  { id: "settings-providers", label: "Providers" },
  { id: "settings-storage", label: "Storage" },
] as const;

export function SettingsPage({ connection, storage }: {
  connection: CoreConnection;
  storage: StorageReport | null;
}) {
  const [section, setSection] = useState<(typeof settingsSections)[number]["id"]>("settings-providers");

  return (
    <section className="settings-page" aria-labelledby="settings-page-title">
      <header className="settings-page__header"><h1 id="settings-page-title">Settings</h1></header>
      <nav aria-label="Settings sections" className="settings-page__nav">
        {settingsSections.map(({ id, label }) => (
          <Button key={id} variant="quiet" size="compact" aria-controls={id}
            aria-current={section === id ? "page" : undefined} onClick={() => setSection(id)}>
            {label}
          </Button>
        ))}
      </nav>
      <div className="settings-page__panel" id="settings-providers" hidden={section !== "settings-providers"}>
        <ProviderSettings connection={connection} />
      </div>
      <div className="settings-page__panel" id="settings-storage" hidden={section !== "settings-storage"}>
        <section aria-label="Original PDF storage" className="settings-storage">
          <header className="settings-storage__heading">
            <span className="settings-device-mark">
              <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="m5 5-3 9v5h20v-5l-3-9H5Zm-3 9h20m-5 2.5h.01m2.5 0h.01" />
              </svg>
            </span>
            <div>
              <h2>Local library</h2>
              <p>PDF storage on this device</p>
            </div>
          </header>
          {storage ? (
            <dl className="settings-storage__inventory">
              <div><dt>Space used by originals</dt><dd>{formatStorageBytes(storage.original_bytes)}</dd></div>
              <div><dt>Physical PDF files</dt><dd>{storage.original_file_count}</dd></div>
              {storage.bytes_pending_removal > 0 ? (
                <div><dt>Waiting for removal</dt><dd>{formatStorageBytes(storage.bytes_pending_removal)}</dd></div>
              ) : null}
              {storage.retained_staging_bytes > 0 ? (
                <div><dt>Retained staging</dt><dd>{formatStorageBytes(storage.retained_staging_bytes)}</dd></div>
              ) : null}
            </dl>
          ) : <p role="status">Storage information is unavailable.</p>}
          <p>Shared PDFs count once. Database and search data aren’t included.</p>
          <div className="settings-storage__backup">
            <h3>Backup and restore</h3>
            <p>Notebook backup and restore aren’t available yet.</p>
          </div>
        </section>
      </div>
    </section>
  );
}

function formatStorageBytes(bytes: number): string {
  if (bytes < 1_000_000) return `${Math.round(bytes / 1_000)} KB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}
