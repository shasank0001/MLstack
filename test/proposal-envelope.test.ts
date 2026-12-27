import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractProposedRunsFromText,
  partitionProposedRuns,
  resolveProposalEnvelope,
} from '../integrations/agents/acp/proposals.js';
import { AcpProtocolError } from '../integrations/agents/antigravity/protocol.js';
import { parseChatProposalDraft } from '../packages/daemon/src/chat-proposal.js';

const a = { name: 'run-a', seed: 101 };
const b = { name: 'run-b', seed: 102 };
const fence = (payload: unknown) => '```mlstack-proposal\n' + JSON.stringify(payload) + '\n```';
const invalid = (error: unknown) => error instanceof AcpProtocolError && error.code === 'invalid_response';

test('one proposal block accepts a single run, array or runs wrapper in order', () => {
  assert.deepEqual(extractProposedRunsFromText(fence(a)), [a]);
  for (const payload of [[a, b], { runs: [a, b] }]) {
    assert.deepEqual(extractProposedRunsFromText(fence(payload)), [a, b]);
  }
  for (const text of ['Use the mlstack-proposal format.', '```python\nprint(1)\n```']) {
    assert.deepEqual(extractProposedRunsFromText(text), []);
    assert.equal(parseChatProposalDraft(text), null);
  }
});

test('proposal closers must be standalone and runs wrappers must be unambiguous', () => {
  const misleadingClosure = '```mlstack-proposal\n' + JSON.stringify(a) + '\n```python\nprint(1)\n```';
  assert.throws(() => extractProposedRunsFromText(misleadingClosure), invalid);
  assert.throws(() => resolveProposalEnvelope(undefined, undefined, misleadingClosure), invalid);
  assert.throws(() => extractProposedRunsFromText(fence({ name: 'run-a', runs: [b] })), invalid);
  assert.throws(() => extractProposedRunsFromText(fence({ runs: [b], seed: 102 })), invalid);
});

test('reject the entire response when a proposal is incomplete, invalid or repeated', () => {
  const incomplete = '```mlstack-proposal\n' + JSON.stringify(b);
  const malformed = '```mlstack-proposal\n{bad json}\n```';
  for (const text of [incomplete, malformed, fence({ foo: 'bar' }), ...[incomplete, malformed, fence(b)]
    .map(tail => fence(a) + '\n' + tail)]) {
    assert.throws(() => extractProposedRunsFromText(text), invalid);
    assert.throws(() => resolveProposalEnvelope([a], undefined, text), invalid);
    assert.equal(parseChatProposalDraft(text), null);
  }
});

test('partitioning preserves every run in order, including when no slots remain', () => {
  const runs = extractProposedRunsFromText(fence([a, b]));
  for (const cap of [0, 1, 2, 3]) {
    const { accepted, excess } = partitionProposedRuns(runs, cap);
    assert.equal(accepted.length, Math.min(2, cap));
    assert.deepEqual([...accepted, ...excess], [a, b]);
  }
});

test('structured and fenced proposals must agree, regardless of object key order', () => {
  assert.deepEqual(resolveProposalEnvelope(undefined, undefined, ''), []);
  assert.deepEqual(resolveProposalEnvelope(undefined, undefined, fence(a)), [a]);
  assert.deepEqual(resolveProposalEnvelope(undefined, a, ''), [a]);
  assert.deepEqual(resolveProposalEnvelope([a, b], a, fence([{ seed: 101, name: 'run-a' }, b])), [a, b]);
  assert.throws(() => resolveProposalEnvelope([a, b], b, ''), invalid);
  assert.throws(() => resolveProposalEnvelope([], a, ''), invalid);
  assert.throws(() => resolveProposalEnvelope([], undefined, fence(a)), invalid);
  assert.throws(() => resolveProposalEnvelope([a], undefined, fence([a, b])), invalid);
  assert.throws(() => resolveProposalEnvelope(undefined, a, fence(b)), invalid);
  assert.throws(() => resolveProposalEnvelope(undefined, undefined, fence(a), fence(b)), invalid);
});
