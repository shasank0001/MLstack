import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProposalPrimitive, RunSpec } from '@mlstack/contracts';
import { Store, type Run, type Study } from '@mlstack/engine';
import { buildDecisionReportPreview } from '@mlstack/autonomy';

function makeProjectRoot(t: { after: (fn: () => void) => void }): string {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-decision-treatment-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function seedRun(
  store: Store,
  opts: {
    id: string;
    studyId: string;
    name: string;
    seed: number;
    value: number;
    source_digest: string | null;
    command: string[];
    parameters?: Record<string, ProposalPrimitive>;
    purpose?: RunSpec['purpose'];
    worktree_branch?: string | null;
  },
): Run {
  const run: Run = {
    id: opts.id,
    study_id: opts.studyId,
    kind: 'managed',
    spec: {
      name: opts.name,
      command: [...opts.command],
      metric: 'val_acc',
      direction: 'maximize',
      protocol: { dataset: 'bench', split: 'val', evaluation: 'top1' },
      timeout_seconds: 300,
      metrics_file: 'metrics.jsonl',
      source_files: ['train.py'],
      seed: opts.seed,
      ...(opts.parameters ? { parameters: { ...opts.parameters } } : {}),
      ...(opts.purpose ? { purpose: opts.purpose } : {}),
    },
    provenance: opts.source_digest
      ? {
          source_digest: opts.source_digest,
          files: ['train.py'],
          git_commit: '1111111',
          git_dirty: false,
          platform: 'linux',
          captured_at: '2026-12-27T00:00:00.000Z',
        }
      : null,
    status: 'completed',
    ingestion: 'complete',
    ingestion_error: null,
    approval_digest: `appr-${opts.id}`,
    approved_at: '2026-12-27T00:00:00.000Z',
    created_at: '2026-12-27T00:00:00.000Z',
    parent_run_id: null,
    protocol_epoch: 1,
    worktree_branch: opts.worktree_branch ?? `mlstack/run-${opts.id}`,
    summary_metrics: { primary_final: opts.value, primary_best: opts.value, wall_time_sec: 10 },
    mlflow: null,
    mlflow_error: null,
  };
  store.put('runs', run);
  const runDir = join(store.state, 'runs', run.id);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(
    join(runDir, 'metrics.snapshot.json'),
    JSON.stringify({
      schema_version: 1,
      metrics: [
        { name: 'val_acc', step: 1, value: opts.value - 0.05 },
        { name: 'val_acc', step: 2, value: opts.value },
      ],
    }),
  );
  return run;
}

test('Decision report uses shared treatment grouping (not source_digest) and flags unresolved history', t => {
  const root = makeProjectRoot(t);
  const store = new Store(root);
  t.after(() => store.close());

  const study: Study = {
    id: 'study-decision-treatment',
    title: 'Decision Report Treatment Grouping',
    hypothesis: 'Same-source treatments must never produce mixed means or apply commands',
    created_at: '2026-12-27T00:00:00.000Z',
    mode: 'autonomous',
    status: 'active',
    protocol_epoch: 1,
    config: {
      command_template: ['python3', 'train.py'],
      metric: 'val_acc',
      direction: 'maximize',
      protocol: { dataset: 'bench', split: 'val', evaluation: 'top1' },
      immutable_paths: [],
      mutable_paths: ['train.py'],
      max_runs: 20,
      max_wall_time_sec: 300,
      max_total_wall_time_sec: 3000,
      promote_after_seeds: 3,
      promote_require_ci: false,
      auto_promote: false,
      immutable_digest: '0'.repeat(64),
      approved_at: '2026-12-27T00:00:00.000Z',
      approval_digest: 'appr-study',
    },
  };
  store.put('studies', study);

  const sharedDigest = 'a'.repeat(64);
  const base1 = seedRun(store, {
    id: 'base-1', studyId: study.id, name: 'base-1', seed: 1, value: 0.70,
    source_digest: 'b'.repeat(64), command: ['python3', 'train.py', '--lr', '0.005'],
  });
  study.root_run_id = base1.id;
  study.baseline_run_ids = [base1.id];
  store.put('studies', study);

  // Two distinct treatments sharing the same source_digest (neither meets promote_after_seeds=3 yet).
  // Arm A (--lr 0.01): mean = 0.88 (beats 0.70). Arm B (--lr 0.1): mean = 0.40 (regresses).
  const armA1 = seedRun(store, {
    id: 'arm-a-1', studyId: study.id, name: 'arm-a-1', seed: 1, value: 0.86,
    source_digest: sharedDigest, command: ['python3', 'train.py', '--lr', '0.01'], parameters: { lr: 0.01 },
  });
  const armA2 = seedRun(store, {
    id: 'arm-a-2', studyId: study.id, name: 'arm-a-2', seed: 2, value: 0.90,
    source_digest: sharedDigest, command: ['python3', 'train.py', '--lr', '0.01'], parameters: { lr: 0.01 },
  });
  const armB1 = seedRun(store, {
    id: 'arm-b-1', studyId: study.id, name: 'arm-b-1', seed: 1, value: 0.40,
    source_digest: sharedDigest, command: ['python3', 'train.py', '--lr', '0.1'], parameters: { lr: 0.1 },
  });

  // Fallback grouping must rank Arm A alone (mean 0.88), never mixing Arm B into the mean.
  const fallback = buildDecisionReportPreview(store, study.id).report;
  assert.ok(fallback.recommended_run);
  assert.deepEqual([...(fallback.recommended_run.run_ids ?? [])].sort(), [armA1.id, armA2.id].sort());
  assert.equal(fallback.recommended_run.value, 0.88);
  assert.ok(!fallback.recommended_run.run_ids?.includes(armB1.id));

  // Explicit candidateRunId for Arm B must NOT pull in same-source Arm A siblings.
  const explicitB = buildDecisionReportPreview(store, study.id, { candidateRunId: armB1.id }).report;
  assert.ok(explicitB.recommended_run);
  assert.deepEqual(explicitB.recommended_run.run_ids, [armB1.id]);
  assert.equal(explicitB.recommended_run.value, 0.4);

  // Unresolved history (null provenance) must be flagged in caveats and never emit apply_command.
  const unresolvedStudy: Study = { ...study, id: 'study-unresolved-history', root_run_id: null, baseline_run_ids: null };
  store.put('studies', unresolvedStudy);
  const unresolvedRun = seedRun(store, {
    id: 'legacy-null-prov', studyId: unresolvedStudy.id, name: 'legacy-null-prov', seed: 1, value: 0.99,
    source_digest: null, command: ['python3', 'train.py', '--lr', '0.01'],
  });
  const unresFallback = buildDecisionReportPreview(store, unresolvedStudy.id).report;
  assert.equal(unresFallback.recommended_run, null);
  assert.equal(unresFallback.apply_command, null);
  assert.ok(unresFallback.caveats.some(c => /Unresolved treatment history/i.test(c) && c.includes(unresolvedRun.id)));

  const unresExplicit = buildDecisionReportPreview(store, unresolvedStudy.id, { candidateRunId: unresolvedRun.id }).report;
  assert.equal(unresExplicit.apply_command, null);
  assert.ok(unresExplicit.caveats.some(c => /Unresolved treatment history/i.test(c) && c.includes(unresolvedRun.id)));
});
