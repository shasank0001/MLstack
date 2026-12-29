import { setTimeout as delay } from 'node:timers/promises';
import {
  evaluateStudyReadiness,
  getStudyControllerLease,
  reconcile,
  Store,
} from '@mlstack/engine';
import {
  beginAttempt,
  defaultCheckpointEvalHandler,
  runAutoModeStudy,
  type AgentAdapter,
  type AttemptProgress,
  type AutoModeEvent,
  type AutoModeOptions,
  readStudyAttempt,
} from '@mlstack/autonomy';
import { sanitizeAutoModeError, streamAutoModeTurn, type SafeUiTurnEvent } from './sanitize.js';

export type AutoModeState = 'idle' | 'running' | 'paused' | 'stopping' | 'stopped';

export interface LiveAutoModeStatus {
  queue_reason?: string;
  progress?: AttemptProgress;
  turn_timeout_sec?: number;
  wait_on_pause?: boolean;
  search_strategy?: string;
  max_stagnation?: number | null;
  study_id: string;
  state: AutoModeState;
  /** True only while actively running/scheduling turns (false when paused, stopping, or stopped). */
  running: boolean;
  /** True while paused waiting for user steer/resume or unlock approval. */
  paused: boolean;
  /** True while winding down after a stop request. */
  stopping: boolean;
  /** True whenever an in-process Auto Mode loop is attached to this study (running, paused, or stopping). */
  loop_active: boolean;
  adapter_name: string | null;
  started_at: string | null;
  finished_at: string | null;
  last_stopped_reason: string | null;
  last_error: string | null;
  turns_executed: number;
}

interface ActiveSession {
  studyId: string;
  controller: AbortController;
  promise: Promise<void>;
  status: LiveAutoModeStatus;
}

function makeIdleStatus(studyId: string): LiveAutoModeStatus {
  return {
    study_id: studyId,
    state: 'idle',
    running: false,
    paused: false,
    stopping: false,
    loop_active: false,
    adapter_name: null,
    started_at: null,
    finished_at: null,
    last_stopped_reason: null,
    last_error: null,
    turns_executed: 0,
  };
}

/**
 * Lightweight in-process supervisor for active Auto Mode loops triggered from the Workbench UI.
 * Holds zero duplicate experiment state — only the live AbortController and transient execution status.
 * Detached jobs remain managed independently by Engine and are never stopped by Auto Mode stop/pause.
 */
export class AutoModeController {
  private readonly sessions = new Map<string, ActiveSession>();
  private readonly history = new Map<string, LiveAutoModeStatus>();

  ownsGpu() {
    return [...this.sessions.values()].some(s => !s.status.queue_reason);
  }

  recordRecoveryBlocked(studyId: string): void {
    this.history.set(studyId, {
      ...makeIdleStatus(studyId), state: 'stopped', last_stopped_reason: 'recovery_blocked',
      last_error: 'Inspect study readiness, worker status and the original provider binding before retrying recovery.',
    });
  }

  getStatus(studyId: string): LiveAutoModeStatus {
    const active = this.sessions.get(studyId);
    if (active) return { ...active.status };
    const prev = this.history.get(studyId);
    if (prev) return { ...prev };
    return makeIdleStatus(studyId);
  }

  /**
   * Reconcile live in-process Auto Mode status with the durable `study.status` from SQLite WAL
   * so paused / awaiting-unlock studies never report `running: true`.
   */
  getStatusForStudy(studyId: string, studyStatus?: string | null): LiveAutoModeStatus {
    const base = this.getStatus(studyId);
    const isStudyPaused = studyStatus === 'paused' || studyStatus === 'paused_awaiting_approval';
    if (base.loop_active) {
      if (base.stopping) {
        return { ...base, state: 'stopping', running: false, paused: false, stopping: true, loop_active: true };
      }
      if (isStudyPaused) {
        return { ...base, state: 'paused', running: false, paused: true, stopping: false, loop_active: true };
      }
      if (studyStatus === 'active') {
        return { ...base, state: 'running', running: true, paused: false, stopping: false, loop_active: true };
      }
      return base;
    }
    if (isStudyPaused) {
      return { ...base, state: 'paused', running: false, paused: true, stopping: false, loop_active: false };
    }
    return base;
  }

  getAllStatuses(studyStatusById?: ReadonlyMap<string, string>): Record<string, LiveAutoModeStatus> {
    const ids = new Set<string>([
      ...this.history.keys(),
      ...this.sessions.keys(),
      ...(studyStatusById ? studyStatusById.keys() : []),
    ]);
    const out: Record<string, LiveAutoModeStatus> = {};
    for (const id of ids) {
      out[id] = this.getStatusForStudy(id, studyStatusById?.get(id));
    }
    return out;
  }

