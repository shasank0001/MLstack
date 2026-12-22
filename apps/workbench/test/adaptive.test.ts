import test from 'node:test';
import assert from 'node:assert/strict';
import { runDestination } from '../src/adaptive.js';
import type { RunListItem } from '../src/types.js';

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
