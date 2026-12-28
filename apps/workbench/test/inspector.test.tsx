import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { act } from 'react';
import { ExperimentInspector } from '../src/components/ExperimentInspector.js';
import {
  AsyncEpochGuard,
  beginComparisonLoad,
  beginRunDetailLoad,
  commitComparisonResult,
  commitRunDetailError,
  commitRunDetailResult,
  createEmptyComparisonState,
  createEmptyRunDetailState,
  LIVE_RUN_MAX_CONSECUTIVE_ERRORS,
  resolveRunDetailForSelection,
  shouldPollRunDetail,
} from '../src/state.js';
import type { ComparisonResponse, RunDetailResponse, RunListItem } from '../src/types.js';

function makeDetail(overrides: Partial<RunDetailResponse> = {}): RunDetailResponse {
  return {
    run: {
      id: 'run-1',
      study_id: 'study-1',
      kind: 'managed',
      evidence_provenance: 'managed',
      spec: {
        name: 'baseline',
        command: ['python', 'train.py'],
        metric: 'val_loss',
        direction: 'minimize',
        protocol: { dataset: 'tiny', split: 'val', evaluation: 'loss' },
        seed: 42,
      },
      provenance: {
        source_digest: 'a'.repeat(64),
        files: ['train.py'],
        git_commit: '1234567890abcdef1234567890abcdef12345678',
        git_dirty: false,
        platform: 'linux',
        captured_at: '2026-12-16T00:00:00Z',
      },
      status: 'completed',
      ingestion: 'complete',
      ingestion_error: null,
      created_at: '2026-12-16T00:00:00Z',
      protocol_epoch: 1,
      checkpoints: [],
    },
    job: {
      id: 'job-1',
      run_id: 'run-1',
      status: 'exited',
      created_at: '2026-12-16T00:00:00Z',
      started_at: '2026-12-16T00:00:01Z',
      finished_at: '2026-12-16T00:00:10Z',
      heartbeat_at: '2026-12-16T00:00:10Z',
      exit_code: 0,
      signal: null,
      reason: null,
      cancel_requested: false,
      device_ids: ['0'],
      telemetry: {
        samples: 4,
        peak_vram_mib: 512,
        total_vram_mib: 8192,
        mean_gpu_util_pct: 64.5,
        last_gpu_util_pct: 70,
        steps_per_sec: 12.5,
        wall_time_sec: 9.2,
        captured_at: '2026-12-16T00:00:10Z',
      },
      watchdog_trigger: null,
    },
    metrics: [{ name: 'val_loss', step: 100, value: 1.25 }],
    live: false,
    captured_files: [{ path: 'metrics.snapshot.json', role: 'metrics', size_bytes: 256, sha256: 'b'.repeat(64) }],
    watchdog_events: [],
    ...overrides,
  };
}

function makeRunItem(overrides: Partial<RunListItem> = {}): RunListItem {
  return {
    id: 'run-1',
    study_id: 'study-1',
    parent_run_id: null,
    name: 'baseline',
    status: 'completed',
    protocol_epoch: 1,
    metric: 'val_loss',
    direction: 'minimize',
    protocol: { dataset: 'tiny', split: 'val', evaluation: 'loss' },
    evidence_provenance: 'managed',
    final_metric: { name: 'val_loss', step: 100, value: 1.25 },
    worktree_branch: null,
    diff_stats: null,
    ingestion: 'complete',
    ...overrides,
  };
}

