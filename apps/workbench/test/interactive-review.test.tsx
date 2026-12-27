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
