import test from 'node:test';
import assert from 'node:assert/strict';
import { runDestination, studyDestination } from '../src/adaptive.js';
import type { LiveAutoModeStatus, RunListItem } from '../src/types.js';

function makeRun(
  overrides: Partial<RunListItem> & Pick<RunListItem, 'id' | 'status'>,
): RunListItem {
  return {
    study_id: 'study-1',
    parent_run_id: null,
    name: overrides.id,
    protocol_epoch: 1,
    metric: 'val_acc',
    direction: 'maximize',
    final_metric: null,
    worktree_branch: null,
    diff_stats: null,
    ingestion: 'pending',
    ...overrides,
  };
}

test('returns null on initial snapshot regardless of run statuses', () => {
  assert.equal(
    runDestination(
      null,
      [
        makeRun({ id: 'r1', status: 'running' }),
        makeRun({ id: 'r2', status: 'completed' }),
        makeRun({ id: 'r3', status: 'failed' }),
      ],
      'study-1',
    ),
    null,
  );
});

test('navigates to Runs when a run becomes newly active, queued, starting, or running', () => {
  for (const status of ['active', 'queued', 'starting', 'running'] as const) {
    assert.equal(
      runDestination([], [makeRun({ id: 'r1', status })], 'study-1'),
      'Runs',
      `expected newly ${status} run to target Runs`,
    );
    assert.equal(
      runDestination(
        [makeRun({ id: 'r1', status: 'proposed' })],
        [makeRun({ id: 'r1', status })],
        'study-1',
      ),
      'Runs',
      `expected proposed -> ${status} transition to target Runs`,
    );
  }
});

test('does not re-navigate on active-to-active transitions or repeated snapshots', () => {
  assert.equal(
    runDestination(
      [makeRun({ id: 'r1', status: 'queued' })],
      [makeRun({ id: 'r1', status: 'starting' })],
      'study-1',
    ),
    null,
  );
  assert.equal(
    runDestination(
      [makeRun({ id: 'r1', status: 'starting' })],
      [makeRun({ id: 'r1', status: 'running' })],
      'study-1',
    ),
    null,
  );
  assert.equal(
    runDestination(
      [makeRun({ id: 'r1', status: 'running' })],
      [makeRun({ id: 'r1', status: 'running' })],
      'study-1',
    ),
    null,
  );
  assert.equal(
    runDestination(
      [makeRun({ id: 'r1', status: 'completed' })],
      [makeRun({ id: 'r1', status: 'completed' })],
      'study-1',
    ),
    null,
  );
  assert.equal(
    runDestination(
      [makeRun({ id: 'r1', status: 'failed' })],
      [makeRun({ id: 'r1', status: 'failed' })],
      'study-1',
    ),
    null,
  );
});

test('navigates to Review when last previously active run completes', () => {
  assert.equal(
    runDestination(
      [makeRun({ id: 'r1', status: 'running', job_kind: 'train' })],
      [makeRun({ id: 'r1', status: 'completed', job_kind: 'train' })],
      'study-1',
    ),
    'Review',
  );
  assert.equal(
    runDestination(
      [makeRun({ id: 'r1', status: 'active', job_kind: 'train_eval' })],
      [makeRun({ id: 'r1', status: 'completed', job_kind: 'train_eval' })],
      'study-1',
    ),
    'Review',
  );
});

test('navigates to Runs when last previously active run ends in failed, cancelled, or other non-completed status', () => {
  for (const terminal of ['failed', 'cancelled', 'terminated', 'unknown'] as const) {
    assert.equal(
      runDestination(
        [makeRun({ id: 'r1', status: 'running' })],
        [makeRun({ id: 'r1', status: terminal })],
        'study-1',
      ),
      'Runs',
      `expected running -> ${terminal} to target Runs`,
    );
  }
});

test('does not navigate to Review while any active run remains in the study', () => {
  assert.equal(
    runDestination(
      [
        makeRun({ id: 'r1', status: 'running' }),
        makeRun({ id: 'r2', status: 'queued' }),
      ],
      [
        makeRun({ id: 'r1', status: 'completed' }),
        makeRun({ id: 'r2', status: 'running' }),
      ],
      'study-1',
    ),
    null,
  );

  // Newly active run in the same snapshot takes precedence and routes to Runs
  assert.equal(
    runDestination(
      [makeRun({ id: 'r1', status: 'running' })],
      [
        makeRun({ id: 'r1', status: 'completed' }),
        makeRun({ id: 'r2', status: 'queued' }),
      ],
      'study-1',
    ),
    'Runs',
  );

  // Once the final remaining active run completes, navigate to Review
  assert.equal(
    runDestination(
      [
        makeRun({ id: 'r1', status: 'completed' }),
        makeRun({ id: 'r2', status: 'running' }),
      ],
      [
        makeRun({ id: 'r1', status: 'completed' }),
        makeRun({ id: 'r2', status: 'completed' }),
      ],
      'study-1',
    ),
    'Review',
  );
});

