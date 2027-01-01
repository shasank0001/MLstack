import { needsWorkerReview } from '@mlstack/engine';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { resolveStudyWorkflowMode, type CheckpointRef, type ProposalIssue } from '@mlstack/contracts';
import {
  acquireStudyControllerLease,
  assertDispatchLease,
  checkpointKey,
  consumeSteeringNotes,
  ensureStudyElapsedClockStarted,
  getCheckpointEvalRecovery,
  getSlotPoolStatus,
  gitRefExists,
  hasPendingStudyUnlock,
  id,
  launch,
  linkSymlinkCaches,
  prepareAutonomousRun,
  previewExperimentProposal,
  reconcile,
  releaseStudyControllerLease,
  renewStudyControllerLease,
  Store,
  studyApprovalDigest,
  studyBudgetUsage,
  studyElapsedStatus,
  verifyStudyGrantAuthority,
  verifyWorkerIsolation,
  verifyWorktreeLocks,
  type ExperimentProposalPreview,
  type Job,
  type Run,
  type SandboxCapabilities,
  type Study,
} from '@mlstack/engine';
import type {
  AgentAdapter,
  AgentAdapterPermissions,
  AgentTurnEvent,
  AgentTurnRequest,
  AgentTurnResult,
  ProposedRunSpecInput,
} from './adapter.js';
import {
  auditProviderTurnActions,
  type ProviderTurnAudit,
} from './provider-audit.js';
import {
  buildStudyStatePacket,
  computeStudySearchGuidance,
  type StudyNextAction,
  type StudyStatePacket,
} from './packet.js';
import { beginAttempt, healthyWorkerWithinLimit, pendingTrainingDispatches, saveAttempt, type AttemptIdentity, type StudyAttempt } from './recovery.js';
import type { SearchStrategy } from './strategy.js';

export type AutoModeWakeReason =
  | 'initial'
  | 'slot_free'
  | 'run_finished'
  | 'checkpoint_saved'
  | 'resumed';

export type AutoModeEvent =
  | { type: 'wake'; reason: AutoModeWakeReason; free_slots: number; active_run_ids: string[]; timestamp: string }
  | { type: 'turn_started'; iteration: number; max_proposed_runs: number; worktree_dir: string; timestamp: string }
  | { type: 'turn_completed'; iteration: number; status: AgentTurnResult['status']; dispatched_run_ids: string[]; timestamp: string }
  | { type: 'job_dispatched'; run_id: string; job_id: string; job_kind: string; device_ids: string[]; timestamp: string }
  | {
      type: 'proposal_previewed';
      name: string;
      eligible: boolean;
      classification: ExperimentProposalPreview['classification'];
      resolved_parent_id: string | null;
      enforcement: 'observe' | 'enforce';
      errors: ProposalIssue[];
      warnings: ProposalIssue[];
      corrections: string[];
      timestamp: string;
    }
  | {
      type: 'proposals_overflow';
      iteration: number;
      accepted_names: string[];
      excess_names: string[];
      free_slots: number;
      runs_remaining: number;
      reason: string;
      timestamp: string;
    }
  | { type: 'proposal_rejected'; name: string; error: string; errors?: ProposalIssue[]; corrections?: string[]; timestamp: string }
  | { type: 'checkpoint_eval_dispatched'; checkpoint: CheckpointRef; run_id: string; job_id: string; device_ids: string[]; timestamp: string }
  | {
      type: 'isolation_degraded';
      requested_mode: 'auto';
      effective_mode: 'none';
      fallback_reason: string;
      remedy: string;
      timestamp: string;
    }
  | {
      type: 'provider_boundary_violation';
      iteration: number;
      summary: string;
      remedy: string | null;
      unmediated_tool_calls: ProviderTurnAudit['unmediated_tool_calls'];
      disallowed_tool_calls: ProviderTurnAudit['disallowed_tool_calls'];
      filesystem_violations: string[];
      timestamp: string;
    }
  | { type: 'paused'; reason: string; timestamp: string }
  | { type: 'resumed'; timestamp: string }
  | { type: 'stopped'; reason: string; timestamp: string };

export type AttemptProgress = Pick<StudyAttempt,
  'phase' | 'turn_limit' | 'turns_started' | 'retry_limit' | 'retry_count'>;

export interface AutoModeOptions {
  verifyProject?: () => void;
  /** Maximum number of agent turns to execute in this Auto Mode invocation. */
  maxTurns?: number;
  /** Event/slot polling interval in milliseconds (default 150ms). */
  pollIntervalMs?: number;
  /** Only recover a specific interrupted attempt, never a stopped or superseded one. */
  recoverAttemptId?: string;
  /** A fresh start must replace only the attempt seen by the caller. Null means no prior attempt. */
  expectedPriorAttemptId?: string | null;
  onAttemptStarted?: (attemptId: string, limits: Pick<AttemptProgress, 'turn_limit' | 'retry_limit'>) => void;
  /** Recheck the original attempt under the controller lease, including time spent queued. */
  verifyRecovery?: (attempt: Readonly<StudyAttempt>) => void;
  onAttemptProgress?: (progress: AttemptProgress, attempt: Readonly<StudyAttempt>) => void;
  identity?: AttemptIdentity;
  maxTransientRetries?: number;
  /** Scheduler inactivity window. A verified healthy worker can outlive it. */
  maxWaitMs?: number;
  /** Per-turn timeout in seconds passed to the adapter. */
  turnTimeoutSec?: number;
  /** Explicit working directory override passed to the adapter. */
  worktreeDir?: string;
  /**
   * When true (default whenever `autoDispatchProposals` is true and `worktreeDir` is omitted),
   * each agent turn runs inside a fresh isolated Git worktree branched from the current parent/base ref
   * so the agent can edit `mutable_paths` directly without touching `main`, and verified edits are applied
   * into each dispatched candidate worktree.
   */
  isolateTurnWorktree?: boolean;
  /** Optional permission overrides (mode/allow_execution invariants are strictly enforced). */
  permissions?: Partial<AgentAdapterPermissions>;
  /** Optional search strategy override. */
  searchStrategy?: SearchStrategy;
  /** Optional early-stop threshold: stop cleanly if stagnation_count reaches this count (fail-safe). */
  maxStagnation?: number | null;
  /**
   * Automatically prepare and launch `proposedRuns` / `proposedRunSpec` returned by the adapter
   * into Engine's free GPU/CPU slot pool (default: true).
   */
  autoDispatchProposals?: boolean;
  /**
   * Proposal preview enforcement mode:
   * - `'observe'` (default unless configured on study): preview every proposal, emit diagnostics & corrections, and preserve legacy dispatch.
   * - `'enforce'`: reject ineligible proposals (unsupported execution fields, unresolved parents, unchanged repeats, duplicates) with actionable corrections.
   */
  proposalEnforcement?: 'observe' | 'enforce';
  /**
   * Optional hook invoked whenever a new `checkpoint_saved` event is observed for a run in this study.
   * Return a standalone `eval` run spec (e.g. `{ name, job_kind: 'eval', checkpoint_ref }`) to dispatch
   * immediately into a free GPU/CPU slot without interrupting live training.
   */
  onCheckpointSaved?: (
    checkpoint: CheckpointRef,
    store: Store,
    studyId: string,
  ) => Promise<ProposedRunSpecInput | null> | ProposedRunSpecInput | null;
  /**
   * If true, wait while the study is in `paused` status until `resumeStudy()` transitions it back to `active`.
   * If false (default), return cleanly with `stopped_reason: 'paused'` so the caller can steer and resume.
   */
  waitOnPause?: boolean;
  /** If true (default), wait for any still-running jobs dispatched during this session to settle before returning. */
  waitForDrain?: boolean;
  /** Optional AbortSignal to stop the Auto Mode loop cleanly. */
  signal?: AbortSignal;
  /** Structured Auto Mode lifecycle event callback. */
  onEvent?: (event: AutoModeEvent) => void;
  /** Forwarded per-turn streaming events from the AgentAdapter. */
  onTurnEvent?: (event: AgentTurnEvent) => void;
  /** Optional clock override for deterministic grant expiry tests. */
  nowMs?: () => number;
  /** Optional external grant store directory override for tests. */
  grantStoreDir?: string;
  /** Optional sandbox capability probe override for tests. */
  sandboxCapabilities?: SandboxCapabilities;
  /** Revalidate optional context before charging a turn. Null stops before provider access. */
  researchContext?: () => string | null;
  /** Optional pre-turn provider enforcement capability check; returning ok:false blocks unattended execution. */
  providerCapabilityCheck?: () => { ok: boolean; reason?: string; remedy?: string | null };
  /** Callback invoked if a provider boundary violation occurs during a turn. */
  onProviderBoundaryViolation?: (audit: ProviderTurnAudit) => void;
  /** Optional stable controller identity for cross-process lease ownership. */
  controllerId?: string;
  /** Optional human-readable actor label recorded on the controller lease. */
  controllerActor?: string;
  /** Optional controller lease TTL in milliseconds (default 30s). */
  controllerLeaseTtlMs?: number;
}

