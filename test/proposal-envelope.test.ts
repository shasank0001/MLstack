import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractProposedRunsFromText,
  partitionProposedRuns,
  resolveProposalEnvelope,
} from '../integrations/agents/acp/proposals.js';
import { AcpProtocolError } from '../integrations/agents/antigravity/protocol.js';
import { parseChatProposalDraft } from '../packages/daemon/src/chat-proposal.js';

const VALID_SPEC_A = { name: 'run-a', seed: 101 };
const VALID_SPEC_B = { name: 'run-b', seed: 102 };

function fence(payload: string): string {
  return '```mlstack-proposal\n' + payload + '\n```';
}

// ---------------------------------------------------------------------------
// extractProposedRunsFromText: single fence behavior (controls)
// ---------------------------------------------------------------------------

test('P0-5: single valid fence returns the proposal', () => {
  const runs = extractProposedRunsFromText(fence(JSON.stringify(VALID_SPEC_A)));
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.name, 'run-a');
});

test('P0-5: single fence with JSON array returns all entries', () => {
  const runs = extractProposedRunsFromText(fence(JSON.stringify([VALID_SPEC_A, VALID_SPEC_B])));
  assert.equal(runs.length, 2);
  assert.equal(runs[0]?.name, 'run-a');
  assert.equal(runs[1]?.name, 'run-b');
});

test('P0-5: single fence with {runs: [...]} wrapper returns all entries', () => {
  const runs = extractProposedRunsFromText(fence(JSON.stringify({ runs: [VALID_SPEC_A, VALID_SPEC_B] })));
  assert.equal(runs.length, 2);
});

test('P0-5: ordinary prose without fences returns empty array', () => {
  assert.deepEqual(extractProposedRunsFromText('Just some ordinary prose about training.'), []);
});

test('P0-5: ordinary code fences (non-proposal) return empty array', () => {
  const text = 'Here is code:\n```python\nprint("hello")\n```\nMore prose.';
  assert.deepEqual(extractProposedRunsFromText(text), []);
});

test('P0-5: prose mentioning mlstack-proposal inline without fence returns empty', () => {
  assert.deepEqual(extractProposedRunsFromText('Use the mlstack-proposal format for runs.'), []);
});

// ---------------------------------------------------------------------------
// extractProposedRunsFromText: multiple fences must be rejected
// ---------------------------------------------------------------------------

test('P0-5: two valid proposal fences are rejected (second block must not disappear)', () => {
  const text = fence(JSON.stringify(VALID_SPEC_A)) + '\nSome text.\n' + fence(JSON.stringify(VALID_SPEC_B));
  assert.throws(
    () => extractProposedRunsFromText(text),
    (err: unknown) => err instanceof AcpProtocolError && err.code === 'invalid_response',
    'Expected AcpProtocolError for multiple proposal fences',
  );
});

test('P0-5: second fence with malformed JSON is still rejected (not silently ignored)', () => {
  const text = fence(JSON.stringify(VALID_SPEC_A)) + '\n' + fence('{invalid json');
  assert.throws(
    () => extractProposedRunsFromText(text),
    (err: unknown) => err instanceof AcpProtocolError && err.code === 'invalid_response',
  );
});

test('P0-5: three proposal fences are rejected', () => {
  const text = [VALID_SPEC_A, VALID_SPEC_B, { name: 'run-c', seed: 103 }]
    .map(s => fence(JSON.stringify(s)))
    .join('\n');
  assert.throws(
    () => extractProposedRunsFromText(text),
    (err: unknown) => err instanceof AcpProtocolError && err.code === 'invalid_response',
  );
});

// ---------------------------------------------------------------------------
// extractProposedRunsFromText: incomplete fences must be rejected
// ---------------------------------------------------------------------------

test('P0-5: opening fence without closing fence is rejected', () => {
  const text = '```mlstack-proposal\n' + JSON.stringify(VALID_SPEC_A);
  assert.throws(
    () => extractProposedRunsFromText(text),
    (err: unknown) => err instanceof AcpProtocolError && err.code === 'invalid_response',
  );
});

test('P0-5: valid fence followed by incomplete second fence is rejected', () => {
  const text = fence(JSON.stringify(VALID_SPEC_A)) + '\n```mlstack-proposal\n' + JSON.stringify(VALID_SPEC_B);
  assert.throws(
    () => extractProposedRunsFromText(text),
    (err: unknown) => err instanceof AcpProtocolError && err.code === 'invalid_response',
  );
});

test('P0-5: malformed JSON inside a single fence is rejected', () => {
  assert.throws(
    () => extractProposedRunsFromText(fence('{not valid json}')),
    (err: unknown) => err instanceof AcpProtocolError && err.code === 'invalid_response',
  );
});

test('P0-5: fence with non-proposal JSON is rejected', () => {
  assert.throws(
    () => extractProposedRunsFromText(fence(JSON.stringify({ foo: 'bar' }))),
    (err: unknown) => err instanceof AcpProtocolError && err.code === 'invalid_response',
  );
});