  start(
    projectRoot: string,
    studyId: string,
    adapter: AgentAdapter,
    options: {
      verify?: () => void;
      recall?: () => string;
      canSchedule?: () => boolean;
      maxTurns?: number;
      providerId?: string;
      recoverAttemptId?: string;
      expectedPriorAttemptId?: string | null;
      onAttemptStarted?: AutoModeOptions['onAttemptStarted'];
      verifyRecovery?: AutoModeOptions['verifyRecovery'];
      onAttemptProgress?: AutoModeOptions['onAttemptProgress'];
      maxTransientRetries?: number;
      pollIntervalMs?: number;
      turnTimeoutSec?: number;
      waitOnPause?: boolean;
      searchStrategy?: AutoModeOptions['searchStrategy'];
      maxStagnation?: number | null;
      model?: string | null;
      effort?: string | null;
      onCheckpointSaved?: AutoModeOptions['onCheckpointSaved'];
      onAutoModeEvent?: (studyId: string, event: AutoModeEvent) => void;
      onTurnEvent?: (studyId: string, event: SafeUiTurnEvent) => void;
      providerCapabilityCheck?: AutoModeOptions['providerCapabilityCheck'];
      onProviderBoundaryViolation?: AutoModeOptions['onProviderBoundaryViolation'];
    } = {},
  ): LiveAutoModeStatus {
    const existing = this.sessions.get(studyId);
    if (existing) {
      if (options.recoverAttemptId || options.expectedPriorAttemptId !== undefined) {
        throw Object.assign(new Error('A coordinator is already attached to this study'), { statusCode: 409 });
      }
      if (existing.status.stopping) {
        throw Object.assign(
          new Error(`Auto Mode for study ${studyId} is currently stopping; wait for it to finish before restarting`),
          { statusCode: 409 },
        );
      }
      return { ...existing.status };
    }

    const identity = { provider: JSON.stringify([options.providerId ?? null, adapter.name]), model: options.model ?? null, effort: options.effort ?? null };
    const checkStore = new Store(projectRoot);
    let originalAttempt: string | null;
    try {
      options.verify?.();
      if (options.expectedPriorAttemptId !== undefined &&
          (readStudyAttempt(checkStore, studyId)?.attempt_id ?? null) !== options.expectedPriorAttemptId) {
        throw Object.assign(new Error('The study attempt changed. Review Auto Mode before starting again.'), { statusCode: 409 });
      }
      reconcile(checkStore);
      if (getStudyControllerLease(checkStore, studyId)) {
        throw Object.assign(new Error('Study already has a live controller'), { statusCode: 409 });
      }
      try {
        originalAttempt = readStudyAttempt(checkStore, studyId)?.attempt_id ?? null;
        const attempt = beginAttempt(checkStore, studyId, identity, 1, 0, options.recoverAttemptId, options.expectedPriorAttemptId);
        if (options.recoverAttemptId) options.verifyRecovery?.(attempt);
      } catch (error) {
        throw Object.assign(error instanceof Error ? error : new Error('Invalid Auto Mode attempt'), { statusCode: 409 });
      }
      const readiness = evaluateStudyReadiness(checkStore, studyId);
      if (!readiness.can_start_auto_mode) {
        throw new Error(
          `Study ${studyId} cannot start Auto Mode (readiness=${readiness.readiness}, approved=${readiness.approved}): ${readiness.next_steps[0] ?? 'resolve failing readiness checks'}`,
        );
      }
    } finally {
      checkStore.close();
    }

    if (options.providerCapabilityCheck) {
      const capCheck = options.providerCapabilityCheck();
      if (!capCheck.ok) {
        throw Object.assign(
          new Error(
            `${capCheck.reason ?? `Provider "${adapter.name}" cannot enforce required unattended capabilities.`}${capCheck.remedy ? ` Remedy: ${capCheck.remedy}` : ''}`,
          ),
          { statusCode: 409 },
        );
      }
    }

    const controller = new AbortController();
    const status: LiveAutoModeStatus = {
      study_id: studyId,
      state: 'running',
      turn_timeout_sec: options.turnTimeoutSec ?? 120,
      wait_on_pause: options.waitOnPause ?? false,
      search_strategy: options.searchStrategy?.name ?? 'default',
      max_stagnation: options.maxStagnation ?? null,
      running: true,
      paused: false,
      stopping: false,
      loop_active: true,
      adapter_name: adapter.name,
      started_at: new Date().toISOString(),
      finished_at: null,
      last_stopped_reason: null,
      last_error: null,
      turns_executed: 0,
    };

    const runOptions: AutoModeOptions = {
      expectedPriorAttemptId: originalAttempt,
      identity, recoverAttemptId: options.recoverAttemptId, onAttemptStarted: options.onAttemptStarted,
      verifyProject: () => {
        options.verify?.();
        if (options.canSchedule && !options.canSchedule()) throw new Error('Shared GPU unavailable');
      },
      maxTurns: options.maxTurns,
      maxTransientRetries: options.maxTransientRetries,
      verifyRecovery: options.verifyRecovery,
      onAttemptProgress: (progress, attempt) => {
        options.onAttemptProgress?.(progress, attempt);
        status.progress = progress;
      },
      pollIntervalMs: options.pollIntervalMs ?? 200,
      turnTimeoutSec: options.turnTimeoutSec ?? 120,
      waitOnPause: options.waitOnPause ?? false,
      searchStrategy: options.searchStrategy,
      maxStagnation: options.maxStagnation,
      waitForDrain: true,
      signal: controller.signal,
      onCheckpointSaved: options.onCheckpointSaved ?? defaultCheckpointEvalHandler,
      researchContext: options.recall && (() => {
        try { return options.recall!(); }
        catch { return null; } // Fail closed without publishing private memory errors.
      }),
      providerCapabilityCheck: options.providerCapabilityCheck,
      onProviderBoundaryViolation: options.onProviderBoundaryViolation,
      onEvent: (ev) => {
        if (ev.type === 'turn_completed') {
          status.turns_executed += 1;
        } else if (ev.type === 'paused' && !status.stopping) {
          status.state = 'paused';
          status.paused = true;
          status.running = false;
        } else if (ev.type === 'resumed' && !status.stopping) {
          status.state = 'running';
          status.paused = false;
          status.running = true;
        }
        options.onAutoModeEvent?.(studyId, ev);
      },
    };
    const uiAdapter: AgentAdapter = {
      name: adapter.name,
      runTurn: request => streamAutoModeTurn(
        onEvent => adapter.runTurn({
          ...request,
          ...(options.model ? { model: options.model } : {}),
          ...(options.effort ? { effort: options.effort } : {}),
          onEvent,
        }),
        event => options.onTurnEvent?.(studyId, event),
        request.signal,
      ),
    };

    // Register session synchronously BEFORE starting the async IIFE so immediate
    // callbacks (`onEvent`, `onCheckpointSaved`) can call `stop(studyId)` safely
    // while `queue_reason` is still populated synchronously.
    const session: ActiveSession = {
      studyId,
      controller,
      promise: Promise.resolve(),
      status,
    };
    this.sessions.set(studyId, session);

    const finish = (reason: string) => {
      const queued = Boolean(status.queue_reason);
      delete status.queue_reason;
      status.state = 'stopped';
      status.running = status.paused = status.stopping = status.loop_active = false;
      status.finished_at = new Date().toISOString();
      status.last_stopped_reason = reason;
      if (reason === 'research_context_changed') {
        status.last_error = 'Research context changed or is unavailable. Review memory before starting a fresh attempt.';
      }
      this.history.set(studyId, { ...status });
      if (queued) options.onAutoModeEvent?.(studyId, { type: 'stopped', reason, timestamp: status.finished_at });
    };
    const promise = (async () => {
      let loopStore: Store | undefined;
      try {
        if (options.canSchedule && !options.canSchedule()) {
          status.queue_reason = 'Queued for shared GPU. Another project owns the pool or its jobs cannot be verified.';
          const waiting = new Store(projectRoot, { readOnly: true });
          try {
            for (;;) {
              await delay(250, undefined, { signal: controller.signal }).catch(error => {
                if (!controller.signal.aborted) throw error;
              });
              // No attempt or controller lease exists in the queue. Never start the
              // loop just to stop it, which would replace the last saved attempt.
              if (controller.signal.aborted) return finish('aborted');
              options.verify?.();
              const study = waiting.study(studyId);
              if (study.status === 'paused' && options.waitOnPause) continue;
              if (study.status !== 'active') return finish(study.status === 'paused' ? 'paused' : 'study_inactive');
              if ((readStudyAttempt(waiting, studyId)?.attempt_id ?? null) !== originalAttempt) {
                throw new Error('Another coordinator changed the study attempt while queued');
              }
              if (options.canSchedule()) break;
            }
          } finally { waiting.close(); }
        }
        delete status.queue_reason;
        options.verify?.();
        loopStore = new Store(projectRoot);
        const result = await runAutoModeStudy(loopStore, studyId, uiAdapter, runOptions);
        status.turns_executed = result.turns_executed;
        finish(result.stopped_reason);
      } catch (error) {
        status.last_error = sanitizeAutoModeError(error);
        finish('error');
        throw error;
      } finally {
        loopStore?.close();
      }
    })();

    // Prevent unhandled rejection when loop fails asynchronously.
    session.promise = promise;
    const release = () => this.sessions.delete(studyId);
    void promise.then(release, release);

    return { ...status };
  }

  stop(studyId: string): boolean {
    const active = this.sessions.get(studyId);
    if (!active) return false;
    active.status.state = 'stopping';
    active.status.running = false;
    active.status.paused = false;
    active.status.stopping = true;
    active.controller.abort();
    return true;
  }

  async stopAndWait(studyId: string, timeoutMs = 3000): Promise<boolean> {
    const active = this.sessions.get(studyId);
    if (!active) return false;
    this.stop(studyId);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        active.promise.catch(() => {}),
        new Promise<void>(resolveWait => { timer = setTimeout(resolveWait, Math.max(50, timeoutMs)); }),
      ]);
    } finally { clearTimeout(timer); }
    return true;
  }

  async stopAll(): Promise<void> {
    const pending: Promise<unknown>[] = [];
    for (const sess of this.sessions.values()) {
      sess.status.state = 'stopping';
      sess.status.running = false;
      sess.status.paused = false;
      sess.status.stopping = true;
      sess.controller.abort();
      pending.push(sess.promise.catch(() => {}));
    }
    await Promise.all(pending);
  }
}
