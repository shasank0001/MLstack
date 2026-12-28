import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { act } from 'react';
import {
  beginScopedSteeringSubmit,
  commitScopedSteeringResult,
  createScopedSteeringState,
  setScopedSteeringDraft,
  steeringScopeKey,
} from '../src/state.js';
import type {
  DecisionReportResponse,
  PreparedApplyApprovalResponse,
  PreparedUnlockApprovalResponse,
  StudyReadinessReport,
  StudySummary,
} from '../src/types.js';

function setupDom() {
  const dom = new JSDOM('<main></main>', { url: 'http://127.0.0.1:4000/' });
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    Node: dom.window.Node,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    MutationObserver: dom.window.MutationObserver,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    getComputedStyle: dom.window.getComputedStyle,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
  return { dom, host: dom.window.document.querySelector('main')! };
}

test('Sprint 16 UI (1): chat readiness checklist, full contract modal on approved study, bound unlock reject, and navigation dismissal', async () => {
  const { dom, host } = setupDom();
  const { createRoot } = await import('react-dom/client');
  const { ReadinessCard } = await import('../src/components/ReadinessCard.js');
  const root = createRoot(host);

  const study: StudySummary = {
    id: 'study-1',
    title: 'LR Sweep',
    hypothesis: 'Lower learning rate improves validation accuracy',
    mode: 'autonomous',
    status: 'paused_awaiting_approval',
    protocol_epoch: 1,
    root_run_id: 'run-base',
    base_ref: 'mlstack/study-study-1-base',
    baseline_run: {
      id: 'run-base',
      name: 'baseline',
      status: 'completed',
      provenance: 'managed',
      protocol_epoch: 1,
      metric: 'accuracy',
      direction: 'maximize',
      value: 0.72,
    },
    pending_unlock: {
      id: 'unlock-42',
      patch_path: '.mlstack/unlocks/u42.patch',
      patch_sha256: 'a'.repeat(64),
      reason: 'Fix eval script metric rounding',
      proposed_at: '2026-12-17T00:00:00Z',
      proposed_by: 'agent',
    },
    config: {
      command_template: ['python', 'train.py', '--lr', '0.01'],
      eval_command_template: ['python', 'eval.py'],
      metric: 'accuracy',
      direction: 'maximize',
      protocol: { dataset: 'cifar10', split: 'val', evaluation: 'top1' },
      immutable_paths: ['eval.py'],
      mutable_paths: ['train.py'],
      max_runs: 10,
      max_wall_time_sec: 120,
      max_total_wall_time_sec: 1200,
      max_concurrent_runs: 2,
      sandbox: { mode: 'auto', allow_network: false },
      approved_at: '2026-12-16T23:00:00Z',
    },
  };

  const readiness: StudyReadinessReport = {
    study_id: 'study-1',
    title: 'LR Sweep',
    mode: 'autonomous',
    study_status: 'paused_awaiting_approval',
    readiness: 'partially_ready',
    ready_for_auto_mode: false,
    approved: true,
    can_start_auto_mode: false,
    summary: { pass: 5, warn: 1, fail: 1 },
    configured_max_concurrent_runs: 2,
    effective_max_concurrent_runs: 1,
    concurrency_note: '1 GPU available',
    checks: [
      { id: 'pending_unlock', label: 'Pending unlock', status: 'fail', message: 'Unlock awaiting review', remediation: 'Review unlock proposal' },
    ],
    next_steps: ['Review unlock proposal'],
  };

  const preparedUnlock: PreparedUnlockApprovalResponse = {
    approval_id: 'appr-unlock-42',
    created_at: '2026-12-17T00:00:00Z',
    expires_at: new Date(Date.now() + 600_000).toISOString(),
    binding: {
      kind: 'approve_unlock',
      project_id: 'proj-1',
      project_root: '/tmp/repo-a',
      study_id: 'study-1',
      study_title: 'LR Sweep',
      protocol_epoch: 1,
      next_protocol_epoch: 2,
      base_ref: 'mlstack/study-study-1-base',
      base_ref_sha: '1'.repeat(40),
      root_run_id: 'run-base',
      root_run_source_digest: '2'.repeat(64),
      immutable_paths: ['eval.py'],
      mutable_paths: ['train.py'],
      immutable_digest: '3'.repeat(64),
      unlock_id: 'unlock-42',
      patch_path: '.mlstack/unlocks/u42.patch',
      patch_sha256: 'a'.repeat(64),
      affected_paths: ['eval.py'],
      reason: 'Fix eval script metric rounding',
      proposed_at: '2026-12-17T00:00:00Z',
      proposed_by: 'agent',
    },
    patch_preview: '--- a/eval.py\n+++ b/eval.py\n@@ -1 +1 @@\n-old\n+new\n',
    patch_bytes: 49,
    patch_truncated: false,
    prompt: 'Review unlock',
  };

  let rejectedCall: { studyId: string; unlockId: string; approvalId: string } | null = null;
  const renderCard = (projectId: string) =>
    act(async () => {
      root.render(
        <ReadinessCard
          projectId={projectId}
          study={study}
          projectRoot="/tmp/repo-a"
          readiness={readiness}
          busy={false}
          onPrepareApproveStudy={async () => null}
          onApproveStudy={async () => {}}
          onPrepareApproveUnlock={async () => preparedUnlock}
          onApproveUnlock={async () => {}}
          onRejectUnlock={async (sid, prepared) => {
            rejectedCall = { studyId: sid, unlockId: prepared.binding.unlock_id, approvalId: prepared.approval_id };
          }}
        />,
      );
    });

  const btn = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === label);

  try {
    await renderCard('proj-1');
    assert.equal(btn('Review Unlock'), undefined);
    assert.match(host.textContent ?? '', /Desktop.*--dialog/);
    assert.ok(btn('Full Contract'));
    Object.assign(dom.window, { mlstackDesktop: { getBootstrap: async () => ({ role: 'desktop-admin' }) } });
    await renderCard('proj-1');
    assert.match(host.textContent ?? '', /Study Contract Readiness/);
    assert.match(host.textContent ?? '', /Partially ready/);

    // Open Full Contract modal even though study is already approved
    await act(async () => { btn('Full Contract')!.click(); });
    assert.match(host.textContent ?? '', /Lower learning rate improves validation accuracy/);
    assert.match(host.textContent ?? '', /run-base/);
    assert.match(host.textContent ?? '', /provenance=managed/);
    assert.match(host.textContent ?? '', /\["python","train\.py","--lr","0\.01"\]/);
    assert.match(host.textContent ?? '', /Mutable paths: \["train\.py"\]/);
    await act(async () => { btn('Close')!.click(); });

    // Open Unlock Review modal -> shows affected paths, epoch, pinned refs, full patch
    await act(async () => { btn('Review Unlock')!.click(); });
    assert.match(host.textContent ?? '', /Affected paths: \["eval\.py"\]/);
    assert.match(host.textContent ?? '', /Protocol epoch: 1 -> 2/);
    assert.match(host.textContent ?? '', /unlock-42/);
    assert.match(host.textContent ?? '', /\+new/);

    const proposal = study.pending_unlock!;
    study.pending_unlock = { ...proposal, patch_sha256: 'f'.repeat(64) };
    await renderCard('proj-1');
    assert.ok(btn('Confirm & Reject Unlock')!.disabled);
    assert.ok(btn('Confirm & Approve Unlock')!.disabled);
    assert.match(host.textContent!, /pending unlock changed/i);
    study.pending_unlock = proposal;

    // Switching projects dismisses the open modal immediately
    await renderCard('proj-2');
    assert.equal(Boolean(host.querySelector('[role="dialog"]')), false);

    // Re-open on proj-2 and click Confirm & Reject Unlock -> bound to approval_id + unlock_id
    await act(async () => { btn('Review Unlock')!.click(); });
    await act(async () => { btn('Confirm & Reject Unlock')!.click(); });
    assert.deepEqual(rejectedCall, { studyId: 'study-1', unlockId: 'unlock-42', approvalId: 'appr-unlock-42' });
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});

