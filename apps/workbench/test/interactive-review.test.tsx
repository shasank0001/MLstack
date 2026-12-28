import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { installDom } from './install-dom.js';
import type { PreparedLaunch, RunListItem } from '../src/types.js';

test('Desktop launch review separates closing, refusing and approving one exact command', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { RunLaunch } = await import('../src/components/RunLaunch.js');
  const root = createRoot(env.host);
  const prepared: PreparedLaunch = {
    approval_id: 'id', expires_at: new Date(Date.now() + 60_000).toISOString(),
    binding: {
      kind: 'launch_run', project_id: 'p', project_root: '/repo', protocol_epoch: 1, run_id: 'r',
      study_title: 'Baseline', study_id: 's', approval_digest: 'approval', source_digest: 'digest',
      source_files: ['train.py'],
      spec: { name: 'test', timeout_seconds: 91, command: ['python', 'train.py', 'a b', 'x\u202ey', ''] },
    },
  };
  const decisions: string[] = [];
  const render = () => act(async () => root.render(<RunLaunch
    inline projectId="p" projectRoot="/repo" busy={false}
    run={{ id: 'r', study_id: 's', protocol_epoch: 1, name: 'test' } as RunListItem}
    prepare={async () => prepared}
    dismiss={async (review, result) => { assert.equal(review, prepared); decisions.push(result); }}
    launch={async review => { assert.equal(review, prepared); decisions.push('launch'); }}
  />));
  const click = (name: string) => act(async () => {
    const button = [...env.host.querySelectorAll('button')].find(b => b.textContent === name);
    assert.ok(button && !button.disabled, name);
    button.click();
  });
  try {
    await render();
    assert.equal(env.host.querySelector('button'), null);
    Object.assign(window, { mlstackDesktop: { getBootstrap: async () => ({}) } });
    await render();
    for (const action of ['Close', 'Decline', 'Approve & launch']) {
      await click('Review & launch');
      assert.deepEqual([...env.host.querySelectorAll('ol code')].map(el => el.textContent),
        ['"python"', '"train.py"', '"a b"', '"x\\u202ey"', '""']);
      assert.match(env.host.textContent!, /91 seconds/);
      await click(action);
    }
    assert.deepEqual(decisions, ['cancelled', 'refused', 'launch']);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});

test('switching an interactive study to Act shows paths and preserves the draft until explicitly sent', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { default: AgentChat } = await import('../src/components/AgentChat.js');
  const root = createRoot(env.host);
  const actions: string[] = [];
  const render = (path: string) => act(async () => root.render(<AgentChat
    available acpMode="mock" acpDetail="Test" mode="discuss" onModeChange={mode => actions.push(mode)}
    messages={[]} liveEvents={[]} draft="train a model" onDraftChange={() => actions.push('draft changed')}
    busy={false} onSend={async () => { actions.push('sent'); }}
    editScope={{ projectRoot: '/repo', study: 'Baseline', mutable: [path], immutable: ['eval.py'] }}
  />));
  const click = (name: string) => act(async () => {
    const button = [...env.host.querySelectorAll('button')].find(b => b.textContent === name);
    assert.ok(button && !button.disabled, name);
    button.click();
  });
  try {
    await render('train.py');
    await click('Act');
    const text = env.host.querySelector('[role="dialog"]')!.textContent!;
    assert.match(text, /train\.py/);
    assert.match(text, /eval\.py/);
    await click('Cancel');
    await click('Act');
    await render('model.py');
    assert.equal(env.host.querySelector('[role="dialog"]'), null);
    assert.deepEqual(actions, []);
    await click('Act');
    await click('Switch to Act');
    assert.deepEqual(actions, ['act']);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});

