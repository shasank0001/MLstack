import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { installDom } from './install-dom.js';
import type { EvidenceCandidate, ResearchAccess, ResearchCard } from '../src/types.js';

type SaveInput = Parameters<ResearchAccess['save']>[1];

function makeAccess(overrides: Partial<ResearchAccess> = {}): ResearchAccess {
  return {
    async library() { return { cards: [], candidates: [] }; },
    async save() {},
    async forget() {},
    async preview() { throw new Error('Recall preview is outside this component'); },
    ...overrides,
  } as ResearchAccess;
}

function makeCard(patch: Partial<ResearchCard> = {}): ResearchCard {
  return {
    id: 'card-1',
    revision: 'rev-1',
    title: 'Existing lesson',
    text: 'Original text',
    category: 'lesson',
    pinned: false,
    studyId: 'study-1',
    staleReasons: [],
    updatedAt: '2026-01-02T00:00:00.000Z',
    history: [],
    ...patch,
  };
}

function makeCandidate(patch: Partial<EvidenceCandidate> = {}): EvidenceCandidate {
  return {
    runId: 'run-1',
    studyId: 'study-1',
    title: 'Matched-seed observation',
    text: 'The matched seeds improved validation accuracy.',
    outcome: 'observation',
    staleReasons: ['Dataset revision changed'],
    conditions: 'CIFAR-10, validation split',
    digest: 'sha256:evidence-1',
    ...patch,
  };
}

function findButton(scope: ParentNode, label: string): HTMLButtonElement {
  const button = [...scope.querySelectorAll('button')].find(candidate =>
    candidate.textContent?.trim() === label || candidate.getAttribute('aria-label') === label);
  assert.ok(button, `Missing button: ${label}`);
  return button;
}

async function setup(access: ResearchAccess, suggestions: string[] = []) {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { ResearchLibrary } = await import('../src/components/ResearchLibrary.js');
  const root = createRoot(env.host);
  let changes = 0;
  let closes = 0;
  await act(async () => root.render(<ResearchLibrary access={access} studyId="study-1"
    suggestions={suggestions} onClose={() => { closes += 1; }} onChange={() => { changes += 1; }} />));

  return {
    host: env.host,
    get changes() { return changes; },
    get closes() { return closes; },
    button(label: string, scope: ParentNode = env.host) { return findButton(scope, label); },
    async click(label: string, scope: ParentNode = env.host) {
      await act(async () => {
        const button = findButton(scope, label);
        assert.equal(button.disabled, false, `Disabled button: ${label}`);
        button.click();
      });
    },
    async input(selector: string, value: string) {
      await act(async () => {
        const field = env.host.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
        assert.ok(field, `Missing field: ${selector}`);
        const prototype = field.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(field, value);
        field.dispatchEvent(new Event('input', { bubbles: true }));
      });
    },
    async select(selector: string, value: string) {
      await act(async () => {
        const field = env.host.querySelector<HTMLSelectElement>(selector);
        assert.ok(field, `Missing select: ${selector}`);
        field.value = value;
        field.dispatchEvent(new Event('change', { bubbles: true }));
      });
    },
    async toggle(selector: string) {
      await act(async () => {
        const field = env.host.querySelector<HTMLInputElement>(selector);
        assert.ok(field, `Missing checkbox: ${selector}`);
        field.click();
      });
    },
    async cleanup() {
      await act(async () => root.unmount());
      env.restore();
    },
  };
}