// ---------------------------------------------------------------------------
// partitionProposedRuns: valid array excess is fully accounted for
// ---------------------------------------------------------------------------

test('P0-5: array over cap accounts for every entry (accepted + excess = total)', () => {
  const three = [VALID_SPEC_A, VALID_SPEC_B, { name: 'run-c', seed: 103 }];
  const { accepted, excess } = partitionProposedRuns(three, 2);
  assert.equal(accepted.length, 2);
  assert.equal(excess.length, 1);
  assert.equal(accepted.length + excess.length, three.length);
  assert.equal(excess[0]?.name, 'run-c');
});

test('P0-5: array within cap has no excess', () => {
  const { accepted, excess } = partitionProposedRuns([VALID_SPEC_A], 3);
  assert.equal(accepted.length, 1);
  assert.equal(excess.length, 0);
});

test('P0-5: single fence array over cap round-trips through extract + partition', () => {
  const three = [VALID_SPEC_A, VALID_SPEC_B, { name: 'run-c', seed: 103 }];
  const runs = extractProposedRunsFromText(fence(JSON.stringify(three)));
  const { accepted, excess } = partitionProposedRuns(runs, 1);
  assert.equal(accepted.length + excess.length, 3);
});

// ---------------------------------------------------------------------------
// resolveProposalEnvelope: conflicting structured/text envelopes
// ---------------------------------------------------------------------------

test('P0-5: structured only, no text fences, returns structured', () => {
  const runs = resolveProposalEnvelope([VALID_SPEC_A], undefined, 'No fences here.');
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.name, 'run-a');
});

test('P0-5: structured spec only, no text fences, returns structured', () => {
  const runs = resolveProposalEnvelope(undefined, VALID_SPEC_A, 'No fences here.');
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.name, 'run-a');
});

test('P0-5: text only, no structured, returns text runs', () => {
  const runs = resolveProposalEnvelope(undefined, undefined, fence(JSON.stringify(VALID_SPEC_A)));
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.name, 'run-a');
});

test('P0-5: neither structured nor text returns empty', () => {
  const runs = resolveProposalEnvelope(undefined, undefined, 'plain prose');
  assert.deepEqual(runs, []);
});

test('P0-5: structured and text agree, returns runs without error', () => {
  const runs = resolveProposalEnvelope([VALID_SPEC_A], undefined, fence(JSON.stringify(VALID_SPEC_A)));
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.name, 'run-a');
});

test('P0-5: structured and text disagree, rejects with invalid_response', () => {
  assert.throws(
    () => resolveProposalEnvelope([VALID_SPEC_A], undefined, fence(JSON.stringify(VALID_SPEC_B))),
    (err: unknown) => err instanceof AcpProtocolError && err.code === 'invalid_response',
    'Expected rejection when structured and text envelopes conflict',
  );
});

test('P0-5: structured spec and text fence disagree, rejects', () => {
  assert.throws(
    () => resolveProposalEnvelope(undefined, VALID_SPEC_A, fence(JSON.stringify(VALID_SPEC_B))),
    (err: unknown) => err instanceof AcpProtocolError && err.code === 'invalid_response',
  );
});

test('P0-5: structured array and text array with different lengths, rejects', () => {
  assert.throws(
    () => resolveProposalEnvelope([VALID_SPEC_A], undefined, fence(JSON.stringify([VALID_SPEC_A, VALID_SPEC_B]))),
    (err: unknown) => err instanceof AcpProtocolError && err.code === 'invalid_response',
  );
});

test('P0-5: structured present and text has multiple fences, rejects', () => {
  const text = fence(JSON.stringify(VALID_SPEC_A)) + '\n' + fence(JSON.stringify(VALID_SPEC_B));
  assert.throws(
    () => resolveProposalEnvelope([VALID_SPEC_A], undefined, text),
    (err: unknown) => err instanceof AcpProtocolError && err.code === 'invalid_response',
  );
});

// ---------------------------------------------------------------------------
// daemon chat-proposal: already guards single marker, verify edge cases
// ---------------------------------------------------------------------------

test('P0-5: chat proposal rejects two fences', () => {
  const text = fence(JSON.stringify({ name: 'chat-a', seed: 1 }))
    + '\n'
    + fence(JSON.stringify({ name: 'chat-b', seed: 2 }));
  assert.equal(parseChatProposalDraft(text), null);
});

test('P0-5: chat proposal rejects incomplete fence', () => {
  const text = '```mlstack-proposal\n' + JSON.stringify({ name: 'chat-a', seed: 1 });
  assert.equal(parseChatProposalDraft(text), null);
});

test('P0-5: chat proposal returns null for ordinary prose', () => {
  assert.equal(parseChatProposalDraft('Just ordinary prose.'), null);
});

test('P0-5: chat proposal returns null for non-proposal code fences', () => {
  const text = '```python\nprint("hello")\n```';
  assert.equal(parseChatProposalDraft(text), null);
});
