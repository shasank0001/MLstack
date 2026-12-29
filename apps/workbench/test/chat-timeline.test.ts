import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatTimeline } from '../src/chat-timeline.js';
import type { ChatMessage } from '../src/types.js';

const ts = '2026-12-29T10:00:00.000Z';

function assistant(overrides: Partial<ChatMessage>): ChatMessage {
  return {
    id: 'a-1',
    role: 'assistant',
    mode: 'discuss',
    timestamp: ts,
    text: '',
    status: 'completed',
    events: [],
    ...overrides,
  };
}

test('chatTimeline merges status updates for the same callId and preserves failed result over tool_result', () => {
  const groups = chatTimeline(assistant({
    text: 'Checking config.Done.',
    status: 'running',
    events: [
      { type: 'message', text: 'Checking config.', timestamp: ts },
      { type: 'tool_call', callId: 'c1', name: 'read_file', status: 'pending', timestamp: ts },
      { type: 'tool_call', callId: 'c1', name: 'read_file', status: 'in_progress', timestamp: ts },
      { type: 'tool_call', callId: 'c1', name: 'read_file', status: 'failed', timestamp: ts },
      { type: 'message', text: 'Done.', timestamp: ts },
      { type: 'tool_result', callId: 'c1', name: 'read_file', timestamp: ts },
    ],
  }));
  assert.equal(groups.length, 1);
  assert.equal(groups[0]!.offset, 'Checking config.'.length);
  assert.deepEqual(groups[0]!.rows, [
    { kind: 'tool', name: 'read_file', running: false, result: 'failed' },
  ]);
});

test('chatTimeline renders retried tool calls with the same callId as a new chronological step', () => {
  const groups = chatTimeline(assistant({
    text: 'First try. Retrying now.',
    status: 'running',
    events: [
      { type: 'message', text: 'First try. ', timestamp: ts },
      { type: 'tool_call', callId: 'c1', name: 'execute', status: 'in_progress', timestamp: ts },
      { type: 'tool_call', callId: 'c1', name: 'execute', status: 'failed', timestamp: ts },
      { type: 'message', text: 'Retrying now.', timestamp: ts },
      { type: 'tool_call', callId: 'c1', name: 'execute', status: 'in_progress', timestamp: ts },
    ],
  }));
  assert.equal(groups.length, 2);
  assert.equal(groups[0]!.offset, 'First try. '.length);
  assert.deepEqual(groups[0]!.rows, [
    { kind: 'tool', name: 'execute', running: false, result: 'failed' },
  ]);
  assert.equal(groups[1]!.offset, 'First try. Retrying now.'.length);
  assert.deepEqual(groups[1]!.rows, [
    { kind: 'tool', name: 'execute', running: true },
  ]);
});

test('chatTimeline distinguishes orphaned tool_result with an unseen callId from untagged results', () => {
  const groups = chatTimeline(assistant({
    text: 'Step one. Step two.',
    events: [
      { type: 'message', text: 'Step one. ', timestamp: ts },
      { type: 'tool_result', callId: 'missing', name: 'search', timestamp: ts },
      { type: 'message', text: 'Step two.', timestamp: ts },
      { type: 'tool_result', name: 'read', timestamp: ts },
    ],
  }));
  assert.equal(groups.length, 2);
  assert.deepEqual(groups[0]!.rows, [
    { kind: 'tool', name: 'search', running: false, result: 'Result received (call not seen)' },
  ]);
  assert.deepEqual(groups[1]!.rows, [
    { kind: 'tool', name: 'read', running: false, result: 'Result received' },
  ]);
});

test('chatTimeline clamps out-of-range offsets, keeps leading tools at offset 0, and groups adjacent events', () => {
  const groups = chatTimeline(assistant({
    text: 'Short reply',
    events: [
      { type: 'tool_call', callId: 'pre', name: 'read', status: 'completed', timestamp: ts },
      { type: 'permission', action: 'edit', allowed: false, timestamp: ts },
      { type: 'status', state: 'session_started', timestamp: ts },
      { type: 'tool_call', callId: 'late', name: 'execute', status: 'completed', textOffset: 999, timestamp: ts },
    ],
  }));
  assert.equal(groups.length, 2);
  assert.equal(groups[0]!.offset, 0);
  assert.deepEqual(groups[0]!.rows, [
    { kind: 'tool', name: 'read', running: false, result: 'completed' },
    { kind: 'permission', name: 'edit', allowed: false },
  ]);
  assert.equal(groups[1]!.offset, 'Short reply'.length);
  assert.deepEqual(groups[1]!.rows, [
    { kind: 'tool', name: 'execute', running: false, result: 'completed' },
  ]);
});
