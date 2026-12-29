import React, { useState } from 'react';
import { resolveAutoModeDisplay, type SteeringSubmitStatus } from '../state.js';
import { providerModelKey, unavailableChoice } from '../provider-models.js';
import type {
  AgentSessionConfig,
  AutoModeLimits,
  RecallBinding,
  ResearchAccess,
  JobSummary,
  LiveAutoModeStatus,
  ProviderSummary,
  SlotPoolStatus,
  StudyAgentConfig,
  StudyReadinessReport,
  StudySummary,
} from '../types.js';
import { useResearchRecall } from './ResearchRecall.js';
import { AutoRecovery } from './AutoRecovery.js';
import { AttemptLimits, useAttemptLimits } from './AttemptLimits.js';
import { ConfirmModal } from './ConfirmModal.js';
import { EffortGlyph, resolveEffortGlyph } from './ui/EffortGlyph.js';
import { useStopPhase } from './ui/useStopPhase.js';
import { formatWallSec, statusGlyphFor, statusToneFor } from './ui/format.js';

export interface AutoModeBarProps {
  projectId?: string | null;
  projectRoot?: string | null;
  temporary?: boolean;
  study: StudySummary | null;
  readiness: StudyReadinessReport | null;
  slotPool: SlotPoolStatus | null;
  jobs?: JobSummary[];
  autoMode: LiveAutoModeStatus | null;
  steeringDraft: string;
  steeringStatus?: SteeringSubmitStatus;
  onSteeringDraftChange: (note: string) => void;
  busy: boolean;
  agentAvailable: boolean;
  providers?: ProviderSummary[];
  defaultProvider?: string;
  studyAgentConfig?: StudyAgentConfig;
  configStatus?: 'loading' | 'saving' | 'ready' | 'failed';
  onReloadConfig?: () => void;
  onShowReadiness?: () => void;
  onOpenProviders?: () => void;
  studyProviderSessionConfig?: AgentSessionConfig | null;
  studyProviderConfigLoading?: boolean;
  onRefreshStudyModels?: () => void;
  onStudyAgentConfigChange?: (patch: Partial<StudyAgentConfig>) => void;
  research?: ResearchAccess;
  onStartAutoMode?: (limits: AutoModeLimits, recall?: RecallBinding) => Promise<void>;
  onReconcile?: (ids: string[]) => Promise<void>;
  onRecoverAutoMode?: (attemptId: string, revision: string) => Promise<void>;
  onInspectRun?: (id: string, logs: boolean) => void;
  onStopAutoMode: () => Promise<void>;
  onPause: () => Promise<void>;
  onSteer: (note: string) => Promise<boolean>;
  onResume: () => Promise<void>;
  onCancelRun?: (runId: string) => Promise<void>;
}

export const AutoModeBar: React.FC<AutoModeBarProps> = props =>
  <StudyControls key={JSON.stringify([props.projectId, props.study?.id, props.studyAgentConfig?.limits])} {...props} />;