test('handles simultaneous finishes of multiple active runs', () => {
  assert.equal(
    runDestination(
      [
        makeRun({ id: 'r1', status: 'running' }),
        makeRun({ id: 'r2', status: 'active' }),
      ],
      [
        makeRun({ id: 'r1', status: 'completed' }),
        makeRun({ id: 'r2', status: 'completed' }),
      ],
      'study-1',
    ),
    'Review',
  );

  assert.equal(
    runDestination(
      [
        makeRun({ id: 'r1', status: 'running' }),
        makeRun({ id: 'r2', status: 'active' }),
      ],
      [
        makeRun({ id: 'r1', status: 'completed' }),
        makeRun({ id: 'r2', status: 'failed' }),
      ],
      'study-1',
    ),
    'Runs',
  );
});

test('ignores disappeared and historical runs', () => {
  // Active run disappeared from current snapshot
  assert.equal(
    runDestination([makeRun({ id: 'r1', status: 'running' })], [], 'study-1'),
    null,
  );

  // Disappeared run does not prevent another finishing active run from navigating
  assert.equal(
    runDestination(
      [
        makeRun({ id: 'r1', status: 'running' }),
        makeRun({ id: 'r2', status: 'running' }),
      ],
      [makeRun({ id: 'r1', status: 'completed' })],
      'study-1',
    ),
    'Review',
  );

  // Historical runs appearing already completed or failed do not trigger navigation
  assert.equal(
    runDestination(
      [],
      [
        makeRun({ id: 'h1', status: 'completed' }),
        makeRun({ id: 'h2', status: 'failed' }),
        makeRun({ id: 'h3', status: 'cancelled' }),
      ],
      'study-1',
    ),
    null,
  );
});

test('excludes job_kind eval runs from triggering or blocking navigation', () => {
  assert.equal(
    runDestination(
      [],
      [makeRun({ id: 'e1', status: 'running', job_kind: 'eval' })],
      'study-1',
    ),
    null,
  );
  assert.equal(
    runDestination(
      [makeRun({ id: 'e1', status: 'running', job_kind: 'eval' })],
      [makeRun({ id: 'e1', status: 'completed', job_kind: 'eval' })],
      'study-1',
    ),
    null,
  );
  // Active eval run does not block Review when the last training run completes
  assert.equal(
    runDestination(
      [
        makeRun({ id: 'r1', status: 'running', job_kind: 'train' }),
        makeRun({ id: 'e1', status: 'running', job_kind: 'eval' }),
      ],
      [
        makeRun({ id: 'r1', status: 'completed', job_kind: 'train' }),
        makeRun({ id: 'e1', status: 'running', job_kind: 'eval' }),
      ],
      'study-1',
    ),
    'Review',
  );
});

test('ignores runs from other studies', () => {
  assert.equal(
    runDestination(
      [],
      [makeRun({ id: 'o1', study_id: 'study-2', status: 'running' })],
      'study-1',
    ),
    null,
  );
  assert.equal(
    runDestination(
      [makeRun({ id: 'o1', study_id: 'study-2', status: 'running' })],
      [makeRun({ id: 'o1', study_id: 'study-2', status: 'completed' })],
      'study-1',
    ),
    null,
  );
  // Active run in another study does not block Review in target study
  assert.equal(
    runDestination(
      [
        makeRun({ id: 'r1', study_id: 'study-1', status: 'running' }),
        makeRun({ id: 'o1', study_id: 'study-2', status: 'running' }),
      ],
      [
        makeRun({ id: 'r1', study_id: 'study-1', status: 'completed' }),
        makeRun({ id: 'o1', study_id: 'study-2', status: 'running' }),
      ],
      'study-1',
    ),
    'Review',
  );
});