export interface AutoModeRunResult {
  study_id: string;
  adapter_name: string;
  turns_executed: number;
  dispatched_runs: Array<{ run_id: string; job_id: string; job_kind: string; device_ids: string[] }>;
  checkpoint_evals_dispatched: Array<{ checkpoint: CheckpointRef; run_id: string; job_id: string; device_ids: string[] }>;
  accepted_proposals?: Array<{ iteration: number; name: string; run_id: string | null; classification: ExperimentProposalPreview['classification'] }>;
  excess_proposals?: Array<{ iteration: number; name: string; reason: string }>;
  stopped_reason:
    | StudyNextAction
    | 'max_turns_reached'
    | 'stagnation_limit_reached'
    | 'research_context_changed'
    | 'adapter_stopped'
    | 'idle'
    | 'aborted'
    | 'interrupted_model'
    | 'wait_timeout'
    | 'provider_capability_violation';
  packets: StudyStatePacket[];
  turns: AgentTurnResult[];
  final_packet: StudyStatePacket;
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return;
  await new Promise<void>(resolvePromise => {
    const onAbort = () => {
      clearTimeout(timer);
      resolvePromise();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolvePromise();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const MAX_PERSISTED_DISPATCHED_KEYS = 2000;

export { checkpointKey };

async function runBoundedTurn(adapter: AgentAdapter, request: AgentTurnRequest): Promise<AgentTurnResult> {
  const deadline = new AbortController();
  const signal = request.signal ? AbortSignal.any([request.signal, deadline.signal]) : deadline.signal;
  const timeout = setTimeout(() => deadline.abort(), Math.max(1, request.timeout * 1000));
  let grace: ReturnType<typeof setTimeout> | undefined;
  let onAbort: () => void;
  const stalled = new Promise<AgentTurnResult>(resolve => {
    onAbort = () => {
      // Never start a competing retry if the provider will not acknowledge cancellation.
      grace = setTimeout(() => resolve({ status: 'cancelled', summary: 'Provider did not acknowledge cancellation', transcriptRef: null }), 1000);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const result = await Promise.race([adapter.runTurn({ ...request, signal }), stalled]);
    if (deadline.signal.aborted && (result.status === 'completed' || result.status === 'proposed' || result.failure_kind === 'transient')) {
      return { ...result, status: 'cancelled', summary: 'Result arrived after the model deadline' };
    }
    return result;
  } finally {
    clearTimeout(timeout);
    clearTimeout(grace);
    signal.removeEventListener('abort', onAbort!);
  }
}

function isStudyExecutable(
  store: Store,
  study: Study,
  options: { nowMs?: number; grantStoreDir?: string; sandboxCapabilities?: SandboxCapabilities } = {},
): boolean {
  if ((study.status ?? 'active') !== 'active' || hasPendingStudyUnlock(study)) return false;
  if (study.config && (resolveStudyWorkflowMode(study) !== 'autonomous' || study.mode !== 'autonomous')) {
    return false;
  }
  if (study.mode === 'autonomous' && study.config) {
    const grant = verifyStudyGrantAuthority(store.root, study, {
      expectedApprovalDigest: studyApprovalDigest(study),
      nowMs: options.nowMs,
      overrideDir: options.grantStoreDir,
    });
    if (!grant.ok) return false;
    const isolation = verifyWorkerIsolation(study, {
      capabilities: options.sandboxCapabilities,
      forceProbe: !options.sandboxCapabilities && study.config.sandbox?.mode === 'required',
    });
    if (!isolation.ok) return false;
  }
  return true;
}

/**
 * Default durable checkpoint evaluation handler used by `mlstackd`.
 * Dispatches a standalone `job_kind: 'eval'` run whenever the study defines an approved
 * `eval_command_template` and the checkpoint's parent run belongs to the current protocol epoch.
 */
export function defaultCheckpointEvalHandler(
  checkpoint: CheckpointRef,
  store: Store,
  studyId: string,
): ProposedRunSpecInput | null {
  const study = store.study(studyId);
  if (!study.config?.eval_command_template?.length) return null;
  let parentRun: Run;
  try {
    parentRun = store.run(checkpoint.run_id);
  } catch {
    return null;
  }
  if (parentRun.study_id !== studyId) return null;
  if ((parentRun.protocol_epoch ?? 1) !== (study.protocol_epoch ?? 1)) return null;
  return {
    name: `eval-${checkpoint.run_id}-step-${checkpoint.step}`,
    parent_run_id: checkpoint.run_id,
    job_kind: 'eval',
    checkpoint_ref: checkpoint,
    ...(parentRun.spec.split_digest ? { split_digest: parentRun.spec.split_digest } : {}),
    ...(parentRun.spec.split_role ? { split_role: parentRun.spec.split_role } : {}),
  };
}

function getLatestEventSeq(store: Store): number {
  const recent = store.events({ limit: 1 });
  return recent[0]?.seq ?? 0;
}

function resolveTurnBaseRef(store: Store, studyId: string): string | null {
  const study = store.study(studyId);
  const currentEpoch = study.protocol_epoch ?? 1;
  if (study.root_run_id) {
    try {
      const rootRun = store.run(study.root_run_id);
      if ((rootRun.protocol_epoch ?? 1) === currentEpoch && rootRun.worktree_branch && gitRefExists(store.root, rootRun.worktree_branch)) {
        return rootRun.worktree_branch;
      }
    } catch { /* Fallback to study.base_ref. */ }
  }
  if (study.base_ref && gitRefExists(store.root, study.base_ref)) {
    return study.base_ref;
  }
  return null;
}

function createTurnScratchWorktree(store: Store, study: Study, baseRef: string): string {
  const wtDir = join(store.state, 'worktrees', `turn-${id('wt')}`);
  mkdirSync(join(store.state, 'worktrees'), { recursive: true, mode: 0o700 });
  execFileSync('git', ['worktree', 'add', '--detach', wtDir, baseRef], {
    cwd: store.root,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    linkSymlinkCaches(store.root, wtDir, study.config?.symlink_caches);
    return wtDir;
  } catch (error) {
    removeTurnScratchWorktree(store.root, wtDir);
    throw error;
  }
}

function removeTurnScratchWorktree(repoRoot: string, wtDir: string): void {
  if (!existsSync(wtDir)) return;
  try {
    execFileSync('git', ['worktree', 'remove', '--force', wtDir], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    rmSync(wtDir, { recursive: true, force: true });
  }
}

function captureVerifiedTurnPatch(store: Store, studyId: string, wtDir: string): string | null {
  const study = store.study(studyId);
  if (!study.config) return null;
  const verified = verifyWorktreeLocks(study, wtDir, store.root);
  if (verified.modified_mutable_files.length === 0) return null;
  // Stage new untracked mutable files with intent-to-add so `git diff` includes them cleanly.
  execFileSync('git', ['add', '-N', '--', ...verified.modified_mutable_files], {
    cwd: wtDir,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const patch = execFileSync('git', ['diff', '--binary', '--no-ext-diff', 'HEAD', '--', ...verified.modified_mutable_files], {
    cwd: wtDir,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return patch.trim() ? patch : null;
}

/**
 * Single-agent, event-driven multi-GPU/CPU Auto Mode coordinator.
 *
 * One sequential agent loop wakes on free GPU/CPU slots, run completions, or `checkpoint_saved` events,
 * dispatches 1..K jobs into Engine's slot pool (isolated worktrees + `CUDA_VISIBLE_DEVICES` leases),
 * handles mid-training standalone `eval` jobs without interrupting live training,
 * and supports durable `Pause → Steer → Resume`.
 */
export async function runAutoModeStudy(
  store: Store,
  studyId: string,
  adapter: AgentAdapter,
  options: AutoModeOptions = {},
): Promise<AutoModeRunResult> {
  const currentNowMs = () => options.nowMs?.() ?? Date.now();
  // Reconcile active jobs and acquire exclusive cross-process controller lease before scheduling.
  reconcile(store);
  const controllerId = options.controllerId?.trim() || `auto-mode:${process.pid}:${id('ctrl')}`;
  const acquiredLease = acquireStudyControllerLease(store, studyId, {
    controllerId,
    actor: options.controllerActor ?? adapter.name,
    ttlMs: options.controllerLeaseTtlMs,
    nowMs: currentNowMs(),
  });
  const renewLease = () => {
    renewStudyControllerLease(store, studyId, controllerId, acquiredLease.lease_token, {
      ttlMs: options.controllerLeaseTtlMs,
      nowMs: currentNowMs(),
    });
  };
  const heartbeat = setInterval(() => {
    try { renewLease(); } catch { clearInterval(heartbeat); }
  }, Math.max(250, Math.floor((options.controllerLeaseTtlMs ?? 30_000) / 3)));
  heartbeat.unref();
  try {
    ensureStudyElapsedClockStarted(store, studyId, currentNowMs());
    const study = store.study(studyId);
    const remaining = study.config ? study.config.max_runs - studyBudgetUsage(store, studyId).runs_used : 10;
    const limit = Math.max(1, Math.min(200, Math.floor(options.maxTurns ?? remaining + 2)));
    const retries = Math.max(0, Math.min(3, Math.floor(options.maxTransientRetries ?? 2)));
    if (!Number.isFinite(limit) || !Number.isFinite(retries)) throw new Error('Invalid attempt limits');
    const attempt = beginAttempt(store, studyId, options.identity ?? { provider: adapter.name, model: null, effort: null },
      limit, retries, options.recoverAttemptId, options.expectedPriorAttemptId);
    if (options.recoverAttemptId) options.verifyRecovery?.({ ...attempt });
    const persist = () => {
      saveAttempt(store, attempt, acquiredLease.lease_token, currentNowMs());
      const { phase, turn_limit, turns_started, retry_limit, retry_count } = attempt;
      options.onAttemptProgress?.({ phase, turn_limit, turns_started, retry_limit, retry_count }, { ...attempt });
    };
    attempt.stop_reason = null;
    options.onAttemptStarted?.(attempt.attempt_id, { turn_limit: attempt.turn_limit, retry_limit: attempt.retry_limit });
    persist();
    try {
      const result = await runAutoModeStudyWithLease(store, studyId, adapter, options, currentNowMs, renewLease,
        acquiredLease.lease_token, attempt, persist);
      attempt.stop_reason = result.stopped_reason;
      return result;
    } finally {
      // A failed preflight has no job to reattach to. Preserve only that exact
      // allocation for recovery, without reopening cancellations or completed turns.
      if (!attempt.stop_reason && !options.signal?.aborted && pendingTrainingDispatches(store, attempt).length) {
        attempt.stop_reason = 'dispatch_blocked';
      } else {
        attempt.phase = 'stopped';
        attempt.stop_reason ??= options.signal?.aborted ? 'aborted' : 'error';
      }
      persist();
    }
  } finally {
    clearInterval(heartbeat);
    try {
      releaseStudyControllerLease(store, studyId, controllerId, acquiredLease.lease_token, currentNowMs());
    } catch {
      /* Best-effort lease release on closed or read-only store. */
    }
  }
}

async function runAutoModeStudyWithLease(
  store: Store,
  studyId: string,
  adapter: AgentAdapter,
  options: AutoModeOptions,
  currentNowMs: () => number,
  renewLease: () => void,
  controllerLeaseToken: string,
  attempt: StudyAttempt,
  persist: () => void,
): Promise<AutoModeRunResult> {
  const buildPacket = () =>
    buildStudyStatePacket(store, studyId, {
      searchStrategy: options.searchStrategy,
      promptAudience: 'agent' as const,
      nowMs: currentNowMs(),
      grantStoreDir: options.grantStoreDir,
      sandboxCapabilities: options.sandboxCapabilities,
    });
  const canExecuteStudy = (s: Study) =>
    isStudyExecutable(store, s, {
      nowMs: currentNowMs(),
      grantStoreDir: options.grantStoreDir,
      sandboxCapabilities: options.sandboxCapabilities,
    });
  const pollMs = Math.max(25, options.pollIntervalMs ?? 150);
  const maxWaitMs = Math.max(1000, options.maxWaitMs ?? 120_000);
  const autoDispatch = options.autoDispatchProposals ?? true;
  const waitOnPause = options.waitOnPause ?? false;
  const waitForDrain = options.waitForDrain ?? true;
  const isolateTurnWorktree = options.isolateTurnWorktree ?? (autoDispatch && !options.worktreeDir);

  const initial = buildPacket();
  // An interrupted model call has no verified outcome. Observe existing work without replaying it.
  const interruptedModel = attempt.phase === 'model';
  const maxTurns = interruptedModel ? 0 : attempt.turn_limit - attempt.turns_started;

  const packets: StudyStatePacket[] = [];
  const turns: AgentTurnResult[] = [];
  const dispatchedRuns: AutoModeRunResult['dispatched_runs'] = [];
  const checkpointEvals: AutoModeRunResult['checkpoint_evals_dispatched'] = [];
  const acceptedProposals: NonNullable<AutoModeRunResult['accepted_proposals']> = [];
  const excessProposals: NonNullable<AutoModeRunResult['excess_proposals']> = [];
  const proposalEnforcement: 'observe' | 'enforce' =
    options.proposalEnforcement ?? store.study(studyId).config?.proposal_enforcement ?? 'observe';
  const persistedState = store.getAutoModeCheckpointState(studyId);
  const studyRunsInit = store.runsForStudy(studyId);
  const currentEpochInit = initial.study.protocol_epoch ?? 1;
  const { dispatchedKeys, preparedEvalRunsByKey } = getCheckpointEvalRecovery(
    store, store.study(studyId), studyRunsInit, persistedState?.dispatched_keys,
  );
  const pendingCheckpoints: CheckpointRef[] = (persistedState?.pending_checkpoints ?? []).filter(
    ckpt => !dispatchedKeys.has(checkpointKey(ckpt)),
  );
  const seenCheckpointKeys = new Set<string>([
    ...dispatchedKeys,
    ...pendingCheckpoints.map(checkpointKey),
  ]);
  for (const [key, run] of preparedEvalRunsByKey.entries()) {
    if (!dispatchedKeys.has(key) && !seenCheckpointKeys.has(key) && run.spec.checkpoint_ref) {
      seenCheckpointKeys.add(key);
      pendingCheckpoints.push(run.spec.checkpoint_ref);
    }
  }
  let lastEventSeq = persistedState !== null ? persistedState.wakeup_cursor_seq : 0;

  const persistCheckpointState = () => {
    store.transaction(() => {
      assertDispatchLease(store, studyId, controllerLeaseToken, currentNowMs());
      const cappedDispatched = [...dispatchedKeys].slice(-MAX_PERSISTED_DISPATCHED_KEYS);
      store.putAutoModeCheckpointState({
        study_id: studyId,
        wakeup_cursor_seq: lastEventSeq,
        pending_checkpoints: [...pendingCheckpoints],
        dispatched_keys: cappedDispatched,
        updated_at: new Date().toISOString(),
      });
    });
  };

  if (persistedState === null) {
    const studyRunIdsInit = new Set(
      studyRunsInit.filter(r => (r.protocol_epoch ?? 1) === currentEpochInit).map(r => r.id),
    );
    const snapshotLatestSeq = getLatestEventSeq(store);
    let scanSeq = 0;
    while (true) {
      const page = store.events({ since_seq: scanSeq, type: 'checkpoint_saved', limit: 500 });
      if (page.length === 0) break;
      for (const ev of page) {
        if (ev.seq > scanSeq) scanSeq = ev.seq;
        if (!studyRunIdsInit.has(ev.aggregate_id)) continue;
        const ckpt = ev.payload as CheckpointRef;
        const key = checkpointKey(ckpt);
        if (!seenCheckpointKeys.has(key)) {
          seenCheckpointKeys.add(key);
          pendingCheckpoints.push(ckpt);
        }
      }
      if (page.length < 500) break;
    }
    lastEventSeq = Math.max(snapshotLatestSeq, scanSeq);
    persistCheckpointState();
  }

  let turnsExecuted = 0;
  let wakeReason: AutoModeWakeReason = 'initial';

  const emit = (ev: AutoModeEvent) => {
    try {
      store.event(`auto_mode.${ev.type}`, studyId, ev);
    } catch { /* Best-effort event persistence. */ }
    options.onEvent?.(ev);
  };

  // Pre-flight worker isolation check inside the actual launch environment:
  // block required mode immediately and explicitly surface degraded legacy `auto` mode.
  const initialIsolation = verifyWorkerIsolation(store.study(studyId), {
    capabilities: options.sandboxCapabilities,
    forceProbe: !options.sandboxCapabilities,
  });
  if (!initialIsolation.ok) {
    const finalPacket = buildPacket();
    packets.push(finalPacket);
    emit({ type: 'stopped', reason: 'isolation_unavailable', timestamp: new Date().toISOString() });
    return {
      study_id: studyId,
      adapter_name: adapter.name,
      turns_executed: 0,
      dispatched_runs: dispatchedRuns,
      checkpoint_evals_dispatched: checkpointEvals,
      accepted_proposals: acceptedProposals,
      excess_proposals: excessProposals,
      stopped_reason: 'isolation_unavailable',
      packets,
      turns,
      final_packet: finalPacket,
    };
  }
  if (initialIsolation.degraded) {
    emit({
      type: 'isolation_degraded',
      requested_mode: 'auto',
      effective_mode: 'none',
      fallback_reason: initialIsolation.fallback_reason ?? 'bwrap unavailable',
      remedy:
        initialIsolation.remedy ??
        'Enable Linux bubblewrap (`bwrap`) or set sandbox.mode="required" to fail closed when isolation is unavailable.',
      timestamp: new Date().toISOString(),
    });
  }

  // Pre-flight provider capability verification under the active service account.
  if (options.providerCapabilityCheck) {
    const capCheck = options.providerCapabilityCheck();
    if (!capCheck.ok) {
      const finalPacket = buildPacket();
      packets.push(finalPacket);
      emit({
        type: 'provider_boundary_violation',
        iteration: initial.iteration,
        summary: capCheck.reason ?? `Provider "${adapter.name}" failed unattended capability enforcement check.`,
        remedy:
          capCheck.remedy ??
          'Verify provider permission mediation under this service account or switch to a verified provider before starting Auto Mode.',
        unmediated_tool_calls: [],
        disallowed_tool_calls: [],
        filesystem_violations: [],
        timestamp: new Date().toISOString(),
      });
      emit({ type: 'stopped', reason: 'provider_capability_violation', timestamp: new Date().toISOString() });
      return {
        study_id: studyId,
        adapter_name: adapter.name,
        turns_executed: 0,
        dispatched_runs: dispatchedRuns,
        checkpoint_evals_dispatched: checkpointEvals,
        accepted_proposals: acceptedProposals,
        excess_proposals: excessProposals,
        stopped_reason: 'provider_capability_violation',
        packets,
        turns,
        final_packet: finalPacket,
      };
    }
  }

  const stopBeforeTurn = (reason: 'aborted' | 'research_context_changed', pushFinalPacket = false): AutoModeRunResult => {
    const finalPacket = buildPacket();
    if (pushFinalPacket) packets.push(finalPacket);
    emit({ type: 'stopped', reason, timestamp: new Date().toISOString() });
    return {
      study_id: studyId,
      adapter_name: adapter.name,
      turns_executed: turnsExecuted,
      dispatched_runs: dispatchedRuns,
      checkpoint_evals_dispatched: checkpointEvals,
      accepted_proposals: acceptedProposals,
      excess_proposals: excessProposals,
      stopped_reason: reason,
      packets,
      turns,
      final_packet: finalPacket,
    };
  };

  const makeAbortedResult = (pushFinalPacket = false) => stopBeforeTurn('aborted', pushFinalPacket);

  // Crash between a charged allocation and queue commit. Only the exact interrupted
  // attempt may finish this dispatch. Once a job row exists, never spawn it again.
  if (options.recoverAttemptId && attempt.phase === 'dispatch') {
    for (const run of pendingTrainingDispatches(store, attempt)) {
      if (options.signal?.aborted) return makeAbortedResult();
      options.verifyProject?.();
      renewLease();
      const job = launch(store, run.id, {
        controllerLeaseToken, nowMs: currentNowMs(), grantStoreDir: options.grantStoreDir,
        sandboxCapabilities: options.sandboxCapabilities,
      });
      const rec = { run_id: run.id, job_id: job.id, job_kind: job.job_kind ?? 'train', device_ids: job.device_ids ?? [] };
      dispatchedRuns.push(rec);
      emit({ type: 'job_dispatched', ...rec, timestamp: new Date().toISOString() });
    }
  }

  const processCheckpointEvents = async (): Promise<boolean> => {
    const epoch = store.study(studyId).protocol_epoch ?? 1;
    const scopedRuns = store.runsForStudy(studyId).filter(r => (r.protocol_epoch ?? 1) === epoch);
    const studyRunIds = new Set(scopedRuns.map(r => r.id));
    const jobIds = new Set(scopedRuns.map(r => store.jobFor(r.id)?.id));
    let sawWakeEvent = false;
    let stateDirty = false;

    while (true) {
      const newEvents = store.events({ since_seq: lastEventSeq, limit: 500 });
      if (newEvents.length === 0) break;
      for (const ev of newEvents) {
        if (ev.seq > lastEventSeq) {
          lastEventSeq = ev.seq;
          stateDirty = true;
        }
        if ((ev.type === 'job.exited' || ev.type === 'job.failed') && jobIds.has(ev.aggregate_id)) {
          sawWakeEvent = true;
          wakeReason = 'run_finished';
        }
        if (ev.type === 'checkpoint_saved' && studyRunIds.has(ev.aggregate_id)) {
          const ckpt = ev.payload as CheckpointRef;
          const key = checkpointKey(ckpt);
          if (!seenCheckpointKeys.has(key)) {
            seenCheckpointKeys.add(key);
            pendingCheckpoints.push(ckpt);
            sawWakeEvent = true;
            stateDirty = true;
            wakeReason = 'checkpoint_saved';
          }
        }
      }
      if (newEvents.length < 500) break;
    }

    if (stateDirty) {
      persistCheckpointState();
    }

    // A prepared eval already holds a run allocation. Only new allocations need unused run budget.
    if (!interruptedModel && options.onCheckpointSaved && pendingCheckpoints.length > 0 &&
        !scopedRuns.some(r => needsWorkerReview(store.jobFor(r.id)))) {
      while (pendingCheckpoints.length > 0) {
        if (options.signal?.aborted) break;
        const freshStudy = store.study(studyId);
        if (!canExecuteStudy(freshStudy) || !freshStudy.config) break;
        const pool = getSlotPoolStatus(store, studyId);
        if (pool.free_slots <= 0) break;
        const { max_runs, max_total_wall_time_sec } = freshStudy.config;
        const usage = studyBudgetUsage(store, studyId);
        if (
          usage.total_wall_time_sec >= max_total_wall_time_sec ||
          usage.runs_used > max_runs ||
          studyElapsedStatus(freshStudy, currentNowMs()).elapsed_expired
        ) break;

        const reservedConf = freshStudy.config.reserved_confirmations ?? 0;
        const confirmationsRemaining = Math.max(0, reservedConf - usage.confirmations_used);
        const canAllocate = usage.runs_used < max_runs - confirmationsRemaining;
        const checkpointIndex = canAllocate ? 0 : pendingCheckpoints.findIndex(
          ckpt => preparedEvalRunsByKey.has(checkpointKey(ckpt)),
        );
        if (checkpointIndex < 0) break;
        const ckpt = pendingCheckpoints.splice(checkpointIndex, 1)[0]!;
        const key = checkpointKey(ckpt);
        if (dispatchedKeys.has(key)) {
          preparedEvalRunsByKey.delete(key);
          persistCheckpointState();
          continue;
        }
        try {
          let evalRun: Run | null = null;
          const existingPrepared = preparedEvalRunsByKey.get(key);
          if (existingPrepared) {
            const fresh = store.run(existingPrepared.id);
            const currentEpoch = store.study(studyId).protocol_epoch ?? 1;
            if (fresh.status === 'approved' && !store.jobFor(fresh.id) && (fresh.protocol_epoch ?? 1) === currentEpoch) {
              evalRun = fresh;
            } else {
              preparedEvalRunsByKey.delete(key);
              if (store.jobFor(fresh.id)) {
                dispatchedKeys.add(key);
                persistCheckpointState();
                continue;
              }
            }
          }
          if (!evalRun) {
            if (!canAllocate) {
              pendingCheckpoints.splice(checkpointIndex, 0, ckpt);
              continue;
            }
            const evalSpec = await options.onCheckpointSaved(ckpt, store, studyId);
            renewLease();
            if (options.signal?.aborted || !canExecuteStudy(store.study(studyId))) {
              if (evalSpec) pendingCheckpoints.splice(checkpointIndex, 0, ckpt);
              persistCheckpointState();
              break;
            }
            if (!evalSpec) {
              dispatchedKeys.add(key);
              persistCheckpointState();
              continue;
            }
            evalRun = prepareAutonomousRun(
              store,
              studyId,
              {
                ...evalSpec,
                name: evalSpec.name ?? `eval-${ckpt.run_id}-step-${ckpt.step}`,
                parent_run_id: evalSpec.parent_run_id ?? ckpt.run_id,
                job_kind: 'eval',
                checkpoint_ref: evalSpec.checkpoint_ref ?? ckpt,
              },
              {
                controllerLeaseToken,
                attemptId: attempt.attempt_id,
                dispatchId: `checkpoint:${key}`,
                expectedTransitionId: freshStudy.last_transition?.id ?? null,
                nowMs: currentNowMs(),
                grantStoreDir: options.grantStoreDir,
                sandboxCapabilities: options.sandboxCapabilities,
              },
            );
            preparedEvalRunsByKey.set(key, evalRun);
          }
          if (options.signal?.aborted || !canExecuteStudy(store.study(studyId))) {
            pendingCheckpoints.splice(checkpointIndex, 0, ckpt);
            persistCheckpointState();
            break;
          }
          options.verifyProject?.();
          const evalJob: Job = launch(store, evalRun.id, {
            controllerLeaseToken,
            nowMs: currentNowMs(),
            grantStoreDir: options.grantStoreDir,
            sandboxCapabilities: options.sandboxCapabilities,
          });
          preparedEvalRunsByKey.delete(key);
          dispatchedKeys.add(key);
          persistCheckpointState();
          const deviceIds = evalJob.device_ids ?? [];
          const rec = {
            checkpoint: ckpt,
            run_id: evalRun.id,
            job_id: evalJob.id,
            device_ids: deviceIds,
          };
          checkpointEvals.push(rec);
          dispatchedRuns.push({
            run_id: evalRun.id,
            job_id: evalJob.id,
            job_kind: evalJob.job_kind ?? 'eval',
            device_ids: deviceIds,
          });
          emit({
            type: 'checkpoint_eval_dispatched',
            ...rec,
            timestamp: new Date().toISOString(),
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/reached max_(runs|total_wall_time_sec|elapsed_sec) (cap|deadline)|reserves \d+ remaining launch/i.test(msg)) {
            pendingCheckpoints.splice(checkpointIndex, 0, ckpt);
            persistCheckpointState();
            break;
          }
          if (/slot|capacity|busy|unavailable|no free/i.test(msg)) {
            pendingCheckpoints.splice(checkpointIndex, 0, ckpt);
            persistCheckpointState();
            break;
          }
          preparedEvalRunsByKey.delete(key);
          dispatchedKeys.add(key);
          persistCheckpointState();
          emit({
            type: 'proposal_rejected',
            name: `eval-${ckpt.run_id}-step-${ckpt.step}`,
            error: msg,
            timestamp: new Date().toISOString(),
          });
        }
      }
    }

    return sawWakeEvent;
  };

  const healthyWork = () => {
    const study = store.study(studyId);
    if (!study.config || studyBudgetUsage(store, studyId).total_wall_time_sec >= study.config.max_total_wall_time_sec) return false;
    const cap = study.config.max_wall_time_sec;
    return store.activeRunsForStudy(studyId).some(run => {
      const job = store.jobFor(run.id);
      return job && healthyWorkerWithinLimit(job, Math.min(cap, run.spec.timeout_seconds), currentNowMs());
    });
  };

  const waitForNextEventOrSlot = async (requireRunStateChange = false): Promise<'woke' | 'aborted' | 'timeout'> => {
    const deadline = Date.now() + maxWaitMs;
    const initialActiveSnapshot = store
      .runsForStudy(studyId)
      .filter(r => r.status === 'active')
      .map(r => r.id)
      .sort()
      .join(',');

    while (true) {
      if (options.signal?.aborted) return 'aborted';
      reconcile(store);
      renewLease();
      if (store.activeRunsForStudy(studyId).some(r => needsWorkerReview(store.jobFor(r.id)))) return 'woke';
      const sawEvent = await processCheckpointEvents();
      if (options.signal?.aborted) return 'aborted';

      const freshStudy = store.study(studyId);
      if (!canExecuteStudy(freshStudy)) {
        return 'woke';
      }

      if (requireRunStateChange) {
        const currentActiveSnapshot = store
          .runsForStudy(studyId)
          .filter(r => r.status === 'active')
          .map(r => r.id)
          .sort()
          .join(',');
        if (sawEvent || currentActiveSnapshot !== initialActiveSnapshot) {
          return 'woke';
        }
      } else {
        const pool = getSlotPoolStatus(store, studyId);
        const packet = buildPacket();
        if (packet.next_action !== 'awaiting_active_run') {
          if (pool.free_slots > 0) wakeReason = 'slot_free';
          return 'woke';
        }
      }
      if (Date.now() >= deadline && !healthyWork()) {
        // A worker may have settled between the packet and the heartbeat read.
        return store.activeRunsForStudy(studyId).length ? 'timeout' : 'woke';
      }
      await sleep(pollMs, options.signal);
    }
  };

  const drainActiveRuns = async (): Promise<void> => {
    const deadline = Date.now() + maxWaitMs;
    while (true) {
      if (options.signal?.aborted) return;
      reconcile(store);
      renewLease();
      await processCheckpointEvents();
      if (options.signal?.aborted) return;
      const study = store.study(studyId);
      if (hasPendingStudyUnlock(study) ||
          (study.status !== 'active' && !(waitOnPause && study.status === 'paused'))) return;
      const active = store.runsForStudy(studyId).filter(r => r.status === 'active');
      if (active.length === 0 || active.some(r => needsWorkerReview(store.jobFor(r.id))) || (Date.now() >= deadline && !healthyWork())) return;
      await sleep(pollMs, options.signal);
    }
  };

  while (turnsExecuted < maxTurns) {
    if (options.signal?.aborted) {
      return makeAbortedResult();
    }

    reconcile(store);
    renewLease();
    await processCheckpointEvents();
    if (options.signal?.aborted) {
      return makeAbortedResult();
    }

    let packet = buildPacket();

    // Handle durable Pause -> Steer -> Resume
    if (packet.next_action === 'paused') {
      if (!waitOnPause) {
        packets.push(packet);
        emit({ type: 'stopped', reason: 'paused', timestamp: new Date().toISOString() });
        return {
          study_id: studyId,
          adapter_name: adapter.name,
          turns_executed: turnsExecuted,
          dispatched_runs: dispatchedRuns,
          checkpoint_evals_dispatched: checkpointEvals,
          accepted_proposals: acceptedProposals,
          excess_proposals: excessProposals,
          stopped_reason: 'paused',
          packets,
          turns,
          final_packet: packet,
        };
      }
      emit({ type: 'paused', reason: packet.next_action_reason, timestamp: new Date().toISOString() });
      const pauseDeadline = Date.now() + maxWaitMs;
      while (Date.now() < pauseDeadline) {
        if (options.signal?.aborted) break;
        reconcile(store);
        renewLease();
        const s = store.study(studyId);
        if (s.status !== 'paused' || hasPendingStudyUnlock(s)) {
          if (canExecuteStudy(s)) {
            emit({ type: 'resumed', timestamp: new Date().toISOString() });
            wakeReason = 'resumed';
          }
          break;
        }
        await sleep(pollMs, options.signal);
      }
      if (options.signal?.aborted) {
        return makeAbortedResult(true);
      }
      packet = buildPacket();
      if (packet.next_action === 'paused') {
        packets.push(packet);
        emit({ type: 'stopped', reason: 'paused', timestamp: new Date().toISOString() });
        return {
          study_id: studyId,
          adapter_name: adapter.name,
          turns_executed: turnsExecuted,
          dispatched_runs: dispatchedRuns,
          checkpoint_evals_dispatched: checkpointEvals,
          accepted_proposals: acceptedProposals,
          excess_proposals: excessProposals,
          stopped_reason: 'paused',
          packets,
          turns,
          final_packet: packet,
        };
      }
    }

    // Wait on busy slot pool until a slot frees, a run finishes, or a checkpoint triggers
    if (packet.next_action === 'awaiting_active_run') {
      const waitRes = await waitForNextEventOrSlot(false);
      if (waitRes === 'aborted' || options.signal?.aborted) {
        return makeAbortedResult();
      }
      if (waitRes === 'timeout') {
        const finalPacket = buildPacket();
        emit({ type: 'stopped', reason: 'wait_timeout', timestamp: new Date().toISOString() });
        return {
          study_id: studyId,
          adapter_name: adapter.name,
          turns_executed: turnsExecuted,
          dispatched_runs: dispatchedRuns,
          checkpoint_evals_dispatched: checkpointEvals,
          accepted_proposals: acceptedProposals,
          excess_proposals: excessProposals,
          stopped_reason: 'wait_timeout',
          packets,
          turns,
          final_packet: finalPacket,
        };
      }
      if (pendingCheckpoints.length > 0) {
        await processCheckpointEvents();
        if (options.signal?.aborted) {
          return makeAbortedResult();
        }
      }
      packet = buildPacket();
      // If study paused while slots were busy (or slots remain occupied), route through loop top
      // so waitOnPause / pause logic handles it cleanly instead of falling through !packet.can_continue.
      if (packet.next_action === 'paused' || packet.next_action === 'awaiting_active_run') {
        continue;
      }
    }

    packets.push(packet);
    if (!packet.can_continue) {
      if (waitForDrain && packet.active_run_ids.length > 0 && packet.next_action === 'budget_exhausted') {
        await drainActiveRuns();
        if (options.signal?.aborted) {
          return makeAbortedResult();
        }
      }
      const finalPacket = buildPacket();
      emit({ type: 'stopped', reason: finalPacket.next_action, timestamp: new Date().toISOString() });
      return {
        study_id: studyId,
        adapter_name: adapter.name,
        turns_executed: turnsExecuted,
        dispatched_runs: dispatchedRuns,
        checkpoint_evals_dispatched: checkpointEvals,
        accepted_proposals: acceptedProposals,
        excess_proposals: excessProposals,
        stopped_reason: finalPacket.next_action,
        packets,
        turns,
        final_packet: finalPacket,
      };
    }

    if (
      typeof options.maxStagnation === 'number' &&
      Number.isInteger(options.maxStagnation) &&
      options.maxStagnation > 0
    ) {
      const { stagnation_count: independentStagnation } = computeStudySearchGuidance(store, studyId, {
        searchStrategy: options.searchStrategy,
        verifyEvidence: true,
      });
      if (independentStagnation >= options.maxStagnation) {
        if (waitForDrain && packet.active_run_ids.length > 0) {
          await drainActiveRuns();
          if (options.signal?.aborted) {
            return makeAbortedResult();
          }
        }
        const finalPacket = buildPacket();
        emit({ type: 'stopped', reason: 'stagnation_limit_reached', timestamp: new Date().toISOString() });
        return {
          study_id: studyId,
          adapter_name: adapter.name,
          turns_executed: turnsExecuted,
          dispatched_runs: dispatchedRuns,
          checkpoint_evals_dispatched: checkpointEvals,
          accepted_proposals: acceptedProposals,
          excess_proposals: excessProposals,
          stopped_reason: 'stagnation_limit_reached',
          packets,
          turns,
          final_packet: finalPacket,
        };
      }
    }

    if (options.signal?.aborted) {
      return makeAbortedResult();
    }
    if (!canExecuteStudy(store.study(studyId))) {
      continue;
    }

    const pool = packet.slot_pool ?? getSlotPoolStatus(store, studyId);
    const runsRemaining = packet.locks_and_budget?.runs_remaining ?? 1;
    const explorationRemaining = packet.locks_and_budget?.exploration_runs_remaining ?? runsRemaining;
    const effectiveRemaining = explorationRemaining > 0 ? explorationRemaining : runsRemaining;
    const maxProposedRuns = Math.max(1, Math.min(pool.free_slots || 1, effectiveRemaining));

    emit({
      type: 'wake',
      reason: wakeReason,
      free_slots: pool.free_slots,
      active_run_ids: packet.active_run_ids,
      timestamp: new Date().toISOString(),
    });

    const mode = options.permissions?.mode ?? 'act';
    // Agent turns propose work. Only the Engine can authorize and launch a job.
    if (options.permissions?.allow_execution) {
      throw new Error(`Invalid adapter permissions: allow_execution=true is forbidden in ${mode} mode`);
    }

    if (options.signal?.aborted) {
      return makeAbortedResult();
    }
    if (!canExecuteStudy(store.study(studyId))) {
      continue;
    }

    const turnTransitionId = packet.handoff?.last_transition?.id ?? null;
    const runsBeforeTurn = store.runsForStudy(studyId).length;
    const deliveredSteeringIds = (packet.steering_notes ?? []).map(n => n.id);

    // Pre-allocate an isolated turn worktree when auto-dispatching so ACP agents can edit `mutable_paths`
    // safely without touching `store.root` (`main`) or `.mlstack/`.
    let scratchWorktree: string | null = null;
    let turnBaseRef: string | null = null;
    if (isolateTurnWorktree) {
      turnBaseRef = resolveTurnBaseRef(store, studyId);
      if (turnBaseRef) {
        options.verifyProject?.();
        scratchWorktree = createTurnScratchWorktree(store, store.study(studyId), turnBaseRef);
      }
    }
    const turnWorktreeDir = scratchWorktree ?? options.worktreeDir ?? store.root;

    let turnResult: AgentTurnResult;
    const turnDispatchedIds: string[] = [];
    try {
      if (options.signal?.aborted) {
        return makeAbortedResult();
      }
      if (!canExecuteStudy(store.study(studyId))) {
        continue;
      }
      if (options.providerCapabilityCheck && !options.providerCapabilityCheck().ok) {
        throw new Error('Provider capability changed before the next turn');
      }

      const research = options.researchContext?.();
      if (research === null) return stopBeforeTurn('research_context_changed');
      // Keep provider prompt parity without adding private text to retained packets.
      const prompt = packet.prompt + (research ?? '');
      const request: AgentTurnRequest = {
        worktreeDir: turnWorktreeDir,
        statePacket: research ? { ...packet, prompt } : packet,
        prompt,
        permissions: {
          mode,
          mutable_paths:
            mode === 'discuss'
              ? []
              : (options.permissions?.mutable_paths ?? packet.locks_and_budget?.mutable_paths ?? []),
          immutable_paths: options.permissions?.immutable_paths ?? packet.locks_and_budget?.immutable_paths ?? [],
          allow_execution: false,
        },
        timeout: options.turnTimeoutSec ?? 120,
        maxProposedRuns,
        onEvent: options.onTurnEvent,
        signal: options.signal,
      };

      attempt.phase = 'model';
      attempt.transition_id = turnTransitionId;
      attempt.turns_started++;
      persist();
      emit({
        type: 'turn_started',
        iteration: packet.iteration,
        max_proposed_runs: maxProposedRuns,
        worktree_dir: turnWorktreeDir,
        timestamp: new Date().toISOString(),
      });

      turnResult = await runBoundedTurn(adapter, request);
      renewLease();
      options.verifyProject?.();
      turns.push(turnResult);
      turnsExecuted += 1;

      // Independently verify provider-side tool actions and worktree boundaries BEFORE consuming
      // steering notes or dispatching any proposals from this turn.
      const studyAfterTurn = store.study(studyId);
      const turnAudit = auditProviderTurnActions(turnResult.events ?? [], {
        permissions: request.permissions,
        worktreeDir: scratchWorktree ?? undefined,
        study: studyAfterTurn,
        projectRoot: store.root,
        allowedTools: studyAfterTurn.config?.allowed_tools,
      });
      if (!turnAudit.ok) {
        options.onProviderBoundaryViolation?.(turnAudit);
        const rejectedProposals: ProposedRunSpecInput[] =
          turnResult.proposedRuns && turnResult.proposedRuns.length > 0
            ? turnResult.proposedRuns
            : turnResult.proposedRunSpec
              ? [turnResult.proposedRunSpec]
              : [];
        if (rejectedProposals.length > 0) {
          const detailErr = turnAudit.filesystem_violations[0] ?? turnAudit.summary;
          emit({
            type: 'proposal_rejected',
            name: rejectedProposals[0]?.name ?? `auto-iter-${packet.iteration}`,
            error: detailErr,
            timestamp: new Date().toISOString(),
          });
        }
        emit({
          type: 'provider_boundary_violation',
          iteration: packet.iteration,
          summary: turnAudit.summary,
          remedy: turnAudit.remedy,
          unmediated_tool_calls: turnAudit.unmediated_tool_calls,
          disallowed_tool_calls: turnAudit.disallowed_tool_calls,
          filesystem_violations: turnAudit.filesystem_violations,
          timestamp: new Date().toISOString(),
        });
        const violationPacket = buildPacket();
        emit({ type: 'stopped', reason: 'provider_capability_violation', timestamp: new Date().toISOString() });
        return {
          study_id: studyId,
          adapter_name: adapter.name,
          turns_executed: turnsExecuted,
          dispatched_runs: dispatchedRuns,
          checkpoint_evals_dispatched: checkpointEvals,
          accepted_proposals: acceptedProposals,
          excess_proposals: excessProposals,
          stopped_reason: 'provider_capability_violation',
          packets,
          turns,
          final_packet: violationPacket,
        };
      }

      if (turnResult.status === 'completed' || turnResult.status === 'proposed') {
        attempt.phase = 'dispatch';
        persist();
      }
      const abortedAfterTurn = Boolean(options.signal?.aborted);
      const postTurnExecutable = canExecuteStudy(studyAfterTurn) && (studyAfterTurn.last_transition?.id ?? null) === turnTransitionId;

      // Never consume steering notes or dispatch proposals after stop/abort or when study is no longer active.
      if (
        !abortedAfterTurn &&
        postTurnExecutable &&
        deliveredSteeringIds.length > 0 &&
        (turnResult.status === 'completed' || turnResult.status === 'proposed')
      ) {
        consumeSteeringNotes(store, studyId, deliveredSteeringIds, turnTransitionId);
      }

      if (
        !abortedAfterTurn &&
        postTurnExecutable &&
        autoDispatch &&
        (turnResult.status === 'completed' || turnResult.status === 'proposed')
      ) {
        const proposals: ProposedRunSpecInput[] =
          turnResult.proposedRuns && turnResult.proposedRuns.length > 0
            ? [...turnResult.proposedRuns]
            : turnResult.proposedRunSpec
              ? [turnResult.proposedRunSpec]
              : [];
        const adapterExcess: ProposedRunSpecInput[] = [...(turnResult.excessProposedRuns ?? [])];
        const turnAcceptedNames: string[] = [];
        const turnOverflowNames: string[] = adapterExcess.map(
          (p, idx) => (typeof p.name === 'string' && p.name.trim() ? p.name.trim() : `excess-${packet.iteration}-${idx + 1}`),
        );
        for (const name of turnOverflowNames) {
          excessProposals.push({
            iteration: packet.iteration,
            name,
            reason: `Exceeded maxProposedRuns (${maxProposedRuns}) available for this turn.`,
          });
        }

        let verifiedTurnPatch: string | null = null;
        if (scratchWorktree && proposals.length > 0) {
          try {
            verifiedTurnPatch = captureVerifiedTurnPatch(store, studyId, scratchWorktree);
          } catch (err) {
            const error = err instanceof Error ? err.message : String(err);
            for (let idx = 0; idx < proposals.length; idx += 1) {
              const proposal = proposals[idx]!;
              const name = typeof proposal.name === 'string' && proposal.name.trim()
                ? proposal.name.trim()
                : `auto-iter-${packet.iteration}-${idx + 1}`;
              emit({
                type: 'proposal_rejected',
                name,
                error,
                timestamp: new Date().toISOString(),
              });
            }
            proposals.length = 0;
          }
        }

        for (let idx = 0; idx < proposals.length; idx += 1) {
          const proposal = proposals[idx]!;
          if (options.signal?.aborted) break;
          const freshPool = getSlotPoolStatus(store, studyId);
          const freshPacket = buildPacket();
          const remainingRuns = freshPacket.locks_and_budget?.runs_remaining ?? 1;
          if (freshPool.free_slots <= 0 || remainingRuns <= 0) {
            const overflowReason =
              freshPool.free_slots <= 0
                ? 'No free execution slots remaining for excess proposals.'
                : 'Study max_runs budget reached for excess proposals.';
            const overflowSlice = proposals.slice(idx);
            for (let off = 0; off < overflowSlice.length; off += 1) {
              const extra = overflowSlice[off]!;
              const extraName =
                typeof extra.name === 'string' && extra.name.trim()
                  ? extra.name.trim()
                  : `auto-iter-${packet.iteration}-${idx + off + 1}`;
              turnOverflowNames.push(extraName);
              excessProposals.push({ iteration: packet.iteration, name: extraName, reason: overflowReason });
            }
            break;
          }
          if (freshPacket.study.status !== 'active' || !canExecuteStudy(store.study(studyId))) break;

          const runName =
            typeof proposal.name === 'string' && proposal.name.trim()
              ? proposal.name.trim()
              : `auto-iter-${packet.iteration}-${turnDispatchedIds.length + 1}`;

          const preview = previewExperimentProposal(
            store,
            studyId,
            { ...proposal, name: runName },
            { workspaceDir: turnWorktreeDir, baseDiffRef: turnBaseRef },
          );
          emit({
            type: 'proposal_previewed',
            name: runName,
            eligible: preview.eligible,
            classification: preview.classification,
            resolved_parent_id: preview.resolved_parent.run_id,
            enforcement: proposalEnforcement,
            errors: preview.errors,
            warnings: preview.warnings,
            corrections: preview.corrections,
            timestamp: new Date().toISOString(),
          });

          if (proposalEnforcement === 'enforce' && !preview.eligible) {
            const summaryErr =
              preview.errors.map(e => e.message).join('; ') || `Proposal "${runName}" failed R1 preflight preview.`;
            emit({
              type: 'proposal_rejected',
              name: runName,
              error: summaryErr,
              errors: preview.errors,
              corrections: preview.corrections,
              timestamp: new Date().toISOString(),
            });
            continue;
          }

          try {
            const resolvedParentId = preview.resolved_parent.run_id ?? proposal.parent_run_id;
            const preparedInput = {
              ...(preview.proposal ?? proposal),
              name: runName,
              ...(resolvedParentId ? { parent_run_id: resolvedParentId } : {}),
              ...(preview.annotations ? { annotations: preview.annotations } : {}),
            };
            // Pass verifiedTurnPatch into prepareAutonomousRun so patch application & lock checks happen
            // BEFORE committing the run to SQLite (zero orphaned runs or budget leaks on patch conflicts).
            const run = prepareAutonomousRun(store, studyId, preparedInput, {
              controllerLeaseToken,
              attemptId: attempt.attempt_id,
              dispatchId: `${attempt.attempt_id}:${attempt.turns_started}:${idx}`,
              expectedTransitionId: turnTransitionId,
              patch: verifiedTurnPatch,
              nowMs: currentNowMs(),
              grantStoreDir: options.grantStoreDir,
              sandboxCapabilities: options.sandboxCapabilities,
            });
            if (options.signal?.aborted || !canExecuteStudy(store.study(studyId))) break;
            options.verifyProject?.();
            const job = launch(store, run.id, {
              controllerLeaseToken,
              nowMs: currentNowMs(),
              grantStoreDir: options.grantStoreDir,
              sandboxCapabilities: options.sandboxCapabilities,
            });
            const deviceIds = job.device_ids ?? [];
            const rec = {
              run_id: run.id,
              job_id: job.id,
              job_kind: job.job_kind ?? 'train',
              device_ids: deviceIds,
            };
            dispatchedRuns.push(rec);
            turnDispatchedIds.push(run.id);
            turnAcceptedNames.push(runName);
            acceptedProposals.push({
              iteration: packet.iteration,
              name: runName,
              run_id: run.id,
              classification: preview.classification,
            });
            emit({
              type: 'job_dispatched',
              ...rec,
              timestamp: new Date().toISOString(),
            });
          } catch (err) {
            if (pendingTrainingDispatches(store, attempt).length) throw err;
            emit({
              type: 'proposal_rejected',
              name: runName,
              error: err instanceof Error ? err.message : String(err),
              timestamp: new Date().toISOString(),
            });
          }
        }

        if (turnOverflowNames.length > 0) {
          const postPool = getSlotPoolStatus(store, studyId);
          const postPacket = buildPacket();
          emit({
            type: 'proposals_overflow',
            iteration: packet.iteration,
            accepted_names: turnAcceptedNames,
            excess_names: turnOverflowNames,
            free_slots: postPool.free_slots,
            runs_remaining: postPacket.locks_and_budget?.runs_remaining ?? 0,
            reason: `Reported ${turnOverflowNames.length} excess proposal(s) beyond available slot/budget capacity without launching them.`,
            timestamp: new Date().toISOString(),
          });
        }
      }
    } finally {
      if (scratchWorktree) {
        removeTurnScratchWorktree(store.root, scratchWorktree);
      }
    }

    emit({
      type: 'turn_completed',
      iteration: packet.iteration,
      status: options.signal?.aborted ? 'cancelled' : turnResult.status,
      dispatched_run_ids: turnDispatchedIds,
      timestamp: new Date().toISOString(),
    });

    if (options.signal?.aborted) {
      const abortedPacket = buildPacket();
      emit({ type: 'stopped', reason: 'aborted', timestamp: new Date().toISOString() });
      return {
        study_id: studyId,
        adapter_name: adapter.name,
        turns_executed: turnsExecuted,
        dispatched_runs: dispatchedRuns,
        checkpoint_evals_dispatched: checkpointEvals,
        accepted_proposals: acceptedProposals,
        excess_proposals: excessProposals,
        stopped_reason: 'aborted',
        packets,
        turns,
        final_packet: abortedPacket,
      };
    }

    const transient = (turnResult.status === 'timeout' || turnResult.status === 'failed') &&
      turnResult.failure_kind === 'transient';
    if (transient &&
        !turnResult.events?.some(e => e.type === 'permission' && !e.allowed) &&
        !turnResult.proposedRunSpec && !turnResult.proposedRuns?.length &&
        scratchWorktree && attempt.retry_count < attempt.retry_limit && turnsExecuted < maxTurns &&
        (store.study(studyId).last_transition?.id ?? null) === turnTransitionId && buildPacket().can_continue) {
      attempt.phase = 'backoff';
      attempt.retry_count++;
      persist();
      await sleep(250 * 2 ** (attempt.retry_count - 1), options.signal);
      continue;
    }

    if (
      turnResult.status === 'paused' ||
      turnResult.status === 'failed' ||
      turnResult.status === 'timeout' ||
      turnResult.status === 'cancelled'
    ) {
      const stoppedPacket = buildPacket();
      const reason = stoppedPacket.can_continue ? 'adapter_stopped' : stoppedPacket.next_action;
      emit({ type: 'stopped', reason, timestamp: new Date().toISOString() });
      return {
        study_id: studyId,
        adapter_name: adapter.name,
        turns_executed: turnsExecuted,
        dispatched_runs: dispatchedRuns,
        checkpoint_evals_dispatched: checkpointEvals,
        accepted_proposals: acceptedProposals,
        excess_proposals: excessProposals,
        stopped_reason: reason,
        packets,
        turns,
        final_packet: stoppedPacket,
      };
    }

    attempt.phase = 'waiting';
    persist();
    // Prevent tight spin loops when the adapter dispatches 0 runs (and created no runs directly).
    if (!canExecuteStudy(store.study(studyId))) {
      continue;
    }
    const runsAfterTurn = store.runsForStudy(studyId).length;
    const madeProgress = turnDispatchedIds.length > 0 || runsAfterTurn > runsBeforeTurn;
    if (!madeProgress) {
      const activeNow = store.runsForStudy(studyId).filter(r => r.status === 'active');
      if (activeNow.length > 0) {
        const waitRes = await waitForNextEventOrSlot(true);
        if (waitRes === 'aborted' || waitRes === 'timeout') {
          const finalPacket = buildPacket();
          const stopReason = waitRes === 'aborted' ? 'aborted' : 'wait_timeout';
          emit({ type: 'stopped', reason: stopReason, timestamp: new Date().toISOString() });
          return {
            study_id: studyId,
            adapter_name: adapter.name,
            turns_executed: turnsExecuted,
            dispatched_runs: dispatchedRuns,
            checkpoint_evals_dispatched: checkpointEvals,
            accepted_proposals: acceptedProposals,
            excess_proposals: excessProposals,
            stopped_reason: stopReason,
            packets,
            turns,
            final_packet: finalPacket,
          };
        }
      } else {
        const idlePacket = buildPacket();
        emit({ type: 'stopped', reason: 'idle', timestamp: new Date().toISOString() });
        return {
          study_id: studyId,
          adapter_name: adapter.name,
          turns_executed: turnsExecuted,
          dispatched_runs: dispatchedRuns,
          checkpoint_evals_dispatched: checkpointEvals,
          accepted_proposals: acceptedProposals,
          excess_proposals: excessProposals,
          stopped_reason: 'idle',
          packets,
          turns,
          final_packet: idlePacket,
        };
      }
    }

    wakeReason = 'slot_free';
  }

  if (waitForDrain && !options.signal?.aborted) {
    await drainActiveRuns();
  }
  const finalPacket = buildPacket();
  const reason = options.signal?.aborted
    ? 'aborted'
    : interruptedModel ? 'interrupted_model'
    : finalPacket.can_continue
      ? 'max_turns_reached'
      : finalPacket.next_action;
  emit({ type: 'stopped', reason, timestamp: new Date().toISOString() });
  return {
    study_id: studyId,
    adapter_name: adapter.name,
    turns_executed: turnsExecuted,
    dispatched_runs: dispatchedRuns,
    checkpoint_evals_dispatched: checkpointEvals,
    accepted_proposals: acceptedProposals,
    excess_proposals: excessProposals,
    stopped_reason: reason,
    packets,
    turns,
    final_packet: finalPacket,
  };
}