test('final-only, genuine zero, ingestion error, and failed/missing-telemetry runs render distinctly', async () => {
  const { window } = new JSDOM('<main></main>');
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const { createRoot } = await import('react-dom/client');
  const host = document.querySelector('main')!;
  const root = createRoot(host);

  const renderInspector = async (detail: RunDetailResponse, runs: RunListItem[], comparison?: ComparisonResponse) => {
    await act(async () => {
      root.render(
        <ExperimentInspector
          studyId="study-1"
          runs={runs}
          selectedRunId={detail.run.id}
          baselineRunId="run-1"
          recommendedRunId="run-2"
          runDetailState={{
            owner: { projectId: 'proj-a', studyId: 'study-1', runId: detail.run.id },
            loading: false,
            refreshing: false,
            detail,
            error: null,
            consecutiveErrors: 0,
            pollingPaused: false,
          }}
          comparisonState={
            comparison
              ? {
                  owner: {
                    projectId: 'proj-a',
                    studyId: 'study-1',
                    baselineIds: ['run-1'],
                    candidateIds: ['run-2'],
                    aggregation: 'final',
                  },
                  loading: false,
                  result: comparison,
                  error: null,
                }
              : createEmptyComparisonState()
          }
          compareBaselineId="run-1"
          compareCandidateId="run-2"
          compareAggregation="final"
          onSelectRun={() => {}}
          onRefreshRun={() => {}}
          onCompareBaselineChange={() => {}}
          onCompareCandidateChange={() => {}}
          onCompareAggregationChange={() => {}}
          onRunCompare={() => {}}
        />,
      );
    });
  };

  try {
    // 1. Final-only run: single observation, zero fabricated polyline.
    await renderInspector(makeDetail({
      watchdog_events: [
        { seq: 2, type: 'checkpoint_saved', aggregate_id: 'run-1', created_at: '2026-12-16T00:00:05Z', step: 100 },
      ],
    }), [
      makeRunItem({ split_digest: 'known-split' }),
      makeRunItem({ id: 'run-2', name: 'Candidate', final_metric: null, final_value: 0 }),
      makeRunItem({ id: 'other-epoch', name: 'Old run', protocol_epoch: 2 }),
      makeRunItem({ id: 'other-split', name: 'Test split', protocol: { dataset: 'tiny', split: 'test', evaluation: 'loss' } }),
      makeRunItem({ id: 'other-eval', name: 'Other evaluation', protocol: { dataset: 'tiny', split: 'val', evaluation: 'weighted loss' } }),
      makeRunItem({ id: 'other-digest', name: 'Other split contents', split_digest: 'changed-split' }),
      makeRunItem({ id: 'unknown-split', name: 'Unknown split', protocol: { dataset: 'tiny', split: null, evaluation: 'loss' } }),
      makeRunItem({ id: 'unknown-protocol', name: 'Unknown protocol', protocol: undefined }),
    ]);
    const [baselineRow, candidateRow, oldRow, ...incompatibleRows] = [...host.querySelectorAll('.run-list-row')];
    assert.equal(baselineRow?.getAttribute('aria-current'), 'true');
    assert.match(baselineRow?.textContent ?? '', /baseline.*completed.*Baseline.*val_loss=1.25/);
    assert.doesNotMatch(baselineRow?.textContent ?? '', /run-1|managed|ep 1|Inspected|Cmp:|@100/);
    assert.match(candidateRow?.textContent ?? '', /Candidate.*Recommended.*val_loss=0.*-1.25 vs baseline/);
    assert.doesNotMatch(oldRow?.textContent ?? '', /vs baseline/);
    assert.equal(incompatibleRows.length, 5);
    for (const row of incompatibleRows) {
      assert.match(row.textContent ?? '', /val_loss=1.25/);
      assert.doesNotMatch(row.textContent ?? '', /vs baseline/);
    }
    const details = host.querySelector<HTMLDetailsElement>('.run-details')!;
    assert.equal(details.open, false);
    const observation = host.querySelector('[data-testid="single-observation"]')!;
    assert.ok(observation.compareDocumentPosition(details) & window.Node.DOCUMENT_POSITION_FOLLOWING);
    await act(async () => { details.querySelector('summary')!.click(); });
    assert.equal(details.open, true);
    for (const label of ['Run ID: run-1', 'Provenance: managed', 'GPU [0]', 'exit 0', 'Metric ingestion', 'Not published', 'Checkpoint saved']) {
      assert.ok(details.textContent?.includes(label), label);
    }
    assert.doesNotMatch(host.querySelector('.inspector-detail')?.textContent ?? '', /Watchdog Events/);
    await act(async () => { details.querySelector('summary')!.click(); });
    assert.ok(host.querySelector('[data-testid="single-observation"]'));
    assert.equal(Boolean(host.querySelector('[data-testid="run-measurements-chart"]')), false);
    assert.match(host.textContent!, /1 recorded measurement at step 100/);
    assert.match(host.textContent!, /metrics\.snapshot\.json/);
    assert.match(host.textContent!, /bbbbbbbbbbbb/);

    // 2. Genuine zero at step 0: rendered as 0, not unavailable.
    const zeroDetail = makeDetail({
      metrics: [{ name: 'val_loss', step: 0, value: 0 }],
    });
    await renderInspector(zeroDetail, [makeRunItem({ final_metric: { name: 'val_loss', step: 0, value: 0 } })]);
    assert.ok(host.querySelector('[data-testid="single-observation"]'));
    assert.match(host.textContent!, /val_loss = 0/);
    assert.match(host.textContent!, /step 0/);
    assert.equal(Boolean(host.querySelector('[data-testid="metrics-unavailable-state"]')), false);

    // 3. Streaming irregular steps (0, 5, 17): actual training step ticks rendered.
    const streamingDetail = makeDetail({
      run: { ...makeDetail().run, status: 'active', ingestion: 'pending' },
      metrics: [
        { name: 'val_loss', step: 0, value: 2.5 },
        { name: 'val_loss', step: 5, value: 1.9 },
        { name: 'val_loss', step: 17, value: 1.4 },
      ],
      live: true,
    });
    await renderInspector(streamingDetail, [makeRunItem({ status: 'active' })]);
    const svg = host.querySelector('[data-testid="run-measurements-chart"]');
    assert.ok(svg);
    assert.equal(svg.querySelectorAll('circle').length, 3);
    assert.match(svg.textContent!, /0/);
    assert.match(svg.textContent!, /5/);
    assert.match(svg.textContent!, /17/);
    assert.match(host.textContent!, /Live \(2s\)/);
    assert.equal(Boolean(svg.closest('details')), false);

    assert.equal(svg.getAttribute('aria-label'), 'val_loss by training step');
    assert.ok(host.querySelector('.run-workspace .run-browser .run-list'));
    assert.ok(host.querySelector('.run-inspection .run-heading .selected-run'));
    assert.ok(host.querySelector('.metric-latest')?.nextElementSibling === svg);
    await renderInspector({ ...streamingDetail, step_provenance: 'observation_order' }, [makeRunItem()]);
    assert.equal(host.querySelector('.chart-svg')?.getAttribute('aria-label'), 'val_loss by observation index');

    // 4. Ingestion error remains distinguishable from process completion.
    const errDetail = makeDetail({
      run: { ...makeDetail().run, status: 'completed', ingestion: 'error', ingestion_error: 'Malformed JSONL at line 4' },
      metrics: [],
      metric_error: 'Could not read stored points',
    });
    await renderInspector(errDetail, [makeRunItem({ ingestion: 'error' })]);
    const metricsError = host.querySelector('[data-testid="metrics-error-state"]')!;
    assert.equal(Boolean(metricsError.closest('details')), false);
    assert.match(metricsError.textContent ?? '', /Ingestion error.*Malformed JSONL at line 4.*Metric read error.*Could not read stored points/);
    assert.match(host.querySelector('.run-list-row')?.textContent ?? '', /metrics error/);
    assert.match(host.textContent!, /Malformed JSONL at line 4/);

    // 5. Failed process with missing telemetry & watchdog trigger + checkpoint.
    const failedDetail = makeDetail({
      run: {
        ...makeDetail().run,
        status: 'failed',
        ingestion: 'not_available',
        capture_error: 'Could not capture output',
        mlflow_error: 'MLflow rejected the run',
        sink_status: { trackio: { status: 'error', updated_at: '2026-12-16T00:00:00Z', error: 'Trackio is offline' } },
        checkpoints: [{ run_id: 'run-1', step: 12, path: '.mlstack/runs/run-1/ckpt.pt', sha256: 'c'.repeat(64) }],
      },
      job: {
        ...makeDetail().job!,
        status: 'failed',
        exit_code: 1,
        reason: 'NaN detected',
        telemetry: null,
        watchdog_trigger: { tier: 1, code: 'nan_inf', reason: 'Non-finite loss at step 12', triggered_at: '2026-12-16T00:00:05Z' },
      },
      metrics: [],
      capture_manifest_error: 'Could not read the manifest',
      watchdog_events: [
        { seq: 9, type: 'watchdog.triggered', aggregate_id: 'run-1', created_at: '2026-12-16T00:00:05Z', code: 'nan_inf', reason: 'Non-finite loss at step 12' },
      ],
    });
    await renderInspector(failedDetail, [makeRunItem({ status: 'failed', ingestion: 'not_available' })]);
    assert.ok(host.querySelector('[data-testid="metrics-unavailable-state"]'));
    assert.match(host.textContent!, /No CPU\/GPU telemetry samples recorded/);
    assert.match(host.textContent!, /exit 1/);
    assert.match(host.textContent!, /nan_inf/);
    assert.match(host.textContent!, /cccccccccccc/);
    const exceptions = [...host.querySelectorAll('.inspector-detail .check-item')]
      .filter(item => !item.closest('details'));
    for (const message of ['NaN detected', 'Could not capture output', 'Could not read the manifest',
      'MLflow rejected the run', 'Trackio is offline', 'Non-finite loss at step 12']) {
      assert.ok(exceptions.some(item => item.textContent?.includes(message)), message);
    }

    // 6. Comparison with insufficient seeds surfaces ci_omitted_reason and incompatible reasons honestly.
    const cmp: ComparisonResponse = {
      compatibility: 'comparable',
      comparability_tier: 'strict_matched',
      warnings: ['Single-seed comparison only'],
      reasons: [],
      metric: 'val_loss',
      direction: 'minimize',
      protocol_epoch: 1,
      aggregation_point: 'final',
      paired: true,
      n_baseline: 1,
      n_candidate: 1,
      n: 1,
      rng_seed: 42,
      baseline_values: [{ run_id: 'run-1', seed: 42, value: 1.5 }],
      candidate_values: [{ run_id: 'run-2', seed: 42, value: 1.2 }],
      baseline_mean: 1.5,
      candidate_mean: 1.2,
      delta: -0.3,
      probability_of_improvement: null,
      paired_permutation_p_value: null,
      bootstrap_ci: null,
      ci_omitted_reason: 'Bootstrap CI requires at least 5 paired seeds (n=1)',
      tie_breaker_diff: {
        run_id: 'run-2',
        parent_run_id: 'run-1',
        lines_added: 3,
        lines_removed: 1,
        files_changed: 1,
        mutable_paths_only: true,
      },
    };
    await renderInspector(makeDetail(), [makeRunItem(), makeRunItem({ id: 'run-2', name: 'cand' })], cmp);
    const cmpEl = host.querySelector('[data-testid="comparison-result"]');
    assert.ok(cmpEl);
    assert.match(cmpEl.textContent!, /Bootstrap CI requires at least 5 paired seeds/);
    assert.deepEqual([...cmpEl.querySelectorAll('.comparison-values dd:first-of-type')].map(el => el.textContent),
      ['1.5', '1.2', '-0.3']);
    assert.match(cmpEl.textContent!, /Lower is better/);
    assert.match(cmpEl.textContent!, /1 file \(\+3\/-1\)/);
  } finally {
    await act(async () => root.unmount());
    window.close();
  }
});

