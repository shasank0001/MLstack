import { useState } from 'react';
import { AlertCircle, CheckCircle2, Copy, Check, HelpCircle, Loader2, RefreshCw } from 'lucide-react';
import type { ProviderSignedInState, ProviderSummary } from '../types.js';

export interface ProviderSetupPanelProps {
  providers: ProviderSummary[];
  providerState?: 'loading' | 'ready' | 'failed';
  retryProviders?: () => void;
  defaultProvider?: string;
  selectedProviderId?: string | null;
  acpMode?: 'antigravity' | 'mock';
  compact?: boolean;
  onSelectProvider?: (providerId: string) => void;
  onVerifyProvider: (providerId: string) => Promise<void>;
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

function StageChip({
  label,
  tone,
}: {
  label: string;
  tone: 'ok' | 'warn' | 'danger' | 'muted';
}) {
  const icon =
    tone === 'ok' ? (
      <CheckCircle2 size={12} aria-hidden="true" />
    ) : tone === 'danger' ? (
      <AlertCircle size={12} aria-hidden="true" />
    ) : (
      <HelpCircle size={12} aria-hidden="true" />
    );
  const badgeClass =
    tone === 'ok'
      ? 'badge-ok'
      : tone === 'warn'
        ? 'badge-warn'
        : tone === 'danger'
          ? 'badge-danger'
          : '';
  return (
    <span className={`badge provider-stage-chip ${badgeClass}`}>
      {icon}
      {label}
    </span>
  );
}

export function ProviderSetupPanel({
  providers,
  providerState,
  retryProviders,
  defaultProvider,
  selectedProviderId,
  acpMode,
  compact = false,
  onSelectProvider,
  onVerifyProvider,
}: ProviderSetupPanelProps) {
  const [verifyingIds, setVerifyingIds] = useState<Set<string>>(() => new Set());
  const [failedChecks, setFailedChecks] = useState<Set<string>>(() => new Set());
  const [copyFailed, setCopyFailed] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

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

  const handleCopy = async (providerId: string, cmd: string) => {
    setCopyFailed(null);
    setCopiedId(null);
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedId(providerId);
      window.setTimeout(() => {
        setCopiedId(prev => (prev === providerId ? null : prev));
      }, 1800);
    } catch {
      setCopyFailed(providerId);
    }
  };

  if (providerState === 'loading') return <small role="status">Loading providers…</small>;
  if (providerState === 'failed') return <div role="alert">
    Could not load providers. {retryProviders && <button type="button" onClick={retryProviders}>Retry</button>}
  </div>;

