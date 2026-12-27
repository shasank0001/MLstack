import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewIssue, type ApprovalReview } from '../src/approval-review.js';
import type { PreparedStudyApprovalResponse, StudySummary } from '../src/types.js';

const review: ApprovalReview = {
  kind: 'approve_study', projectRoot: '/repo', studyId: 's', epoch: 2, eligible: true,
  study: { id: 's', status: 'active', root_run_id: 'base', base_ref: 'main' } as StudySummary,
  prepared: {
    approval_id: 'decision', expires_at: new Date(5000).toISOString(),
    binding: { kind: 'approve_study', project_id: 'ledger-1', project_root: '/repo', study_id: 's',
      protocol_epoch: 2, root_run_id: 'base', study_status: 'active', base_ref: 'main' },
  } as PreparedStudyApprovalResponse,
};

test('contract review is scoped to the exact checkout, study, baseline, epoch and current eligibility', () => {
  assert.equal(reviewIssue(review, 4999), null);
  for (const changed of [
    { projectRoot: null }, { projectRoot: '/other' }, { studyId: 'other' }, { epoch: 3 }, { eligible: false },
    { study: { ...review.study, id: 'other' } },
    { study: { ...review.study, root_run_id: 'new' } },
    { study: { ...review.study, base_ref: 'other' } },
  ]) assert.ok(reviewIssue({ ...review, ...changed }, 4999));
});

test('invalid and expired reviews cannot be confirmed even at the expiry boundary', () => {
  assert.ok(reviewIssue(review, 5000));
  assert.ok(reviewIssue({ ...review, prepared: { ...review.prepared, expires_at: 'invalid' } }, 1));
});

test('run launch review binds the selected run, checkout, epoch, digests and expiration', () => {
  const launch: ApprovalReview = {
    kind: 'launch_run', projectId: 'registry', projectRoot: '/repo', studyId: 's', epoch: 2, runId: 'r',
    prepared: {
      approval_id: 'review', expires_at: new Date(5000).toISOString(),
      binding: { kind: 'launch_run', run_id: 'r', project_id: 'registry', project_root: '/repo',
        protocol_epoch: 2, study_id: 's', study_title: 'Baseline', source_digest: 'source', source_files: ['train.py'], approval_digest: 'approval',
        spec: { name: 'Train', command: ['python3', 'train.py'], timeout_seconds: 60 } },
    },
  };
  assert.equal(reviewIssue(launch, 4999), null);
  assert.ok(reviewIssue(launch, 5000));
  for (const changed of [{ projectId: 'elsewhere' }, { projectRoot: '/elsewhere' }, { runId: 'other' }, { studyId: 'other' }, { epoch: 3 }]) {
    assert.ok(reviewIssue({ ...launch, ...changed }, 4999));
  }
  for (const changed of [{ source_digest: '' }, { approval_digest: '' },
    { spec: { ...launch.prepared.binding.spec, command: [''] } },
    { spec: { ...launch.prepared.binding.spec, timeout_seconds: -1 } },
    { spec: { ...launch.prepared.binding.spec, command: ['python', 'a\0b'] } },
  ]) {
    const prepared = { ...launch.prepared, binding: { ...launch.prepared.binding, ...changed } };
    assert.ok(reviewIssue({ ...launch, prepared }, 4999));
  }
});
