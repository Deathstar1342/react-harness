import { useEffect, useRef, useState } from 'react';
import { Gauge, KeyRound, RefreshCw, RotateCcw, Server } from 'lucide-react';
import type { ProviderSettings, ProviderSettingsPatch, PublicSettings, RoleModels } from '../shared/types';
import { errorText, request } from './api';

const roles = ['agent', 'subagent'] as const;
const roleLabels: Record<(typeof roles)[number], { title: string; hint: string }> = {
  agent: {
    title: 'Primary agent model',
    hint: 'Handles chat, planning, file edits, shell commands, and orchestration.',
  },
  subagent: {
    title: 'Subagent model',
    hint: 'Used when the agent spawns focused explore, worker, or reviewer subagents. Leave blank to reuse the primary model.',
  },
};

export function ProviderSettingsControls({
  onSettings,
  onSaved,
  hidden = false,
}: {
  onSettings?: (settings: PublicSettings) => void;
  onSaved?: () => void;
  hidden?: boolean;
}) {
  const [settings, setSettings] = useState<ProviderSettings | null>(null);
  const [models, setModels] = useState<RoleModels>({ agent: '', subagent: '' });
  const [limits, setLimits] = useState({ requestsPerMinute: '', tokensPerMinute: '', tokensPerDay: '' });
  const [catalog, setCatalog] = useState<string[]>([]);
  const [catalogStatus, setCatalogStatus] = useState('');
  const [key, setKey] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [clearKey, setClearKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [resettingBudget, setResettingBudget] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const mounted = useRef(false);
  const lock = useRef(false);

  function syncFromSettings(value: ProviderSettings) {
    setSettings(value);
    setModels(value.models);
    setBaseUrl(value.baseUrl ?? '');
    if (value.limits) {
      setLimits({
        requestsPerMinute: String(value.limits.requestsPerMinute),
        tokensPerMinute: String(value.limits.tokensPerMinute),
        tokensPerDay: String(value.limits.tokensPerDay),
      });
    }
  }

  async function discover() {
    setCatalogStatus('Loading model catalog…');
    try {
      const result = await request<{ models: string[] }>('/models');
      if (mounted.current) {
        setCatalog(result.models);
        setCatalogStatus(
          result.models.length
            ? `${result.models.length} models discovered. Pick from suggestions or type any model ID.`
            : 'Catalog is empty. Type exact model IDs manually.',
        );
      }
    } catch {
      if (mounted.current) {
        setCatalogStatus('Catalog unavailable. You can still type exact model IDs manually.');
      }
    }
  }

  useEffect(() => {
    mounted.current = true;
    void request<ProviderSettings>('/provider-settings')
      .then(value => {
        if (mounted.current) {
          syncFromSettings(value);
        }
      })
      .catch(e => {
        if (mounted.current) setError(errorText(e));
      });
    void discover();
    return () => {
      mounted.current = false;
    };
  }, []);

  const locked = (field: string) => !settings || settings.lockedFields.includes(field);

  return (
    <section className={`settings-section ${hidden ? 'is-hidden' : ''}`.trim()}>
      <div className="settings-row-inline">
        <h3>Provider & models</h3>
        <button type="button" className="text-button" disabled={busy} onClick={() => void discover()}>
          <RefreshCw size={12} /> Refresh catalog
        </button>
      </div>
      <p className="field-help">
        Configure your OpenAI-compatible API endpoint, credentials, and default models. Model changes apply to new chats only; you can also switch models per thread from the composer.
      </p>

      <label>
        <span className="settings-row-inline">
          <span><Server size={12} style={{ verticalAlign: '-1px', marginRight: 5 }} />STARK API endpoint</span>
        </span>
        <input
          aria-label="STARK API endpoint"
          value={baseUrl}
          maxLength={2048}
          placeholder="https://api.openai.com/v1"
          disabled={busy || locked('baseUrl')}
          onChange={event => setBaseUrl(event.target.value)}
        />
      </label>
      <p className="field-help">
        Include the API path supplied by your provider (for example <code>/v1</code>). Changing the endpoint requires a replacement key or clearing the saved key. Saving does not test the connection.
      </p>
      {settings?.lockedFields.includes('baseUrl') && (
        <p className="field-help">
          Endpoint is set by STARK_BASE_URL in the process environment. Remove that override and restart to edit here.
        </p>
      )}

      <label>
        <span>
          <KeyRound size={12} style={{ verticalAlign: '-1px', marginRight: 5 }} />
          API key {settings ? (settings.apiKeyConfigured ? '· configured' : '· not configured') : ''}
        </span>
        <input
          aria-label="Replacement API key"
          type="password"
          autoComplete="new-password"
          value={key}
          maxLength={1024}
          placeholder="Leave blank to keep the current key"
          disabled={busy || locked('apiKey') || clearKey}
          onChange={event => setKey(event.target.value)}
        />
      </label>
      <label className="provider-clear-key">
        <input
          type="checkbox"
          checked={clearKey}
          disabled={busy || locked('apiKey')}
          onChange={event => {
            setClearKey(event.target.checked);
            setKey('');
          }}
        />{' '}
        Clear saved API key
      </label>
      {settings?.lockedFields.includes('apiKey') && (
        <p className="field-help">
          API key is set by the process environment. Remove STARK_API_KEY from that environment and restart to edit here.
        </p>
      )}

      {roles.map(role => (
        <label key={role}>
          {roleLabels[role].title}
          <input
            aria-label={`${role} default model`}
            list="provider-model-catalog"
            value={models[role]}
            maxLength={1024}
            placeholder={role === 'subagent' ? models.agent || 'Same as primary agent model' : 'e.g. gpt-5-codex'}
            disabled={busy || locked(role)}
            onChange={event => setModels(old => ({ ...old, [role]: event.target.value }))}
          />
          <span className="field-help">{roleLabels[role].hint}</span>
          {settings?.lockedFields.includes(role) && (
            <span className="field-help">
              Set by the process environment. Remove its override and restart to edit here.
            </span>
          )}
        </label>
      ))}

      <datalist id="provider-model-catalog">
        {catalog.map(model => (
          <option key={model} value={model} />
        ))}
      </datalist>
      <p className="field-help" role="status">
        {catalogStatus}
      </p>

      <div className="settings-budget-box">
        <div className="settings-row-inline">
          <h4>
            <Gauge size={13} style={{ verticalAlign: '-2px', marginRight: 6 }} />
            Local budget guardrails
          </h4>
          <button
            type="button"
            className="text-button"
            disabled={busy || resettingBudget || !settings}
            onClick={() => {
              if (lock.current) return;
              lock.current = true;
              setResettingBudget(true);
              setError('');
              setNotice('');
              void request<ProviderSettings>('/provider-settings/reset-budget', {
                method: 'POST',
                body: '{}',
              })
                .then(value => {
                  if (mounted.current) {
                    syncFromSettings(value);
                    setNotice('Local rolling 24h budget ledger cleared.');
                  }
                })
                .catch(e => {
                  if (mounted.current) setError(errorText(e));
                })
                .finally(() => {
                  lock.current = false;
                  if (mounted.current) setResettingBudget(false);
                });
            }}
          >
            <RotateCcw size={12} /> {resettingBudget ? 'Resetting…' : 'Reset 24h local usage'}
          </button>
        </div>
        <p className="field-help">
          Abyssus enforces these client-side limits locally before sending API calls. Standard models only use TPM & RPM; <code>-withtools</code> models also count toward the 24h daily limit.
          {settings?.budgetUsage && settings.limits && (
            <>
              {' '}Rolling 24h (<code>-withtools</code>):{' '}
              <strong>
                {settings.budgetUsage.dayTokens.toLocaleString('en-US')} / {settings.limits.tokensPerDay.toLocaleString('en-US')}
              </strong>{' '}
              tokens · Last 60s:{' '}
              <strong>
                {settings.budgetUsage.minuteTokens.toLocaleString('en-US')} / {settings.limits.tokensPerMinute.toLocaleString('en-US')}
              </strong>{' '}
              tokens ({settings.budgetUsage.minuteRequests} / {settings.limits.requestsPerMinute} req).
            </>
          )}
        </p>
        <div className="settings-budget-grid">
          <label>
            Tokens per day (<code>-withtools</code>)
            <input
              aria-label="Tokens per day budget"
              inputMode="numeric"
              value={limits.tokensPerDay}
              placeholder="5000000"
              disabled={busy || locked('tokensPerDay')}
              onChange={event => setLimits(old => ({ ...old, tokensPerDay: event.target.value }))}
            />
          </label>
          <label>
            Tokens per minute (TPM)
            <input
              aria-label="Tokens per minute budget"
              inputMode="numeric"
              value={limits.tokensPerMinute}
              placeholder="500000"
              disabled={busy || locked('tokensPerMinute')}
              onChange={event => setLimits(old => ({ ...old, tokensPerMinute: event.target.value }))}
            />
          </label>
          <label>
            Requests per minute (RPM)
            <input
              aria-label="Requests per minute budget"
              inputMode="numeric"
              value={limits.requestsPerMinute}
              placeholder="60"
              disabled={busy || locked('requestsPerMinute')}
              onChange={event => setLimits(old => ({ ...old, requestsPerMinute: event.target.value }))}
            />
          </label>
        </div>
      </div>

      <div className="settings-actions-row">
        <button
          type="button"
          className="button primary"
          disabled={busy || !settings || !models.agent.trim()}
          onClick={() => {
            if (lock.current || !settings) return;
            const parsedLimits: Partial<PublicSettings['limits']> = {};
            if (settings.limits) {
              for (const field of ['requestsPerMinute', 'tokensPerMinute', 'tokensPerDay'] as const) {
                if (locked(field)) continue;
                const raw = limits[field].replace(/[,\s_]/g, '');
                if (!raw) continue;
                const parsed = Number(raw);
                if (!Number.isSafeInteger(parsed) || parsed < 1) {
                  setError(`${field} must be a positive whole number.`);
                  return;
                }
                if (parsed !== settings.limits[field]) {
                  parsedLimits[field] = parsed;
                }
              }
            }
            lock.current = true;
            setBusy(true);
            setError('');
            setNotice('');
            const resolvedModels: RoleModels = {
              agent: models.agent.trim(),
              subagent: models.subagent.trim() || models.agent.trim(),
            };
            const patch: ProviderSettingsPatch = {
              models: Object.fromEntries(
                roles
                  .filter(role => !locked(role) && resolvedModels[role] !== settings.models[role])
                  .map(role => [role, resolvedModels[role]]),
              ),
            };
            if (Object.keys(parsedLimits).length > 0) patch.limits = parsedLimits;
            if (!locked('baseUrl') && baseUrl !== (settings.baseUrl ?? '')) patch.baseUrl = baseUrl;
            if (!locked('apiKey') && (clearKey || key)) patch.apiKey = clearKey ? '' : key;
            // Release the typed credential from React state as soon as it is submitted.
            setKey('');
            setClearKey(false);
            void request<ProviderSettings>('/provider-settings', {
              method: 'PATCH',
              body: JSON.stringify(patch),
            })
              .then(async value => {
                onSaved?.();
                if (mounted.current) {
                  syncFromSettings(value);
                  setNotice('Provider & budget settings saved. Budget changes apply immediately; model defaults apply to new chats.');
                }
                const publicSettings = await request<PublicSettings>('/settings');
                onSettings?.(publicSettings);
              })
              .catch(e => {
                if (mounted.current) setError(errorText(e));
              })
              .finally(() => {
                lock.current = false;
                if (mounted.current) setBusy(false);
              });
          }}
        >
          {busy ? 'Saving…' : 'Save provider settings'}
        </button>
      </div>
      {notice && (
        <p className="field-help" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
