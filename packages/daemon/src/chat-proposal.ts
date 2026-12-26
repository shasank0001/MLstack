import { validateExperimentProposal, validateSpec, type RunSpec } from '@mlstack/contracts';
import { opProposeRun } from '@mlstack/cli';
import { conflict } from './history.js';
import type { ProjectRouteContext } from './routes/context.js';

// A draft is inert. Only accept one complete block from the stored, visible reply.
// Uses the canonical `@mlstack/contracts` proposal validator so unsupported execution
// fields are rejected while pure prose metadata stays inert outside RunSpec.
export function parseChatProposal(answer: string): RunSpec | null {
  const markers = answer.match(/^```mlstack-proposal\b/gim);
  if (markers?.length !== 1) return null;
  const block = /^```mlstack-proposal[ \t]*\r?\n([\s\S]*?)^```[ \t]*\r?$/im.exec(answer)?.[1];
  if (!block || block.length > 16_384 || block.includes('[redacted]')) return null;
  try {
    const raw = JSON.parse(block);
    const validated = validateExperimentProposal(raw, { requireName: true });
    if (!validated.ok || !validated.proposal) return null;
    return validateSpec(validated.proposal);
  } catch {
    return null;
  }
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
  const proposal = ctx.history.proposal(turn);
  const spec = parseChatProposal(turn.answer);
  if (!proposal || !spec) conflict('Ask for a new single-run proposal in Act mode.');
  if (proposal.run_id) return { run_id: proposal.run_id };
  const run = ctx.withWriteStore(store => {
    const study = store.study(studyId);
    if (study.mode !== 'interactive' || study.status !== 'active') conflict('Select an active interactive study.');
    for (const id of [spec.parent_run_id, spec.baseline_run_id]) {
      if (id && store.run(id).study_id !== studyId) conflict('Run references must belong to this study.');
    }
    return opProposeRun(store, studyId, { ...spec }, { autonomousMode: false });
  });
  ctx.history.bindProposal(turn, run.id);
  return { run_id: run.id };
}
