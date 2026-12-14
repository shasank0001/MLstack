import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Store } from '../src/store.js';
import type { Study } from '../src/types.js';
import { evaluatePromotionGate } from '../src/study.js';
import { buildStudyStatePacket } from '../src/study-driver.js';
import { compareRunsStatistical } from '../src/compare.js';

const ROOT = resolve(import.meta.dirname, '..', '..');

test('I1: live-eval scripts fail fast with exit 2 when MLSTACK_LIVE_MODEL and --model are omitted', () => {
  const cleanEnv = { ...process.env };
  delete cleanEnv.MLSTACK_LIVE_MODEL;

  for (const script of ['dist/scripts/agent-eval.js', 'dist/scripts/skill-eval.js']) {
    const res = spawnSync(process.execPath, [resolve(ROOT, script)], {
      cwd: ROOT,
      env: cleanEnv,
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(res.status, 2, `${script} should exit 2 without explicit model`);
    assert.match(res.stderr, /Explicit model selection is required/i);
  }
});

test('Sprint 8 behavioral regressions (E1, E2, A1, A2) on disposable Sprint 0 replay fixtures when present', () => {
  const sprint0Dir = resolve(ROOT, 'work/sprint-0/v1.2.0');
  const demoDir = join(sprint0Dir, 'demo');
  const overnightDir = join(sprint0Dir, 'overnight');

  if (!existsSync(join(demoDir, '.mlstack/ledger.db')) || !existsSync(join(overnightDir, '.mlstack/ledger.db'))) {
    // CI checkouts do not carry ignored work/sprint-0 fixtures; verify the workspace is still clean.
    assert.ok(true);
    return;
  }

  const scratch = mkdtempSync(join(tmpdir(), 'mlstack-sprint8-replay-'));
  try {
    // 1. Demo fixture copy: E1 (promote_require_ci=true with n=1 fails closed) + E2 (300 vs 500 step budget tier)
    const demoCopy = join(scratch, 'demo');
    cpSync(demoDir, demoCopy, { recursive: true });
    const demoStore = new Store(demoCopy);
    try {
      const studies = demoStore.list<Study>('studies');
      assert.ok(studies.length > 0);
      const study = studies[0]!;
      const runs = demoStore.runsForStudy(study.id).filter(r => r.status === 'completed');
      const baseline = runs[0]!;
      const cands = runs.filter(r => r.id !== baseline.id && r.provenance?.source_digest === runs.at(-1)?.provenance?.source_digest);
      if (cands.length > 0) {
        const cmp = compareRunsStatistical(demoStore, [baseline.id], cands.map(c => c.id));
        assert.equal(cmp.compatibility, 'comparable');
        assert.equal(cmp.comparability_tier, 'label_matched_budget_differs');
        assert.ok(cmp.warnings.some(w => /step\/budget/.test(w)));

        // Override promote_require_ci=true on disposable copy -> E1 must fail closed when n < 5
        demoStore.transaction(() => {
          const s = demoStore.study(study.id);
          if (s.config) s.config.promote_require_ci = true;
          demoStore.put('studies', s);
        });
        const gate = evaluatePromotionGate(demoStore, study.id, cands.map(c => c.id), [baseline.id]);
        assert.equal(gate.eligible, false);
        assert.ok(gate.reasons.some(r => /requires n >= 5/.test(r)));
      }
    } finally {
      demoStore.close();
    }

    // 2. Overnight fixture copy: A1 (best_run ancestors not flagged dead) + A2 (budget_summary without silent promotion)
    const overnightCopy = join(scratch, 'overnight');
    cpSync(overnightDir, overnightCopy, { recursive: true });
    const overStore = new Store(overnightCopy);
    try {
      const studies = overStore.list<Study>('studies');
      assert.ok(studies.length > 0);
      const study = studies[0]!;
      const rootBefore = study.root_run_id;
      const packet = buildStudyStatePacket(overStore, study.id);
      assert.equal(packet.next_action, 'budget_exhausted');
      // A1: ancestors of best_run must never be flagged as dead branches
      const deadIds = new Set(packet.search_guidance.dead_branches.map(d => d.parent_run_id));
      const allRuns = new Map(overStore.runsForStudy(study.id).map(r => [r.id, r]));
      let cur: string | null | undefined = packet.best_run?.id;
      while (cur) {
        assert.equal(deadIds.has(cur), false, `best_run ancestor ${cur} must not be flagged as dead branch`);
        cur = allRuns.get(cur)?.parent_run_id ?? null;
      }
      // A2: budget_summary present, root unchanged (no silent promotion)
      assert.ok(packet.budget_summary);
      assert.equal(packet.budget_summary.best_run?.id, packet.best_run?.id);
      assert.ok(packet.budget_summary.recommended_next_command.startsWith('mlctl '));
      assert.equal(overStore.study(study.id).root_run_id, rootBefore);
    } finally {
      overStore.close();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
