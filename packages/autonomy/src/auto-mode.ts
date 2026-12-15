import type { CheckpointRef } from '@mlstack/contracts';
import {
  consumeSteeringNotes,
  getSlotPoolStatus,
  launch,
  prepareAutonomousRun,
  reconcile,
  Store,
  type Job,
  type Run,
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
  buildStudyStatePacket,
  type StudyNextAction,
  type StudyStatePacket,
} from './packet.js';
import type { SearchStrategy } from './strategy.js';

export type AutoModeWakeReason =
  | 'initial'
  | 'slot_free'
  | 'run_finished'
  | 'checkpoint_saved'
  | 'resumed';

export type AutoModeEvent =
  | { type: 'wake'; reason: AutoModeWakeReason; free_slots: number; active_run_ids: string[]; timestamp: string }
  | { type: 'turn_started'; iteration: number; max_proposed_runs: number; timestamp: string }
  | { type: 'turn_completed'; iteration: number; status: AgentTurnResult['status']; dispatched_run_ids: string[]; timestamp: string }
  | { type: 'job_dispatched'; run_id: string; job_id: string; job_kind: string; device_ids: string[]; timestamp: string }
  | { type: 'checkpoint_eval_dispatched'; checkpoint: CheckpointRef; run_id: string; job_id: string; device_ids: string[]; timestamp: string }
  | { type: 'paused'; reason: string; timestamp: string }
  | { type: 'resumed'; timestamp: string }
  | { type: 'stopped'; reason: string; timestamp: string };

export interface AutoModeOptions {
  /** Maximum number of agent turns to execute in this Auto Mode invocation. */
  maxTurns?: number;
  /** Event/slot polling interval in milliseconds (default 150ms). */
  pollIntervalMs?: number;
  /** Maximum time in milliseconds to wait for an active run or slot before timing out (default 120_000ms). */
  maxWaitMs?: number;
  /** Per-turn timeout in seconds passed to the adapter. */
  turnTimeoutSec?: number;
  /** Working directory passed to the adapter (defaults to `store.root`). */
  worktreeDir?: string;
  /** Optional permission overrides (mode/allow_execution invariants are strictly enforced). */
  permissions?: Partial<AgentAdapterPermissions>;
  /** Optional search strategy override. */
  searchStrategy?: SearchStrategy;
  /**
   * Automatically prepare and launch `proposedRuns` / `proposedRunSpec` returned by the adapter
   * into Engine's free GPU/CPU slot pool (default: true).
   */
  autoDispatchProposals?: boolean;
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
  /** If true (default), wait for any still-running jobs dispatched during this session to settle before returning on budget exhaustion. */
  waitForDrain?: boolean;
  /** Optional AbortSignal to stop the Auto Mode loop cleanly. */
  signal?: AbortSignal;
  /** Structured Auto Mode lifecycle event callback. */
  onEvent?: (event: AutoModeEvent) => void;
  /** Forwarded per-turn streaming events from the AgentAdapter. */
  onTurnEvent?: (event: AgentTurnEvent) => void;
}

export interface AutoModeRunResult {
  study_id: string;
  adapter_name: string;
  turns_executed: number;
  dispatched_runs: Array<{ run_id: string; job_id: string; job_kind: string; device_ids: string[] }>;
  checkpoint_evals_dispatched: Array<{ checkpoint: CheckpointRef; run_id: string; job_id: string; device_ids: string[] }>;
  stopped_reason: StudyNextAction | 'max_turns_reached' | 'adapter_stopped' | 'aborted' | 'wait_timeout';
  packets: StudyStatePacket[];
  turns: AgentTurnResult[];
  final_packet: StudyStatePacket;
}

async function sleep(ms: number): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms));
}