test('Sprint 16 UI (2): scoped steering across two projects with identical study IDs retains failed notes and protects newer edits from delayed acks', () => {
  const scopeA = steeringScopeKey('proj-A', 'study-shared');
  const scopeB = steeringScopeKey('proj-B', 'study-shared');
  assert.notEqual(scopeA, scopeB);

  let st = createScopedSteeringState();
  st = setScopedSteeringDraft(st, scopeA, 'Try cosine decay');
  st = setScopedSteeringDraft(st, scopeB, 'Keep warmup 500');

  // Failed submission retains exact draft and records failed status
  st = beginScopedSteeringSubmit(st, scopeA);
  assert.equal(st.statusByStudy[scopeA]?.state, 'pending');
  st = commitScopedSteeringResult(st, scopeA, 'Try cosine decay', false, 'Network offline');
  assert.equal(st.draftByStudy[scopeA], 'Try cosine decay');
  assert.equal(st.statusByStudy[scopeA]?.state, 'failed');
  assert.equal(st.draftByStudy[scopeB], 'Keep warmup 500');

  // Delayed ack after user edited draft keeps newer edit intact and never touches proj-B
  st = beginScopedSteeringSubmit(st, scopeA);
  st = setScopedSteeringDraft(st, scopeA, 'Try cosine decay + weight decay 0.01');
  st = commitScopedSteeringResult(st, scopeA, 'Try cosine decay', true);
  assert.equal(st.draftByStudy[scopeA], 'Try cosine decay + weight decay 0.01');
  assert.equal(st.draftByStudy[scopeB], 'Keep warmup 500');

  // Unchanged successful submission clears ONLY that project+study draft
  st = commitScopedSteeringResult(st, scopeA, 'Try cosine decay + weight decay 0.01', true);
  assert.equal(st.draftByStudy[scopeA], '');
  assert.equal(st.statusByStudy[scopeA]?.state, 'saved');
  assert.equal(st.draftByStudy[scopeB], 'Keep warmup 500');
});