const StudyControls: React.FC<AutoModeBarProps> = ({
  projectId = null,
  projectRoot = null,
  temporary = false,
  study,
  readiness,
  slotPool,
  jobs = [],
  autoMode,
  steeringDraft,
  steeringStatus,
  onSteeringDraftChange,
  busy,
  agentAvailable,
  providers = [],
  defaultProvider = '',
  studyAgentConfig,
  configStatus = 'ready',
  onReloadConfig,
  onShowReadiness,
  onOpenProviders,
  studyProviderSessionConfig = null,
  studyProviderConfigLoading = false,
  onRefreshStudyModels,
  onStudyAgentConfigChange,
  research,
  onStartAutoMode,
  onReconcile,
  onRecoverAutoMode,
  onInspectRun,
  onStopAutoMode,
  onPause,
  onSteer,
  onResume,
  onCancelRun,
}) => {
  const settings = useAttemptLimits(studyAgentConfig?.limits);
  const progress = autoMode?.progress;
  const recovery = autoMode?.study_id === study?.id ? autoMode?.recovery_summary : undefined;
  const interrupted = recovery?.state === 'interrupted' || recovery?.state === 'unverified';
  const [replace, setReplace] = useState<string | null>(null);
  const [cancelTargetRunId, setCancelTargetRunId] = useState<string | null>(null);

  const handleSteerSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const note = steeringDraft.trim();
    if (!note) return;
    await onSteer(note);
  };

  const display = resolveAutoModeDisplay(study, readiness, autoMode);
  const {
    isStopPending: isAutoStopPending,
    isLandedGuarded: isAutoStartGuarded,
    requestStop: requestAutoStop,
  } = useStopPhase({
    runKey: autoMode?.started_at ?? (display.isLoopActive ? (study?.id ?? 'active') : null),
    canInterrupt: display.isLoopActive && !display.isStopping,
    canOperate: !busy,
    onInterrupt: () => onStopAutoMode(),
  });
  const coordinator = display.isStopping ? 'stopping'
    : display.isLoopActive && display.isPaused ? 'paused'
    : autoMode?.queue_reason ? 'queued'
    : interrupted ? 'interrupted'
    : recovery?.state === 'external' ? 'running elsewhere'
    : autoMode?.state ?? 'inactive';
  const budget = study?.budget_usage ?? null;
  const maxRuns = budget?.max_runs ?? study?.config?.max_runs ?? null;
  const maxTotalWallTimeSec = budget?.max_total_wall_time_sec ?? study?.config?.max_total_wall_time_sec ?? null;
  const activeRunIds = slotPool?.active_run_ids ?? [];
  const jobByRunId = new Map(jobs.map(j => [j.run_id, j]));
  const steeringPending = steeringStatus?.state === 'pending';
  const selectedStudyProviderId = studyAgentConfig?.provider || defaultProvider || '';
  const selectedStudyProvider = providers.find(p => p.id === selectedStudyProviderId) ?? null;
  const missing = unavailableChoice(studyAgentConfig ?? {}, providers, studyProviderSessionConfig);
  const studyProviderReady = configStatus === 'ready' && !missing && selectedStudyProvider?.authState !== 'auth_required' &&
    !(studyProviderConfigLoading && (studyAgentConfig?.model || studyAgentConfig?.effort)) &&
    (selectedStudyProvider ? selectedStudyProvider.available : agentAvailable);
  const recall = useResearchRecall(display.isLoopActive ? undefined : research, study?.id,
    JSON.stringify([study?.id, selectedStudyProviderId, studyAgentConfig?.model]), '', busy);
  const startDisabled = recall.blocked || busy || temporary || settings.invalid || !studyProviderReady || !display.canStart || isAutoStartGuarded;
  const blockerId = React.useId();
  const card = React.useRef<HTMLDivElement>(null);
  const blockers: string[] = [];
  const needsChecks = !display.canStart && !readiness?.can_start_auto_mode;
  if (recall.blocked) blockers.push('Refresh or disable research memory before starting.');
  if (busy) blockers.push('Wait for the current operation to finish.');
  if (temporary) blockers.push('Private storage is unavailable in this temporary session. Restore storage and restart.');
  if (isAutoStartGuarded) blockers.push('Auto Mode just stopped. Wait a moment before restarting.');
  if (settings.invalid) blockers.push('Correct the highlighted attempt limits.');
  if (!studyProviderReady) {
    if (configStatus === 'failed') blockers.push('Reload the saved study agent settings.');
    else if (configStatus !== 'ready') blockers.push(configStatus === 'saving' ? 'Saving study agent settings…' : 'Loading study agent settings…');
    else if (studyProviderConfigLoading && (studyAgentConfig?.model || studyAgentConfig?.effort)) blockers.push('Checking the selected model and effort…');
    else if (missing) blockers.push(missing.message);
    else if (selectedStudyProvider?.authState === 'auth_required') blockers.push(`Sign in to ${selectedStudyProvider.label}.`);
    else blockers.push(`${selectedStudyProvider?.label ?? 'Study agent'} unavailable. Check provider setup.`);
  }
  if (!display.canStart) {
    if (!study) blockers.push('Select a study.');
    if (autoMode?.recovery_summary?.new_attempt_blocked) blockers.push('Review the existing attempt and worker status before starting.');
    if (display.isPaused) blockers.push(study?.status === 'paused_awaiting_approval' ? 'Resolve the pending unlock request.' : 'Resume the paused study.');
    if (needsChecks) {
      const failures = readiness?.checks.filter(check => check.status === 'fail') ?? [];
      if (!readiness) blockers.push('Study readiness is unavailable.');
      else if (failures.length) blockers.push(...failures.map(check => `${check.label} — ${check.remediation || check.message}`));
      else blockers.push(readiness.approved ? 'Resolve the remaining readiness checks.' : 'The study needs approval.');
    }
  }
  const studyEffModel = studyAgentConfig?.model || studyProviderSessionConfig?.currentModel || '';
  const studyAllowedEfforts =
    studyProviderSessionConfig &&
    studyEffModel &&
    Object.prototype.hasOwnProperty.call(studyProviderSessionConfig.effortsByModel, studyEffModel)
      ? studyProviderSessionConfig.effortsByModel[studyEffModel]
      : null;
  const studyVisibleEfforts = studyProviderSessionConfig
    ? studyAllowedEfforts
      ? studyProviderSessionConfig.efforts.filter(e => studyAllowedEfforts.includes(e.value))
      : studyProviderSessionConfig.efforts
    : [];

  return (
    <div className="card" ref={card}>
      <div className="card-header">
        <div className="row" style={{ gap: 10 }}>
          <h2 className="card-title">Auto Mode &amp; Slot Pool</h2>
          <span className="muted">Study · {study?.status === 'paused_awaiting_approval' ? 'Awaiting unlock approval' : study?.status ?? 'unavailable'}</span>
          <span className={`status-label status-tone-${display.isLoopActive ? 'accent' : statusToneFor(coordinator)}`}>
            <span className="status-glyph" aria-hidden="true">{statusGlyphFor(display.isLoopActive ? 'accent' : statusToneFor(coordinator))}</span>
            Coordinator · {coordinator}
          </span>
          {autoMode?.queue_reason && (
            <span className="status-label status-tone-warn" role="status">
              ▲ Queued: {autoMode.queue_reason}
            </span>
          )}
          {!progress && autoMode?.turns_executed ? (
            <span className="muted mono" style={{ fontSize: 12 }}>turns: {autoMode.turns_executed}</span>
          ) : null}
          {autoMode?.last_stopped_reason && !display.isLoopActive ? (
            <span className="muted">last stop: {autoMode.last_stopped_reason}</span>
          ) : null}
        </div>

        <div className="row">
          {!display.isLoopActive ? onStartAutoMode && (
            <button
              type="button"
              className={interrupted ? 'btn-ghost' : 'btn-primary'}
              disabled={startDisabled}
              aria-describedby={startDisabled ? blockerId : undefined}
              title={startDisabled ? blockers.join(' ') : 'Start single-agent multi-GPU Auto Mode'}
              onClick={() => {
                if (interrupted && recovery?.attempt_id) setReplace(recovery.attempt_id);
                else void onStartAutoMode(settings.limits, recall.binding);
              }}
            >
              {interrupted ? 'Start new attempt' : 'Start Auto Mode'}
            </button>
          ) : (
            <button
              type="button"
              className="btn-danger"
              disabled={busy || display.isStopping || isAutoStopPending}
              title="Stops the Auto Mode coordinator loop; detached jobs continue running independently"
              onClick={() => requestAutoStop(true)}
            >
              {display.isStopping || isAutoStopPending ? 'Stopping...' : 'Stop Auto Mode'}
            </button>
          )}
          <button
            type="button"
            className="btn-ghost"
            disabled={busy || !study || study.status !== 'active'}
            title="Pauses Auto Mode dispatch while leaving detached running jobs unaffected"
            onClick={() => void onPause()}
          >
            Pause study
          </button>
          <button
            type="button"
            className="btn-ghost"
            disabled={busy || !study || study.status !== 'paused'}
            onClick={() => void onResume()}
          >
            Resume study
          </button>
        </div>
      </div>

      {!display.isLoopActive && onStartAutoMode && startDisabled && <section className="start-blockers">
        <strong>Before you can start</strong>
        <ul id={blockerId}>{blockers.map((message, i) => <li key={i}>{message}</li>)}</ul>
        <div className="row">
          {needsChecks && onShowReadiness && <button type="button" className="btn-compact" onClick={onShowReadiness}>Review readiness</button>}
          {!studyProviderReady && configStatus === 'ready' && !studyProviderConfigLoading && onOpenProviders &&
            <button type="button" className="btn-compact" onClick={onOpenProviders}>Provider settings</button>}
          {settings.invalid && !busy && !temporary && configStatus === 'ready' &&
            <button type="button" className="btn-compact" onClick={() =>
              card.current?.querySelector<HTMLInputElement>('.attempt-limits input:invalid')?.focus()}>Edit limits</button>}
        </div>
      </section>}

      {recall.controls}
      {autoMode && recovery && <AutoRecovery key={JSON.stringify([recovery.attempt_id, recovery.review?.revision, recovery.state])}
        summary={recovery} status={autoMode} project={projectRoot ?? projectId ?? 'Current project'}
        ready={Boolean(readiness?.can_start_auto_mode && study?.status === 'active') && !temporary}
        busy={busy} onReconcile={temporary ? undefined : onReconcile} onRecover={onRecoverAutoMode} onInspect={onInspectRun} />}
      {interrupted && replace && replace === recovery?.attempt_id && onStartAutoMode && (
        <ConfirmModal open title="Replace interrupted attempt?"
          description="Starting fresh discards the previous coordinator's remaining turns. Existing jobs keep running and the study budget stays spent."
          details={[projectRoot ?? projectId ?? 'Current project', `Study ${study?.id} · ${replace}`,
            `${settings.limits.maxTurns} new turns · ${settings.limits.maxTransientRetries} retries · ${settings.limits.turnTimeoutSec} seconds per turn`]}
          confirmLabel="Start fresh" onCancel={() => setReplace(null)} confirmDisabled={startDisabled}
          onConfirm={() => { setReplace(null); void onStartAutoMode(settings.limits, recall.binding); }} />
      )}

      <p className="dispatch-note">
        Detached jobs continue running independently when Auto Mode is paused or stopped. Use individual run cancellation to stop a single active run.
      </p>

      {temporary && (
        <div className="banner banner-warn" role="status" style={{ marginBottom: 8 }}>
          <strong>Temporary session:</strong> private storage unavailable — Auto Mode and durable conversation saving are disabled.
        </div>
      )}

      {autoMode?.last_error && (
        <div className="banner banner-error" style={{ marginBottom: 8 }}>
          <strong>Coordinator error:</strong> {autoMode.last_error}
        </div>
      )}

      {configStatus === 'failed' && <div role="alert" className="banner banner-warn">
        Could not confirm the saved study agent. Reload its settings before starting Auto Mode.
        <button type="button" onClick={onReloadConfig}>Reload study agent</button>
      </div>}
      {configStatus === 'loading' && <small role="status">Loading study agent…</small>}
      {configStatus === 'saving' && <small role="status">Saving study agent…</small>}
      {study && configStatus !== 'failed' && configStatus !== 'loading' && providers.length > 0 && onStudyAgentConfigChange && (
        <div className="row" style={{ marginBottom: 8, gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          <small className="muted">Study agent:</small>
          {missing && <span role="alert">{missing.message}</span>}
          <select
            aria-label="Study provider"
            className="mode-select"
            disabled={busy || display.isLoopActive || configStatus === 'saving'}
            value={studyAgentConfig?.provider ?? ''}
            onChange={e => onStudyAgentConfigChange({ provider: e.target.value || null, model: null, effort: null })}
          >
            <option value="">
              Provider · default{defaultProvider ? ` (${providers.find(p => p.id === defaultProvider)?.label ?? defaultProvider})` : ''}
            </option>
            {missing?.field === 'provider' && <option disabled value={selectedStudyProviderId}>{selectedStudyProviderId} (unavailable)</option>}
            {providers.map(p => (
              <option key={p.id} value={p.id}>
                {p.label}{!p.available ? ' (unavailable)' : p.authState === 'auth_required' ? ' (sign in)' : ''}
              </option>
            ))}
          </select>
          {studyProviderConfigLoading ? (
            <span className="muted model-status" role="status">Loading models…</span>
          ) : studyProviderSessionConfig && studyProviderSessionConfig.models.length > 0 ? (
            <select
              aria-label="Study model"
              className="mode-select"
              disabled={busy || display.isLoopActive || configStatus === 'saving'}
              value={studyAgentConfig?.model ?? ''}
              onChange={e => onStudyAgentConfigChange({ model: e.target.value || null })}
            >
              <option value="">
                Model · default{studyProviderSessionConfig.currentModel ? ` (${studyProviderSessionConfig.models.find(m => m.value === studyProviderSessionConfig.currentModel)?.name ?? studyProviderSessionConfig.currentModel})` : ''}
              </option>
              {missing?.field === 'model' && <option disabled value={studyEffModel}>{studyEffModel} (unavailable)</option>}
              {studyProviderSessionConfig.models.map(m => (
                <option key={providerModelKey(selectedStudyProviderId, m.value)} value={m.value}>{m.name}</option>
              ))}
            </select>
          ) : onRefreshStudyModels ? (
            <span className="muted model-status">
              No model list reported by {selectedStudyProvider?.label ?? (selectedStudyProviderId || 'default provider')} ({studyAgentConfig?.model || 'using provider default'})
              {' · '}
              <button
                type="button"
                className="btn-ghost btn-compact"
                disabled={busy || display.isLoopActive || configStatus === 'saving'}
                onClick={onRefreshStudyModels}
              >
                Refresh
              </button>
            </span>
          ) : null}
          {!studyProviderConfigLoading && (studyVisibleEfforts.length > 0 || missing?.field === 'effort') && (() => {
            const currentEffortVal = studyAgentConfig?.effort || studyProviderSessionConfig?.currentEffort || '';
            const glyph = resolveEffortGlyph(studyVisibleEfforts, currentEffortVal);
            return (
              <span className="composer-pill composer-effort-pill">
                {glyph && <EffortGlyph count={glyph.count} filled={glyph.filled} size="xs" />}
                <select
                  aria-label="Study effort"
                  className="mode-select"
                  disabled={busy || display.isLoopActive || configStatus === 'saving'}
                  value={studyAgentConfig?.effort ?? ''}
                  onChange={e => onStudyAgentConfigChange({ effort: e.target.value || null })}
                >
                  <option value="">
                    Effort · default{studyProviderSessionConfig?.currentEffort ? ` (${studyVisibleEfforts.find(e => e.value === studyProviderSessionConfig.currentEffort)?.name ?? studyProviderSessionConfig.currentEffort})` : ''}
                  </option>
                  {missing?.field === 'effort' && <option disabled value={currentEffortVal}>{currentEffortVal} (unavailable)</option>}
                  {studyVisibleEfforts.map(e => (
                    <option key={providerModelKey(selectedStudyProviderId, `effort:${e.value}`)} value={e.value}>{e.name}</option>
                  ))}
                </select>
              </span>
            );
          })()}
          {selectedStudyProvider && !selectedStudyProvider.available && (
            <span className="badge badge-warn" title={selectedStudyProvider.action ?? selectedStudyProvider.detail}>
              {selectedStudyProvider.label}: unavailable
            </span>
          )}
        </div>
      )}

      {study && onStartAutoMode && !display.isLoopActive && <AttemptLimits settings={settings}
        busy={busy || configStatus !== 'ready' || temporary}
        onSave={onStudyAgentConfigChange && (limits => onStudyAgentConfigChange({ limits }))} />}

      {(budget || slotPool || progress) && (
        <div className="auto-kpi-bar budget-usage">
          {progress && <div className="auto-kpi-segment">
            <span className="kpi-label">{display.isLoopActive ? 'Agent turns started' : 'Last attempt'}</span>
            <div className="kpi-value-row mono">{progress.turns_started}<span className="muted">/ {progress.turn_limit}</span></div>
            <progress aria-label="Agent turns started" value={progress.turns_started} max={progress.turn_limit} />
            <small className="muted">{progress.retry_count} / {progress.retry_limit} retries used</small>
          </div>}
          {budget && (
            <>
              <div className="auto-kpi-segment">
                <span className="kpi-label">Budget runs<span className="sr-only">: </span></span>
                <div className="kpi-value-row mono">
                  <span>{budget.runs_used}</span>
                  <span className="muted">/{typeof maxRuns === 'number' && Number.isFinite(maxRuns) && maxRuns > 0 ? maxRuns : '∞'}</span>
                </div>
                {maxRuns != null && Number.isFinite(maxRuns) && maxRuns > 0 && (
                  <progress aria-label="Run budget used" value={budget.runs_used} max={maxRuns} />
                )}
              </div>
              <div className="auto-kpi-segment">
                <span className="kpi-label">Wall time<span className="sr-only">: </span></span>
                <div className="kpi-value-row mono">
                  <span>{formatWallSec(budget.total_wall_time_sec)}</span>
                  <span className="muted">
                    /{typeof maxTotalWallTimeSec === 'number' && Number.isFinite(maxTotalWallTimeSec) && maxTotalWallTimeSec > 0
                      ? formatWallSec(maxTotalWallTimeSec)
                      : '∞'}
                  </span>
                </div>
                {maxTotalWallTimeSec != null && Number.isFinite(maxTotalWallTimeSec) && maxTotalWallTimeSec > 0 && (
                  <progress aria-label="Wall time used" value={budget.total_wall_time_sec} max={maxTotalWallTimeSec} />
                )}
              </div>
            </>
          )}
          {slotPool && (() => {
            const totalSlots = Math.max(1, slotPool.effective_max_concurrent_runs);
            const busySlots = Math.max(0, totalSlots - slotPool.free_slots);
            const poolLabel = slotPool.mode === 'gpu' ? 'GPU pool' : 'CPU pool';
            const deviceSummary = [
              slotPool.mode === 'gpu' && slotPool.free_device_ids.length > 0
                ? slotPool.free_device_ids.map(id => `GPU ${id} free`).join(', ')
                : null,
              slotPool.mode === 'gpu' && slotPool.leased_device_ids.length > 0
                ? slotPool.leased_device_ids.map(id => `GPU ${id} leased`).join(', ')
                : null,
            ].filter(Boolean).join(' · ');
            return (
              <>
                <div className="auto-kpi-segment">
                  <span className="kpi-label">Running jobs</span>
                  <div className="kpi-value-row mono">
                    <span>{slotPool.active_job_ids.length}</span>
                  </div>
                </div>
                <div className="auto-kpi-segment">
                  <span className="kpi-label">{poolLabel}</span>
                  <div className="kpi-value-row mono">
                    <span className="gpu-pips" aria-hidden="true">
                      {Array.from({ length: Math.min(totalSlots, 8) }, (_, idx) => (
                        <span key={idx} className={`gpu-pip ${idx < busySlots ? 'gpu-pip-busy' : 'gpu-pip-free'}`} />
                      ))}
                    </span>
                    <span>{slotPool.free_slots}/{slotPool.effective_max_concurrent_runs} free</span>
                    <span className="sr-only">
                      {slotPool.free_slots} of {slotPool.effective_max_concurrent_runs}{' '}
                      {slotPool.effective_max_concurrent_runs === 1 ? 'slot' : 'slots'} available
                    </span>
                  </div>
                  {deviceSummary && <span className="muted" style={{ fontSize: 11.5 }}>{deviceSummary}</span>}
                </div>
              </>
            );
          })()}
        </div>
      )}

      {display.isLoopActive && progress && autoMode && <p className="dispatch-note" role="status">
        {display.isPaused ? 'Paused' : ({
          waiting: 'Waiting for work', model: 'Agent thinking', dispatch: 'Processing proposals',
          backoff: 'Waiting to retry', stopped: 'Finishing',
        })[progress.phase]}
        {autoMode.turn_timeout_sec != null && ` · ${autoMode.turn_timeout_sec}s per turn`}
        {autoMode.wait_on_pause != null && (autoMode.wait_on_pause ? ' · Wait on pause' : ' · Stop on pause')}
      </p>}

      {slotPool && activeRunIds.length > 0 && (
        <div style={{ marginBottom: 10 }}>
          {activeRunIds.length > 0 && (
            <div className="check-list" style={{ gap: 6 }}>
              {activeRunIds.map(runId => {
                const job = jobByRunId.get(runId);
                const cancelRequested = Boolean(job?.cancel_requested);
                const gpuUtil = job?.telemetry?.last_gpu_util_pct ?? job?.telemetry?.gpu_util_pct;
                const cpuPct = job?.telemetry?.cpu_pct;
                const peakVram = job?.telemetry?.peak_vram_mib ?? job?.telemetry?.gpu_mem_mb;
                return (
                  <div key={runId} className="check-item" style={{ justifyContent: 'space-between', padding: '6px 8px' }}>
                    <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                      <span className="mono" style={{ fontSize: 12 }}>{runId}</span>
                      <span className={`badge ${cancelRequested ? 'badge-warn' : 'badge-accent'}`}>
                        {cancelRequested ? 'cancellation requested' : job?.status ?? 'active'}
                      </span>
                      {job?.device_ids && job.device_ids.length > 0 && (
                        <span className="mono muted" style={{ fontSize: 11 }}>
                          gpu={job.device_ids.join(',')}
                        </span>
                      )}
                      {gpuUtil != null && (
                        <span className="mono muted" style={{ fontSize: 11 }}>
                          GPU {Math.round(gpuUtil)}%
                        </span>
                      )}
                      {peakVram != null && (
                        <span className="mono muted" style={{ fontSize: 11 }}>
                          VRAM {Math.round(peakVram)} MiB
                        </span>
                      )}
                      {cpuPct != null && (
                        <span className="mono muted" style={{ fontSize: 11 }}>
                          CPU {Math.round(cpuPct)}%
                        </span>
                      )}
                    </div>
                    {onCancelRun && (
                      <button
                        type="button"
                        className="btn-danger"
                        disabled={busy || cancelRequested}
                        onClick={() => setCancelTargetRunId(runId)}
                      >
                        {cancelRequested ? 'Cancel Requested' : 'Cancel Run'}
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {study && (
        <div className="steering-block">
          <form onSubmit={e => void handleSteerSubmit(e)} className="row steering-form" style={{ alignItems: 'center' }}>
            <input
              type="text"
              aria-label="Steering note"
              value={steeringDraft}
              onChange={e => onSteeringDraftChange(e.target.value)}
              placeholder="Note for the next agent turn…"
              style={{ flex: 1, minWidth: 180 }}
              disabled={busy || steeringPending}
            />
            <button type="submit" disabled={busy || steeringPending || !steeringDraft.trim()}>
              {steeringPending ? 'Saving…' : 'Save Steering Note'}
            </button>
            {steeringStatus && steeringStatus.state !== 'idle' && (
              <span
                role="status"
                className={`badge ${
                  steeringStatus.state === 'saved'
                    ? 'badge-ok'
                    : steeringStatus.state === 'failed'
                      ? 'badge-danger'
                      : 'badge-warn'
                }`}
              >
                {steeringStatus.state === 'pending'
                  ? 'Pending'
                  : steeringStatus.state === 'saved'
                    ? 'Saved'
                    : `Failed: ${steeringStatus.message ?? 'not saved'}`}
              </span>
            )}
          </form>
          <div className="steering-templates" aria-label="Quick steering templates">
            {[
              'Focus next runs on learning rate and warmup/decay schedule.',
              'Simplify the model or increase regularization to reduce overfitting.',
              'Explore a distinct architecture axis instead of repeating recent tweaks.',
              'Audit preprocessing and data augmentation before changing capacity.',
            ].map(template => (
              <button
                key={template}
                type="button"
                className="btn-ghost btn-compact"
                disabled={busy || steeringPending}
                onClick={() => {
                  const trimmed = steeringDraft.trim();
                  if (!trimmed) onSteeringDraftChange(template);
                  else if (!trimmed.includes(template)) onSteeringDraftChange(`${steeringDraft.trimEnd()} ${template}`);
                }}
              >
                {template.split(' ').slice(0, 4).join(' ')}…
              </button>
            ))}
          </div>
        </div>
      )}

      <ConfirmModal
        open={Boolean(cancelTargetRunId)}
        title="Cancel Individual Active Run"
        description="Request cancellation for this specific managed run. Other runs, the study coordinator, and unrelated projects remain unaffected. Stopping an orphaned process group requires explicit CLI confirmation (mlctl cancel <run_id> --orphan)."
        details={
          cancelTargetRunId
            ? [
                `Project: ${projectRoot ?? projectId ?? '(current project)'}${projectId ? ` (${projectId})` : ''}`,
                `Study ID: ${study?.id ?? '(none)'}`,
                `Run ID: ${cancelTargetRunId}`,
              ]
            : []
        }
        confirmLabel="Request Run Cancellation"
        variant="danger"
        busy={busy}
        onCancel={() => setCancelTargetRunId(null)}
        onConfirm={() => {
          const target = cancelTargetRunId;
          if (!target || !onCancelRun) return;
          void onCancelRun(target).finally(() => setCancelTargetRunId(null));
        }}
      />
    </div>
  );
};