function getLatestEventSeq(store: Store): number {
  const recent = store.events({ limit: 1 });
  return recent[0]?.seq ?? 0;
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
  const packetOpts = options.searchStrategy ? { searchStrategy: options.searchStrategy } : {};
  const pollMs = Math.max(25, options.pollIntervalMs ?? 150);
  const maxWaitMs = Math.max(1000, options.maxWaitMs ?? 120_000);
  const autoDispatch = options.autoDispatchProposals ?? true;
  const waitOnPause = options.waitOnPause ?? false;
  const waitForDrain = options.waitForDrain ?? true;

  const initial = buildStudyStatePacket(store, studyId, packetOpts);
  const maxTurns = Math.max(1, Math.min(200, options.maxTurns ?? (initial.locks_and_budget?.runs_remaining ?? 10) + 2));

  const packets: StudyStatePacket[] = [];
  const turns: AgentTurnResult[] = [];
  const dispatchedRuns: AutoModeRunResult['dispatched_runs'] = [];
  const checkpointEvals: AutoModeRunResult['checkpoint_evals_dispatched'] = [];
  const handledCheckpointKeys = new Set<string>();
  let lastEventSeq = getLatestEventSeq(store);
  let turnsExecuted = 0;
  let wakeReason: AutoModeWakeReason = 'initial';

  const emit = (ev: AutoModeEvent) => options.onEvent?.(ev);

  const processCheckpointEvents = async (): Promise<boolean> => {
    const studyRunIds = new Set(store.runsForStudy(studyId).map(r => r.id));
    const newEvents = store.events({ since_seq: lastEventSeq, limit: 100 });
    let sawWakeEvent = false;

    for (const ev of newEvents) {
      if (ev.seq > lastEventSeq) lastEventSeq = ev.seq;
      if (ev.type === 'job.exited' || ev.type === 'job.failed') {
        sawWakeEvent = true;
        wakeReason = 'run_finished';
      }
      if (ev.type === 'checkpoint_saved' && studyRunIds.has(ev.aggregate_id)) {
        const ckpt = ev.payload as CheckpointRef;
        const key = `${ckpt.run_id}:${ckpt.step}:${ckpt.sha256}`;
        if (handledCheckpointKeys.has(key)) continue;
        handledCheckpointKeys.add(key);
        sawWakeEvent = true;
        wakeReason = 'checkpoint_saved';

        if (options.onCheckpointSaved) {
          const pool = getSlotPoolStatus(store, studyId);
          const budget = buildStudyStatePacket(store, studyId, packetOpts).locks_and_budget;
          if (pool.free_slots > 0 && (!budget || budget.runs_remaining > 0)) {
            const evalSpec = await options.onCheckpointSaved(ckpt, store, studyId);
            if (evalSpec) {
              const evalRun: Run = prepareAutonomousRun(store, studyId, {
                ...evalSpec,
                name: evalSpec.name ?? `eval-${ckpt.run_id}-step-${ckpt.step}`,
                parent_run_id: evalSpec.parent_run_id ?? ckpt.run_id,
                job_kind: 'eval',
                checkpoint_ref: evalSpec.checkpoint_ref ?? ckpt,
              });
              const evalJob: Job = launch(store, evalRun.id);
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
            }
          }
        }
      }
    }
    return sawWakeEvent;
  };

  const waitForNextEventOrSlot = async (): Promise<'woke' | 'aborted' | 'timeout'> => {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      if (options.signal?.aborted) return 'aborted';
      reconcile(store);
      await processCheckpointEvents();

      const freshStudy = store.study(studyId);
      if (freshStudy.status === 'paused' || freshStudy.status === 'paused_awaiting_approval' || freshStudy.status !== 'active') {
        return 'woke';
      }

      const pool = getSlotPoolStatus(store, studyId);
      const packet = buildStudyStatePacket(store, studyId, packetOpts);
      if (packet.next_action !== 'awaiting_active_run') {
        if (pool.free_slots > 0) wakeReason = 'slot_free';
        return 'woke';
      }
      await sleep(pollMs);
    }
    return 'timeout';
  };

  const drainActiveRuns = async (): Promise<void> => {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      if (options.signal?.aborted) return;
      reconcile(store);
      await processCheckpointEvents();
      const active = store.runsForStudy(studyId).filter(r => r.status === 'active');
      if (active.length === 0) return;
      await sleep(pollMs);
    }
  };

  while (turnsExecuted < maxTurns) {
    if (options.signal?.aborted) {
      const finalPacket = buildStudyStatePacket(store, studyId, packetOpts);
      emit({ type: 'stopped', reason: 'aborted', timestamp: new Date().toISOString() });
      return {
        study_id: studyId,
        adapter_name: adapter.name,
        turns_executed: turnsExecuted,
        dispatched_runs: dispatchedRuns,
        checkpoint_evals_dispatched: checkpointEvals,
        stopped_reason: 'aborted',
        packets,
        turns,
        final_packet: finalPacket,
      };
    }

    reconcile(store);
    await processCheckpointEvents();

    let packet = buildStudyStatePacket(store, studyId, packetOpts);

    // Handle durable Pause -> Steer -> Resume
    if (packet.next_action === 'paused') {
      emit({ type: 'paused', reason: packet.next_action_reason, timestamp: new Date().toISOString() });
      if (!waitOnPause) {
        packets.push(packet);
        return {
          study_id: studyId,
          adapter_name: adapter.name,
          turns_executed: turnsExecuted,
          dispatched_runs: dispatchedRuns,
          checkpoint_evals_dispatched: checkpointEvals,
          stopped_reason: 'paused',
          packets,
          turns,
          final_packet: packet,
        };
      }
      const pauseDeadline = Date.now() + maxWaitMs;
      while (Date.now() < pauseDeadline) {
        if (options.signal?.aborted) break;
        const s = store.study(studyId);
        if (s.status !== 'paused') {
          emit({ type: 'resumed', timestamp: new Date().toISOString() });
          wakeReason = 'resumed';
          break;
        }
        await sleep(pollMs);
      }
      packet = buildStudyStatePacket(store, studyId, packetOpts);
      if (packet.next_action === 'paused') {
        packets.push(packet);
        return {
          study_id: studyId,
          adapter_name: adapter.name,
          turns_executed: turnsExecuted,
          dispatched_runs: dispatchedRuns,
          checkpoint_evals_dispatched: checkpointEvals,
          stopped_reason: options.signal?.aborted ? 'aborted' : 'paused',
          packets,
          turns,
          final_packet: packet,
        };
      }
    }

    // Wait on busy slot pool until a slot frees, a run finishes, or a checkpoint triggers
    if (packet.next_action === 'awaiting_active_run') {
      const waitRes = await waitForNextEventOrSlot();
      if (waitRes === 'aborted' || waitRes === 'timeout') {
        const finalPacket = buildStudyStatePacket(store, studyId, packetOpts);
        emit({ type: 'stopped', reason: waitRes === 'aborted' ? 'aborted' : 'wait_timeout', timestamp: new Date().toISOString() });
        return {
          study_id: studyId,
          adapter_name: adapter.name,
          turns_executed: turnsExecuted,
          dispatched_runs: dispatchedRuns,
          checkpoint_evals_dispatched: checkpointEvals,
          stopped_reason: waitRes === 'aborted' ? 'aborted' : 'wait_timeout',
          packets,
          turns,
          final_packet: finalPacket,
        };
      }
      packet = buildStudyStatePacket(store, studyId, packetOpts);
    }

    packets.push(packet);
    if (!packet.can_continue) {
      if (waitForDrain && packet.active_run_ids.length > 0 && packet.next_action === 'budget_exhausted') {
        await drainActiveRuns();
      }
      const finalPacket = buildStudyStatePacket(store, studyId, packetOpts);
      emit({ type: 'stopped', reason: finalPacket.next_action, timestamp: new Date().toISOString() });
      return {
        study_id: studyId,
        adapter_name: adapter.name,
        turns_executed: turnsExecuted,
        dispatched_runs: dispatchedRuns,
        checkpoint_evals_dispatched: checkpointEvals,
        stopped_reason: finalPacket.next_action,
        packets,
        turns,
        final_packet: finalPacket,
      };
    }

    const pool = packet.slot_pool ?? getSlotPoolStatus(store, studyId);
    const runsRemaining = packet.locks_and_budget?.runs_remaining ?? 1;
    const maxProposedRuns = Math.max(1, Math.min(pool.free_slots || 1, runsRemaining));

    emit({
      type: 'wake',
      reason: wakeReason,
      free_slots: pool.free_slots,
      active_run_ids: packet.active_run_ids,
      timestamp: new Date().toISOString(),
    });

    const mode = options.permissions?.mode ?? 'act';
    const allowExecution = options.permissions?.allow_execution ?? (mode === 'act');
    if (mode !== 'act' && allowExecution) {
      throw new Error(`Invalid adapter permissions: allow_execution=true is forbidden in ${mode} mode`);
    }

    const deliveredSteeringIds = (packet.steering_notes ?? []).map(n => n.id);
    const request: AgentTurnRequest = {
      worktreeDir: options.worktreeDir ?? store.root,
      statePacket: packet,
      prompt: packet.prompt,
      permissions: {
        mode,
        mutable_paths:
          mode === 'discuss'
            ? []
            : (options.permissions?.mutable_paths ?? packet.locks_and_budget?.mutable_paths ?? []),
        immutable_paths: options.permissions?.immutable_paths ?? packet.locks_and_budget?.immutable_paths ?? [],
        allow_execution: allowExecution,
      },
      timeout: options.turnTimeoutSec ?? packet.locks_and_budget?.max_wall_time_sec ?? 300,
      maxProposedRuns,
      onEvent: options.onTurnEvent,
      signal: options.signal,
    };

    emit({
      type: 'turn_started',
      iteration: packet.iteration,
      max_proposed_runs: maxProposedRuns,
      timestamp: new Date().toISOString(),
    });

    const turnResult = await adapter.runTurn(request);
    turns.push(turnResult);
    turnsExecuted += 1;

    // Mark steering notes consumed now that the agent has processed them in this turn.
    if (deliveredSteeringIds.length > 0) {
      consumeSteeringNotes(store, studyId, deliveredSteeringIds);
    }

    const turnDispatchedIds: string[] = [];
    if (autoDispatch) {
      const proposals: ProposedRunSpecInput[] =
        turnResult.proposedRuns && turnResult.proposedRuns.length > 0
          ? turnResult.proposedRuns
          : turnResult.proposedRunSpec
            ? [turnResult.proposedRunSpec]
            : [];

      for (const proposal of proposals) {
        const freshPool = getSlotPoolStatus(store, studyId);
        const freshPacket = buildStudyStatePacket(store, studyId, packetOpts);
        if (freshPool.free_slots <= 0) break;
        if (freshPacket.locks_and_budget && freshPacket.locks_and_budget.runs_remaining <= 0) break;
        if (freshPacket.study.status !== 'active') break;

        const run = prepareAutonomousRun(store, studyId, {
          ...proposal,
          name: proposal.name ?? `auto-iter-${packet.iteration}-${turnDispatchedIds.length + 1}`,
        });
        const job = launch(store, run.id);
        const deviceIds = job.device_ids ?? [];
        const rec = {
          run_id: run.id,
          job_id: job.id,
          job_kind: job.job_kind ?? 'train',
          device_ids: deviceIds,
        };
        dispatchedRuns.push(rec);
        turnDispatchedIds.push(run.id);
        emit({
          type: 'job_dispatched',
          ...rec,
          timestamp: new Date().toISOString(),
        });
      }
    }

    emit({
      type: 'turn_completed',
      iteration: packet.iteration,
      status: turnResult.status,
      dispatched_run_ids: turnDispatchedIds,
      timestamp: new Date().toISOString(),
    });

    if (
      turnResult.status === 'paused' ||
      turnResult.status === 'failed' ||
      turnResult.status === 'timeout' ||
      turnResult.status === 'cancelled'
    ) {
      const stoppedPacket = buildStudyStatePacket(store, studyId, packetOpts);
      const reason = stoppedPacket.can_continue ? 'adapter_stopped' : stoppedPacket.next_action;
      emit({ type: 'stopped', reason, timestamp: new Date().toISOString() });
      return {
        study_id: studyId,
        adapter_name: adapter.name,
        turns_executed: turnsExecuted,
        dispatched_runs: dispatchedRuns,
        checkpoint_evals_dispatched: checkpointEvals,
        stopped_reason: reason,
        packets,
        turns,
        final_packet: stoppedPacket,
      };
    }

    wakeReason = 'slot_free';
  }

  if (waitForDrain) {
    await drainActiveRuns();
  }
  const finalPacket = buildStudyStatePacket(store, studyId, packetOpts);
  const reason = finalPacket.can_continue ? 'max_turns_reached' : finalPacket.next_action;
  emit({ type: 'stopped', reason, timestamp: new Date().toISOString() });
  return {
    study_id: studyId,
    adapter_name: adapter.name,
    turns_executed: turnsExecuted,
    dispatched_runs: dispatchedRuns,
    checkpoint_evals_dispatched: checkpointEvals,
    stopped_reason: reason,
    packets,
    turns,
    final_packet: finalPacket,
  };
}
