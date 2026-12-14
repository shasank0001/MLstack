import type { RunSpec } from '@mlstack/contracts';
import type { StudyStatePacket } from './packet.js';

export type AgentPermissionMode = 'discuss' | 'plan' | 'act';

export interface AgentAdapterPermissions {
  mode: AgentPermissionMode;
  mutable_paths: string[];
  immutable_paths: string[];
  allow_execution: boolean;
}

export type ProposedRunSpecInput = Partial<RunSpec> & {
  name?: string;
  parent_run_id?: string;
};

export interface AgentTurnRequest {
  worktreeDir: string;
  statePacket: StudyStatePacket;
  prompt: string;
  permissions: AgentAdapterPermissions;
  timeout: number;
}

export type AgentTurnStatus = 'completed' | 'proposed' | 'idle' | 'paused' | 'failed' | 'timeout';

export interface AgentTurnResult {
  summary: string;
  proposedRunSpec?: ProposedRunSpecInput;
  status: AgentTurnStatus;
  transcriptRef: string | null;
}

/**
 * Minimal agent-agnostic adapter contract for `@mlstack/autonomy`.
 * Each turn receives a fresh bounded `StudyStatePacket`, rendered prompt, explicit
 * host permissions, worktree/project directory, and timeout, and returns a structured
 * turn outcome without coupling Autonomy to any specific AI SDK or harness.
 */
export interface AgentAdapter {
  readonly name: string;
  runTurn(request: AgentTurnRequest): Promise<AgentTurnResult>;
}
