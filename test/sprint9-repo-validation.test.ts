import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMlctl } from '../mlctl.js';
import { Store, evaluatePromotionGate } from '@mlstack/engine';

function initGitRepo(root: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@mlstack.local'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'MLStack Test'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['add', '-A'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: 'ignore' });
}

const approveAll = { confirm: async () => true };

test('Repo 1 (New Repo archetype): tiny char-level language model — zero-edit regex -> structured lock-in -> readiness -> compare', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-s9-charlm-'));
  try {
    mkdirSync(join(root, 'data'), { recursive: true });
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n__pycache__/\n');
    writeFileSync(
      join(root, 'data', 'corpus.txt'),
      [
        'the quick brown fox jumps over the lazy dog and the fox runs fast.',
        'the quick brown dog jumps over the lazy fox and the dog runs fast.',
        'machine learning experiments require fixed splits and honest metrics.',
        'machine learning evaluations compare matched seeds on locked splits.',
      ].join('\n').repeat(8) + '\n',
    );
    writeFileSync(
      join(root, 'eval.py'),
      `import math

def compute_val_bpb(text, counts, vocab_size, alpha):
    total_bits = 0.0
    n = 0
    for i in range(len(text) - 1):
        c1, c2 = text[i], text[i + 1]
        row = counts.get(c1, {})
        denom = sum(row.values()) + alpha * vocab_size
        prob = (row.get(c2, 0.0) + alpha) / denom
        total_bits += -math.log2(prob)
        n += 1
    return total_bits / max(1, n)
`,
    );
    writeFileSync(
      join(root, 'train.py'),
      `import os, sys
from eval import compute_val_bpb

alpha = float(sys.argv[1]) if len(sys.argv) > 1 else 5.0
structured = '--structured' in sys.argv

text = open('data/corpus.txt', 'r', encoding='utf-8').read()
split_idx = int(len(text) * 0.8)
train_text, val_text = text[:split_idx], text[split_idx:]
vocab = sorted(set(text))

counts = {}
for i in range(len(train_text) - 1):
    c1, c2 = train_text[i], train_text[i + 1]
    counts.setdefault(c1, {})
    counts[c1][c2] = counts[c1].get(c2, 0.0) + 1.0

val_bpb = compute_val_bpb(val_text, counts, len(vocab), alpha)
print(f'alpha={alpha} val_bpb={val_bpb:.6f}')

if structured and os.environ.get('MLSTACK_METRICS_JSONL_PATH'):
    from mlstack_log import log
    log(step=1, val_bpb=round(val_bpb, 6))
`,
    );
    initGitRepo(root);
    await runMlctl(['init', '--project', root]);
    // These fixtures exercise local evidence only. Avoid a detached publisher racing teardown.
    writeFileSync(join(root, '.mlstack', 'sinks.json'), JSON.stringify({ sinks: ['fixture-local-only'] }));

    const interRes = await runMlctl([
      'study', 'create', '--project', root,
      '--title', 'Char-LM Onboarding', '--hypothesis', 'Lower val_bpb via smoothing tuning',
    ]);
    const interId = (interRes.output as { study: { id: string } }).study.id;

    // 1. Zero-edit first run using metrics_regex (no code changes, no --structured flag)
    const zeroProp = await runMlctl([
      'run', 'propose', '--project', root, '--study', interId,
      '--name', 'zero-edit-charlm',
      '--command-json', JSON.stringify(['python3', 'train.py', '5.0']),
      '--metric', 'val_bpb', '--direction', 'minimize',
      '--dataset', 'char-corpus-v1', '--split', 'val', '--evaluation', 'bpb',
      '--metrics-regex', JSON.stringify({ val_bpb: 'val_bpb=([0-9.eE+-]+)' }),
    ]);
    const zeroRunId = (zeroProp.output as { run: { id: string } }).run.id;
    await runMlctl(['run', 'approve', zeroRunId, '--project', root], approveAll);
    await runMlctl(['run', 'launch', zeroRunId, '--project', root]);
    const zeroWait = await runMlctl(['run', 'wait', zeroRunId, '--project', root, '--timeout', '20']);
    assert.equal(zeroWait.code, 0);
    const zeroRun = (zeroWait.output as { run: { status: string; ingestion: string; summary_metrics: { primary_final: number } } }).run;
    assert.equal(zeroRun.status, 'completed');
    assert.equal(zeroRun.ingestion, 'complete');
    assert.ok(zeroRun.summary_metrics.primary_final > 0);

    // 2. Autonomous contract pointing to regex-only baseline MUST be blocked on structured-metrics gate
    const cfgPath = join(root, '.mlstack', 'charlm-contract.json');
    writeFileSync(cfgPath, JSON.stringify({
      command_template: ['python3', 'train.py', '5.0', '--structured'],
      metric: 'val_bpb',
      direction: 'minimize',
      protocol: { dataset: 'char-corpus-v1', split: 'val', evaluation: 'bpb' },
      immutable_paths: ['eval.py', 'data/corpus.txt'],
      mutable_paths: ['train.py'],
      max_runs: 6,
      max_wall_time_sec: 30,
      max_total_wall_time_sec: 180,
    }));
    const autoRes = await runMlctl([
      'study', 'create', '--project', root,
      '--title', 'Char-LM Auto', '--hypothesis', 'Optimize smoothing alpha on locked eval.py',
      '--mode', 'autonomous', '--config', cfgPath, '--root-run', zeroRunId,
    ]);
    const autoId = (autoRes.output as { study: { id: string } }).study.id;

    const blockedReadiness = (await runMlctl(['study', 'readiness', autoId, '--project', root])).output as {
      readiness: string;
      ready_for_auto_mode: boolean;
      checks: { id: string; status: string }[];
    };
    assert.equal(blockedReadiness.readiness, 'blocked');
    assert.equal(blockedReadiness.ready_for_auto_mode, false);
    assert.equal(blockedReadiness.checks.find(c => c.id === 'metrics_and_protocol')?.status, 'fail');

    // 3. Step up to structured baseline + split_digest, adopt it, and verify readiness -> partially_ready -> ready
    const baseProp = await runMlctl([
      'run', 'propose', '--project', root, '--study', interId,
      '--name', 'structured-charlm-base',
      '--command-json', JSON.stringify(['python3', 'train.py', '5.0', '--structured']),
      '--metric', 'val_bpb', '--direction', 'minimize',
      '--dataset', 'char-corpus-v1', '--split', 'val', '--evaluation', 'bpb',
      '--split-digest', 'sha256:char-corpus-v1-80-20',
      '--seed', '1',
    ]);
    const baseRunId = (baseProp.output as { run: { id: string } }).run.id;
    await runMlctl(['run', 'approve', baseRunId, '--project', root], approveAll);
    await runMlctl(['run', 'launch', baseRunId, '--project', root]);
    assert.equal((await runMlctl(['run', 'wait', baseRunId, '--project', root, '--timeout', '20'])).code, 0);

    await runMlctl(['study', 'adopt-baseline', autoId, '--run', baseRunId, '--project', root]);
    const partialReadiness = (await runMlctl(['study', 'readiness', autoId, '--project', root])).output as {
      readiness: string;
      ready_for_auto_mode: boolean;
    };
    assert.equal(partialReadiness.readiness, 'partially_ready');
    assert.equal(partialReadiness.ready_for_auto_mode, true);

    await runMlctl(['study', 'approve', autoId, '--project', root], approveAll);
    const readyReadiness = (await runMlctl(['study', 'readiness', autoId, '--project', root])).output as {
      readiness: string;
      ready_for_auto_mode: boolean;
    };
    assert.equal(readyReadiness.readiness, 'ready');
    assert.equal(readyReadiness.ready_for_auto_mode, true);

    // 4. Controlled candidate (alpha=0.1) improves val_bpb on strict_matched protocol
    const candProp = await runMlctl([
      'run', 'propose', '--project', root, '--study', interId,
      '--name', 'structured-charlm-alpha01',
      '--command-json', JSON.stringify(['python3', 'train.py', '0.1', '--structured']),
      '--metric', 'val_bpb', '--direction', 'minimize',
      '--dataset', 'char-corpus-v1', '--split', 'val', '--evaluation', 'bpb',
      '--split-digest', 'sha256:char-corpus-v1-80-20',
      '--seed', '1',
      '--parent', baseRunId,
    ]);
    const candRunId = (candProp.output as { run: { id: string } }).run.id;
    await runMlctl(['run', 'approve', candRunId, '--project', root], approveAll);
    await runMlctl(['run', 'launch', candRunId, '--project', root]);
    assert.equal((await runMlctl(['run', 'wait', candRunId, '--project', root, '--timeout', '20'])).code, 0);

    const cmp = (await runMlctl(['compare', baseRunId, candRunId, '--project', root])).output as {
      compatibility: string;
      comparability_tier: string;
      delta: number;
    };
    assert.equal(cmp.compatibility, 'comparable');
    assert.equal(cmp.comparability_tier, 'strict_matched');
    assert.ok(cmp.delta < -0.5, `Expected significant val_bpb reduction, got delta=${cmp.delta}`);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Repo 2 (Organized Existing Repo archetype): synthetic vision classifier — log-only -> regex -> 5-seed statistical promotion', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-s9-vision-'));
  try {
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'eval'), { recursive: true });
    mkdirSync(join(root, 'configs'), { recursive: true });
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n__pycache__/\nmodel_weights.json\n');
    writeFileSync(join(root, 'configs', 'baseline.json'), JSON.stringify({ epochs: 1, lr: 0.02 }, null, 2));
    writeFileSync(
      join(root, 'eval', 'evaluate.py'),
      `import random

def make_dataset(seed, n_per_class=20):
    rng = random.Random(seed)
    X, y = [], []
    # 4 distinct 4x4 synthetic image patterns (16 features)
    templates = [
        [1,1,1,1, 0,0,0,0, 0,0,0,0, 0,0,0,0], # top bar
        [0,0,0,0, 0,0,0,0, 0,0,0,0, 1,1,1,1], # bottom bar
        [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1], # diagonal
        [0,1,1,0, 1,0,0,1, 1,0,0,1, 0,1,1,0], # ring
    ]
    for cls, tmpl in enumerate(templates):
        for _ in range(n_per_class):
            X.append([v + rng.gauss(0.0, 0.35) for v in tmpl])
            y.append(cls)
    return X, y

def evaluate_accuracy(weights, X, y):
    correct = 0
    for x, label in zip(X, y):
        scores = [sum(w * xi for w, xi in zip(row, x)) for row in weights]
        pred = max(range(len(scores)), key=lambda i: scores[i])
        if pred == label:
            correct += 1
    return correct / len(y)
`,
    );
    writeFileSync(
      join(root, 'src', 'train.py'),
      `import json, math, os, random, sys
sys.path.insert(0, os.getcwd())
from eval.evaluate import make_dataset, evaluate_accuracy

cfg = json.load(open('configs/baseline.json', 'r', encoding='utf-8'))
epochs = int(sys.argv[1]) if len(sys.argv) > 1 else int(cfg['epochs'])
lr = float(sys.argv[2]) if len(sys.argv) > 2 else float(cfg['lr'])
structured = '--structured' in sys.argv
seed = int(os.environ.get('MLSTACK_SEED', '1'))

rng = random.Random(seed)
X_train, y_train = make_dataset(100 + seed, n_per_class=18)
X_val, y_val = make_dataset(999, n_per_class=25)
W = [[rng.gauss(0.0, 0.25) for _ in range(16)] for _ in range(4)]

for ep in range(epochs):
    for x, label in zip(X_train, y_train):
        logits = [sum(w * xi for w, xi in zip(row, x)) for row in W]
        m = max(logits)
        exps = [math.exp(v - m) for v in logits]
        s = sum(exps)
        probs = [e / s for e in exps]
        for c in range(4):
            grad = probs[c] - (1.0 if c == label else 0.0)
            for j in range(16):
                W[c][j] -= lr * grad * x[j]

acc = evaluate_accuracy(W, X_val, y_val)
json.dump({'weights': W, 'val_accuracy': acc}, open('model_weights.json', 'w', encoding='utf-8'))
print(f'seed={seed} epochs={epochs} lr={lr} val_accuracy={acc:.4f}')

if structured and os.environ.get('MLSTACK_METRICS_JSONL_PATH'):
    from mlstack_log import log
    log(step=epochs, val_accuracy=round(acc, 6))
`,
    );
    initGitRepo(root);
    await runMlctl(['init', '--project', root]);
    // These fixtures exercise local evidence only. Avoid a detached publisher racing teardown.
    writeFileSync(join(root, '.mlstack', 'sinks.json'), JSON.stringify({ sinks: ['fixture-local-only'] }));

    const studyRes = await runMlctl([
      'study', 'create', '--project', root,
      '--title', 'Vision Classifier', '--hypothesis', 'Higher lr + epochs improves 5-seed val_accuracy',
    ]);
    const studyId = (studyRes.output as { study: { id: string } }).study.id;

    // 1. Zero-edit log-only run (captures stdout & model_weights.json cleanly with ingestion='not_available')
    const logProp = await runMlctl([
      'run', 'propose', '--project', root, '--study', studyId,
      '--name', 'vision-log-only',
      '--command-json', JSON.stringify(['python3', 'src/train.py']),
      '--metric', 'val_accuracy', '--direction', 'maximize',
      '--artifacts', 'model_weights.json',
    ]);
    const logRunId = (logProp.output as { run: { id: string } }).run.id;
    await runMlctl(['run', 'approve', logRunId, '--project', root], approveAll);
    await runMlctl(['run', 'launch', logRunId, '--project', root]);
    const logWait = await runMlctl(['run', 'wait', logRunId, '--project', root, '--timeout', '20']);
    assert.equal(logWait.code, 0);
    const logRun = (logWait.output as { run: { status: string; ingestion: string } }).run;
    assert.equal(logRun.status, 'completed');
    assert.equal(logRun.ingestion, 'not_available');

    // 2. Run 5 matched seeds for baseline (epochs=1, lr=0.005) and candidate (epochs=10, lr=0.2)
    const baseIds: string[] = [];
    const candIds: string[] = [];
    for (const seed of [1, 2, 3, 4, 5]) {
      const bp = await runMlctl([
        'run', 'propose', '--project', root, '--study', studyId,
        '--name', `vision-base-s${seed}`,
        '--command-json', JSON.stringify(['python3', 'src/train.py', '1', '0.005', '--structured']),
        '--metric', 'val_accuracy', '--direction', 'maximize',
        '--dataset', 'synth-shapes-4x4', '--split', 'val', '--evaluation', 'top1_accuracy',
        '--split-digest', 'sha256:synth-shapes-val-999',
        '--seed', String(seed),
      ]);
      const bId = (bp.output as { run: { id: string } }).run.id;
      await runMlctl(['run', 'approve', bId, '--project', root], approveAll);
      await runMlctl(['run', 'launch', bId, '--project', root]);
      assert.equal((await runMlctl(['run', 'wait', bId, '--project', root, '--timeout', '20'])).code, 0);
      baseIds.push(bId);

      const cp = await runMlctl([
        'run', 'propose', '--project', root, '--study', studyId,
        '--name', `vision-cand-s${seed}`,
        '--command-json', JSON.stringify(['python3', 'src/train.py', '10', '0.2', '--structured']),
        '--metric', 'val_accuracy', '--direction', 'maximize',
        '--dataset', 'synth-shapes-4x4', '--split', 'val', '--evaluation', 'top1_accuracy',
        '--split-digest', 'sha256:synth-shapes-val-999',
        '--seed', String(seed),
        '--parent', bId,
      ]);
      const cId = (cp.output as { run: { id: string } }).run.id;
      await runMlctl(['run', 'approve', cId, '--project', root], approveAll);
      await runMlctl(['run', 'launch', cId, '--project', root]);
      assert.equal((await runMlctl(['run', 'wait', cId, '--project', root, '--timeout', '20'])).code, 0);
      candIds.push(cId);
    }

    // 3. Multi-seed statistical comparison (n=5)
    const cmp = (await runMlctl([
      'compare', '--project', root,
      '--baseline', baseIds.join(','),
      '--candidate', candIds.join(','),
      '--aggregation', 'final',
    ])).output as {
      compatibility: string;
      comparability_tier: string;
      n: number;
      delta: number;
      bootstrap_ci: { lower: number; upper: number } | null;
      probability_of_improvement: number | null;
    };
    assert.equal(cmp.compatibility, 'comparable');
    assert.equal(cmp.n, 5);
    assert.ok(cmp.delta > 0.1, `Expected strong val_accuracy gain, got delta=${cmp.delta}`);
    assert.ok(cmp.bootstrap_ci && cmp.bootstrap_ci.lower > 0, '95% bootstrap CI lower bound should be > 0');
    assert.ok((cmp.probability_of_improvement ?? 0) > 0.9);

    // 4. Create autonomous study with promote_require_ci=true, check readiness -> ready
    const cfgPath = join(root, '.mlstack', 'vision-contract.json');
    writeFileSync(cfgPath, JSON.stringify({
      command_template: ['python3', 'src/train.py', '1', '0.005', '--structured'],
      metric: 'val_accuracy',
      direction: 'maximize',
      protocol: { dataset: 'synth-shapes-4x4', split: 'val', evaluation: 'top1_accuracy' },
      immutable_paths: ['eval/evaluate.py'],
      mutable_paths: ['src/train.py', 'configs/baseline.json'],
      max_runs: 20,
      max_wall_time_sec: 30,
      max_total_wall_time_sec: 600,
      promote_after_seeds: 5,
      promote_require_ci: true,
    }));
    const autoRes = await runMlctl([
      'study', 'create', '--project', root,
      '--title', 'Vision Auto', '--hypothesis', 'Multi-seed CI-gated optimization',
      '--mode', 'autonomous', '--config', cfgPath, '--root-run', baseIds[0]!,
    ]);
    const autoId = (autoRes.output as { study: { id: string } }).study.id;
    await runMlctl(['study', 'approve', autoId, '--project', root], approveAll);
    const readiness = (await runMlctl(['study', 'readiness', autoId, '--project', root])).output as {
      readiness: string;
      ready_for_auto_mode: boolean;
    };
    assert.equal(readiness.readiness, 'ready');
    assert.equal(readiness.ready_for_auto_mode, true);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Repo 3 (Messy Existing Repo archetype): LoRA adapter fine-tuning — reported import blocked -> fresh managed baseline -> readiness -> compare', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-s9-lora-'));
  const prevGpuIds = process.env.MLSTACK_GPU_IDS;
  process.env.MLSTACK_GPU_IDS = '0';
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n__pycache__/\n');
    writeFileSync(join(root, 'notes.txt'), 'old_exp.py got maybe 0.08 val_mse last Tuesday? lost the script flags.\n');
    writeFileSync(join(root, 'old_exp.py'), '# deprecated scratch script\nprint("old")\n');
    writeFileSync(
      join(root, 'eval_frozen.py'),
      `import random

def frozen_base_and_data():
    rng = random.Random(42)
    d = 6
    W_base = [[rng.gauss(0.0, 0.4) for _ in range(d)] for _ in range(d)]
    # True target differs from W_base by a rank-3 perturbation
    U = [[rng.gauss(0.0, 0.8) for _ in range(3)] for _ in range(d)]
    V = [[rng.gauss(0.0, 0.8) for _ in range(d)] for _ in range(3)]
    W_true = [[W_base[i][j] + sum(U[i][r] * V[r][j] for r in range(3)) for j in range(d)] for i in range(d)]
    val_x = [[rng.gauss(0.0, 1.0) for _ in range(d)] for _ in range(30)]
    val_y = [[sum(W_true[i][j] * x[j] for j in range(d)) for i in range(d)] for x in val_x]
    return W_base, W_true, val_x, val_y

def eval_mse(W_eff, val_x, val_y):
    d = len(W_eff)
    total = 0.0
    for x, y in zip(val_x, val_y):
        for i in range(d):
            pred = sum(W_eff[i][j] * x[j] for j in range(d))
            diff = pred - y[i]
            total += diff * diff
    return total / (len(val_x) * d)
`,
    );
    writeFileSync(
      join(root, 'run_finetune.py'),
      `import os, random, sys
from eval_frozen import frozen_base_and_data, eval_mse

rank = int(sys.argv[1]) if len(sys.argv) > 1 else 1
steps = int(sys.argv[2]) if len(sys.argv) > 2 else 40
seed = int(os.environ.get('MLSTACK_SEED', '7'))

W_base, W_true, val_x, val_y = frozen_base_and_data()
d = len(W_base)
rng = random.Random(seed)
train_x = [[rng.gauss(0.0, 1.0) for _ in range(d)] for _ in range(40)]
train_y = [[sum(W_true[i][j] * x[j] for j in range(d)) for i in range(d)] for x in train_x]

# LoRA low-rank adapter: W_eff = W_base + B @ A
B = [[rng.gauss(0.0, 0.05) for _ in range(rank)] for _ in range(d)]
A = [[rng.gauss(0.0, 0.05) for _ in range(d)] for _ in range(rank)]
lr = 0.03

for step in range(steps):
    for x, y in zip(train_x, train_y):
        h = [sum(A[r][j] * x[j] for j in range(d)) for r in range(rank)]
        preds = [sum(W_base[i][j] * x[j] for j in range(d)) + sum(B[i][r] * h[r] for r in range(rank)) for i in range(d)]
        err = [2.0 * (preds[i] - y[i]) / d for i in range(d)]
        # Update B and A
        for r in range(rank):
            grad_h = sum(err[i] * B[i][r] for i in range(d))
            for i in range(d):
                B[i][r] -= lr * err[i] * h[r]
            for j in range(d):
                A[r][j] -= lr * grad_h * x[j]

W_eff = [[W_base[i][j] + sum(B[i][r] * A[r][j] for r in range(rank)) for j in range(d)] for i in range(d)]
mse = eval_mse(W_eff, val_x, val_y)
print(f'rank={rank} steps={steps} val_mse={mse:.6f}')

if os.environ.get('MLSTACK_METRICS_JSONL_PATH'):
    from mlstack_log import log
    log(step=steps, val_mse=round(mse, 6))
`,
    );
    initGitRepo(root);
    await runMlctl(['init', '--project', root]);
    // These fixtures exercise local evidence only. Avoid a detached publisher racing teardown.
    writeFileSync(join(root, '.mlstack', 'sinks.json'), JSON.stringify({ sinks: ['fixture-local-only'] }));

    const studyRes = await runMlctl([
      'study', 'create', '--project', root,
      '--title', 'Messy LoRA Onboarding', '--hypothesis', 'Reconstruct notes as reported history, then verify rank-3 adapter',
    ]);
    const studyId = (studyRes.output as { study: { id: string } }).study.id;

    // 1. Reconstruct messy historical claim from notes.txt as explicit 'reported' provenance
    const repRes = await runMlctl([
      'run', 'import', '--project', root, '--study', studyId, '--spec-json', JSON.stringify({
        schema_version: 1,
        name: 'legacy-notes-claim',
        evidence_provenance: 'reported',
        metric: 'val_mse',
        direction: 'minimize',
        protocol: { dataset: 'lora-synth-6d', split: 'val', evaluation: 'mse' },
        metrics: [{ name: 'val_mse', step: 40, value: 0.08 }],
        seed: 7,
        source: { notes: 'notes.txt unverified claim' },
      }),
    ]);
    const reportedId = (repRes.output as { run: { id: string; evidence_provenance: string } }).run.id;

    // 2. Autonomous study cannot become ready using only unverified 'reported' history
    const cfgPath = join(root, '.mlstack', 'lora-contract.json');
    writeFileSync(cfgPath, JSON.stringify({
      command_template: ['python3', 'run_finetune.py', '1', '40'],
      metric: 'val_mse',
      direction: 'minimize',
      protocol: { dataset: 'lora-synth-6d', split: 'val', evaluation: 'mse' },
      immutable_paths: ['eval_frozen.py'],
      mutable_paths: ['run_finetune.py'],
      max_runs: 8,
      max_wall_time_sec: 30,
      max_total_wall_time_sec: 240,
      max_concurrent_runs: 2,
    }));
    const autoRes = await runMlctl([
      'study', 'create', '--project', root,
      '--title', 'LoRA Auto', '--hypothesis', 'Increase adapter rank from 1 to 3',
      '--mode', 'autonomous', '--config', cfgPath, '--root-run', reportedId,
    ]);
    const autoId = (autoRes.output as { study: { id: string } }).study.id;

    const reportedBlocked = (await runMlctl(['study', 'readiness', autoId, '--project', root])).output as {
      readiness: string;
      ready_for_auto_mode: boolean;
      effective_max_concurrent_runs: number;
      concurrency_note?: string;
      checks: { id: string; status: string }[];
    };
    assert.equal(reportedBlocked.readiness, 'blocked');
    assert.equal(reportedBlocked.ready_for_auto_mode, false);
    assert.equal(reportedBlocked.checks.find(c => c.id === 'baseline_run')?.status, 'fail');
    assert.equal(reportedBlocked.effective_max_concurrent_runs, 1);
    assert.ok(reportedBlocked.concurrency_note);

    // 3. Establish a fresh managed baseline (rank=1) and adopt it
    const baseProp = await runMlctl([
      'run', 'propose', '--project', root, '--study', studyId,
      '--name', 'lora-rank1-baseline',
      '--command-json', JSON.stringify(['python3', 'run_finetune.py', '1', '40']),
      '--metric', 'val_mse', '--direction', 'minimize',
      '--dataset', 'lora-synth-6d', '--split', 'val', '--evaluation', 'mse',
      '--split-digest', 'sha256:lora-synth-6d-val-42',
      '--seed', '7',
    ]);
    const baseId = (baseProp.output as { run: { id: string } }).run.id;
    await runMlctl(['run', 'approve', baseId, '--project', root], approveAll);
    await runMlctl(['run', 'launch', baseId, '--project', root]);
    assert.equal((await runMlctl(['run', 'wait', baseId, '--project', root, '--timeout', '20'])).code, 0);

    await runMlctl(['study', 'adopt-baseline', autoId, '--run', baseId, '--project', root]);
    await runMlctl(['study', 'approve', autoId, '--project', root], approveAll);

    // Because max_concurrent_runs=2 is clamped to 1, readiness surfaces concurrency_note as partially_ready (ready_for_auto_mode=true)
    const afterAdopt = (await runMlctl(['study', 'readiness', autoId, '--project', root])).output as {
      readiness: string;
      ready_for_auto_mode: boolean;
      summary: { fail: number; warn: number };
    };
    assert.equal(afterAdopt.summary.fail, 0);
    assert.equal(afterAdopt.ready_for_auto_mode, true);
    assert.equal(afterAdopt.readiness, 'partially_ready');

    // 4. Controlled candidate (rank=3) achieves significantly lower val_mse
    const candProp = await runMlctl([
      'run', 'propose', '--project', root, '--study', studyId,
      '--name', 'lora-rank3-candidate',
      '--command-json', JSON.stringify(['python3', 'run_finetune.py', '3', '40']),
      '--metric', 'val_mse', '--direction', 'minimize',
      '--dataset', 'lora-synth-6d', '--split', 'val', '--evaluation', 'mse',
      '--split-digest', 'sha256:lora-synth-6d-val-42',
      '--seed', '7',
      '--parent', baseId,
    ]);
    const candId = (candProp.output as { run: { id: string } }).run.id;
    await runMlctl(['run', 'approve', candId, '--project', root], approveAll);
    await runMlctl(['run', 'launch', candId, '--project', root]);
    assert.equal((await runMlctl(['run', 'wait', candId, '--project', root, '--timeout', '20'])).code, 0);

    const cmp = (await runMlctl(['compare', baseId, candId, '--project', root])).output as {
      compatibility: string;
      comparability_tier: string;
      delta: number;
    };
    assert.equal(cmp.compatibility, 'comparable');
    assert.equal(cmp.comparability_tier, 'strict_matched');
    assert.ok(cmp.delta < -0.5, `Expected rank-3 LoRA adapter to sharply reduce val_mse, got delta=${cmp.delta}`);

    // 5. Verify reported run cannot be promoted even if its claimed metric looks better
    const store = new Store(root);
    try {
      const repGate = evaluatePromotionGate(store, autoId, [reportedId], [baseId]);
      assert.equal(repGate.eligible, false);
      assert.ok(repGate.reasons.some(r => /reported/i.test(r)));
    } finally {
      store.close();
    }
  } finally {
    if (prevGpuIds === undefined) delete process.env.MLSTACK_GPU_IDS;
    else process.env.MLSTACK_GPU_IDS = prevGpuIds;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