const loop = {
  study_id: 'study-1', state: 'running', loop_active: true, running: true, paused: false,
  stopping: false, adapter_name: null, started_at: 'a', finished_at: null,
  last_stopped_reason: null, last_error: null, turns_executed: 1,
} satisfies LiveAutoModeStatus;
const stopped = {
  ...loop, state: 'stopped', running: false, loop_active: false, last_stopped_reason: 'budget_exhausted',
} satisfies LiveAutoModeStatus;
const running = [makeRun({ id: 'r', status: 'running' })];
const completed = [makeRun({ id: 'r', status: 'completed' })];

test('Auto Mode waits between iterations, hands off once after stopping, and ignores historical stops', () => {
  assert.equal(studyDestination(running, completed, 'study-1', loop, loop), null);
  assert.equal(studyDestination(completed, completed, 'study-1', loop, stopped), 'Review');
  assert.equal(studyDestination(completed, completed, 'study-1', stopped, stopped), null);
  assert.equal(studyDestination(null, completed, 'study-1', null, stopped), null);
  assert.equal(studyDestination(completed, completed, 'study-1', loop, { ...stopped, started_at: 'b' }), null);
  assert.equal(studyDestination(completed, completed, 'study-1', loop, { ...stopped, study_id: 'other' }), null);
});

test('Auto Mode errors and approval gates lead to controls, active or missing training leads to Monitor', () => {
  for (const reason of ['needs_approval', 'paused_awaiting_unlock', 'error', 'aborted']) {
    assert.equal(studyDestination(running, completed, 'study-1', loop, { ...stopped, last_stopped_reason: reason }), 'Automation');
  }
  assert.equal(studyDestination(running, running, 'study-1', loop, stopped), 'Runs');
  assert.equal(studyDestination([], [makeRun({ id: 'e', status: 'completed', job_kind: 'eval' })], 'study-1', loop, stopped), 'Runs');
});

test('concurrent run failure targets Monitor without re-triggering, then Review when remaining run completes', () => {
  assert.equal(
    runDestination(
      [makeRun({ id: 'r1', status: 'running' }), makeRun({ id: 'r2', status: 'running' })],
      [makeRun({ id: 'r1', status: 'failed' }), makeRun({ id: 'r2', status: 'running' })],
      'study-1',
    ),
    'Runs',
  );
  assert.equal(
    runDestination(
      [makeRun({ id: 'r1', status: 'failed' }), makeRun({ id: 'r2', status: 'running' })],
      [makeRun({ id: 'r1', status: 'failed' }), makeRun({ id: 'r2', status: 'running' })],
      'study-1',
    ),
    null,
  );
  assert.equal(
    runDestination(
      [makeRun({ id: 'r1', status: 'failed' }), makeRun({ id: 'r2', status: 'running' })],
      [makeRun({ id: 'r1', status: 'failed' }), makeRun({ id: 'r2', status: 'completed' })],
      'study-1',
    ),
    'Review',
  );
  // Failing eval run while training runs continue does not trigger Monitor
  assert.equal(
    runDestination(
      [
        makeRun({ id: 'r1', status: 'running', job_kind: 'train' }),
        makeRun({ id: 'e1', status: 'running', job_kind: 'eval' }),
      ],
      [
        makeRun({ id: 'r1', status: 'running', job_kind: 'train' }),
        makeRun({ id: 'e1', status: 'failed', job_kind: 'eval' }),
      ],
      'study-1',
    ),
    null,
  );
});

test('Auto Mode routes concurrent failures to Monitor, honors daemon-reconciled paused stops, and ignores empty studyId', () => {
  assert.equal(
    studyDestination(
      [makeRun({ id: 'r1', status: 'running' }), makeRun({ id: 'r2', status: 'running' })],
      [makeRun({ id: 'r1', status: 'failed' }), makeRun({ id: 'r2', status: 'running' })],
      'study-1',
      loop,
      loop,
    ),
    'Runs',
  );
  assert.equal(
    studyDestination(
      completed,
      completed,
      'study-1',
      loop,
      { ...stopped, state: 'paused', paused: true, last_stopped_reason: 'paused_awaiting_unlock' },
    ),
    'Automation',
  );
  assert.equal(
    studyDestination(
      completed,
      completed,
      'study-1',
      loop,
      { ...loop, state: 'paused', running: false, paused: true, loop_active: true },
    ),
    null,
  );
  assert.equal(
    studyDestination(
      completed,
      completed,
      'study-1',
      loop,
      { ...stopped, state: 'paused', paused: true, last_stopped_reason: null },
    ),
    null,
  );
  assert.equal(
    studyDestination(
      completed,
      completed,
      '',
      { ...loop, study_id: '' },
      { ...stopped, study_id: '' },
    ),
    null,
  );
});
