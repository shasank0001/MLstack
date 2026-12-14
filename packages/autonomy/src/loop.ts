import { Store } from '@mlstack/engine';
import type {
  AgentAdapter,
  AgentAdapterPermissions,
  AgentTurnRequest,
  AgentTurnResult,
} from './adapter.js';
import {
  buildStudyStatePacket,
  type StudyNextAction,
  type StudyStatePacket,
} from './packet.js';
import type { SearchStrategy } from './strategy.js';

export interface AutonomousLoopResult {
  study_id: string;
  iterations_executed: number;
  stopped_reason: StudyNextAction | 'max_iterations_reached';
  packets: StudyStatePacket[];
  final_packet: StudyStatePacket;
}

export interface AutonomousLoopOptions {
  maxIterations?: number;
  searchStrategy?: SearchStrategy;
  runIteration: (packet: StudyStatePacket) => Promise<void>;
  waitForActiveRuns?: (activeRunIds: string[]) => Promise<void>;
}

/**
 * Context-resetting outer autonomous study loop.
 * Builds a fresh bounded state packet on every iteration and invokes `runIteration(packet)`
 * with zero carried-over chat history, stopping automatically on approval/unlock/budget gates.
 */
export async function runAutonomousStudyLoop(
  store: Store,
  studyId: string,
  options: AutonomousLoopOptions,
): Promise<AutonomousLoopResult> {
  const packetOpts = options.searchStrategy ? { searchStrategy: options.searchStrategy } : {};
  const initial = buildStudyStatePacket(store, studyId, packetOpts);
  const maxIter = Math.max(1, Math.min(100, options.maxIterations ?? initial.locks_and_budget?.runs_remaining ?? 10));
  const packets: StudyStatePacket[] = [];
  let executed = 0;

  while (executed < maxIter) {
    let packet = buildStudyStatePacket(store, studyId, packetOpts);
    if (packet.next_action === 'awaiting_active_run' && options.waitForActiveRuns && packet.active_run_ids.length > 0) {
      await options.waitForActiveRuns(packet.active_run_ids);
      packet = buildStudyStatePacket(store, studyId, packetOpts);
    }
    packets.push(packet);
    if (!packet.can_continue) {
      return {
        study_id: studyId,
        iterations_executed: executed,
        stopped_reason: packet.next_action,
        packets,
        final_packet: packet,
      };
    }
    await options.runIteration(packet);
    executed += 1;
    if (options.waitForActiveRuns) {
      const after = buildStudyStatePacket(store, studyId, packetOpts);
      if (after.next_action === 'awaiting_active_run' && after.active_run_ids.length > 0) {
        await options.waitForActiveRuns(after.active_run_ids);
      }
    }
  }

  const finalPacket = buildStudyStatePacket(store, studyId, packetOpts);
  return {
    study_id: studyId,
    iterations_executed: executed,
    stopped_reason: finalPacket.can_continue ? 'max_iterations_reached' : finalPacket.next_action,
    packets,
    final_packet: finalPacket,
  };
}

export interface AutonomousAdapterLoopOptions {
  maxIterations?: number;
  turnTimeoutSec?: number;
  worktreeDir?: string;
  permissions?: Partial<AgentAdapterPermissions>;
  searchStrategy?: SearchStrategy;
  waitForActiveRuns?: (activeRunIds: string[]) => Promise<void>;
  onTurnComplete?: (result: AgentTurnResult, packet: StudyStatePacket) => Promise<void> | void;
}

export interface AutonomousAdapterLoopResult {
  study_id: string;
  adapter_name: string;
  iterations_executed: number;
  stopped_reason: StudyNextAction | 'max_iterations_reached' | 'adapter_stopped';
  packets: StudyStatePacket[];
  turns: AgentTurnResult[];
  final_packet: StudyStatePacket;
}

/**
 * Context-resetting autonomous study loop driven by a pluggable `AgentAdapter`.
 * Each iteration builds a fresh `StudyStatePacket`, invokes `adapter.runTurn(request)`,
 * waits for active runs if configured, and halts cleanly on approval/unlock/budget gates
 * or an explicit adapter stop (`paused` / `failed` / `timeout`).
 */
export async function runAutonomousStudyWithAdapter(
  store: Store,
  studyId: string,
  adapter: AgentAdapter,
  options: AutonomousAdapterLoopOptions = {},
): Promise<AutonomousAdapterLoopResult> {
  const packetOpts = options.searchStrategy ? { searchStrategy: options.searchStrategy } : {};
  const initial = buildStudyStatePacket(store, studyId, packetOpts);
  const maxIter = Math.max(1, Math.min(100, options.maxIterations ?? initial.locks_and_budget?.runs_remaining ?? 10));
  const packets: StudyStatePacket[] = [];
  const turns: AgentTurnResult[] = [];
  let executed = 0;

  while (executed < maxIter) {
    let packet = buildStudyStatePacket(store, studyId, packetOpts);
    if (packet.next_action === 'awaiting_active_run' && options.waitForActiveRuns && packet.active_run_ids.length > 0) {
      await options.waitForActiveRuns(packet.active_run_ids);
      packet = buildStudyStatePacket(store, studyId, packetOpts);
    }
    packets.push(packet);
    if (!packet.can_continue) {
      return {
        study_id: studyId,
        adapter_name: adapter.name,
        iterations_executed: executed,
        stopped_reason: packet.next_action,
        packets,
        turns,
        final_packet: packet,
      };
    }

    const mode = options.permissions?.mode ?? 'act';
    const allowExecution = options.permissions?.allow_execution ?? (mode === 'act');
    if (mode !== 'act' && allowExecution) {
      throw new Error(`Invalid adapter permissions: allow_execution=true is forbidden in ${mode} mode`);
    }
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
    };

    const turnResult = await adapter.runTurn(request);
    turns.push(turnResult);
    executed += 1;

    if (options.onTurnComplete) {
      await options.onTurnComplete(turnResult, packet);
    }

    if (options.waitForActiveRuns) {
      const after = buildStudyStatePacket(store, studyId, packetOpts);
      if (after.next_action === 'awaiting_active_run' && after.active_run_ids.length > 0) {
        await options.waitForActiveRuns(after.active_run_ids);
      }
    }

    if (turnResult.status === 'paused' || turnResult.status === 'failed' || turnResult.status === 'timeout') {
      const stoppedPacket = buildStudyStatePacket(store, studyId, packetOpts);
      return {
        study_id: studyId,
        adapter_name: adapter.name,
        iterations_executed: executed,
        stopped_reason: stoppedPacket.can_continue ? 'adapter_stopped' : stoppedPacket.next_action,
        packets,
        turns,
        final_packet: stoppedPacket,
      };
    }
  }

  const finalPacket = buildStudyStatePacket(store, studyId, packetOpts);
  return {
    study_id: studyId,
    adapter_name: adapter.name,
    iterations_executed: executed,
    stopped_reason: finalPacket.can_continue ? 'max_iterations_reached' : finalPacket.next_action,
    packets,
    turns,
    final_packet: finalPacket,
  };
}
