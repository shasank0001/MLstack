import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { installDom } from './install-dom.js';
import type { DraftRequest } from '../src/components/StudyDraftEditor.js';

test('drafts keep separate buffers and require a fresh eligible preview after a workflow change', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { StudyDraftEditor } = await import('../src/components/StudyDraftEditor.js');
  const root = createRoot(env.host);
  const buffers = { current: { contract: '', proposal: '' } };
  const calls: string[] = [];
  let resolvePreview!: (value: Awaited<ReturnType<DraftRequest>>) => void;
  const late = new Promise<Awaited<ReturnType<DraftRequest>>>(resolve => { resolvePreview = resolve; });
  const request: DraftRequest = async action => {
    calls.push(action);
    if (action === 'contract-preview') return { preview: { config: { metric: 'accuracy' }, review_prompt: 'Review' } };
    if (action === 'assisted-draft') return { run: { id: 'run-42' } };
    if (calls.length === 2) return late;
    return { preview: { eligible: calls.length > 3, errors: [{ message: 'Missing seed' }] } };
  };
  const render = (id: string) => act(async () => root.render(<StudyDraftEditor busy={false}
    transitionId={id} request={request} buffers={buffers} onInspect={id => calls.push(id)} />));
  const area = () => env.host.querySelector('textarea')!;
  const edit = (text: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area(), text);
    area().dispatchEvent(new Event('input', { bubbles: true }));
  });
  const select = (value: string) => act(async () => {
    const control = env.host.querySelector('select')!;
    control.value = value;
    control.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const click = (label: string) => act(async () => {
    const button = [...env.host.querySelectorAll('button')].find(b => b.textContent === label);
    assert.ok(button && !button.disabled, label);
    button.click();
  });
  try {
    await render('a');
    await edit('{\n "x": }');
    await click('Preview draft');
    assert.match(env.host.querySelector('[role=alert]')!.textContent!, /line 2, column 7/);
    await click('Go to error');
    assert.equal(document.activeElement, area());
    assert.equal(area().value.slice(area().selectionStart, area().selectionEnd), '}');
    assert.equal(calls.length, 0);
    await edit('{"seed":1}');
    await select('contract');
    assert.equal(area().value, '');
    await edit('{}');
    await click('Preview draft');
    assert.match(env.host.querySelector('.contract-changes')!.textContent!, /accuracy/);
    await select('proposal');
    assert.equal(area().value, '{"seed":1}');
    await click('Preview draft');
    await render('b');
    await act(async () => resolvePreview({ preview: { eligible: true } }));
    assert.match(env.host.textContent!, /workflow changed/);
    await click('Preview draft');
    assert.match(env.host.textContent!, /Missing seed/);
    await click('Preview draft');
    await click('Save proposed run');
    assert.equal(area().value, '');
    await click('Inspect run');
    assert.deepEqual(calls, ['contract-preview', 'runs/preview', 'runs/preview', 'runs/preview', 'assisted-draft', 'run-42']);
    await act(async () => root.render(null));
    await render('b');
    assert.equal(area().value, '');
    await select('contract');
    assert.equal(area().value, '{}');
    assert.equal(env.host.querySelector('.contract-changes'), null);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});