test('scoped run detail and comparison reject late responses across identical IDs in different projects and bound retries', () => {
  const guard = new AsyncEpochGuard();
  const reqA = guard.begin('runDetail');

  // Late response from project A arriving after switching to project B with identical study-1 / run-1 IDs.
  const rejected = commitRunDetailResult({
    currentProjectId: 'proj-b',
    currentStudyId: 'study-1',
    currentRunId: 'run-1',
    originProjectId: 'proj-a',
    originStudyId: 'study-1',
    targetRunId: 'run-1',
    requestToken: reqA.token,
    currentToken: guard.current('runDetail'),
    detail: makeDetail(),
  });
  assert.equal(rejected, null);

  // Matching project/study/run commits cleanly.
  const accepted = commitRunDetailResult({
    currentProjectId: 'proj-a',
    currentStudyId: 'study-1',
    currentRunId: 'run-1',
    originProjectId: 'proj-a',
    originStudyId: 'study-1',
    targetRunId: 'run-1',
    requestToken: reqA.token,
    currentToken: guard.current('runDetail'),
    detail: makeDetail({ live: true }),
  });
  assert.ok(accepted);
  assert.equal(accepted.detail?.run.id, 'run-1');

  // Resolving under proj-b with identical study-1/run-1 never exposes proj-a's detail.
  const resolvedUnderB = resolveRunDetailForSelection(accepted, 'proj-b', 'study-1', 'run-1');
  assert.equal(resolvedUnderB.detail, null);
  assert.equal(resolvedUnderB.loading, true);

  // Bounded live-refresh retry cap.
  assert.equal(
    shouldPollRunDetail({ panelVisible: true, pageVisible: true, detail: accepted.detail, consecutiveErrors: 0 }),
    true,
  );
  assert.equal(
    shouldPollRunDetail({ panelVisible: false, pageVisible: true, detail: accepted.detail, consecutiveErrors: 0 }),
    false,
  );
  assert.equal(
    shouldPollRunDetail({ panelVisible: true, pageVisible: false, detail: accepted.detail, consecutiveErrors: 0 }),
    false,
  );

  let state = beginRunDetailLoad(accepted, { projectId: 'proj-a', studyId: 'study-1', runId: 'run-1' }, true);
  for (let i = 0; i < LIVE_RUN_MAX_CONSECUTIVE_ERRORS; i++) {
    const next = commitRunDetailError({
      prev: state,
      currentProjectId: 'proj-a',
      currentStudyId: 'study-1',
      currentRunId: 'run-1',
      originProjectId: 'proj-a',
      originStudyId: 'study-1',
      targetRunId: 'run-1',
      requestToken: reqA.token,
      currentToken: guard.current('runDetail'),
      error: 'transient',
    });
    assert.ok(next);
    state = next;
  }
  assert.equal(state.pollingPaused, true);
  assert.equal(
    shouldPollRunDetail({
      panelVisible: true,
      pageVisible: true,
      detail: state.detail,
      consecutiveErrors: state.consecutiveErrors,
    }),
    false,
  );

  // Terminal detail ceases polling immediately.
  const terminal = makeDetail({ live: false });
  assert.equal(
    shouldPollRunDetail({ panelVisible: true, pageVisible: true, detail: terminal, consecutiveErrors: 0 }),
    false,
  );

  // Comparison rejects late result after project switch with identical run IDs.
  const cmpReq = guard.begin('compare');
  const ownerA = {
    projectId: 'proj-a',
    studyId: 'study-1',
    baselineIds: ['run-1'],
    candidateIds: ['run-2'],
    aggregation: 'final' as const,
  };
  const ownerB = { ...ownerA, projectId: 'proj-b' };
  assert.equal(beginComparisonLoad(ownerA).loading, true);
  const lateCmp = commitComparisonResult({
    currentOwner: ownerB,
    originOwner: ownerA,
    requestToken: cmpReq.token,
    currentToken: guard.current('compare'),
    result: null,
    error: 'stale error from proj-a',
  });
  assert.equal(lateCmp, null);
  assert.equal(createEmptyRunDetailState().detail, null);
});