  return (
    <div
      className={`provider-setup-panel${compact ? ' compact' : ''}`}
      data-testid="provider-setup-panel"
    >
      {acpMode === 'mock' && (
        <div className="banner banner-warn provider-mock-banner" role="status">
          Running in <strong>offline mock mode</strong> (<code>--mock-acp</code>). Live provider authentication checks are simulated locally.
        </div>
      )}

      {providers.length === 0 ? (
        <p className="muted" style={{ margin: 0 }}>
          No coding agent providers reported by the server yet.
        </p>
      ) : (
        <div className="provider-card-list">
          {providers.map(provider => {
            const { installed, signedIn, verified } = resolveStages(provider);
            const simulated = acpMode === 'mock' || provider.kind === 'mock';
            const verifying = verifyingIds.has(provider.id);
            const isDefault = provider.id === defaultProvider;
            const isSelected = provider.id === selectedProviderId;
            const checkedLabel = formatCheckedAt(provider.checkedAt);
            const modelCount = provider.sessionConfig?.models.length ?? 0;
            const showCommand = Boolean(
              installed &&
              provider.signInCommand &&
              (!verified || provider.authState === 'auth_required'),
            );
            const failedCheck =
              provider.authState === 'failed' ||
              provider.authState === 'timeout' ||
              provider.authState === 'protocol_error';

            return (
              <div
                key={provider.id}
                className={`provider-card${isSelected ? ' selected' : ''}`}
                data-provider-id={provider.id}
              >
                <div className="provider-card-header">
                  <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                    <strong>{provider.label}</strong>
                    {isDefault && <span className="badge">default</span>}
                    {isSelected && <span className="badge badge-accent">active</span>}
                    {modelCount > 0 && (
                      <span className="muted" style={{ fontSize: 11.5 }}>
                        {modelCount} model{modelCount === 1 ? '' : 's'} loaded
                      </span>
                    )}
                  </div>
                  <div className="row" style={{ gap: 6 }}>
                    {onSelectProvider && !isSelected && installed && (
                      <button
                        type="button"
                        className="btn-ghost btn-compact"
                        onClick={() => onSelectProvider(provider.id)}
                      >
                        Select
                      </button>
                    )}
                    <button
                      type="button"
                      className={verified ? 'btn-ghost btn-compact' : 'btn-primary btn-compact'}
                      disabled={verifying || !installed}
                      onClick={() => void handleVerify(provider.id)}
                    >
                      {verifying ? (
                        <>
                          <Loader2 size={12} className="spin" aria-hidden="true" />
                          Verifying…
                        </>
                      ) : (
                        <>
                          <RefreshCw size={12} aria-hidden="true" />
                          {simulated ? 'Simulate check' : provider.checkedAt || failedChecks.has(provider.id) || failedCheck || provider.authState === 'auth_required' ? 'Retry' : 'Verify'}
                        </>
                      )}
                    </button>
                  </div>
                </div>

                {failedChecks.has(provider.id) && <div role="alert">
                  Could not verify {provider.label}. Check the connection and try again. Previous status is unchanged.
                </div>}
                {simulated ? (
                  <div className="muted" role="status">
                    {failedCheck ? 'Simulated check failed' : verified ? 'Simulated verification' : 'Simulation only'} · No live authentication
                  </div>
                ) : <div className="provider-stages" aria-label={`${provider.label} readiness stages`}>
                  <StageChip
                    label={installed ? 'Installed' : 'Not installed'}
                    tone={installed ? 'ok' : 'danger'}
                  />
                  <StageChip
                    label={
                      signedIn === 'yes'
                        ? 'Signed in'
                        : signedIn === 'no'
                          ? installed
                            ? 'Sign in required'
                            : 'Sign in: n/a'
                          : 'Sign in: not checked'
                    }
                    tone={signedIn === 'yes' ? 'ok' : signedIn === 'no' ? 'warn' : 'muted'}
                  />
                  <StageChip
                    label={
                      verified
                        ? 'Verified'
                        : failedCheck
                          ? 'Check failed'
                          : 'Not verified'
                    }
                    tone={verified ? 'ok' : failedCheck ? 'danger' : 'warn'}
                  />
                </div>}

                <div className="provider-detail-text">
                  <span>{provider.detail}</span>
                  {checkedLabel && (
                    <span className="muted" style={{ marginLeft: 6, fontSize: 11.5 }}>
                      · checked {checkedLabel}
                    </span>
                  )}
                </div>

                {provider.action && !verified && (
                  <small className="muted">{provider.action}</small>
                )}

                {showCommand && provider.signInCommand && (
                  <>
                    <div className="provider-cmd-row">
                      <span className="muted" style={{ fontSize: 11.5 }}>Sign in command:</span>
                      <code className="provider-cmd-code">{provider.signInCommand}</code>
                      <button
                        type="button"
                        className="btn-ghost btn-compact"
                        aria-label={`Copy sign-in command for ${provider.label}`}
                        onClick={() => handleCopy(provider.id, provider.signInCommand!)}
                      >
                        {copiedId === provider.id ? (
                          <>
                            <Check size={12} aria-hidden="true" />
                            Copied
                          </>
                        ) : (
                          <>
                            <Copy size={12} aria-hidden="true" />
                            Copy
                          </>
                        )}
                      </button>
                    </div>
                    {copyFailed === provider.id && <small role="status">Clipboard unavailable. Select and copy the command above.</small>}
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
