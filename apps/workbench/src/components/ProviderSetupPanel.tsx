import { useEffect, useState } from 'react';
import { Copy, Check, Loader2, RefreshCw, ShieldCheck, SquareTerminal } from 'lucide-react';
import { getDesktopBridge } from '../notifications.js';
import type { ProviderSignedInState, ProviderSummary } from '../types.js';

export interface ProviderSetupPanelProps {
  providers: ProviderSummary[];
  providerState?: 'loading' | 'ready' | 'failed';
  retryProviders?: () => void;
  defaultProvider?: string;
  initialProviderId?: string;
  acpMode?: 'antigravity' | 'mock';
  compact?: boolean;
  onVerifyProvider: (providerId: string) => Promise<void>;
  /** Desktop-admin-only callback to verify unattended host permission callback mediation for Auto Mode. */
  onVerifyEnforcement?: (providerId: string) => Promise<void>;
}

function resolveStages(p: ProviderSummary): {
  installed: boolean;
  signedIn: ProviderSignedInState;
  verified: boolean;
} {
  const installed = p.installed ?? p.available;
  const verified = p.verified ?? (p.kind === 'mock' ? p.available : installed && p.authState === 'ready');
  const signedIn: ProviderSignedInState =
    p.signedIn ??
    (!installed || p.authState === 'not_configured' || p.authState === 'auth_required'
      ? 'no'
      : verified && p.authState === 'ready'
        ? 'yes'
        : 'unknown');
  return { installed, signedIn, verified };
}

function formatCheckedAt(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return null;
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function readiness(provider: ProviderSummary, mock: boolean) {
  const { installed, verified, signedIn } = resolveStages(provider);
  if (mock || provider.kind === 'mock') return 'Simulation only';
  if (!installed) return 'Not installed';
  if (signedIn === 'no') return 'Sign in required';
  if (verified) return 'Verified';
  if (['failed', 'timeout', 'protocol_error'].includes(provider.authState)) return 'Check failed';
  return 'Not checked';
}

const desktopLogins: Record<string, readonly string[]> = {
  codex: ['codex login'],
  claude: ['claude auth login'],
  antigravity: ['agy login'],
  'mistral-vibe': ['vibe --setup', 'vibe-acp --setup'],
  'gemini-cli': ['gemini'],
};

function cleanDesktopError(err: unknown): string {
  const raw = err instanceof Error ? err.message : '';
  return raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '').trim();
}

function SignIn({ id, label, command }: { id: string; label: string; command: string }) {
  const launch = getDesktopBridge()?.openProviderLogin;
  const canLaunch = Boolean(launch && desktopLogins[id]?.includes(command));
  const [state, setState] = useState<'idle' | 'launching' | 'opened' | 'failed'>('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [copy, setCopy] = useState<'idle' | 'copied' | 'failed'>('idle');
  const start = async () => {
    if (!canLaunch || !launch) return;
    setState('launching');
    setErrorMessage(null);
    try {
      await launch(id);
      setState('opened');
    } catch (err) {
      setErrorMessage(cleanDesktopError(err) || 'Could not open a terminal. Run the command below, then verify.');
      setState('failed');
    }
  };
  const copyCommand = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopy('copied');
      window.setTimeout(() => setCopy('idle'), 1800);
    } catch { setCopy('failed'); }
  };
  return <div className="provider-login">
    {canLaunch && <button className="btn-primary" type="button" disabled={state === 'launching'} onClick={start}>
      <SquareTerminal size={15} aria-hidden="true"/> Sign in with {label}
    </button>}
    {state === 'failed'
      ? <div role="alert">{errorMessage ?? 'Could not open a terminal. Run the command below, then verify.'}</div>
      : <small role="status">{state === 'opened' ? 'Finish signing in in the terminal, then verify the connection here.'
        : canLaunch ? 'Sign in opens a local terminal. Return here to verify when finished.'
        : 'Run this command in your terminal, then verify the connection here.'}</small>}
    <div className="provider-cmd-row">
      <code className="provider-cmd-code">{command}</code>
      <button type="button" className="btn-ghost btn-compact" aria-label={`Copy sign-in command for ${label}`} onClick={copyCommand}>
        {copy === 'copied' ? <><Check size={13} aria-hidden="true"/> Copied</> : <><Copy size={13} aria-hidden="true"/> Copy</>}
      </button>
    </div>
    {copy === 'failed' && <small role="status">Clipboard unavailable. Select and copy the command above.</small>}
  </div>;
}