test('Version A Experiment Inspector streams sparse steps without overlapping polls, stops on terminal, and never cancels jobs on close', async () => {
  const { window } = new JSDOM('<main></main>', { url: 'http://127.0.0.1:4173/' });
  class MockEventSource {
    static instances: MockEventSource[] = [];
    listeners = new Map<string, Array<(ev: MessageEvent) => void>>();
    closed = false;
    constructor(public url: string) {
      MockEventSource.instances.push(this);
    }
    addEventListener(type: string, fn: (ev: MessageEvent) => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    emit(type: string, data: unknown) {
      for (const fn of this.listeners.get(type) ?? []) {
        fn({ data: JSON.stringify(data) } as MessageEvent);
      }
    }
    close() {
      this.closed = true;
    }
  }

  // Deterministic fake timer queue for polling checks without real sleeps.
  const originalSetTimeout = window.setTimeout;
  const originalClearTimeout = window.clearTimeout;
  const scheduledPolls: Array<{ id: number; fn: () => void; ms: number; cleared: boolean }> = [];
  let nextTimerId = 1000;
  window.setTimeout = ((fn: () => void, ms?: number) => {
    if (ms === 2000) {
      const entry = { id: ++nextTimerId, fn, ms, cleared: false };
      scheduledPolls.push(entry);
      return entry.id;
    }
    return originalSetTimeout(fn, ms);
  }) as unknown as typeof window.setTimeout;
  window.clearTimeout = ((id?: number) => {
    const found = scheduledPolls.find(p => p.id === id);
    if (found) found.cleared = true;
    else originalClearTimeout(id);
  }) as typeof window.clearTimeout;

  class MockResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Object.assign(globalThis, {
    window,
    document: window.document,
    location: window.location,
    EventSource: MockEventSource,
    ResizeObserver: MockResizeObserver,
    MutationObserver: window.MutationObserver,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 0; },
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const { createRoot } = await import('react-dom/client');
  const { App } = await import('../src/App.js');
  const host = document.querySelector('main')!;
  const root = createRoot(host);

  let detailCalls = 0;
  let inFlightDetails = 0;
  let maxConcurrentDetails = 0;
  let cancelCalls = 0;
  let releaseSecondDetail: (() => void) | null = null;
  const originalFetch = globalThis.fetch;

  const detailStages: RunDetailResponse[] = [
    makeDetail({
      run: { ...makeDetail().run, status: 'active', ingestion: 'pending' },
      metrics: [{ name: 'val_loss', step: 0, value: 0 }],
      live: true,
    }),
    makeDetail({
      run: { ...makeDetail().run, status: 'active', ingestion: 'pending' },
      metrics: [
        { name: 'val_loss', step: 0, value: 0 },
        { name: 'val_loss', step: 5, value: 1.8 },
      ],
      live: true,
    }),
    makeDetail({
      run: { ...makeDetail().run, status: 'completed', ingestion: 'complete' },
      metrics: [
        { name: 'val_loss', step: 0, value: 0 },
        { name: 'val_loss', step: 5, value: 1.8 },
        { name: 'val_loss', step: 17, value: 1.2 },
      ],
      live: false,
    }),
  ];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/cancel')) {
      cancelCalls += 1;
      return Response.json({ cancelled: true });
    }
    if (url === '/api/projects') {
      return Response.json({
        launch: 'proj-a',
        access: 'tok',
        projects: [{ id: 'proj-a', root: '/tmp/proj-a', online: true }],
      });
    }
    if (url.endsWith('/overview')) {
      return Response.json({
        project_id: 'proj-a',
        initialized: true,
        studies: [{ id: 'study-1', title: 'Study 1', active: true, coordinator: null, review: null, baseline: 'run-1' }],
        threads: [{ id: 't-1', study_id: 'study-1', title: 'Main thread', archived: false, responding: false }],
      });
    }
    if (url.endsWith('/threads/t-1')) {
      return Response.json({
        id: 't-1',
        project_id: 'proj-a',
        study_id: 'study-1',
        title: 'Main thread',
        archived: false,
        draft: '',
        mode: 'discuss',
        unsaved: false,
        messages: [],
      });
    }
    if (url.endsWith('/health')) {
      return Response.json({ ok: true, project: '/tmp/proj-a', acp_mode: 'mock', acp_detail: 'mock', acp_available: true, version: '1.2.0' });
    }
    if (url.endsWith('/status?study=study-1')) {
      return Response.json({
        project: '/tmp/proj-a',
        read_only_wal: true,
        studies: [{ id: 'study-1', title: 'Study 1', hypothesis: 'H', mode: 'interactive', status: 'active', protocol_epoch: 1, root_run_id: 'run-1' }],
        runs_count: 1,
        active_runs: ['run-1'],
        slot_pool: { mode: 'cpu', configured_max_concurrent_runs: 1, effective_max_concurrent_runs: 1, available_device_ids: [], leased_device_ids: [], free_device_ids: [], active_job_ids: [], active_run_ids: ['run-1'], free_slots: 0 },
        jobs: [],
        auto_mode: {},
      });
    }
    if (url.includes('/runs?') || url.endsWith('/runs')) {
      return Response.json({ total: 1, runs: [makeRunItem({ status: 'active', final_metric: { name: 'val_loss', step: 0, value: 0 } })] });
    }
    if (url.includes('/runs/run-1/diff')) {
      return Response.json({ run_id: 'run-1', parent_run_id: null, worktree_branch: null, diff_stats: null, mutable_diff: null, patch: null });
    }
    if (url.includes('/runs/run-1/logs')) {
      return Response.json({ run_id: 'run-1', status: 'active', stdout: { text: 'step 0' }, stderr: { text: '' } });
    }
    if (url.includes('/runs/run-1')) {
      const idx = Math.min(detailCalls, detailStages.length - 1);
      detailCalls += 1;
      inFlightDetails += 1;
      maxConcurrentDetails = Math.max(maxConcurrentDetails, inFlightDetails);
      try {
        if (idx === 1) {
          await new Promise<void>((resolve, reject) => {
            releaseSecondDetail = resolve;
            init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
          });
        }
        return Response.json(detailStages[idx]);
      } finally {
        inFlightDetails -= 1;
      }
    }
    if (url.includes('/tree')) return Response.json({ study_id: 'study-1', tree: [] });
    if (url.includes('/report-data')) return Response.json({ report: { study_id: 'study-1', metric: 'val_loss', direction: 'minimize', current_epoch: 1, epochs: [], runs: [] }, jobs: [] });
    if (url.includes('/decision')) return new Response(JSON.stringify({ error: 'none' }), { status: 404 });
    if (url.includes('/readiness')) return new Response(JSON.stringify({ error: 'none' }), { status: 404 });
    if (url.includes('/navigation')) return Response.json({});
    return Response.json({});
  }) as typeof globalThis.fetch;

  const clickButton = async (matcher: (btn: HTMLButtonElement) => boolean, label: string) => {
    await act(async () => {
      const btn = [...host.querySelectorAll('button')].find(matcher);
      assert.ok(btn, `Expected button: ${label}`);
      btn.click();
    });
  };

  try {
    await act(async () => { root.render(<App />); });
    await act(async () => { await Promise.resolve(); });

    // Open Monitor view and select run-1.
    await clickButton(b => b.textContent?.trim() === 'Monitor', 'Monitor');
    await clickButton(b => Boolean(b.classList.contains('run-list-row')), 'run-1 row');

    // Stage 0 arrived: genuine zero at step 0, 1 poll scheduled.
    assert.equal(detailCalls, 1);
    assert.equal(maxConcurrentDetails, 1);
    assert.match(host.textContent!, /val_loss = 0/);
    assert.equal(scheduledPolls.filter(p => !p.cleared).length, 1);

    // Trigger poll 1 (stage 1 is delayed); verify SSE reconnect while in-flight does NOT overlap.
    const poll1 = scheduledPolls.find(p => !p.cleared)!;
    await act(async () => { poll1.cleared = true; poll1.fn(); });
    assert.equal(detailCalls, 2);
    assert.equal(inFlightDetails, 1);
    await act(async () => {
      MockEventSource.instances.at(-1)?.emit('connected', {});
    });
    assert.equal(detailCalls, 2, 'Reconnect during in-flight detail read must not overlap');
    assert.equal(maxConcurrentDetails, 1);

    // Release stage 1: 2 sparse steps (0, 5) rendered and next poll scheduled.
    await act(async () => { releaseSecondDetail?.(); });
    assert.match(host.textContent!, /2 samples/);
    const poll2 = scheduledPolls.find(p => !p.cleared);
    assert.ok(poll2, 'Expected next poll scheduled after stage 1');

    // Trigger poll 2 -> stage 2 is terminal (live: false): 3 steps (0, 5, 17) remain visible and NO further poll is scheduled.
    await act(async () => { poll2.cleared = true; poll2.fn(); });
    assert.equal(detailCalls, 3);
    assert.match(host.textContent!, /3 samples/);
    assert.equal(scheduledPolls.filter(p => !p.cleared).length, 0, 'Polling must cease after terminal response');

    // Reselecting the current thread returns to the mounted composer without cancelling the job.
    const composer = host.querySelector('.main-grid:not(.study-main)')!;
    assert.ok(composer.hasAttribute('hidden'));
    await clickButton(b => b.matches('.entry[aria-current="true"]'), 'current conversation');
    assert.equal(host.querySelector('.main-grid'), composer);
    assert.equal(composer.hasAttribute('hidden'), false);
    assert.equal(cancelCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    await act(async () => root.unmount());
    window.close();
  }
});

