import type {
  ExperimentPurpose,
  ProposalPrimitive,
  RunSpec,
  StartupCheckSpec,
} from '@mlstack/contracts';
import type { StudyStatePacket } from './packet.js';

export type AgentPermissionMode = 'discuss' | 'plan' | 'act';

export interface AgentAdapterPermissions {
  mode: AgentPermissionMode;
  mutable_paths: string[];
  immutable_paths: string[];
  allow_execution: boolean;
}

export type ProposedRunSpecInput = Partial<RunSpec> & {
  proposal_version?: 1 | 2;
  name?: string;
  purpose?: ExperimentPurpose;
  parent?: string;
  parent_ref?: string;
  parent_run_id?: string;
  parameters?: Record<string, ProposalPrimitive>;
  mutable_edits?: string[];
  repeat_reason?: string;
  annotations?: Record<string, unknown>;
  startup_check?: StartupCheckSpec;
  [extraKey: string]: unknown;
};

export type AgentTurnEvent =
  | { type: 'thought'; text: string; timestamp: string }
  | { type: 'message'; text: string; timestamp: string }
  | { type: 'tool_call'; callId?: string; name: string; status?: string; input?: unknown; timestamp: string }
  | { type: 'tool_result'; callId?: string; name?: string; output?: unknown; timestamp: string }
  | { type: 'permission'; requestId?: string | number; callId?: string; action: string; allowed: boolean; reason: string; timestamp: string }
  | { type: 'status'; state: string; detail?: string; timestamp: string };

export interface AgentTurnAttachment {
  name: string;
  mime_type: string;
  kind: 'image' | 'text';
  size_bytes: number;
  sha256: string;
  text_excerpt?: string;
  /**
   * Validated in-memory image bytes for `kind: 'image'`.
   * Adapters must never persist, log, or echo binary attachment bytes.
   */
  image_bytes?: Uint8Array;
}

/**
 * Explicit fail-closed error thrown when an adapter cannot honor a requested
 * attachment capability (for example, an ACP agent that does not advertise
 * `promptCapabilities.image`).
 */
export class UnsupportedAttachmentError extends Error {
  readonly code = 'unsupported_attachment' as const;
  readonly capability: 'image';
  readonly statusCode = 422;

  constructor(message: string, capability: 'image' = 'image') {
    super(message);
    this.name = 'UnsupportedAttachmentError';
    this.capability = capability;
  }
}

export interface AgentEditRequest {
  operation: 'edit' | 'write' | 'move' | 'rename' | 'delete';
  /** Canonical project-relative targets only. No provider prose, input or file contents. */
  paths: string[];
}

export interface AgentTurnRequest {
  /** An additional one-time decision for a write already permitted by the host. */
  reviewEdit?: (edit: AgentEditRequest, signal?: AbortSignal) => Promise<boolean>;
  priorMessages?: ReadonlyArray<{ role: "user" | "assistant"; text: string }>;
  worktreeDir: string;
  statePacket: StudyStatePacket;
  prompt: string;
  attachments?: ReadonlyArray<AgentTurnAttachment>;
  permissions: AgentAdapterPermissions;
  timeout: number;
  maxProposedRuns?: number;
  /** Optional explicit model identifier requested for this turn (never silently substituted). */
  model?: string | null;
  /** Optional explicit reasoning/thinking effort level requested for this turn (e.g. 'low', 'medium', 'high', 'xhigh'). */
  effort?: string | null;
  /**
   * When false, adapters must not write turn transcripts to disk/repository for any outcome
   * (used by interactive workbench chat to keep interactive turns out of repo `.mlstack/`).
   */
  persistTranscript?: boolean;
  onEvent?: (event: AgentTurnEvent) => void;
  signal?: AbortSignal;
}

export type AgentTurnStatus = 'completed' | 'proposed' | 'idle' | 'paused' | 'failed' | 'timeout' | 'cancelled';

export interface AgentTurnResult {
  failure_kind?: 'transient' | 'refused' | 'policy' | 'permanent';
  summary: string;
  proposedRunSpec?: ProposedRunSpecInput;
  proposedRuns?: ProposedRunSpecInput[];
  /** Proposals returned beyond `maxProposedRuns`, reported explicitly instead of silently dropped. */
  excessProposedRuns?: ProposedRunSpecInput[];
  status: AgentTurnStatus;
  transcriptRef: string | null;
  events?: AgentTurnEvent[];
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
