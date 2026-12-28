import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { act } from 'react';
import type { ChatPanelProps, RunDetailResponse, RunListItem } from '../src/types.js';

function setupDom(width = 1280) {
  const { window } = new JSDOM('<main></main>', { pretendToBeVisual: true, url: 'http://localhost/' });
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true });
  Object.assign(globalThis, {
    window,
    document: window.document,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    Node: window.Node,
    ShadowRoot: window.ShadowRoot,
    MutationObserver: window.MutationObserver,
    getComputedStyle: window.getComputedStyle,
    ResizeObserver: class { observe() {} disconnect() {} unobserve() {} },
    requestAnimationFrame: window.requestAnimationFrame,
    cancelAnimationFrame: window.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  window.HTMLElement.prototype.scrollTo = () => {};
  return window;
}

test('ExperimentInspector groups replicates, displays error slices, and toggles EMA/Log scales', async () => {
  const win = setupDom();
  const { createRoot } = await import('react-dom/client');
  const { ExperimentInspector } = await import('../src/components/ExperimentInspector.js');
  const host = document.querySelector('main')!;
  const root = createRoot(host);

  const runs: RunListItem[] = [
    {
      id: 'run-base',
      study_id: 's1',
      parent_run_id: null,
      name: 'baseline',
      status: 'completed',
      metric: 'val_loss',
      direction: 'minimize',
      final_value: 1.5,
      final_metric: { name: 'val_loss', step: 10, value: 1.5 },
      seed: 1,
      worktree_branch: null,
      diff_stats: null,
      ingestion: 'complete',
      protocol_epoch: 1,
      protocol: { dataset: 'ds', split: 'val', evaluation: 'loss' },
    },
    {
      id: 'run-cand-1',
      study_id: 's1',
      parent_run_id: 'run-base',
      name: 'cosine-lr-seed-1',
      status: 'completed',
      metric: 'val_loss',
      direction: 'minimize',
      final_value: 1.2,
      final_metric: { name: 'val_loss', step: 10, value: 1.2 },
      seed: 1,
      worktree_branch: null,
      diff_stats: null,
      ingestion: 'complete',
      protocol_epoch: 1,
      protocol: { dataset: 'ds', split: 'val', evaluation: 'loss' },
    },
    {
      id: 'run-cand-2',
      study_id: 's1',
      parent_run_id: 'run-base',
      name: 'cosine-lr-seed-2',
      status: 'completed',
      metric: 'val_loss',
      direction: 'minimize',
      final_value: 1.1,
      final_metric: { name: 'val_loss', step: 10, value: 1.1 },
      seed: 2,
      worktree_branch: null,
      diff_stats: null,
      ingestion: 'complete',
      protocol_epoch: 1,
      protocol: { dataset: 'ds', split: 'val', evaluation: 'loss' },
    },
  ];

  const detail: RunDetailResponse = {
    run: {
      id: 'run-cand-1',
      study_id: 's1',
      parent_run_id: 'run-base',
      kind: 'managed',
      evidence_provenance: 'managed',
      spec: {
        name: 'cosine-lr-seed-1',
        command: ['python', 'train.py'],
        metric: 'val_loss',
        direction: 'minimize',
        protocol: { dataset: 'ds', split: 'val', evaluation: 'loss' },
        seed: 1,
      },
      provenance: null,
      status: 'completed',
      ingestion: 'complete',
      ingestion_error: null,
      created_at: new Date().toISOString(),
      protocol_epoch: 1,
      diagnostics: {
        total_steps: 10,
        steps_per_sec: 5,
        wall_time_sec: 12,
        peak_vram_mib: 512,
        mean_gpu_util_pct: 80,
        train_val_gap: 0.05,
        loss_slope_overall: -0.1,
        watchdog_trigger: null,
        flags: ['loss_decreasing'],
        error_slices: {
          schema_version: 1,
          source_path: 'eval/slices.json',
          slices: [
            { slice: 'long_context', count: 42, metric: 'val_loss', value: 1.84, worst_examples: ['ex-7'] },
            { slice: 'short_context', count: 120, metric: 'val_loss', value: 0.91 },
          ],
          worst_slices: [
            { slice: 'long_context', count: 42, metric: 'val_loss', value: 1.84, worst_examples: ['ex-7'] },
          ],
        },
      },
    },
    metrics: [
      { name: 'val_loss', step: 1, value: 1.8 },
      { name: 'val_loss', step: 5, value: 1.4 },
      { name: 'val_loss', step: 10, value: 1.2 },
    ],
    job: null,
    live: false,
    step_provenance: 'training_step',
  };

  try {
    await act(async () => {
      root.render(
        <ExperimentInspector
          studyId="s1"
          runs={runs}
          selectedRunId="run-cand-1"
          baselineRunId="run-base"
          recommendedRunId="run-cand-2"
          runDetailState={{ owner: { projectId: 'p1', studyId: 's1', runId: 'run-cand-1' }, detail, loading: false, refreshing: false, error: null, consecutiveErrors: 0, pollingPaused: false }}
          comparisonState={{ owner: null, result: null, loading: false, error: null }}
          compareBaselineId="run-base"
          compareCandidateId="run-cand-1"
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

    // Error slices panel renders ranked slices
    const slicePanel = host.querySelector('[data-testid="error-slices-panel"]');
    assert.ok(slicePanel, 'Error slices panel must render when diagnostics.error_slices is present');
    assert.match(slicePanel.textContent!, /long_context/);
    assert.match(slicePanel.textContent!, /1\.84/);

    // Seed badges visible in flat run list
    assert.match(host.textContent!, /s1/);
    assert.match(host.textContent!, /s2/);

    // Replicate grouping toggle collapses multi-seed runs into n=2 group
    const groupToggle = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Group replicates'));
    assert.ok(groupToggle, 'Group replicates button must appear when multi-seed groups exist');
    await act(async () => { groupToggle.click(); });
    assert.match(host.textContent!, /n=2/);
    const group = host.querySelector<HTMLButtonElement>('.replicate-group-row')!;
    if (group.getAttribute('aria-expanded') !== 'true') await act(async () => group.click());
    assert.equal(host.querySelectorAll('.replicate-group [role=list] > [role=listitem]').length, 2);

    // EMA and Log chart controls toggle cleanly without breaking chart SVG
    const emaBtn = [...host.querySelectorAll('button')].find(b => b.textContent === 'EMA 0.6');
    const logBtn = [...host.querySelectorAll('button')].find(b => b.textContent === 'Log');
    assert.ok(emaBtn && logBtn, 'EMA 0.6 and Log buttons must render on multi-point chart');
    await act(async () => { emaBtn.click(); logBtn.click(); });
    assert.equal(emaBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(logBtn.getAttribute('aria-pressed'), 'true');
    assert.ok(host.querySelector('[data-testid="run-measurements-chart"]'));
  } finally {
    await act(async () => root.unmount());
    win.close();
  }
});

test('RunEvidence switches between vs parent and vs study base diff targets', async () => {
  const win = setupDom();
  const { createRoot } = await import('react-dom/client');
  const { RunEvidence } = await import('../src/components/RunEvidence.js');
  const host = document.querySelector('main')!;
  const root = createRoot(host);
  const switched: Array<'parent' | 'base'> = [];

  try {
    await act(async () => {
      root.render(
        <RunEvidence
          runId="run-2"
          tab="diff"
          theme="dark"
          diffAgainst="parent"
          onDiffAgainstChange={next => switched.push(next)}
          evidence={{
            loading: false,
            diff: {
              run_id: 'run-2',
              parent_run_id: 'run-1',
              worktree_branch: 'mlstack/run-2',
              against: 'parent',
              base_ref: 'abc1234',
              can_diff_base: true,
              diff_stats: null,
              patch: '',
              mutable_diff: null,
              patch_truncated: false,
              patch_bytes: 0,
            },
            logs: null,
            diffError: null,
            logsError: null,
          }}
          metrics={<div>Metrics</div>}
          onTabChange={() => {}}
          onRefresh={() => {}}
        />,
      );
    });

    const baseBtn = [...host.querySelectorAll('button')].find(b => b.textContent === 'vs study base');
    assert.ok(baseBtn, 'vs study base toggle button must be rendered');
    await act(async () => { baseBtn.click(); });
    assert.deepEqual(switched, ['base']);

    const hintBtn = [...host.querySelectorAll('button')].find(b => b.textContent === 'View diff vs study base');
    assert.ok(hintBtn, 'Empty parent diff should offer 1-click View diff vs study base when can_diff_base is true');
  } finally {
    await act(async () => root.unmount());
    win.close();
  }
});

test('AgentChat renders segmented Discuss/Plan/Act mode control and framed proposal spec card', async () => {
  const win = setupDom();
  const { createRoot } = await import('react-dom/client');
  const { default: AgentChat } = await import('../src/components/AgentChat.js');
  const host = document.querySelector('main')!;
  const root = createRoot(host);
  const modes: string[] = [];

  const props: ChatPanelProps = {
    available: true,
    acpMode: 'mock',
    acpDetail: 'Mock',
    mode: 'act',
    onModeChange: m => modes.push(m),
    messages: [
      {
        id: 'a-1',
        role: 'assistant',
        mode: 'act',
        status: 'proposed',
        text: [
          'Use a fenced ```mlstack-proposal block for specs. Ready to test cosine schedule:',
          '',
          '```mlstack-proposal',
          JSON.stringify({
            name: 'cosine-lr-v2',
            command: ['python', 'train.py', '--lr', '3e-4'],
            metric: 'val_loss',
            direction: 'minimize',
            timeout_seconds: 180,
            source_files: ['train.py', 'model.py'],
          }, null, 2),
          '```',
        ].join('\n'),
        timestamp: new Date().toISOString(),
        proposal: {
          turn_id: 't-1',
          name: 'cosine-lr-v2',
        },
      },
    ],
    liveEvents: [],
    draft: '',
    onDraftChange: () => {},
    busy: false,
    onSend: async () => true,
    onProposeRun: async () => {},
  };

  try {
    await act(async () => root.render(<AgentChat {...props} />));

    const modeGroup = host.querySelector('[role="group"][aria-label="Permission mode"]');
    assert.ok(modeGroup, 'Segmented Permission mode group must render');
    const planBtn = [...modeGroup.querySelectorAll('button')].find(b => b.textContent === 'Plan');
    assert.ok(planBtn);
    await act(async () => { planBtn.click(); });
    assert.deepEqual(modes, ['plan']);

    const proposalCard = host.querySelector('[data-testid="chat-proposal-card"]');
    assert.ok(proposalCard, 'Framed run proposal preview card must render');
    assert.match(proposalCard.textContent!, /\$ python train\.py --lr 3e-4/);
    assert.match(proposalCard.textContent!, /val_loss \(minimize\)/);
    assert.match(proposalCard.textContent!, /180s/);
    assert.match(proposalCard.textContent!, /train\.py, model\.py/);
  } finally {
    await act(async () => root.unmount());
    win.close();
  }
});