test('research cards filter locally, expose stale history and pin with the current revision', async () => {
  const cards = [
    makeCard({
      id: 'lesson-1', title: 'Warmup lesson', text: 'Use a short warmup.', runId: 'run-lesson',
      conditions: 'CPU only', staleReasons: ['Dataset changed'],
      history: [{ text: 'Earlier warmup text', updatedAt: '2026-01-01T00:00:00.000Z' }],
    }),
    makeCard({
      id: 'failure-1', revision: 'rev-2', title: 'Failed setup', text: 'Out of memory',
      category: 'failure', pinned: true, updatedAt: '2026-01-03T00:00:00.000Z',
    }),
  ];
  const saves: { studyId: string; input: SaveInput }[] = [];
  const ui = await setup(makeAccess({
    async library(studyId) {
      assert.equal(studyId, 'study-1');
      return { cards, candidates: [] };
    },
    async save(studyId, input) { saves.push({ studyId, input }); },
  }));
  const lesson = () => ui.host.querySelector('[data-card-id="lesson-1"]')!;
  try {
    assert.match(ui.host.textContent!, /Dataset changed/);
    await ui.input('[aria-label="Search research memory"]', 'WARMUP');
    assert.equal(ui.host.querySelectorAll('[data-card-id]').length, 1);
    assert.ok(lesson());
    await ui.input('[aria-label="Search research memory"]', '');
    await ui.select('[aria-label="Filter by category"]', 'failure');
    assert.equal(ui.host.querySelectorAll('[data-card-id]').length, 1);
    assert.ok(ui.host.querySelector('[data-card-id="failure-1"]'));
    await ui.select('[aria-label="Filter by category"]', 'all');
    await ui.input('[aria-label="Search research memory"]', 'warmup');

    await ui.click('History', lesson());
    assert.match(ui.host.textContent!, /Current revision/);
    assert.match(ui.host.textContent!, /Earlier warmup text/);
    assert.equal(saves.length, 0);
    await ui.click('Back');
    await ui.click('Pin', lesson());

    assert.deepEqual(saves[0], {
      studyId: 'study-1',
      input: {
        id: 'lesson-1', revision: 'rev-1', title: 'Warmup lesson', text: 'Use a short warmup.',
        category: 'lesson', pinned: true, runId: 'run-lesson',
      },
    });
    assert.equal(ui.changes, 1);
  } finally {
    await ui.cleanup();
  }
});

test('manual creates reject duplicate titles locally and edits keep title and category fixed', async () => {
  const card = makeCard();
  const saves: { studyId: string; input: SaveInput }[] = [];
  const ui = await setup(makeAccess({
    async library() { return { cards: [card], candidates: [] }; },
    async save(studyId, input) { saves.push({ studyId, input }); },
  }));
  try {
    await ui.click('New lesson');
    await ui.input('[aria-label="Card title"]', '  existing LESSON  ');
    await ui.input('[aria-label="Card text"]', 'A duplicate title');
    assert.match(ui.host.querySelector('[role="alert"]')!.textContent!, /title is already in use/);
    assert.equal(ui.button('Save to library').disabled, true);
    assert.equal(saves.length, 0);

    await ui.input('[aria-label="Card title"]', '  Unique hypothesis  ');
    await ui.select('[aria-label="Card category"]', 'hypothesis');
    await ui.input('[aria-label="Card text"]', '  Compare matched seeds.  ');
    await ui.toggle('[aria-label="Pinned"]');
    await ui.click('Save to library');
    assert.deepEqual(saves[0], {
      studyId: 'study-1',
      input: {
        revision: null, title: 'Unique hypothesis', text: 'Compare matched seeds.',
        category: 'hypothesis', pinned: true,
      },
    });

    await ui.click('Edit', ui.host.querySelector('[data-card-id="card-1"]')!);
    assert.equal(ui.host.querySelector<HTMLInputElement>('[aria-label="Card title"]')!.readOnly, true);
    assert.equal(ui.host.querySelector<HTMLSelectElement>('[aria-label="Card category"]')!.disabled, true);
    await ui.input('[aria-label="Card text"]', 'Edited text');
    await ui.click('Save changes');
    assert.deepEqual(saves[1], {
      studyId: 'study-1',
      input: {
        id: 'card-1', revision: 'rev-1', title: 'Existing lesson', text: 'Edited text',
        category: 'lesson', pinned: false,
      },
    });
    assert.equal(ui.changes, 2);
  } finally {
    await ui.cleanup();
  }
});

