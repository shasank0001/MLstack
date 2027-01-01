// Offline R6 planning. No ledger writes, approvals, provider calls or launches.
import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const datasets = new Map([
  ['cal-housing', {
    protocol: { dataset: 'cal-housing-r6-v1', split: 'val_3096_seed20261228', evaluation: 'rmse-40ep-v1' },
    files: {
      'train_val.npz': 'e76e4a669dc29267203dc4aee2f79b7564ba8eba0fe8b7c4fd857b85c279f58c',
    },
    splitFile: 'train_val.npz',
    metric: 'val_rmse', direction: 'minimize', exploration: 8, seconds: 600, timeout: 90,
  }],
  ['cifar100', {
    protocol: { dataset: 'cifar100-r6-v2', split: 'val_5k_seed20261228', evaluation: 'top1-acc-10ep-v1' },
    files: {
      'split_r6_45k_5k.json': 'e8d388e76b552f0abbfe1f9c916737f55c0011cca5268f681832dfa632b6626d',
      'cifar-100-python/train': '735e79b04f092ca3d2e6d07f368c0a7d70d48c48d28865950cc24454cf45129b',
      'cifar-100-python/meta': 'a5d4786345c961390f865e93b434dbd5c6904ce880667e0cb888c97d449f28b9',
    },
    splitFile: 'split_r6_45k_5k.json',
    metric: 'val_acc', direction: 'maximize', exploration: 6, seconds: 900, timeout: 180,
  }],
]);

export function planArm(dataset, arm, python) {
  const spec = datasets.get(dataset);
  if (!spec || !['baseline', 'conventional', 'repaired', 'earlier'].includes(arm)) {
    throw new Error('Unknown R6 dataset or arm');
  }
  if (!isAbsolute(python)) throw new Error('Expected an absolute Python executable path');
  const confirmation = [201, 202, 203, 204, 205];
  const search = arm === 'baseline' ? 0 : spec.exploration;
  const anchor = search ? 1 : 0;
  return {
    dataset, arm,
    exploration: { seed: 101, anchor_runs: anchor, candidate_runs: search - anchor },
    confirmation,
    config: {
      command_template: [python, 'train.py'], eval_command_template: [python, 'eval.py'],
      metric: spec.metric, direction: spec.direction, protocol: { ...spec.protocol },
      immutable_paths: ['data_split.py', 'eval.py', 'mlstack_log.py'],
      mutable_paths: ['train.py', 'model.py'], symlink_caches: { datasets: 'datasets' },
      max_runs: search + confirmation.length, max_concurrent_runs: 1,
      max_wall_time_sec: spec.timeout, max_total_wall_time_sec: spec.seconds,
      promote_after_seeds: confirmation.length, promote_require_ci: true,
      auto_promote: false, auto_prune: false,
      sandbox: { mode: 'required', allow_network: false },
      sinks: ['mlflow'], watchdogs: { enable_baseline_pruning: false },
      ...(arm === 'earlier' ? {} : {
        split_role: 'validation', split_digest: spec.files[spec.splitFile],
        allowed_device_ids: ['0'], reserved_confirmations: search ? confirmation.length : 0,
        max_elapsed_sec: spec.seconds, confirmation_seeds: [...confirmation],
        startup_check: { enabled: true, timeout_seconds: 30, stop_on_mismatch: true },
      }),
    },
  };
}

export function publicDigests(dataset) {
  return { ...datasets.get(dataset).files };
}

// A cache is exposed as a whole. Reject unexpected entries, including any test labels.
export async function checkPublicData(dataset, root) {
  const files = datasets.get(dataset).files;
  const base = resolve(root);
  if (realpathSync(base) !== base) throw new Error('Public directory contains a symlink');
  const remaining = new Set(Object.keys(files));
  async function visit(dir) {
    for (const name of readdirSync(join(base, dir))) {
      const rel = join(dir, name);
      const path = join(base, rel);
      const st = lstatSync(path);
      if (st.isSymbolicLink()) throw new Error('Unexpected symlink in public data');
      if (st.isDirectory() && Object.keys(files).some(f => f.startsWith(rel + '/'))) {
        await visit(rel);
        continue;
      }
      if (!st.isFile() || !remaining.delete(rel)) throw new Error('Unexpected public cache entry');
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(path)) hash.update(chunk);
      if (hash.digest('hex') !== files[rel]) throw new Error('Public data digest mismatch for ' + rel);
    }
  }
  await visit('');
  if (remaining.size) throw new Error('Missing public files: ' + [...remaining].join(', '));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [command, dataset, arm, root, python] = process.argv.slice(2);
    if (command !== 'plan' || process.argv.length !== 7) {
      throw new Error('Usage: node benchmarks/r6-matched.mjs plan <dataset> <arm> <public-directory> <absolute-python>');
    }
    const plan = planArm(dataset, arm, python);
    await checkPublicData(dataset, root);
    console.log(JSON.stringify(plan, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
