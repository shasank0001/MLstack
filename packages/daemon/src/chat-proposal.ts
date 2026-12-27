import {
  validateExperimentProposal,
  validateSpec,
  type ExperimentProposal,
  type RunSpec,
} from '@mlstack/contracts';
import { resolveParentReference } from '@mlstack/engine';
import { opProposeRun } from '@mlstack/cli';
import { conflict } from './history.js';
import type { ProjectRouteContext } from './routes/context.js';

export interface ParsedChatProposalDraft {
  proposal: ExperimentProposal;
  spec: RunSpec;
}

export function parseChatProposalDraft(answer: string): ParsedChatProposalDraft | null {
  const markers = answer.match(/^[ \t]*```mlstack-proposal\b/gim);
  if (markers?.length !== 1) return null;
  const block = /^[ \t]*```mlstack-proposal[ \t]*\r?\n([\s\S]*?)^[ \t]*```[ \t]*\r?$/im.exec(answer)?.[1];
  if (!block || block.length > 16_384 || block.includes('[redacted]')) return null;
  try {
    const raw = JSON.parse(block);
    const validated = validateExperimentProposal(raw, { requireName: true });
    if (!validated.ok || !validated.proposal) return null;
    const spec = validateSpec(validated.proposal);
    return { proposal: validated.proposal, spec };
  } catch {
    return null;
  }
}

// A draft is inert. Only accept one complete block from the stored, visible reply.
// Uses the canonical `@mlstack/contracts` proposal validator so unsupported execution
// fields are rejected while pure prose metadata stays inert outside RunSpec.
export function parseChatProposal(answer: string): RunSpec | null {
  return parseChatProposalDraft(answer)?.spec ?? null;
}

export function proposeChatRun(ctx: ProjectRouteContext, body: Record<string, unknown>) {
  ctx.verify();
  const thread = ctx.history.thread(ctx.project, body.thread_id);
  const studyId = thread.study_id;
  if (!studyId || thread.archived || body.project_id !== ctx.project.id || studyId !== body.study_id) {
    conflict('Select the original study and active conversation to propose a run.');
  }
  const turn = ctx.history.turns(thread.id).find(t => t.id === body.turn_id);
  if (!turn || turn.mode !== 'act' || !['completed', 'proposed'].includes(turn.status)) {
    conflict('Select a completed Act reply.');
  }
  const proposalMeta = ctx.history.proposal(turn);
  const parsed = parseChatProposalDraft(turn.answer);
  if (!proposalMeta || !parsed) conflict('Ask for a new single-run proposal in Act mode.');
  if (proposalMeta.run_id) return { run_id: proposalMeta.run_id };
  const run = ctx.withWriteStore(store => {
    const study = store.study(studyId);
    if (study.mode !== 'interactive' || study.status !== 'active') conflict('Select an active interactive study.');
    const rawParentRef = parsed.proposal.parent_run_id ?? parsed.proposal.parent_ref ?? null;
    let resolvedParentId: string | undefined;
    if (rawParentRef) {
      const lookup = resolveParentReference(store, study, rawParentRef);
      if (lookup.error || !lookup.resolved.run_id) {
        conflict(lookup.error?.message ?? 'Run references must belong to this study.');
      }
      resolvedParentId = lookup.resolved.run_id;
    }
    if (parsed.spec.baseline_run_id && store.run(parsed.spec.baseline_run_id).study_id !== studyId) {
      conflict('Run references must belong to this study.');
    }
    return opProposeRun(
      store,
      studyId,
      {
        ...parsed.proposal,
        ...(resolvedParentId ? { parent_run_id: resolvedParentId, parent_ref: resolvedParentId } : {}),
      } as Record<string, unknown>,
      { autonomousMode: false },
    );
  });
  ctx.history.bindProposal(turn, run.id);
  return { run_id: run.id };
}
