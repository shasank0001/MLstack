import {
  UnsupportedAttachmentError,
  type AgentAdapter,
  type AgentEditRequest,
  type AgentTurnEvent,
  type AgentTurnRequest,
  type AgentTurnResult,
  type ProposedRunSpecInput,
} from '@mlstack/autonomy';
import type { DaemonAgentSessionConfig } from './types.js';

export const MOCK_ACP_SESSION_CONFIG: DaemonAgentSessionConfig = {
  currentModel: 'gemini-4-hydrogen',
  models: [
    { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
    { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
  ],
  currentEffort: 'low',
  effortConfigId: 'thought_level',
  efforts: [
    { value: 'low', name: 'Low' },
    { value: 'medium', name: 'Medium' },
    { value: 'high', name: 'High' },
    { value: 'xhigh', name: 'Extra' },
  ],
  effortsByModel: {
    'gemini-4-hydrogen': ['low', 'medium', 'high', 'xhigh'],
    'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
    'gemini-4-carbon': ['low', 'medium', 'high'],
  },
};

export interface MockAntigravityOptions {
  /** Artificial per-event streaming delay in ms (default 0 for fast deterministic tests). */
  delayMs?: number;
  /** Optional canned proposal returned when running in act mode with a study statePacket. */
  proposalFactory?: (request: AgentTurnRequest) => ProposedRunSpecInput[] | null;
  /** Optional interactive edit review request for deterministic permission-popup tests. */
  editReviewFactory?: (request: AgentTurnRequest) => AgentEditRequest | null;
  /** Whether the mock adapter accepts image attachments (default false — refuses explicitly). */
  supportsImagePrompts?: boolean;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Deterministic offline mock adapter matching `AntigravityAcpAdapter`'s streaming event contract.
 * Used when `--mock-acp` is passed,
 * guaranteeing zero live provider calls in demos and automated tests.
 */
export class MockAntigravityAcpAdapter implements AgentAdapter {
  readonly name = 'mock-antigravity-acp';

  constructor(private readonly options: MockAntigravityOptions = {}) {}

  async runTurn(request: AgentTurnRequest): Promise<AgentTurnResult> {
    if (request.permissions.mode !== 'act' && request.permissions.allow_execution) {
      throw new Error(
        `Invalid adapter permissions: allow_execution=true is forbidden in ${request.permissions.mode} mode`,
      );
    }

    const imageAttachments = (request.attachments ?? []).filter(att => att.kind === 'image');
    if (imageAttachments.length > 0) {
      if (!this.options.supportsImagePrompts) {
        throw new UnsupportedAttachmentError(
          'Offline mock ACP adapter does not support image attachments.',
        );
      }
      for (const att of imageAttachments) {
        if (!(att.image_bytes instanceof Uint8Array) || att.image_bytes.byteLength === 0 || att.image_bytes.byteLength !== att.size_bytes) {
          throw new UnsupportedAttachmentError(
            'Image attachment is missing validated image bytes.',
          );
        }
      }
    }

    const delay = this.options.delayMs ?? 0;
    const events: AgentTurnEvent[] = [];
    const emit = async (event: AgentTurnEvent): Promise<boolean> => {
      if (request.signal?.aborted) return false;
      events.push(event);
      request.onEvent?.(event);
      await sleep(delay, request.signal);
      return !request.signal?.aborted;
    };
    const cancelledResult = (): AgentTurnResult => ({
      summary: 'Mock ACP turn cancelled',
      status: 'cancelled',
      transcriptRef: null,
      events,
    });

    if (request.signal?.aborted) {
      return {
        summary: 'Mock ACP turn cancelled before start',
        status: 'cancelled',
        transcriptRef: null,
        events,
      };
    }

    const mode = request.permissions.mode;
    const promptLower = request.prompt.toLowerCase();

    if (
      !(await emit({
        type: 'status',
        state: 'session_started',
        detail: `mock-session-${Date.now()}`,
        timestamp: new Date().toISOString(),
      }))
    ) {
      return cancelledResult();
    }

    if (
      !(await emit({
        type: 'thought',
        text: `Inspecting workspace in ${mode} mode (offline mock ACP). Checking study contract, readiness, and recent runs.`,
        timestamp: new Date().toISOString(),
      }))
    ) {
      return cancelledResult();
    }

    if (
      !(await emit({
        type: 'tool_call',
        callId: 'mock-call-1',
        name: 'inspect_workspace',
        status: 'in_progress',
        input: { mode, worktreeDir: request.worktreeDir },
        timestamp: new Date().toISOString(),
      }))
    ) {
      return cancelledResult();
    }

    if (
      !(await emit({
        type: 'permission',
        requestId: 'mock-perm-1',
        action: 'read workspace state',
        allowed: true,
        reason: `Read-only inspection permitted in ${mode} mode`,
        timestamp: new Date().toISOString(),
      }))
    ) {
      return cancelledResult();
    }

    if (
      !(await emit({
        type: 'tool_result',
        callId: 'mock-call-1',
        name: 'inspect_workspace',
        output: {
          study_id: request.statePacket?.study.id ?? null,
          mode,
          runs_completed: request.statePacket?.locks_and_budget?.runs_used ?? 0,
        },
        timestamp: new Date().toISOString(),
      }))
    ) {
      return cancelledResult();
    }

    // Demonstrate host-enforced permission denial if prompt asks to edit while in discuss mode.
    if (mode === 'discuss' && (promptLower.includes('edit') || promptLower.includes('modify') || promptLower.includes('run'))) {
      if (
        !(await emit({
          type: 'permission',
          requestId: 'mock-perm-2',
          action: 'edit repository files',
          allowed: false,
          reason: 'discuss mode is strictly read-only',
          timestamp: new Date().toISOString(),
        }))
      ) {
        return cancelledResult();
      }
    }

    if (request.signal?.aborted) return cancelledResult();

    const mockEdit = mode !== 'discuss' ? (this.options.editReviewFactory?.(request) ?? null) : null;
    if (mockEdit) {
      const allowed = request.reviewEdit ? await request.reviewEdit(mockEdit) : true;
      if (
        !(await emit({
          type: 'permission',
          requestId: 'mock-edit-review',
          action: `${mockEdit.operation}:${mockEdit.paths.join(', ')}`,
          allowed,
          reason: allowed ? 'Approved once by Desktop reviewer' : 'File access declined or review expired',
          timestamp: new Date().toISOString(),
        }))
      ) {
        return cancelledResult();
      }
      if (!allowed) {
        const declinedText = `File ${mockEdit.operation} declined for ${mockEdit.paths.join(', ')}.`;
        await emit({ type: 'message', text: declinedText, timestamp: new Date().toISOString() });
        return { summary: declinedText, status: 'completed', transcriptRef: null, events };
      }
    }

    const customProposals = this.options.proposalFactory?.(request) ?? null;
    if (customProposals && customProposals.length > 0 && mode === 'act') {
      const limit = request.maxProposedRuns && request.maxProposedRuns > 0 ? request.maxProposedRuns : customProposals.length;
      const limited = customProposals.slice(0, limit);
      const excess = customProposals.slice(limit);
      const summary = `Mock Antigravity ACP proposed ${limited.length} candidate run(s): ${limited.map(r => r.name).join(', ')}.${excess.length > 0 ? ` (${excess.length} excess proposal(s) not queued.)` : ''}`;
      await emit({
        type: 'message',
        text: summary,
        timestamp: new Date().toISOString(),
      });
      return {
        summary,
        proposedRunSpec: limited[0],
        proposedRuns: limited,
        ...(excess.length > 0 ? { excessProposedRuns: excess } : {}),
        status: 'proposed',
        transcriptRef: null,
        events,
      };
    }

    let reply: string;
    if (mode === 'act' && request.persistTranscript === false && request.statePacket.study.mode === 'interactive' &&
        /^\s*(?:```mlstack-proposal\s*\n|\{)/i.test(request.prompt)) {
      const draft = request.prompt.trim();
      const block = draft.startsWith('{') ? '```mlstack-proposal\n' + draft + '\n```' : draft;
      reply = 'Offline draft from your specification. Desktop approval will run the real command.\n\n' + block;
    } else if (promptLower.includes('onboard') || promptLower.includes('setup') || promptLower.includes('baseline')) {
      reply = [
        '### Onboarding Summary (Offline Mock ACP)',
        '- **Step 1:** Verify or import historical runs (`mlctl run import`) or launch a managed baseline (`mlctl run propose` -> `approve` -> `launch`).',
        '- **Step 2:** Adopt the Engine-verified baseline (`mlctl study adopt-baseline`) and attach an Autonomous Study Contract with locked `immutable_paths` and `mutable_paths`.',
        '- **Step 3:** Review the **Study Contract Readiness** card and click **Approve Study** to unlock Auto Mode.',
      ].join('\n');
    } else if (request.statePacket) {
      const st = request.statePacket.study;
      const best = request.statePacket.best_run;
      const selectionSuffix =
        request.model || request.effort
          ? ` [model: ${request.model ?? 'default'}, effort: ${request.effort ?? 'default'}]`
          : '';
      reply = [
        `Reviewed study **${st.title}** (\`${st.id}\`, status: \`${st.status}\`, epoch ${st.protocol_epoch}).`,
        best
          ? `Current best run: \`${best.name}\` (\`${best.id}\`) with ${best.metric}=${best.value}.`
          : 'No completed baseline/best run recorded yet.',
        `Active mode: \`${mode}\`${selectionSuffix}. Ready for your next instruction or Auto Mode launch.`,
      ].join(' ');
    } else {
      const selectionSuffix =
        request.model || request.effort
          ? ` (${[request.model, request.effort].filter(Boolean).join(' · ')})`
          : '';
      reply = `[Offline Mock ACP · ${mode} mode${selectionSuffix}] Received: "${request.prompt.slice(0, 140)}". Connect a local Antigravity ACP binary (or set MLSTACK_ANTIGRAVITY_ACP_BIN) for live reasoning turns.`;
    }

    for (const text of reply.match(/.{1,36}/gsu) ?? []) {
      if (!await emit({ type: 'message', text, timestamp: new Date().toISOString() })) {
        return cancelledResult();
      }
    }

    return {
      summary: reply,
      status: 'completed',
      transcriptRef: null,
      events,
    };
  }
}