test('interactive edit permission popup renders operation, target paths, and submits Allow once or Deny', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { default: AgentChat } = await import('../src/components/AgentChat.js');
  const root = createRoot(env.host);
  const decisions: Array<{ id: string; decision: string }> = [];
  const review = {
    review_id: 'edrev-1',
    project_id: 'proj-1',
    thread_id: 'thr-1',
    study_id: 'st-1',
    client_id: 'desk-1',
    turn_id: 'turn-1',
    mode: 'act' as const,
    operation: 'edit' as const,
    paths: ['train.py', 'configs/lr.yaml'],
    expires_at: new Date(Date.now() + 45_000).toISOString(),
  };
  const render = (reviews = [review]) => act(async () => root.render(<AgentChat
    available acpMode="mock" acpDetail="Test" mode="act" onModeChange={() => {}}
    messages={[]} liveEvents={[]} draft="" onDraftChange={() => {}}
    busy onSend={async () => {}}
    pendingEditReviews={reviews}
    onDecideEditReview={async (item, decision) => { decisions.push({ id: item.review_id, decision }); }}
  />));
  const click = (name: string) => act(async () => {
    const button = [...env.host.querySelectorAll('button')].find(b => b.textContent === name);
    assert.ok(button && !button.disabled, name);
    button.click();
  });
  try {
    await render();
    const dlg = env.host.querySelector('[role="alertdialog"]');
    assert.ok(dlg, 'EditPermissionPrompt must render alertdialog');
    assert.match(dlg.textContent!, /File permission requested/);
    assert.match(dlg.textContent!, /Edit/);
    assert.deepEqual([...dlg.querySelectorAll('code')].map(el => el.textContent), ['train.py', 'configs/lr.yaml']);
    await click('Allow once');
    await click('Deny');
    assert.deepEqual(decisions, [
      { id: 'edrev-1', decision: 'allow' },
      { id: 'edrev-1', decision: 'deny' },
    ]);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});

test('M5: edit review queue reconciles snapshots with event_seq without erasing newer opens or resurrecting resolved reviews, and skips expired entries', async () => {
  const {
    applyEditReviewOpen,
    applyEditReviewResolved,
    createEmptyEditReviewQueue,
    reconcileEditReviewSnapshot,
  } = await import('../src/edit-review-queue.js');

  const future = new Date(Date.now() + 60_000).toISOString();
  const past = new Date(Date.now() - 5_000).toISOString();
  const r1 = { review_id: 'r1', event_seq: 1, project_id: 'p', thread_id: 't', study_id: null, client_id: 'c', turn_id: 'u1', mode: 'act' as const, operation: 'edit' as const, paths: ['a.py'], expires_at: future };
  const r2 = { review_id: 'r2', event_seq: 3, project_id: 'p', thread_id: 't', study_id: null, client_id: 'c', turn_id: 'u1', mode: 'act' as const, operation: 'edit' as const, paths: ['b.py'], expires_at: future };

  // r1 opened at seq 1, r2 opened at seq 3, r1 resolved at seq 4; then delayed snapshot taken at seq 2 arrives containing only r1
  let q = createEmptyEditReviewQueue();
  q = applyEditReviewOpen(q, r1);
  q = applyEditReviewOpen(q, r2);
  q = applyEditReviewResolved(q, { review_id: 'r1', event_seq: 4 });
  q = reconcileEditReviewSnapshot(q, [r1], 2);
  assert.deepEqual(q.reviews.map(r => r.review_id), ['r2'], 'Delayed snapshot must neither resurrect r1 nor erase newer r2');

  // Expired head entry yields to next live entry in EditPermissionPrompt and errors stay scoped per review_id
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { EditPermissionPrompt } = await import('../src/components/EditPermissionPrompt.js');
  const root = createRoot(env.host);
  const expiredHead = { ...r1, review_id: 'r-exp', paths: ['old.py'], expires_at: past };
  try {
    await act(async () => root.render(
      <EditPermissionPrompt
        reviews={[expiredHead, r2]}
        onDecide={async () => { throw new Error('Network blip'); }}
      />,
    ));
    assert.match(env.host.textContent!, /b\.py/);
    assert.doesNotMatch(env.host.textContent!, /old\.py/);
    const allowBtn = [...env.host.querySelectorAll('button')].find(b => b.textContent === 'Allow once')!;
    await act(async () => allowBtn.click());
    assert.match(env.host.textContent!, /Network blip/);
    allowBtn.focus();
    assert.equal(document.activeElement, allowBtn);
    // Switching to another review must not inherit r2's error or focused action.
    const r3 = { ...r2, review_id: 'r3', paths: ['c.py'] };
    await act(async () => root.render(
      <EditPermissionPrompt reviews={[r3]} onDecide={async () => {}} />,
    ));
    assert.equal(allowBtn.isConnected, false);
    assert.equal(env.host.contains(document.activeElement), false);
    assert.doesNotMatch(env.host.textContent!, /Network blip/);
    assert.match(env.host.textContent!, /c\.py/);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});