export function ProviderSetupPanel({
  providers,
  providerState,
  retryProviders,
  defaultProvider,
  initialProviderId,
  acpMode,
  compact = false,
  onVerifyProvider,
  onVerifyEnforcement,
}: ProviderSetupPanelProps) {
  const [verifyingIds, setVerifyingIds] = useState<Set<string>>(() => new Set());
  const [failedChecks, setFailedChecks] = useState<Set<string>>(() => new Set());
  const [verifyingEnforcementIds, setVerifyingEnforcementIds] = useState<Set<string>>(() => new Set());
  const [failedEnforcementChecks, setFailedEnforcementChecks] = useState<Set<string>>(() => new Set());
  const [focus, setFocus] = useState(initialProviderId);
  useEffect(() => {
    if (initialProviderId) setFocus(initialProviderId);
  }, [initialProviderId]);
  const provider = providers.find(p => p.id === focus) ?? providers.find(p => p.id === defaultProvider) ?? providers[0];

  const handleVerify = async (providerId: string) => {
    setVerifyingIds(prev => {
      const next = new Set(prev);
      next.add(providerId);
      return next;
    });
    setFailedChecks(prev => {
      const next = new Set(prev);
      next.delete(providerId);
      return next;
    });
    try {
      await onVerifyProvider(providerId);
    } catch {
      setFailedChecks(prev => new Set(prev).add(providerId));
    } finally {
      setVerifyingIds(prev => {
        const next = new Set(prev);
        next.delete(providerId);
        return next;
      });
    }
  };

  const handleVerifyEnforcement = async (providerId: string) => {
    if (!onVerifyEnforcement) return;
    setVerifyingEnforcementIds(prev => {
      const next = new Set(prev);
      next.add(providerId);
      return next;
    });
    setFailedEnforcementChecks(prev => {
      const next = new Set(prev);
      next.delete(providerId);
      return next;
    });
    try {
      await onVerifyEnforcement(providerId);
    } catch {
      setFailedEnforcementChecks(prev => new Set(prev).add(providerId));
    } finally {
      setVerifyingEnforcementIds(prev => {
        const next = new Set(prev);
        next.delete(providerId);
        return next;
      });
    }
  };

  if (providerState === 'loading') return <small role="status">Loading providers…</small>;
  if (providerState === 'failed') return <div role="alert">
    Could not load providers. {retryProviders && <button type="button" onClick={retryProviders}>Retry</button>}
  </div>;

  if (!provider) return <p className="muted">No coding agent providers reported by the server yet.</p>;

  const { installed, signedIn, verified } = resolveStages(provider);
  const simulated = acpMode === 'mock' || provider.kind === 'mock';
  const verifying = verifyingIds.has(provider.id);
  const verifyingEnforcement = verifyingEnforcementIds.has(provider.id);
  const checked = formatCheckedAt(provider.checkedAt);
  const enforcement = provider.enforcement ?? null;
  const enforcementChecked = formatCheckedAt(enforcement?.checked_at);
  const enforcementVerified = Boolean(enforcement?.supports_unattended_enforcement);
  const enforcementBypass = enforcement?.callback_mediation === 'bypass_observed';
  const enforcementLabel = enforcementVerified
    ? 'Verified'
    : enforcementBypass
      ? 'Bypass observed'
      : 'Not verified';
  const failed = failedChecks.has(provider.id);
  const failedEnforcement = failedEnforcementChecks.has(provider.id);
  const retry = failed || provider.checkedAt || ['auth_required', 'failed', 'protocol_error', 'timeout'].includes(provider.authState);
  const command = !simulated && installed && (!verified || signedIn === 'no') && provider.signInCommand;
  const models = provider.sessionConfig?.models ?? [];
  return <div className={`provider-setup-panel${compact ? ' compact' : ''}`} data-testid="provider-setup-panel">
    {acpMode === 'mock' && <small role="status">Offline mock mode · Checks are simulated locally.</small>}
    <div className="provider-layout">
      <div className="provider-navigation" role="group" aria-label="Coding providers">
        {providers.map(item => <button type="button" key={item.id}
          aria-pressed={provider === item} onClick={() => setFocus(item.id)}>
          <span>{item.label}</span>
          <small data-ready={!simulated && item.kind !== 'mock' && resolveStages(item).verified}>
            {verifyingIds.has(item.id) ? 'Verifying…' : readiness(item, acpMode === 'mock')}
          </small>
        </button>)}
      </div>
      <section className="provider-detail" key={provider.id} data-provider-id={provider.id} aria-label={provider.label}>
        <div className="provider-card-header">
          <strong>{provider.label}{provider.id === defaultProvider && <small> · Default</small>}</strong>
          <div className="provider-card-actions">
            <button type="button" className="btn-ghost btn-compact" disabled={!installed || verifying}
              onClick={() => void handleVerify(provider.id)}>
              {verifying ? <Loader2 size={14} className="spin" aria-hidden="true"/> : <RefreshCw size={14} aria-hidden="true"/>}
              {verifying ? 'Verifying…' : simulated ? 'Simulate check' : verified ? 'Re-verify' : retry ? 'Retry' : 'Verify'}
            </button>
            {!simulated && onVerifyEnforcement && (
              <button
                type="button"
                className="btn-ghost btn-compact"
                data-testid="verify-enforcement-btn"
                disabled={!installed || signedIn === 'no' || verifyingEnforcement}
                onClick={() => void handleVerifyEnforcement(provider.id)}
              >
                {verifyingEnforcement ? <Loader2 size={14} className="spin" aria-hidden="true"/> : <ShieldCheck size={14} aria-hidden="true"/>}
                {verifyingEnforcement ? 'Verifying permissions…' : enforcementVerified ? 'Re-verify permissions' : 'Verify permissions'}
              </button>
            )}
          </div>
        </div>
        {failed && <div role="alert">Could not verify {provider.label}. Check the connection and try again. Previous status is unchanged.</div>}
        {failedEnforcement && <div role="alert">Could not verify Auto Mode permissions for {provider.label}. Check Desktop status and try again.</div>}
        {simulated ? <small role="status">{verified ? 'Simulated verification' : 'Simulation only'} · No live authentication</small> :
          <dl className="provider-stages">
            <dt>CLI</dt><dd>{installed ? 'Installed' : 'Not installed'}{(enforcement?.provider_version || provider.providerVersion) && ` · ${enforcement?.provider_version || provider.providerVersion}`}</dd>
            <dt>Account</dt><dd>{!installed ? 'Unavailable' : signedIn === 'yes' ? 'Signed in' : signedIn === 'no' ? 'Sign in required' : 'Not checked'}</dd>
            <dt>Connection</dt><dd>{verified ? 'Verified' : 'Not verified'}{checked && ` · Checked ${checked}`}</dd>
            <dt>Auto Mode permissions</dt>
            <dd data-testid="provider-enforcement-status">
              {enforcementLabel}
              {enforcementChecked && ` · Checked ${enforcementChecked}`}
            </dd>
          </dl>}
        {!simulated && !onVerifyEnforcement && enforcement && !enforcementVerified && (
          <small role="status">Run Auto Mode permission verification from MLStack Desktop settings.</small>
        )}
        {!simulated && enforcement && (!enforcementVerified || enforcement.warnings.length > 0 || enforcement.remedy) && (
          <details className="provider-diagnostics" open={enforcementBypass}>
            <summary>Auto Mode permission details</summary>
            {enforcement.warnings.map((w, idx) => <div key={idx}>{w}</div>)}
            {enforcement.remedy && <div>{enforcement.remedy}</div>}
          </details>
        )}
        {command && <SignIn id={provider.id} label={provider.label} command={command}/>}
        {(!installed || (!command && provider.action && !verified)) && <small>{provider.action || provider.detail}</small>}
        {provider.detail && <details className="provider-diagnostics" open={['failed', 'protocol_error', 'timeout'].includes(provider.authState)}>
          <summary>Connection details</summary>
          <div>{provider.detail}</div>
        </details>}
        {models.length > 0 && <details className="provider-diagnostics">
          <summary>{models.length} available model{models.length === 1 ? '' : 's'}</summary>
          {models.map(model => <div key={model.value}>{model.name}</div>)}
        </details>}
      </section>
    </div>
  </div>;
}
