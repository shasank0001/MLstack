import { resolve } from 'node:path';
import { stdout } from 'node:process';
import { parseArgs } from 'node:util';
import { Store } from '@mlstack/engine';
import { getContextMemory, type ContextScope, type MemoryAck } from './memory.js';

const memoryCliOptions = {
  project: { type: 'string', short: 'p' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  scope: { type: 'string' },
  key: { type: 'string' },
  text: { type: 'string' },
  query: { type: 'string' },
} as const;

export const memoryCliHelp = `MLStack scoped context memory CLI

Usage:
  mlstack [--project PATH] memory status
  mlstack [--project PATH] memory list [--scope all|user|project]
  mlstack [--project PATH] memory search WORDS... [--scope all|user|project]
  mlstack [--project PATH] memory search --query TEXT [--scope all|user|project]
  mlstack [--project PATH] memory record --key KEY --text TEXT [--scope project|user]
  mlstack [--project PATH] memory forget ID [--scope project|user]
`;

function required(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${label} is required`);
  }
  return value;
}

export async function runMemoryCli(
  args: readonly string[],
  output?: (text: string) => void,
): Promise<void> {
  const emit = output ?? ((text: string) => { stdout.write(text); });
  const print = (value: unknown) => emit(`${JSON.stringify(value, null, 2)}\n`);
  const { values: v, positionals: p } = parseArgs({
    args: [...args],
    options: memoryCliOptions,
    allowPositionals: true,
  });

  if (p[0] !== 'memory') {
    throw new Error(`Expected memory command, got: ${p[0] ?? '(none)'}`);
  }
  if (v.help || p[1] === 'help') {
    emit(memoryCliHelp);
    return;
  }

  const action = p[1] ?? 'status';
  if (v.scope !== undefined && !['user', 'project', 'all'].includes(v.scope)) {
    throw new Error('--scope must be user, project or all');
  }
  const scope = v.scope as ContextScope | 'all' | undefined;

  if (!['status', 'list', 'search', 'record', 'forget'].includes(action)) {
    throw new Error('Memory actions: status, list, search, record, forget');
  }

  let query = '';
  let recordKey = '';
  let recordText = '';
  let forgetId = '';
  if (action === 'search') {
    query = required(v.query ?? p.slice(2).join(' '), 'query');
  } else if (action === 'record' || action === 'forget') {
    if (scope === 'all') {
      throw new Error('Choose user or project scope for memory changes');
    }
    if (action === 'record') {
      recordKey = required(v.key, '--key');
      recordText = required(v.text, '--text');
    } else {
      forgetId = required(p[2], 'memory ID');
    }
  }

  const store = new Store(resolve(v.project ?? process.cwd()));
  try {
    const memory = getContextMemory(store);
    if (action === 'status') {
      print(memory.status());
      return;
    }
    if (action === 'list') {
      print({ records: await memory.list(scope ?? 'all'), status: memory.status() });
      return;
    }
    if (action === 'search') {
      print({ records: await memory.search(query, scope ?? 'all'), status: memory.status() });
      return;
    }

    const writeScope: ContextScope = scope === 'user' ? 'user' : 'project';
    let acknowledgement: MemoryAck;
    if (action === 'record') {
      acknowledgement = await memory.record({
        scope: writeScope,
        key: recordKey,
        text: recordText,
        source: 'user',
      });
    } else {
      acknowledgement = await memory.forget(forgetId, writeScope);
    }
    print(acknowledgement);
    if (!acknowledgement.ok) {
      throw new Error(acknowledgement.error || 'Context memory change was not saved');
    }
  } finally {
    store.close();
  }
}