test('Sprint 16 UI (3): AutoModeBar displays budget, occupancy, steering status, and per-run cancel identity modal', async () => {
  const { dom, host } = setupDom();
  const { createRoot } = await import('react-dom/client');
  const { AutoModeBar } = await import('../src/components/AutoModeBar.js');
  const root = createRoot(host);
  let cancelledId: string | null = null;

  try {
    await act(async () => {
      root.render(
        <AutoModeBar
          projectId="proj-1"
          projectRoot="/tmp/repo-a"
          agentAvailable={false}
          busy={false}
          steeringDraft="Check gradient clipping"
          steeringStatus={{ state: 'failed', message: 'Server busy' }}
          study={{
            id: 'study-1',
            title: 'LR Sweep',
            hypothesis: 'Test',
            mode: 'autonomous',
            status: 'active',
            budget_usage: { runs_used: 3, max_runs: 10, total_wall_time_sec: 125, max_total_wall_time_sec: 600 },
          }}
          readiness={{
            study_id: 'study-1',
            title: 'LR Sweep',
            mode: 'autonomous',
            study_status: 'active',
            readiness: 'ready',
            ready_for_auto_mode: true,
            approved: true,
            can_start_auto_mode: true,
            summary: { pass: 6, warn: 0, fail: 0 },
            configured_max_concurrent_runs: 2,
            effective_max_concurrent_runs: 1,
            checks: [],
            next_steps: [],
          }}
          slotPool={{
            mode: 'gpu',
            configured_max_concurrent_runs: 2,
            effective_max_concurrent_runs: 1,
            available_device_ids: ['0'],
            leased_device_ids: ['0'],
            free_device_ids: [],
            active_job_ids: ['job-1'],
            active_run_ids: ['run-live-1'],
            free_slots: 0,
          }}
          jobs={[
            {
              id: 'job-1',
              run_id: 'run-live-1',
              status: 'running',
              cancel_requested: false,
              device_ids: ['0'],
              telemetry: { last_gpu_util_pct: 84, peak_vram_mib: 4096 },
            },
          ]}
          autoMode={{
            study_id: 'study-1',
            state: 'running',
            running: true,
            paused: false,
            stopping: false,
            loop_active: true,
            adapter_name: 'mock',
            started_at: '2026-12-17T00:00:00Z',
            finished_at: null,
            last_stopped_reason: null,
            last_error: null,
            turns_executed: 2,
            queue_reason: 'Waiting for GPU 0',
          }}
          onSteeringDraftChange={() => {}}
          onStartAutoMode={async () => {}}
          onStopAutoMode={async () => {}}
          onPause={async () => {}}
          onSteer={async () => false}
          onResume={async () => {}}
          onCancelRun={async id => {
            cancelledId = id;
          }}
        />,
      );
    });

    const text = host.textContent ?? '';
    assert.match(text, /Budget runs: 3\/10/);
    assert.match(text, /Queued: Waiting for GPU 0/);
    assert.equal(host.querySelectorAll('.budget-usage progress').length, 2);
    assert.match(text, /GPU 0 leased/);
    assert.match(text, /GPU 84%/);
    assert.match(text, /VRAM 4096 MiB/);
    assert.match(text, /Detached jobs continue running independently/);
    assert.match(text, /Failed: Server busy/);

    const btn = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === label)!;
    // Stop Auto Mode remains enabled even when agentAvailable === false
    assert.equal(btn('Stop Auto Mode').disabled, false);

    // Cancel Run opens modal displaying exact Project, Study, Run identity & orphan boundary
    await act(async () => { btn('Cancel Run').click(); });
    const modalText = host.querySelector('[role="dialog"]')?.textContent ?? '';
    assert.match(modalText, /Project: \/tmp\/repo-a \(proj-1\)/);
    assert.match(modalText, /Study ID: study-1/);
    assert.match(modalText, /Run ID: run-live-1/);
    assert.match(modalText, /--orphan/);

    await act(async () => { btn('Request Run Cancellation').click(); });
    assert.equal(cancelledId, 'run-live-1');
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});

