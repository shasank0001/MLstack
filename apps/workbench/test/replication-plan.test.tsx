import assert from 'node:assert/strict';
import test from 'node:test';
import { act } from 'react';
import { JSDOM } from 'jsdom';
import { ReplicationPlan } from '../src/components/ReplicationPlan.js';
import type { RunListItem } from '../src/types.js';

test('replication drafts require explicit action, preserve existing drafts and exclude unrelated or incomplete runs', async () => {
  const { window } = new JSDOM('<main></main>');
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import('react-dom/client');
  const host = window.document.querySelector('main')!;
  const root = createRoot(host);
  const base = { id: 'base', study_id: 's', status: 'completed', protocol_epoch: 1 } as RunListItem;
  const runs: RunListItem[] = [base, { ...base, id: 'outside', study_id: 'other' },
    { ...base, id: 'eval', job_kind: 'eval' }, { ...base, id: 'failed', status: 'failed' },
    { ...base, id: 'candidate', protocol_epoch: 2 }];
  const drafts: string[] = [];
  const render = (blocked?: string) => act(async () => root.render(
    <ReplicationPlan runs={runs} studyId="s" baselineId="base" preferredId="outside"
      blocked={blocked} onDraft={text => drafts.push(text)}/>));
  try {
    await render('Existing draft');
    assert.equal(host.querySelectorAll('option').length, 1);
    const button = host.querySelector('button')!;
    button.click();
    assert.equal(drafts.length, 0);
    await render();
    button.click();
    assert.equal(drafts.length, 1);
    assert.match(drafts[0]!, /baseline base with candidate candidate/);
    assert.match(drafts[0]!, /mismatch/);
  } finally {
    await act(async () => root.unmount());
    window.close();
  }
});