test('transient polling failure retries and recovers, 3 consecutive failures pause polling, SSE respects hidden/terminal, and empty patch with mutable_diff renders safely', async () => {
  const { window } = new JSDOM('<main></main>', { url: 'http://127.0.0.1:4173/' });
  class MockEventSource {
    static instances: MockEventSource[] = [];
    listeners = new Map<string, Array<(ev: MessageEvent) => void>>();
    constructor(public url: string) {
      MockEventSource.instances.push(this);
    }
    addEventListener(type: string, fn: (ev: MessageEvent) => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    emit(type: string, data: unknown) {
      for (const fn of this.listeners.get(type) ?? []) {
        fn({ data: JSON.stringify(data) } as MessageEvent);
      }
    }
    close() {}
  }

  let visibility: DocumentVisibilityState = 'visible';
  Object.defineProperty(window.document, 'visibilityState', {
    configurable: true,
    get: () => visibility,
  });

  const originalSetTimeout = window.setTimeout;
  const originalClearTimeout = window.clearTimeout;
  const scheduledPolls: Array<{ id: number; fn: () => void; cleared: boolean }> = [];
  let nextTimerId = 2000;
  window.setTimeout = ((fn: () => void, ms?: number) => {
    if (ms === 2000) {
      const entry = { id: ++nextTimerId, fn, cleared: false };
      scheduledPolls.push(entry);
      return entry.id;
    }
    return originalSetTimeout(fn, ms);
  }) as unknown as typeof window.setTimeout;
  window.clearTimeout = ((id?: number) => {
    const found = scheduledPolls.find(p => p.id === id);
    if (found) found.cleared = true;
    else originalClearTimeout(id);
  }) as typeof window.clearTimeout;

  class MockResizeObserver { observe() {} unobserve() {} disconnect() {} }
  Object.assign(globalThis, {
    window,
    document: window.document,
    location: window.location,
    EventSource: MockEventSource,
    ResizeObserver: MockResizeObserver,
    MutationObserver: window.MutationObserver,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 0; },
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const { createRoot } = await import('react-dom/client');
  const { App } = await import('../src/App.js');
  const { RunEvidence } = await import('../src/components/RunEvidence.js');
  const host = document.querySelector('main')!;
  const root = createRoot(host);

  // First verify selected-run evidence handles TieBreakerDiff when patch text is unavailable.
  await act(async () => {
    root.render(
      <RunEvidence
        runId="run-1"
        tab="diff"
        metrics={null}
        evidence={{ loading: false, diffError: null, logsError: null, diff: {
          run_id: 'run-1',
          parent_run_id: null,
          worktree_branch: 'mlstack/run-1',
          diff_stats: { files_changed: 2, lines_added: 10, lines_removed: 3 },
          mutable_diff: {
            run_id: 'run-1',
            parent_run_id: null,
            files_changed: 2,
            lines_added: 10,
            lines_removed: 3,
            mutable_paths_only: true,
          },
          patch: null,
        }, logs: {
          run_id: 'run-1',
          stdout: { text: 'hello', bytes: 512, truncated: false },
          stderr: { text: '', bytes: 0 },
        } }}
        onTabChange={() => {}}
        onRefresh={() => {}}
      />,
    );
  });
  assert.match(host.textContent!, /2 files \(\+10\/-3\)/);
  assert.match(host.textContent!, /Patch text unavailable for this run/);

  // Also verify observation_order label, independent sink errors, runsError preservation, and cross-study adopted baseline guard.
  await act(async () => {
    root.render(
      <ExperimentInspector
        studyId="study-1"
        runs={[makeRunItem()]}
        runsError="temporary list outage"
        selectedRunId="run-1"
        baselineRunId="external-study-baseline"
        recommendedRunId={null}
        runDetailState={{
          owner: { projectId: 'proj-a', studyId: 'study-1', runId: 'run-1' },
          loading: false,
          refreshing: false,
          detail: makeDetail({
            step_provenance: 'observation_order',
            run: {
              ...makeDetail().run,
              mlflow: { uri: 'local://mlruns', run_id: 'mlf-1' },
              sink_status: { trackio: { status: 'error', updated_at: '2026-12-16T00:00:00Z', error: 'sink failed' } },
            },
            metrics: [
              { name: 'val_loss', step: 0, value: 2.0 },
              { name: 'val_loss', step: 1, value: 1.5 },
            ],
          }),
          error: null,
          consecutiveErrors: 0,
          pollingPaused: false,
        }}
        comparisonState={createEmptyComparisonState()}
        compareBaselineId=""
        compareCandidateId=""
        compareAggregation="final"
        onSelectRun={() => {}}
        onRefreshRun={() => {}}
        onRetryRuns={() => {}}
        onCompareBaselineChange={() => {}}
        onCompareCandidateChange={() => {}}
        onCompareAggregationChange={() => {}}
        onRunCompare={() => {}}
      />,
    );
  });
  assert.match(host.textContent!, /Observation index/);
  assert.match(host.textContent!, /trackio: error/);
  assert.match(host.textContent!, /sink failed/);
  assert.match(host.textContent!, /temporary list outage/);
  assert.match(host.textContent!, /belongs to another study/);
  assert.equal(host.querySelectorAll('[role="listitem"] > button.run-list-row').length, 1);

  // Now mount full App to test transient 503 -> recovery -> 3 consecutive failures -> SSE hidden/terminal guards -> close during compare.
  let detailAttempt = 0;
  let diffRequests = 0;
  let fullDiffRequests = 0;
  let logRequests = 0;
  let comparisonQuery = new URLSearchParams();
  let releaseCompare = () => {};
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/projects') {
      return Response.json({ launch: 'proj-a', access: 'tok', projects: [{ id: 'proj-a', root: '/tmp/proj-a', online: true }] });
    }
    if (url.endsWith('/overview')) {
      return Response.json({
        project_id: 'proj-a',
        initialized: true,
        studies: [{ id: 'study-1', title: 'Study 1', active: true, coordinator: null, review: null, baseline: 'run-1' }],
        threads: [{ id: 't-1', study_id: 'study-1', title: 'Main', archived: false, responding: false }],
      });
    }
    if (url.endsWith('/threads/t-1')) {
      return Response.json({ id: 't-1', project_id: 'proj-a', study_id: 'study-1', title: 'Main', archived: false, draft: '', mode: 'discuss', unsaved: false, messages: [] });
    }
    if (url.endsWith('/health')) {
      return Response.json({ ok: true, project: '/tmp/proj-a', acp_mode: 'mock', acp_detail: 'mock', acp_available: true, version: '1.2.0' });
    }
    if (url.endsWith('/status?study=study-1')) {
      return Response.json({
        project: '/tmp/proj-a',
        read_only_wal: true,
        studies: [{ id: 'study-1', title: 'Study 1', hypothesis: 'H', mode: 'interactive', status: 'active', protocol_epoch: 1, root_run_id: 'run-1' }],
        runs_count: 2,
        active_runs: ['run-1'],
        slot_pool: { mode: 'cpu', configured_max_concurrent_runs: 1, effective_max_concurrent_runs: 1, available_device_ids: [], leased_device_ids: [], free_device_ids: [], active_job_ids: [], active_run_ids: ['run-1'], free_slots: 0 },
        jobs: [],
        auto_mode: {},
      });
    }
    if (url.includes('/runs?') || url.endsWith('/runs')) {
      return Response.json({
        total: 2,
        runs: [
          makeRunItem({ id: 'run-1', status: 'active' }),
          makeRunItem({ id: 'run-2', name: 'cand', status: 'completed' }),
        ],
      });
    }
    if (url.includes('/compare')) {
      comparisonQuery = new URL(url, 'http://localhost').searchParams;
      await new Promise<void>((resolve, reject) => {
        releaseCompare = resolve;
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      });
      return Response.json({ error: 'unexpected' }, { status: 500 });
    }
    if (url.includes('/runs/run-1/diff')) {
      diffRequests += 1;
      const full = new URL(url, 'http://localhost').searchParams.get('full') === '1';
      if (full) fullDiffRequests += 1;
      const patch = 'diff --git a/train.py b/train.py\n--- a/train.py\n+++ b/train.py\n@@ -1 +1 @@\n-a\n+b\n';
      return Response.json({
        run_id: 'run-1', parent_run_id: null, worktree_branch: null, diff_stats: null, mutable_diff: null,
        patch: diffRequests > 1 ? patch : null,
        patch_truncated: diffRequests > 1 && !full,
      });
    }
    if (url.includes('/runs/run-1/logs')) {
      logRequests += 1;
      return Response.json({ run_id: 'run-1', status: 'active', stdout: { text: 'ok', bytes: 2 }, stderr: { text: '', bytes: 0 } });
    }
    if (url.includes('/runs/run-2')) {
      const { run } = makeDetail();
      return Response.json(makeDetail({ run: { ...run, id: 'run-2', spec: { ...run.spec, name: 'cand' } } }));
    }
    if (url.includes('/runs/run-1')) {
      detailAttempt += 1;
      if (detailAttempt === 1) {
        return Response.json(makeDetail({ run: { ...makeDetail().run, status: 'active' }, metrics: [{ name: 'val_loss', step: 0, value: 2.0 }], live: true }));
      }
      if (detailAttempt === 2) {
        return Response.json({ error: 'HTTP 503 temporary' }, { status: 503 });
      }
      if (detailAttempt === 3) {
        return Response.json(makeDetail({ run: { ...makeDetail().run, status: 'active' }, metrics: [{ name: 'val_loss', step: 0, value: 2.0 }, { name: 'val_loss', step: 5, value: 1.5 }], live: true }));
      }
      // Attempts 4, 5, 6 fail -> 3 consecutive failures must pause polling.
      return Response.json({ error: 'HTTP 503 persistent' }, { status: 503 });
    }
    if (url.includes('/tree')) return Response.json({ study_id: 'study-1', tree: [] });
    if (url.includes('/report-data')) return Response.json({ report: { study_id: 'study-1', metric: 'val_loss', direction: 'minimize', current_epoch: 1, epochs: [], runs: [] }, jobs: [] });
    if (url.includes('/decision') || url.includes('/readiness')) return new Response(JSON.stringify({ error: 'none' }), { status: 404 });
    return Response.json({});
  }) as typeof globalThis.fetch;

  const clickButton = async (matcher: (btn: HTMLButtonElement) => boolean, label: string) => {
    await act(async () => {
      const btn = [...host.querySelectorAll('button')].find(matcher);
      assert.ok(btn, `Expected button: ${label}`);
      btn.click();
    });
  };

  try {
    await act(async () => { root.render(<App />); });
    await act(async () => { await Promise.resolve(); });
    await clickButton(b => b.textContent?.trim() === 'Monitor', 'Monitor');
    await clickButton(b => Boolean(b.classList.contains('run-list-row') && b.textContent?.includes('baseline')), 'baseline row');

    // Attempt 1 succeeded -> 1 poll scheduled.
    assert.equal(detailAttempt, 1);
    assert.equal(scheduledPolls.filter(p => !p.cleared).length, 1);
    assert.equal(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent, 'Metrics');
    assert.equal(diffRequests, 0);
    assert.equal(logRequests, 0);
    await clickButton(b => b.getAttribute('role') === 'tab' && b.textContent === 'Logs', 'Logs');
    assert.match(host.textContent!, /stdout \(tail\) · run-1 · 2 B/);
    assert.equal(logRequests, 1);
    assert.equal(diffRequests, 0);
    await clickButton(b => b.getAttribute('role') === 'tab' && b.textContent === 'Diff', 'Diff');
    assert.equal(diffRequests, 1);
    assert.match(host.textContent!, /No code changes recorded for this run/);
    await clickButton(b => b.textContent?.trim() === 'Refresh diff', 'Refresh diff');
    assert.match(host.textContent!, /patch truncated/i);
    assert.equal(fullDiffRequests, 0);
    await clickButton(b => b.textContent?.trim() === 'Load full patch', 'Load full patch');
    assert.equal(fullDiffRequests, 1);
    assert.doesNotMatch(host.textContent!, /patch truncated/i);
    await clickButton(b => b.getAttribute('role') === 'tab' && b.textContent === 'Metrics', 'Metrics');

    // Attempt 2 returns HTTP 503 -> transient error shown AND retry IS scheduled!
    const p1 = scheduledPolls.find(p => !p.cleared)!;
    await act(async () => { p1.cleared = true; p1.fn(); });
    assert.equal(detailAttempt, 2);
    assert.match(host.textContent!, /Transient refresh error/);
    assert.equal(scheduledPolls.filter(p => !p.cleared).length, 1, 'Transient 503 must schedule retry');

    // Attempt 3 recovers -> transient error clears and next poll scheduled.
    const p2 = scheduledPolls.find(p => !p.cleared)!;
    await act(async () => { p2.cleared = true; p2.fn(); });
    assert.equal(detailAttempt, 3);
    assert.match(host.textContent!, /2 samples/);

    // Hide page and emit 3 matching SSE events -> must NOT fire detail requests while hidden!
    visibility = 'hidden';
    await act(async () => { window.document.dispatchEvent(new window.Event('visibilitychange')); });
    assert.equal(scheduledPolls.filter(p => !p.cleared).length, 0);
    await act(async () => {
      const es = MockEventSource.instances.at(-1);
      es?.emit('mlstack', { project_id: 'proj-a', study_id: 'study-1', run_id: 'run-1', seq: 1, type: 'job.heartbeat', aggregate_id: 'run-1', payload: {} });
      es?.emit('mlstack', { project_id: 'proj-a', study_id: 'study-1', run_id: 'run-1', seq: 2, type: 'job.heartbeat', aggregate_id: 'run-1', payload: {} });
      es?.emit('mlstack', { project_id: 'proj-a', study_id: 'study-1', run_id: 'run-1', seq: 3, type: 'job.heartbeat', aggregate_id: 'run-1', payload: {} });
    });
    assert.equal(detailAttempt, 3, 'SSE events while hidden must not trigger detail fetches');

    // Return visibility -> triggers attempt 4 (fails 1/3), then 5 (fails 2/3), then 6 (fails 3/3 -> paused, 0 polls scheduled).
    visibility = 'visible';
    await act(async () => { window.document.dispatchEvent(new window.Event('visibilitychange')); });
    assert.equal(detailAttempt, 4);
    for (const expected of [5, 6]) {
      const next = scheduledPolls.find(p => !p.cleared)!;
      assert.ok(next, `Expected retry timer before attempt ${expected}`);
      await act(async () => { next.cleared = true; next.fn(); });
      assert.equal(detailAttempt, expected);
    }
    assert.match(host.textContent!, /Live refresh paused/);
    assert.match(host.textContent!, /Live paused/);
    assert.doesNotMatch(host.textContent!, /Live \(2s\)/);
    assert.equal(scheduledPolls.filter(p => !p.cleared).length, 0, '3 consecutive failures must stop polling');

    // Start comparison, close panel while in-flight, reopen -> Compare button must NOT be stuck on Comparing…
    const advanced = host.querySelector<HTMLDetailsElement>('[data-testid="run-comparison-panel"] details')!;
    assert.equal(advanced.open, false);
    assert.equal(host.querySelectorAll('.run-list-item button[aria-label^="Compare"]').length, 0);
    await act(async () => advanced.querySelector('summary')!.click());
    assert.equal(advanced.open, true);
    const selects = host.querySelectorAll<HTMLSelectElement>('select[aria-label^="Comparison "]');
    await act(async () => {
      selects[0]!.value = 'run-1';
      selects[0]!.dispatchEvent(new window.Event('change', { bubbles: true }));
      selects[1]!.value = 'run-2';
      selects[1]!.dispatchEvent(new window.Event('change', { bubbles: true }));
      selects[2]!.value = 'mean';
      selects[2]!.dispatchEvent(new window.Event('change', { bubbles: true }));
    });
    await clickButton(b => b.textContent === 'Compare', 'Compare');
    assert.equal(comparisonQuery.get('aggregation'), 'mean');
    assert.ok([...host.querySelectorAll('button')].some(b => b.textContent === 'Comparing…' && b.disabled));
    await clickButton(b => b.textContent?.trim() === 'Chat', 'Chat');
    releaseCompare?.();
    await clickButton(b => b.textContent?.trim() === 'Monitor', 'Reopen Monitor');
    const compareBtn = [...host.querySelectorAll('button')].find(b => b.textContent === 'Compare');
    assert.ok(compareBtn && !compareBtn.disabled, 'Compare button must not remain stuck after leaving and returning to Monitor');

    await clickButton(b => b.classList.contains('run-list-row') && Boolean(b.textContent?.includes('cand')), 'candidate');
    await clickButton(b => b.textContent?.trim() === 'Compare with baseline', 'Compare with baseline');
    assert.equal(comparisonQuery.get('baseline'), 'run-1');
    assert.equal(comparisonQuery.get('candidate'), 'run-2');
    assert.equal(comparisonQuery.get('aggregation'), 'final');
    await act(async () => releaseCompare());
    assert.match(host.textContent!, /Comparison error/);
  } finally {
    globalThis.fetch = originalFetch;
    await act(async () => root.unmount());
    window.close();
  }
});