test('message and evidence suggestions save only after explicit review and evidence stays immutable', async () => {
  const candidate = makeCandidate();
  const saves: { studyId: string; input: SaveInput }[] = [];
  const ui = await setup(makeAccess({
    async library() { return { cards: [], candidates: [candidate] }; },
    async save(studyId, input) { saves.push({ studyId, input }); },
  }), ['Remember this constraint\nUse matched seeds.']);
  try {
    assert.equal(saves.length, 0);
    assert.match(ui.host.textContent!, /Review suggestions from your messages/);
    await ui.click('Review suggestion');
    assert.deepEqual([...ui.host.querySelectorAll<HTMLOptionElement>('[aria-label="Card category"] option')]
      .map(option => option.value), ['lesson', 'hypothesis', 'constraint']);
    await ui.input('[aria-label="Card title"]', 'Reviewed constraint');
    await ui.select('[aria-label="Card category"]', 'constraint');
    assert.equal(saves.length, 0);
    await ui.click('Save to library');
    assert.deepEqual(saves[0], {
      studyId: 'study-1',
      input: {
        revision: null, title: 'Reviewed constraint',
        text: 'Remember this constraint\nUse matched seeds.', category: 'constraint', pinned: false,
      },
    });

    await ui.click('Review evidence');
    assert.equal(ui.host.querySelector<HTMLInputElement>('[aria-label="Card title"]')!.readOnly, true);
    assert.equal(ui.host.querySelector<HTMLTextAreaElement>('[aria-label="Card text"]')!.readOnly, true);
    assert.equal(ui.host.querySelector<HTMLSelectElement>('[aria-label="Card category"]')!.disabled, true);
    assert.equal(ui.host.querySelector<HTMLSelectElement>('[aria-label="Card category"]')!.value, 'observation');
    await ui.toggle('[aria-label="Pinned"]');
    assert.equal(saves.length, 1);
    await ui.click('Save to library');
    assert.deepEqual(saves[1], {
      studyId: 'study-1',
      input: {
        revision: null, title: candidate.title, text: candidate.text, category: 'observation',
        pinned: true, runId: 'run-1', digest: 'sha256:evidence-1',
      },
    });
    assert.equal(ui.changes, 2);
    assert.equal([...ui.host.querySelectorAll('h4')].some(heading => heading.textContent === 'Evidence candidates'), false);
  } finally {
    await ui.cleanup();
  }
});

test('forget requires confirmation and close remains a separate action', async () => {
  const card = makeCard();
  let cards = [card];
  const forgets: { studyId: string; card: ResearchCard }[] = [];
  const ui = await setup(makeAccess({
    async library() { return { cards, candidates: [] }; },
    async forget(studyId, forgotten) {
      forgets.push({ studyId, card: forgotten });
      cards = [];
    },
  }));
  try {
    await ui.click('Forget', ui.host.querySelector('[data-card-id="card-1"]')!);
    assert.match(ui.host.textContent!, /Forget research card\?/);
    assert.equal(forgets.length, 0);
    await ui.click('Keep card');
    assert.equal(forgets.length, 0);
    assert.equal(ui.closes, 0);

    await ui.click('Forget', ui.host.querySelector('[data-card-id="card-1"]')!);
    await ui.click('Forget card');
    assert.equal(forgets.length, 1);
    assert.equal(forgets[0]!.studyId, 'study-1');
    assert.equal(forgets[0]!.card, card);
    assert.equal(ui.changes, 1);
    assert.match(ui.host.textContent!, /No research cards saved for this project/);
    await ui.click('Close');
    assert.equal(ui.closes, 1);
  } finally {
    await ui.cleanup();
  }
});

test('reload after a concurrent change replaces the stale revision without closing the library', async () => {
  let revision = 'original';
  const submitted: (string | null)[] = [];
  const ui = await setup(makeAccess({
    async library() { return { cards: [makeCard({ revision })], candidates: [] }; },
    async save(_, input) {
      submitted.push(input.revision);
      if (input.revision !== revision) throw new Error('Memory changed. Reload before editing.');
    },
  }));
  try {
    revision = 'updated';
    await ui.click('Pin Existing lesson');
    await ui.click('Reload');
    await ui.click('Pin Existing lesson');
    assert.deepEqual(submitted, ['original', 'updated']);
    assert.equal(ui.closes, 0);
  } finally { await ui.cleanup(); }
});
