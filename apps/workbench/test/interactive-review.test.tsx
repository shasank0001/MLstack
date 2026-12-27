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