test('Sprint 16 UI (4): morning summary renders full metrics/caveats/honest missing state and apply reports actual returned branch and commit', async () => {
  const { dom, host } = setupDom();
  const { createRoot } = await import('react-dom/client');
  const { EvidenceAndDecision } = await import('../src/components/EvidenceAndDecision.js');
  const root = createRoot(host);

  const missingDecision: DecisionReportResponse = {
    report: {
      study_id: 'study-1',
      title: 'Empty Study',
      status: 'active',
      protocol_epoch: 1,
      runs_total: 1,
      runs_completed: 0,
      runs_failed: 1,
      runs_cancelled: 0,
      budget_used: { runs_used: 1, max_runs: 5, total_wall_time_sec: 15, max_total_wall_time_sec: 300 },
      baseline_run: null,
      recommended_run: null,
      comparison: null,
      review_patch_path: null,
      diff_stats: null,
      caveats: ['1 run(s) failed during the study.'],
      apply_command: null,
      markdown: '# Morning Report\nNo candidate.',
    },
    patch: null,
  };

  const fullDecision: DecisionReportResponse = {
    report: {
      study_id: 'study-1',
      title: 'LR Sweep',
      status: 'active',
      protocol_epoch: 2,
      runs_total: 4,
      runs_completed: 2,
      runs_failed: 1,
      runs_cancelled: 1,
      budget_used: { runs_used: 4, max_runs: 10, total_wall_time_sec: 180, max_total_wall_time_sec: 600 },
      baseline_run: {
        id: 'run-base',
        name: 'baseline',
        metric: 'accuracy',
        direction: 'maximize',
        value: 0.7,
        provenance: 'managed',
      },
      recommended_run: {
        id: 'run-win',
        name: 'winner',
        metric: 'accuracy',
        direction: 'maximize',
        value: 0.91,
        provenance: 'managed',
        delta_vs_baseline: 0.21,
      },
      comparison: {
        compatibility: 'comparable',
        comparability_tier: 'label_matched_budget_differs',
        warnings: ['Different evaluation step/budget across runs: 300 vs 500'],
        n: 1,
        paired: true,
        delta: 0.21,
        bootstrap_ci: null,
        probability_of_improvement: 1,
      },
      review_patch_path: null,
      diff_stats: { files_changed: 1, lines_added: 2, lines_removed: 1 },
      caveats: ['Comparison has n=1 replicate(s); consider multi-seed confirmation before merging.'],
      apply_command: 'mlctl study apply study-1 --run run-win',
      markdown: '# Morning Report',
    },
    patch: 'diff --git a/train.py b/train.py\n+LR = 0.005\n',
  };

  const preparedApply: PreparedApplyApprovalResponse = {
    approval_id: 'appr-apply-1',
    created_at: '2026-12-17T00:00:00Z',
    expires_at: new Date(Date.now() + 600_000).toISOString(),
    binding: {
      kind: 'apply_run',
      project_id: 'proj-1',
      project_root: '/tmp/repo-a',
      study_id: 'study-1',
      study_title: 'LR Sweep',
      run_id: 'run-win',
      run_name: 'winner',
      run_source_digest: '9'.repeat(64),
      protocol_epoch: 2,
      base_ref: 'mlstack/study-study-1-base',
      base_ref_sha: 'a'.repeat(40),
      worktree_branch: 'mlstack/run-run-win',
      run_branch_sha: 'b'.repeat(40),
      branch: 'mlstack/apply-run-win',
      patch_sha256: 'c'.repeat(64),
      files_changed: 1,
      lines_added: 2,
      lines_removed: 1,
      modified_files: ['train.py'],
    },
    patch: 'diff --git a/train.py b/train.py\n+LR = 0.005\n',
    prompt: 'Apply',
  };

  let comparedPair: [string, string] | null = null;
  try {
    // 1. Missing recommendation renders honest explanation without Apply button
    await act(async () => {
      root.render(
        <EvidenceAndDecision
          projectId="proj-1"
          studyId="study-1"
          selectedRunId={null}
          decision={missingDecision}
          busy={false}
          onPrepareApplyRun={async () => null}
          onApplyRun={async () => null}
        />,
      );
    });
    assert.match(host.textContent ?? '', /No recommendation yet/);
    assert.match(host.textContent ?? '', /1 failed/);
    assert.equal([...host.querySelectorAll('button')].some(b => b.textContent?.includes('Review Change')), false);

    // 2. Full recommendation distinguishes inspected vs recommended, links comparison, shows pinned candidate commit, and reports actual returned branch & commit
    const renderRecommendation = () => act(async () => {
      root.render(
        <EvidenceAndDecision
          projectId="proj-1"
          projectRoot="/tmp/repo-a"
          studyId="study-1"
          selectedRunId="run-other"
          decision={fullDecision}
          busy={false}
          onInspectRun={() => {}}
          onCompareRuns={(b, c) => {
            comparedPair = [b, c];
          }}
          onPrepareApplyRun={async () => preparedApply}
          onApplyRun={async () => ({ branch: 'mlstack/apply-run-win', commit: 'deadbeef1234567890abcdef1234567890abcdef' })}
        />,
      );
    });

    await renderRecommendation();
    assert.doesNotMatch(host.textContent ?? '', /Review Change/);
    assert.match(host.textContent ?? '', /Desktop.*--dialog/);
    Object.assign(dom.window, { mlstackDesktop: { getBootstrap: async () => ({ role: 'desktop-admin' }) } });
    await renderRecommendation();

    const text = host.textContent ?? '';
    assert.match(text, /2 completed/);
    assert.match(text, /1 failed/);
    assert.match(text, /1 cancelled/);
    assert.match(text, /epoch 2/);
    assert.match(text, /Inspected: run-other/);
    assert.match(text, /Recommended: run-win/);
    assert.match(text, /Observed pairwise win rate/);
    assert.match(host.querySelector('.decision-report .banner-warn')?.textContent ?? '', /300 vs 500/);
    assert.ok(text.indexOf('300 vs 500') < text.indexOf('Compare representative run'));
    assert.match(text, /CI omitted \(n < 5\)/);

    const btn = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === label)!;
    await act(async () => { btn('Compare representative run').click(); });
    assert.deepEqual(comparedPair, ['run-base', 'run-win']);

    const explanation = () => host.querySelector('.evidence-explainer')!.textContent!;
    assert.match(explanation(), /Baseline unknown · Candidate unknown/);
    assert.match(explanation(), /One matched seed/);
    assert.match(explanation(), /Requires at least two matched seed pairs/);
    const previousCandidate = fullDecision.report.recommended_run;
    fullDecision.report.recommended_run = null;
    await renderRecommendation();
    assert.match(explanation(), /No candidate recommended/);
    assert.doesNotMatch(explanation(), /Candidate unknown/);
    fullDecision.report.recommended_run = previousCandidate;
    const originalComparison = fullDecision.report.comparison;
    fullDecision.report.comparison = { ...originalComparison!, n: 8, paired: false,
      bootstrap_ci: { lower: 0, upper: 0.45, level: 0.9 } };
    await renderRecommendation();
    assert.match(explanation(), /unpaired/);
    assert.match(explanation(), /90% bootstrap interval.*includes zero/);
    fullDecision.report.comparison = originalComparison;
    const command = fullDecision.report.apply_command;
    fullDecision.report.apply_command = null;
    await renderRecommendation();
    assert.equal(btn('Review Change (run-win)'), undefined);
    fullDecision.report.apply_command = command;
    await renderRecommendation();
    const validUntil = preparedApply.expires_at;
    preparedApply.expires_at = new Date(Date.now() - 1000).toISOString();
    await act(async () => { btn('Review Change (run-win)').click(); });
    assert.ok(btn('Confirm & Apply to Branch').disabled);
    assert.match(host.textContent!, /review has expired/);
    await act(async () => { btn('Cancel').click(); });
    preparedApply.expires_at = validUntil;
    await act(async () => { btn('Review Change (run-win)').click(); });
    const modalText = host.querySelector('[role="dialog"]')?.textContent ?? '';
    assert.match(modalText, /Destination Branch: mlstack\/apply-run-win/);
    assert.match(modalText, new RegExp('Pinned Candidate Commit: mlstack/run-run-win \\(' + 'b'.repeat(40) + '\\)'));
    assert.match(modalText, /Main branch, HEAD, index & working tree: UNTOUCHED/);

    await act(async () => { btn('Confirm & Apply to Branch').click(); });
    assert.match(host.textContent ?? '', /mlstack\/apply-run-win/);
    assert.match(host.textContent ?? '', /deadbeef1234/);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});

