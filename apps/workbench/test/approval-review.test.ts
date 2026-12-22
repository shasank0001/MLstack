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
