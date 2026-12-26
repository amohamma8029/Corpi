import { useEffect, useLayoutEffect, useRef, useState } from "react";

import {
  clearProviderCredential,
  getProviderSettings,
  listProviderModels,
  saveProviderSettings,
  testProvider,
  type CoreConnection,
  type ProviderSettings as ProviderSettingsPayload,
} from "../api/client";
import { Button, Icon } from "../workspace/ui";
import "./settings.css";

const RECOMMENDED_OUTPUT_TOKENS = 1024;
const RECOMMENDED_SAFETY_MARGIN = 512;

function messageFor(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function ProviderSettings({ connection }: { connection: CoreConnection }) {
  const [settings, setSettings] = useState<ProviderSettingsPayload | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [editingKey, setEditingKey] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [modelWarning, setModelWarning] = useState<string | null>(null);
  const [showSetup, setShowSetup] = useState(false);
  const [query, setQuery] = useState("");
  const providerSearch = useRef<HTMLInputElement>(null);
  const providerEntry = useRef<HTMLButtonElement>(null);
  const setupTitle = useRef<HTMLHeadingElement>(null);
  const moveFocus = useRef(false);
  const epoch = useRef(0);

  useLayoutEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    (showSetup ? setupTitle.current : providerEntry.current)?.focus();
  }, [showSetup]);

  function openSetup(open: boolean) {
    moveFocus.current = true;
    setShowSetup(open);
  }

  async function loadCatalog(base: ProviderSettingsPayload): Promise<ProviderSettingsPayload> {
    if (!base.credential_configured) {
      setModelWarning(null);
      return base;
    }
    try {
      const catalog = await listProviderModels(connection);
      setModelWarning(catalog.warning);
      return {
        ...base,
        generation_models: catalog.generation_models,
        checker_models: catalog.checker_models,
      };
    } catch (cause) {
      setModelWarning(messageFor(cause));
      return base;
    }
  }

  useEffect(() => {
    const current = ++epoch.current;
    let cancelled = false;
    setSettings(null);
    setError(null);
    setStatus(null);
    setModelWarning(null);
    setApiKey("");
    setEditingKey(false);
    void getProviderSettings(connection)
      .then(async (next) => {
        const withModels = await loadCatalog(next);
        if (!cancelled && epoch.current === current) {
          setSettings(withModels);
          setAcknowledged(withModels.free_tier_acknowledged);
        }
      })
      .catch((cause: unknown) => {
        if (!cancelled && epoch.current === current) setError(messageFor(cause));
      });
    return () => {
      cancelled = true;
      ++epoch.current;
    };
  }, [connection]);

  async function action(operation: () => Promise<ProviderSettingsPayload>, success: string) {
    if (busy) return;
    const current = epoch.current;
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      const next = await operation();
      if (epoch.current === current) {
        setSettings(next);
        setAcknowledged(next.free_tier_acknowledged);
      }
      if (epoch.current === current) setStatus(success);
    } catch (cause) {
      if (epoch.current === current) setError(messageFor(cause));
    } finally {
      if (epoch.current === current) setBusy(false);
    }
  }

  function settingsInput(current: ProviderSettingsPayload) {
    return {
      generation_model: current.generation_model,
      checker_model: current.checker_model,
      free_tier_acknowledged: acknowledged,
      output_token_allowance: current.output_token_allowance,
      safety_margin_tokens: current.safety_margin_tokens,
      ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
    };
  }

  function save() {
    if (!settings) return;
    void action(
      () => saveProviderSettings(connection, settingsInput(settings)).then(async (next) => {
        setApiKey("");
        setEditingKey(false);
        return await loadCatalog(next);
      }),
      apiKey.trim() ? "Provider settings and key saved." : "Provider settings saved.",
    );
  }

  async function testConnection() {
    if (!settings || busy) return;
    const current = epoch.current;
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      // The test uses persisted settings, so save the current form first. This
      // makes a model change or replacement key take effect in one click.
      const saved = await saveProviderSettings(connection, settingsInput(settings));
      if (epoch.current === current) {
        setSettings(saved);
        setAcknowledged(saved.free_tier_acknowledged);
        setApiKey("");
        setEditingKey(false);
      }
      const result = await testProvider(connection);
      const next = await getProviderSettings(connection);
      const withModels = await loadCatalog(next);
      if (epoch.current === current) {
        setSettings(withModels);
        const tokens = result.total_tokens === null ? "" : ` (${result.total_tokens} tokens)`;
        setStatus(`Provider test passed: ${result.model}${tokens}.`);
      }
    } catch (cause) {
      if (epoch.current === current) setError(messageFor(cause));
    } finally {
      if (epoch.current === current) setBusy(false);
    }
  }

  if (!showSetup || !settings) {
    const providerName = settings?.provider_label.toLowerCase() ?? "";
    const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const matchesProvider = terms.every((term) => providerName.includes(term));

    return (
      <section aria-label="Generation provider settings" className="provider-panel provider-directory">
        <label className="provider-search">
          <span className="visually-hidden">Search providers</span>
          <Icon name="search" />
          <input ref={providerSearch} type="search" value={query} placeholder="Search providers…"
            disabled={!settings} onChange={(event) => setQuery(event.currentTarget.value)} />
        </label>
        {settings && matchesProvider ? (
          <section aria-labelledby="provider-remote-heading">
            <h2 id="provider-remote-heading">Remote</h2>
            <Button ref={providerEntry} variant="quiet" className="provider-entry"
              aria-labelledby="provider-entry-name" aria-describedby="provider-entry-state" onClick={() => openSetup(true)}>
              <GeminiMark />
              <strong id="provider-entry-name">{settings.provider_label}</strong>
              <Icon name="next" />
              <small id="provider-entry-state" className="provider-entry__state">
                {settings.credential_configured ? "API key saved" : "Setup needed"}
              </small>
            </Button>
          </section>
        ) : null}
        {settings ? (
          <>
            <p role="status" className={matchesProvider ? "visually-hidden" : "provider-hint"}>
              {matchesProvider ? "1 provider found." : "No matching providers."}
            </p>
            {!matchesProvider ? (
              <Button variant="quiet" size="compact" className="provider-clear" onClick={() => {
                setQuery("");
                providerSearch.current?.focus();
              }}>Clear search</Button>
            ) : null}
            <p className="provider-hint">{settings.provider_label} is the only supported generation provider.</p>
          </>
        ) : !error ? <p role="status">Loading provider settings…</p> : null}
        {error ? <p role="alert">{error}</p> : null}
        {status ? <p role="status">{status}</p> : null}
      </section>
    );
  }

  const keyReady = settings.credential_configured || apiKey.trim().length > 0;
  const limitsAreRecommended =
    settings.output_token_allowance === RECOMMENDED_OUTPUT_TOKENS &&
    settings.safety_margin_tokens === RECOMMENDED_SAFETY_MARGIN;

  function resetLimits() {
    setSettings((current) =>
      current
        ? {
            ...current,
            output_token_allowance: RECOMMENDED_OUTPUT_TOKENS,
            safety_margin_tokens: RECOMMENDED_SAFETY_MARGIN,
          }
        : current,
    );
  }

  return (
    <section aria-label="Generation provider settings" className="provider-panel provider-setup">
      <Button variant="quiet" size="compact" className="provider-back" onClick={() => openSetup(false)}>
        <Icon name="previous" />
        Back to providers
      </Button>
      <h2 className="provider-title" ref={setupTitle} tabIndex={-1}><GeminiMark /> {settings.provider_label}</h2>

      <section aria-labelledby="provider-access-heading" className="provider-access">
        <h3 id="provider-access-heading">Access</h3>
        {settings.credential_configured && !editingKey ? (
          <div className="settings-inline">
            <p>
              <strong>API key</strong> is stored in the operating-system keychain.
              It is never shown again.
            </p>
            <Button size="compact" disabled={busy} onClick={() => setEditingKey(true)}>
              Replace key
            </Button>
          </div>
        ) : (
          <div className="settings-field">
            <label htmlFor="provider-api-key">API key</label>
            <input
              id="provider-api-key"
              type="password"
              autoComplete="off"
              aria-describedby="provider-key-storage"
              value={apiKey}
              disabled={busy}
              placeholder={settings.credential_configured ? "Paste a replacement key" : "Paste a provider API key"}
              onChange={(event) => setApiKey(event.currentTarget.value)}
            />
            <small id="provider-key-storage">
              The key is sent once to the local core and stored in your operating-system keychain.
            </small>
            {editingKey ? (
              <Button
                size="compact"
                disabled={busy}
                onClick={() => {
                  setEditingKey(false);
                  setApiKey("");
                }}
              >
                Cancel replacement
              </Button>
            ) : null}
          </div>
        )}
      </section>

      {keyReady ? (
        <fieldset className="provider-models">
          <legend>Models and request limits</legend>
          <div className="provider-models__fields">
            <div className="settings-field">
              <label htmlFor="provider-generation-model">Generation model</label>
              <select
                id="provider-generation-model"
                value={settings.generation_model}
                disabled={busy}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setSettings((current) => current ? { ...current, generation_model: value } : current);
                }}
              >
                {settings.generation_models.map((model) => <option key={model} value={model}>{model}</option>)}
              </select>
            </div>

            <div className="settings-field">
              <label htmlFor="provider-checker-model">Claim-checker model</label>
              <select
                id="provider-checker-model"
                value={settings.checker_model}
                disabled={busy}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setSettings((current) => current ? { ...current, checker_model: value } : current);
                }}
              >
                {settings.checker_models.map((model) => <option key={model} value={model}>{model}</option>)}
              </select>
            </div>

            <div className="settings-field">
              <label htmlFor="provider-output-tokens">Output limit (tokens)</label>
              <input
                id="provider-output-tokens"
                type="number"
                min={1}
                max={1_000_000}
                aria-describedby="provider-output-help"
                value={settings.output_token_allowance}
                disabled={busy}
                onChange={(event) => {
                  const value = Number(event.currentTarget.value);
                  setSettings((current) => current ? { ...current, output_token_allowance: value } : current);
                }}
              />
              <small id="provider-output-help">
                Recommended: {RECOMMENDED_OUTPUT_TOKENS} tokens. Lower values can shorten
                or truncate answers.
              </small>
            </div>

            <div className="settings-field">
              <label htmlFor="provider-safety-margin">Safety margin (tokens)</label>
              <input
                id="provider-safety-margin"
                type="number"
                min={0}
                max={1_000_000}
                aria-describedby="provider-margin-help"
                value={settings.safety_margin_tokens}
                disabled={busy}
                onChange={(event) => {
                  const value = Number(event.currentTarget.value);
                  setSettings((current) => current ? { ...current, safety_margin_tokens: value } : current);
                }}
              />
              <small id="provider-margin-help">
                Recommended: {RECOMMENDED_SAFETY_MARGIN} tokens. Lower values leave less
                room for context-limit protection.
              </small>
            </div>
          </div>

          {modelWarning ? <p role="status">{modelWarning}</p> : null}
          <Button
            size="compact"
            disabled={busy || limitsAreRecommended}
            onClick={resetLimits}
          >
            Reset to recommended limits
          </Button>
        </fieldset>
      ) : (
        <p>Enter a provider key to load its available models.</p>
      )}

      <section className="provider-sharing" aria-labelledby="provider-sharing-heading">
        <h3 id="provider-sharing-heading">Free-tier data use</h3>
        <label htmlFor="provider-free-tier-consent" className="provider-consent">
          <input
            id="provider-free-tier-consent"
            type="checkbox"
            checked={acknowledged}
            disabled={busy}
            onChange={(event) => setAcknowledged(event.currentTarget.checked)}
          />
          I understand that Google&apos;s Gemini free tier may use prompts and responses to improve its products.
        </label>
      </section>

      <footer className="provider-footer">
        {error ? <p role="alert">{error}</p> : null}
        {status ? <p role="status">{status}</p> : null}
        <div className="settings-inline">
          <Button variant="primary" disabled={busy || !acknowledged} onClick={save}>
            {busy ? "Saving…" : "Save provider settings"}
          </Button>
          <Button disabled={busy || !keyReady} onClick={() => void testConnection()}>
            Test connection
          </Button>
          {settings.credential_configured ? (
            <Button
              variant="quiet"
              disabled={busy}
              onClick={() => void action(
                () => clearProviderCredential(connection).then((next) => {
                  setEditingKey(false);
                  return next;
                }),
                "Provider key removed.",
              )}
            >
              Remove key
            </Button>
          ) : null}
        </div>
        <small>
          Free-tier rate limits apply to supported models. If the provider reports high demand,
          retry later or choose another supported model.
        </small>
      </footer>
    </section>
  );
}

function GeminiMark() {
  return <svg aria-hidden="true" className="provider-mark" viewBox="0 0 24 24" fill="currentColor">
    <path d="M12 1c.7 6.1 4.9 10.3 11 11-6.1.7-10.3 4.9-11 11C11.3 16.9 7.1 12.7 1 12 7.1 11.3 11.3 7.1 12 1Z" />
  </svg>;
}