test('ReadinessCard and EvidenceAndDecision surface per-panel errors with retry and keep last good data', async () => {
  const { dom, host } = setupDom();
  const { createRoot } = await import('react-dom/client');
  const { ReadinessCard } = await import('../src/components/ReadinessCard.js');
  const { EvidenceAndDecision } = await import('../src/components/EvidenceAndDecision.js');
  const { RunEvidence } = await import('../src/components/RunEvidence.js');
  const root = createRoot(host);

  const study: StudySummary = {
    id: 'study-err',
    title: 'Error Handling Study',
    hypothesis: 'Verify request errors never look like empty state',
    mode: 'interactive',
    status: 'active',
    protocol_epoch: 1,
    root_run_id: null,
  };

  const goodReadiness: StudyReadinessReport = {
    study_id: 'study-err',
    title: 'Error Handling Study',
    mode: 'interactive',
    study_status: 'active',
    readiness: 'ready',
    ready_for_auto_mode: true,
    approved: true,
    can_start_auto_mode: true,
    summary: { pass: 4, warn: 0, fail: 0 },
    configured_max_concurrent_runs: 1,
    effective_max_concurrent_runs: 1,
    checks: [],
    next_steps: [],
  };

  const goodDecision: DecisionReportResponse = {
    report: {
      study_id: 'study-err',
      title: 'Error Handling Study',
      status: 'active',
      protocol_epoch: 1,
      runs_total: 3,
      runs_completed: 2,
      runs_failed: 1,
      runs_cancelled: 0,
      baseline_run: null,
      recommended_run: null,
      comparison: null,
      caveats: [],
      review_patch_path: null,
      diff_stats: null,
      apply_command: null,
      markdown: '# Summary',
    },
    patch: null,
  };

  let readinessRetries = 0;
  let decisionRetries = 0;
  let fullDiffClicks = 0;

  try {
    // 1. Readiness failure with no cached data -> shows error + Retry, NOT "Select or create a study"
    await act(async () => {
      root.render(
        <ReadinessCard
          study={study}
          readiness={null}
          readinessError="HTTP 503: daemon overloaded"
          onRetryReadiness={() => { readinessRetries += 1; }}
          busy={false}
          onPrepareApproveStudy={async () => null}
          onApproveStudy={async () => {}}
          onPrepareApproveUnlock={async () => null}
          onApproveUnlock={async () => {}}
          onRejectUnlock={async () => {}}
        />,
      );
    });
    assert.match(host.textContent ?? '', /Failed to load study readiness: HTTP 503: daemon overloaded/);
    assert.doesNotMatch(host.textContent ?? '', /Select or create a study/);
    const retryReadinessBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Retry readiness')!;
    assert.ok(retryReadinessBtn);
    await act(async () => { retryReadinessBtn.click(); });
    assert.equal(readinessRetries, 1);

    // 2. Readiness refresh failure WITH cached data -> keeps last good data + inline retry banner
    await act(async () => {
      root.render(
        <ReadinessCard
          study={study}
          readiness={goodReadiness}
          readinessError="Network timeout"
          onRetryReadiness={() => { readinessRetries += 1; }}
          busy={false}
          onPrepareApproveStudy={async () => null}
          onApproveStudy={async () => {}}
          onPrepareApproveUnlock={async () => null}
          onApproveUnlock={async () => {}}
          onRejectUnlock={async () => {}}
        />,
      );
    });
    assert.match(host.textContent ?? '', /4 pass/);
    assert.match(host.textContent ?? '', /Showing last loaded readiness — Network timeout/);

    // 3. Decision failure with no cached data -> shows error + Retry, NOT "No decision report available yet"
    await act(async () => {
      root.render(
        <EvidenceAndDecision
          studyId="study-err"
          selectedRunId={null}
          decision={null}
          decisionError="HTTP 500: ledger busy"
          onRefreshDecision={() => { decisionRetries += 1; }}
          busy={false}
          onPrepareApplyRun={async () => null}
          onApplyRun={async () => null}
        />,
      );
    });
    assert.match(host.textContent ?? '', /Failed to load decision report: HTTP 500: ledger busy/);
    assert.doesNotMatch(host.textContent ?? '', /No decision report available yet/);
    const retryDecBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Retry summary')!;
    assert.ok(retryDecBtn);
    await act(async () => { retryDecBtn.click(); });
    assert.equal(decisionRetries, 1);

    // 4. Decision refresh failure WITH cached data -> keeps last good summary + inline retry banner
    await act(async () => {
      root.render(
        <EvidenceAndDecision
          studyId="study-err"
          selectedRunId={null}
          decision={goodDecision}
          decisionError="Temporary disconnect"
          onRefreshDecision={() => { decisionRetries += 1; }}
          busy={false}
          onPrepareApplyRun={async () => null}
          onApplyRun={async () => null}
        />,
      );
    });
    assert.match(host.textContent ?? '', /2 completed/);
    assert.match(host.textContent ?? '', /Showing last loaded summary — Temporary disconnect/);

    // 5. Run Diff surfaces patch_truncated and offers Load full patch button
    await act(async () => {
      root.render(
        <RunEvidence
          runId="run-big"
          tab="diff"
          metrics={null}
          evidence={{
            diff: {
              run_id: 'run-big',
              parent_run_id: null,
              worktree_branch: null,
              diff_stats: { files_changed: 1, lines_added: 5000, lines_removed: 1 },
              mutable_diff: null,
              patch: 'diff --git a/train.py b/train.py\n--- a/train.py\n+++ b/train.py\n@@ -1 +1 @@\n-a\n+b\n',
              patch_truncated: true,
              patch_bytes: 400_000,
              patch_returned_bytes: 262_144,
            },
            logs: null,
            loading: false,
            diffError: null,
            logsError: null,
          }}
          onLoadFullDiff={() => { fullDiffClicks += 1; }}
          onTabChange={() => {}}
          onRefresh={() => {}}
        />,
      );
    });
    assert.match(host.textContent ?? '', /patch truncated/i);
    assert.match(host.textContent ?? '', /262,144/);
    const loadFullBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Load full patch')!;
    assert.ok(loadFullBtn);
    await act(async () => { loadFullBtn.click(); });
    assert.equal(fullDiffClicks, 1);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});
