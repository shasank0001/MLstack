import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseMetricsJsonl, resolveEvidenceProvenance } from '@mlstack/contracts';
import {
  Store,
  completeStudy,
  createStudy,
  freezeFinalists,
  ingest,
  launch,
  metricPoints,
  propose,
  runDirectory,
  saveCheckpoint,
  type Run,
} from '@mlstack/engine';
import { importMlflow } from '../integrations/mlflow/index.js';
import {
  importTensorBoard,
  type TensorBoardImportAttribution,
} from '../integrations/tensorboard/index.js';

const REPO_ROOT = resolve('.');
const PYTHON_DIR = join(REPO_ROOT, 'python');
const TB_HELPER = join(PYTHON_DIR, 'tensorboard_helper.py');

function makeTempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

// ---------------------------------------------------------------------------
// Minimal TFRecord + TensorBoard Event protobuf encoder for synthetic fixtures
// ---------------------------------------------------------------------------

const CRC32C_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let crc = i;
    for (let j = 0; j < 8; j++) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0x82f63b78 : crc >>> 1;
    }
    table[i] = crc >>> 0;
  }
  return table;
})();

function crc32c(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32C_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function maskedCrc32c(buf: Buffer): number {
  const crc = crc32c(buf);
  return ((((crc >>> 15) | ((crc << 17) >>> 0)) >>> 0) + 0xa282ead8) >>> 0;
}

function encodeVarint(value: number | bigint): Buffer {
  let v = typeof value === 'bigint' ? value : BigInt(value);
  if (v < 0n) {
    v = BigInt.asUintN(64, v);
  }
  const bytes: number[] = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    bytes.push(b);
  } while (v > 0n);
  return Buffer.from(bytes);
}

function protoTag(fieldNum: number, wireType: number): Buffer {
  return encodeVarint((fieldNum << 3) | wireType);
}

function protoBytes(fieldNum: number, payload: Buffer): Buffer {
  return Buffer.concat([protoTag(fieldNum, 2), encodeVarint(payload.length), payload]);
}

function protoString(fieldNum: number, text: string): Buffer {
  return protoBytes(fieldNum, Buffer.from(text, 'utf8'));
}

function protoDouble(fieldNum: number, val: number): Buffer {
  const buf = Buffer.alloc(8);
  buf.writeDoubleLE(val, 0);
  return Buffer.concat([protoTag(fieldNum, 1), buf]);
}

function protoFloat(fieldNum: number, val: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeFloatLE(val, 0);
  return Buffer.concat([protoTag(fieldNum, 5), buf]);
}

function protoInt64(fieldNum: number, val: number): Buffer {
  return Buffer.concat([protoTag(fieldNum, 0), encodeVarint(val)]);
}

function encodeTfRecord(payload: Buffer): Buffer {
  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64LE(BigInt(payload.length), 0);
  const lenCrcBuf = Buffer.alloc(4);
  lenCrcBuf.writeUInt32LE(maskedCrc32c(lenBuf), 0);
  const dataCrcBuf = Buffer.alloc(4);
  dataCrcBuf.writeUInt32LE(maskedCrc32c(payload), 0);
  return Buffer.concat([lenBuf, lenCrcBuf, payload, dataCrcBuf]);
}

function encodeSimpleValueEvent(wallTime: number, step: number, tag: string, value: number): Buffer {
  const summaryValue = Buffer.concat([protoString(1, tag), protoFloat(2, value)]);
  const summary = protoBytes(1, summaryValue);
  const event = Buffer.concat([protoDouble(1, wallTime), protoInt64(2, step), protoBytes(5, summary)]);
  return encodeTfRecord(event);
}

function encodeTensorScalarEvent(
  wallTime: number,
  step: number,
  tag: string,
  opts:
    | { encoding: 'float32_content'; value: number }
    | { encoding: 'float64_content'; value: number }
    | { encoding: 'packed_float_val'; value: number }
    | { encoding: 'non_scalar_2x2'; values: [number, number, number, number] },
): Buffer {
  let tensorProto: Buffer;
  if (opts.encoding === 'float32_content') {
    const raw = Buffer.alloc(4);
    raw.writeFloatLE(opts.value, 0);
    tensorProto = Buffer.concat([protoInt64(1, 1), protoBytes(2, Buffer.alloc(0)), protoBytes(4, raw)]);
  } else if (opts.encoding === 'float64_content') {
    const raw = Buffer.alloc(8);
    raw.writeDoubleLE(opts.value, 0);
    tensorProto = Buffer.concat([protoInt64(1, 2), protoBytes(2, Buffer.alloc(0)), protoBytes(4, raw)]);
  } else if (opts.encoding === 'packed_float_val') {
    const raw = Buffer.alloc(4);
    raw.writeFloatLE(opts.value, 0);
    tensorProto = Buffer.concat([protoInt64(1, 1), protoBytes(5, raw)]);
  } else {
    const dim2 = protoInt64(1, 2);
    const shape = Buffer.concat([protoBytes(2, dim2), protoBytes(2, dim2)]);
    const raw = Buffer.alloc(16);
    opts.values.forEach((v, idx) => raw.writeFloatLE(v, idx * 4));
    tensorProto = Buffer.concat([protoInt64(1, 1), protoBytes(2, shape), protoBytes(4, raw)]);
  }
  const summaryValue = Buffer.concat([protoString(1, tag), protoBytes(8, tensorProto)]);
  const summary = protoBytes(1, summaryValue);
  const event = Buffer.concat([protoDouble(1, wallTime), protoInt64(2, step), protoBytes(5, summary)]);
  return encodeTfRecord(event);
}

function encodeFileVersionEvent(wallTime: number, version = 'brain.Event:2'): Buffer {
  const event = Buffer.concat([protoDouble(1, wallTime), protoString(3, version)]);
  return encodeTfRecord(event);
}

function writeSyntheticTensorBoardLogdir(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const records = [
    encodeFileVersionEvent(1700000000.0),
    // Step 1: legacy simple_value + TB2 float32 tensor_content
    encodeSimpleValueEvent(1700000010.25, 1, 'train_loss', 0.9),
    encodeTensorScalarEvent(1700000012.5, 1, 'val_acc', { encoding: 'float32_content', value: 0.75 }),
    // Step 2: repeated step for val_acc (first 0.81 via packed float_val, then 0.84 via float64 tensor_content)
    encodeTensorScalarEvent(1700000020.0, 2, 'val_acc', { encoding: 'packed_float_val', value: 0.81 }),
    encodeTensorScalarEvent(1700000025.5, 2, 'val_acc', { encoding: 'float64_content', value: 0.84 }),
    // Step 2: exact 0.0 simple_value scalar + non-scalar tensor that must be skipped cleanly
    encodeSimpleValueEvent(1700000025.5, 2, 'zero_metric', 0.0),
    encodeTensorScalarEvent(1700000026.0, 2, 'ignored_matrix', { encoding: 'non_scalar_2x2', values: [1, 2, 3, 4] }),
  ];
  const filePath = join(dir, 'events.out.tfevents.1');
  writeFileSync(filePath, Buffer.concat(records));
  return filePath;
}

function seedManagedFinalist(
  store: Store,
  root: string,
  studyId: string,
  opts: { name: string; seed: number; accuracy: number; sourceCode: string; checkpointBytes: string },
): { run: Run; checkpointSha256: string } {
  writeFileSync(join(root, 'train.py'), opts.sourceCode);
  const proposed = propose(store, studyId, {
    name: opts.name,
    command: ['python3', 'train.py'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'cifar100-v1', split: 'val', evaluation: 'top1-acc' },
    split_digest: 'sha-val-split-v1',
    source_files: ['train.py'],
    seed: opts.seed,
    timeout_seconds: 60,
  });
  const cur = store.run(proposed.id);
  cur.status = 'completed';
  store.put('runs', cur);

  const dir = runDirectory(store, proposed.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'metrics.jsonl'),
    [
      JSON.stringify({ name: 'val_acc', step: 1, value: opts.accuracy - 0.1, timestamp: 1000 }),
      JSON.stringify({ name: 'val_acc', step: 2, value: opts.accuracy, timestamp: 2000 }),
    ].join('\n') + '\n',
  );
  const ing = ingest(store, proposed.id);
  assert.equal(ing.status, 'complete');

  const ckptPath = join(root, `${opts.name}.pt`);
  writeFileSync(ckptPath, opts.checkpointBytes);
  const ckptRef = saveCheckpoint(store, proposed.id, 2, ckptPath);
  return { run: store.run(proposed.id), checkpointSha256: ckptRef.sha256 };
}

// ---------------------------------------------------------------------------
// 1. PyTorch Lightning callback end-to-end (zero mandatory deps, duck-typed)
// ---------------------------------------------------------------------------

test('R6 Item 2: MLStackLightningCallback logs duck-typed tensors/scalars, supports repeated steps, and rejects NaN/Inf cleanly', t => {
  const tmp = makeTempDir(t, 'mlstack-r6-lightning-cb-');
  const jsonlPath = join(tmp, 'lightning.metrics.jsonl');
  const epochJsonlPath = join(tmp, 'lightning-epoch.metrics.jsonl');

  const script = `
import sys
from types import SimpleNamespace

# Block optional framework packages to prove zero mandatory third-party deps
class _BlockOptional:
    def find_spec(self, fullname, path=None, target=None):
        top = fullname.split(".")[0]
        if top in ("lightning", "pytorch_lightning", "transformers"):
            raise ModuleNotFoundError(f"Blocked optional package {fullname}")
        return None

sys.meta_path.insert(0, _BlockOptional())
sys.path.insert(0, sys.argv[1])

from mlstack_callbacks import MLStackLightningCallback

class FakeTensor:
    def __init__(self, value):
        self._value = value
    def detach(self):
        return self
    def cpu(self):
        return self
    def item(self):
        if isinstance(self._value, (list, tuple)):
            raise RuntimeError("only one element tensors can be converted to Python scalars")
        return self._value

jsonl_path = sys.argv[2]
epoch_jsonl_path = sys.argv[3]

cb = MLStackLightningCallback(path=jsonl_path, log_every_n_steps=2)

# Sanity check and non-zero rank must be skipped
trainer_sanity = SimpleNamespace(
    global_step=0, current_epoch=0, sanity_checking=True, is_global_zero=True,
    callback_metrics={"val_acc": FakeTensor(0.999)},
)
cb.on_validation_epoch_end(trainer_sanity, None)

trainer_rank1 = SimpleNamespace(
    global_step=1, current_epoch=0, sanity_checking=False, is_global_zero=False,
    callback_metrics={"val_acc": FakeTensor(0.888)},
)
cb.on_train_epoch_end(trainer_rank1, None)

# Batch step logging: step 1 skipped (1 % 2 != 0), step 2 logged
trainer_b1 = SimpleNamespace(
    global_step=1, current_epoch=0,
    callback_metrics={"train_loss": FakeTensor(1.25)},
)
cb.on_train_batch_end(trainer_b1, None, None, None, 0)

trainer_b2 = SimpleNamespace(
    global_step=2, current_epoch=0,
    callback_metrics={
        "train_loss": FakeTensor(0.85),
        "non_scalar": FakeTensor([1.0, 2.0]),
        "flag": True,
        "label": "ignore-me",
    },
)
cb.on_train_batch_end(trainer_b2, None, None, None, 1)

# Repeated step at global_step=4: validation writes 0.78, train epoch end updates to 0.82
trainer_val = SimpleNamespace(
    global_step=4, current_epoch=1,
    callback_metrics={"val_acc": FakeTensor(0.78), "train_loss": 0.44},
)
cb.on_validation_epoch_end(trainer_val, None)

trainer_ep = SimpleNamespace(
    global_step=4, current_epoch=1,
    callback_metrics={"val_acc": FakeTensor(0.82)},
)
cb.on_train_epoch_end(trainer_ep, None)

# Epoch-as-step mode when mapping current_epoch
cb_epoch = MLStackLightningCallback(path=epoch_jsonl_path, use_epoch_as_step=True)
cb_epoch.on_train_epoch_end(SimpleNamespace(global_step=100, current_epoch=3, callback_metrics={"val_acc": 0.91}), None)

# Negative controls: NaN, +Inf, -Inf, and NaN tensor must raise ValueError cleanly without writing corrupt lines
for bad_val in (float("nan"), float("inf"), float("-inf"), FakeTensor(float("nan"))):
    raised = False
    try:
        cb.on_validation_epoch_end(
            SimpleNamespace(global_step=99, current_epoch=9, callback_metrics={"val_acc": bad_val, "ok_metric": 1.0}),
            None,
        )
    except ValueError as exc:
        assert "not finite" in str(exc).lower(), f"unexpected error: {exc}"
        raised = True
    assert raised, f"Expected ValueError for non-finite metric {bad_val!r}"
`;

  execFileSync('python3', ['-c', script, PYTHON_DIR, jsonlPath, epochJsonlPath], {
    encoding: 'utf8',
    timeout: 15000,
  });

  const rawJsonl = readFileSync(jsonlPath, 'utf8');
  const parsed = parseMetricsJsonl(rawJsonl);
  const byKey = new Map(parsed.metrics.map(p => [`${p.name}@${p.step}`, p.value]));

  assert.equal(byKey.get('val_acc@0'), undefined, 'sanity_checking metrics must not be logged');
  assert.equal(byKey.get('val_acc@1'), undefined, 'non-zero rank metrics must not be logged');
  assert.equal(byKey.get('train_loss@1'), undefined, 'step 1 should be skipped by log_every_n_steps=2');
  assert.equal(byKey.get('train_loss@2'), 0.85);
  assert.equal(byKey.get('train_loss@4'), 0.44);
  assert.equal(byKey.get('val_acc@4'), 0.82, 'repeated step must follow last-write-wins semantics');
  assert.equal(byKey.get('ok_metric@99'), undefined, 'failed non-finite batch must not write partial lines');
  assert.equal(byKey.has('non_scalar@2'), false);
  assert.equal(byKey.has('flag@2'), false);
  assert.equal(byKey.has('label@2'), false);

  const epochParsed = parseMetricsJsonl(readFileSync(epochJsonlPath, 'utf8'));
  assert.deepEqual(
    epochParsed.metrics.map(m => ({ name: m.name, step: m.step, value: m.value })),
    [{ name: 'val_acc', step: 3, value: 0.91 }],
  );
});

// ---------------------------------------------------------------------------
// 2. Hugging Face Trainer callback end-to-end
// ---------------------------------------------------------------------------

test('R6 Item 2: MLStackHFCallback logs on_log/on_evaluate with repeated steps, filters metadata, and rejects non-finite values', t => {
  const tmp = makeTempDir(t, 'mlstack-r6-hf-cb-');
  const jsonlPath = join(tmp, 'hf.metrics.jsonl');

  const script = `
import sys
from types import SimpleNamespace

sys.path.insert(0, sys.argv[1])
from mlstack_callbacks import MLStackHFCallback

jsonl_path = sys.argv[2]
cb = MLStackHFCallback(path=jsonl_path, ignore_keys={"epoch"})

args = SimpleNamespace(output_dir="out")
control = SimpleNamespace(should_training_stop=False)

# Rank != 0 skipped
ret_skip = cb.on_log(
    args,
    SimpleNamespace(global_step=1, is_world_process_zero=False),
    control,
    logs={"loss": 9.9},
)
assert ret_skip is control

# on_log at step 10 with numeric metrics + non-numeric metadata + ignored 'epoch'
ret1 = cb.on_log(
    args,
    SimpleNamespace(global_step=10, is_world_process_zero=True),
    control,
    logs={"loss": 0.62, "learning_rate": 1e-4, "epoch": 1.0, "stage": "train", "is_best": True, "note": None},
)
assert ret1 is control

# Repeated step at global_step=10: on_log then on_evaluate updates eval_accuracy
cb.on_log(
    args,
    SimpleNamespace(global_step=10, is_world_process_zero=True),
    control,
    logs={"eval_accuracy": 0.77},
)
ret2 = cb.on_evaluate(
    args,
    SimpleNamespace(global_step=10, is_world_process_zero=True),
    control,
    metrics={"eval_accuracy": 0.83, "eval_loss": 0.35, "epoch": 1.0},
)
assert ret2 is control

# Non-finite values in both on_log and on_evaluate raise ValueError cleanly
for fn_name, payload in (
    ("on_log", {"loss": float("nan"), "safe": 1.0}),
    ("on_evaluate", {"eval_loss": float("-inf"), "safe": 1.0}),
):
    raised = False
    try:
        if fn_name == "on_log":
            cb.on_log(args, SimpleNamespace(global_step=20, is_world_process_zero=True), control, logs=payload)
        else:
            cb.on_evaluate(args, SimpleNamespace(global_step=20, is_world_process_zero=True), control, metrics=payload)
    except ValueError as exc:
        assert "not finite" in str(exc).lower(), f"unexpected error: {exc}"
        raised = True
    assert raised, f"Expected ValueError from {fn_name}"
`;

  execFileSync('python3', ['-c', script, PYTHON_DIR, jsonlPath], {
    encoding: 'utf8',
    timeout: 15000,
  });

  const parsed = parseMetricsJsonl(readFileSync(jsonlPath, 'utf8'));
  const byKey = new Map(parsed.metrics.map(p => [`${p.name}@${p.step}`, p.value]));
  assert.equal(byKey.get('loss@1'), undefined, 'non-zero world process must be skipped');
  assert.equal(byKey.get('loss@10'), 0.62);
  assert.equal(byKey.get('learning_rate@10'), 1e-4);
  assert.equal(byKey.get('eval_accuracy@10'), 0.83, 'repeated step must use last-write-wins');
  assert.equal(byKey.get('eval_loss@10'), 0.35);
  assert.equal(byKey.has('epoch@10'), false, 'ignore_keys must exclude epoch');
  assert.equal(byKey.has('stage@10'), false);
  assert.equal(byKey.has('is_best@10'), false);
  assert.equal(byKey.has('safe@20'), false, 'non-finite failure must not leak partial writes');
});

// ---------------------------------------------------------------------------
// 3. Zero-dependency TensorBoard TFRecord scalar reader + negative controls
// ---------------------------------------------------------------------------

test('R6 Item 2: python/tensorboard_helper.py decodes simple_value & TB2 tensor scalars, preserves repeated steps, and fails closed on bad CRC32C/truncation/NaN', t => {
  // Verify Castagnoli CRC32C check value (RFC 3720) in our synthetic encoder
  assert.equal(crc32c(Buffer.from('123456789', 'ascii')), 0xe3069283);

  const validDir = makeTempDir(t, 'mlstack-r6-tb-valid-');
  const validEventFile = writeSyntheticTensorBoardLogdir(validDir);

  const okRun = spawnSync('python3', [TB_HELPER, '--logdir', validDir], {
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(okRun.status, 0, `expected exit 0, stderr=${okRun.stderr}`);

  const out = JSON.parse(okRun.stdout) as {
    schema_version: number;
    source: string;
    logdir: string;
    files: string[];
    metrics: Array<{ name: string; step: number; value: number; timestamp: number }>;
    run_metadata: {
      event_count: number;
      step_range: [number, number] | null;
      wall_time_start: number | null;
      wall_time_end: number | null;
      tags: string[];
    };
  };

  assert.equal(out.schema_version, 1);
  assert.equal(out.source, 'tensorboard');
  assert.deepEqual(out.files, ['events.out.tfevents.1']);
  assert.equal(out.run_metadata.event_count, 7);
  assert.deepEqual(out.run_metadata.step_range, [1, 2]);
  assert.equal(out.run_metadata.wall_time_start, 1700000000.0);
  assert.equal(out.run_metadata.wall_time_end, 1700000026.0);
  assert.deepEqual(out.run_metadata.tags, ['train_loss', 'val_acc', 'zero_metric']);

  // Verify repeated steps are preserved in exact encounter order and non-scalar tensor is skipped
  assert.equal(out.metrics.length, 5);
  assert.equal(out.metrics[0]?.name, 'train_loss');
  assert.equal(out.metrics[0]?.step, 1);
  assert.ok(Math.abs(out.metrics[0]!.value - 0.9) < 1e-6);
  assert.equal(out.metrics[0]?.timestamp, 1700000010250);

  assert.equal(out.metrics[1]?.name, 'val_acc');
  assert.equal(out.metrics[1]?.step, 1);
  assert.ok(Math.abs(out.metrics[1]!.value - 0.75) < 1e-6);

  assert.equal(out.metrics[2]?.name, 'val_acc');
  assert.equal(out.metrics[2]?.step, 2);
  assert.ok(Math.abs(out.metrics[2]!.value - 0.81) < 1e-6);

  assert.equal(out.metrics[3]?.name, 'val_acc');
  assert.equal(out.metrics[3]?.step, 2);
  assert.ok(Math.abs(out.metrics[3]!.value - 0.84) < 1e-12);

  assert.equal(out.metrics[4]?.name, 'zero_metric');
  assert.equal(out.metrics[4]?.step, 2);
  assert.equal(out.metrics[4]?.value, 0.0);

  // Negative control A: Corrupted data CRC32C (flip 1 bit in payload) must fail closed
  const corruptDataDir = makeTempDir(t, 'mlstack-r6-tb-corrupt-data-');
  const rawBytes = Buffer.from(readFileSync(validEventFile));
  rawBytes[rawBytes.length - 8] = rawBytes[rawBytes.length - 8]! ^ 0x01;
  writeFileSync(join(corruptDataDir, 'events.out.tfevents.1'), rawBytes);
  const corruptDataRes = spawnSync('python3', [TB_HELPER, '--logdir', corruptDataDir], {
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.notEqual(corruptDataRes.status, 0, 'corrupted data CRC32C must exit nonzero');
  assert.match(corruptDataRes.stderr, /CRC32C/i);

  // Negative control B: Corrupted length CRC32C must fail closed
  const corruptLenDir = makeTempDir(t, 'mlstack-r6-tb-corrupt-len-');
  const lenCorruptBytes = Buffer.from(readFileSync(validEventFile));
  lenCorruptBytes[9] = lenCorruptBytes[9]! ^ 0xff;
  writeFileSync(join(corruptLenDir, 'events.out.tfevents.1'), lenCorruptBytes);
  const corruptLenRes = spawnSync('python3', [TB_HELPER, '--logdir', corruptLenDir], {
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.notEqual(corruptLenRes.status, 0, 'corrupted length CRC32C must exit nonzero');
  assert.match(corruptLenRes.stderr, /CRC32C/i);

  // Negative control C: Truncated TFRecord must fail closed
  const truncDir = makeTempDir(t, 'mlstack-r6-tb-trunc-');
  writeFileSync(join(truncDir, 'events.out.tfevents.1'), readFileSync(validEventFile).subarray(0, 15));
  const truncRes = spawnSync('python3', [TB_HELPER, '--logdir', truncDir], {
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.notEqual(truncRes.status, 0, 'truncated TFRecord must exit nonzero');
  assert.match(truncRes.stderr, /Truncated/i);

  // Negative control D: Non-finite (NaN) scalar with valid CRC32C must fail closed
  const nanDir = makeTempDir(t, 'mlstack-r6-tb-nan-');
  writeFileSync(
    join(nanDir, 'events.out.tfevents.1'),
    Buffer.concat([
      encodeFileVersionEvent(1700000000.0),
      encodeSimpleValueEvent(1700000001.0, 1, 'val_acc', Number.NaN),
    ]),
  );
  const nanRes = spawnSync('python3', [TB_HELPER, '--logdir', nanDir], {
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.notEqual(nanRes.status, 0, 'NaN TensorBoard scalar must exit nonzero');
  assert.match(nanRes.stderr, /Non-finite/i);
});

// ---------------------------------------------------------------------------
// 4. importTensorBoard(): provenance, deduplication, study isolation, freeze/protected-split
// ---------------------------------------------------------------------------

test('R6 Item 2: importTensorBoard preserves imported provenance, deduplicates per study, attributes source, and enforces freeze/protected-split policies', async t => {
  const projectRoot = makeTempDir(t, 'mlstack-r6-tb-project-');
  const tbLogdir = makeTempDir(t, 'mlstack-r6-tb-logdir-');
  writeSyntheticTensorBoardLogdir(tbLogdir);

  const store = new Store(projectRoot);
  t.after(() => store.close());

  const studyA = createStudy(store, 'TensorBoard Study A', 'Import synthetic TFRecord metrics safely');
  const studyB = createStudy(store, 'TensorBoard Study B', 'Verify study-scoped isolation');

  // 1. Validation import in Study A succeeds and preserves strict 'imported' provenance
  const runA = await importTensorBoard(store, studyA.id, {
    logdir: tbLogdir,
    external_id: 'tb-exp-001',
    name: 'tb-baseline-import',
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'cifar100-v1', split: 'val', evaluation: 'top1-acc' },
    notes: 'Imported from legacy TensorBoard logdir',
  });

  assert.equal(runA.kind, 'imported');
  assert.equal(runA.evidence_provenance, 'imported');
  assert.equal(resolveEvidenceProvenance(runA), 'imported');
  assert.notEqual(runA.evidence_provenance as string, 'managed');
  assert.notEqual(runA.evidence_provenance as string, 'engine_verified');
  assert.equal(runA.provenance, null);
  assert.equal(store.jobFor(runA.id), undefined);
  assert.throws(() => launch(store, runA.id), /managed/i);

  // Repeated step at step 2 collapsed last-write-wins (0.81 -> 0.84)
  const ptsA = metricPoints(store, runA);
  assert.equal(ptsA.length, 4);
  const step2Acc = ptsA.find(p => p.name === 'val_acc' && p.step === 2);
  assert.ok(step2Acc && Math.abs(step2Acc.value - 0.84) < 1e-12);
  assert.equal(runA.summary_metrics?.primary_final, 0.84);
  assert.equal(runA.summary_metrics?.wall_time_sec, 26);

  // Source attribution metadata in annotations.tensorboard_import + snapshot file
  const attr = runA.annotations?.tensorboard_import as TensorBoardImportAttribution | undefined;
  assert.ok(attr, 'annotations.tensorboard_import must be persisted');
  assert.equal(attr.source, 'tensorboard');
  assert.equal(attr.external_id, 'tb-exp-001');
  assert.match(attr.logdir_fingerprint, /^[a-f0-9]{64}$/);
  assert.deepEqual(attr.files, ['events.out.tfevents.1']);
  assert.equal(attr.event_count, 7);
  assert.deepEqual(attr.step_range, [1, 2]);
  assert.deepEqual(attr.tags, ['train_loss', 'val_acc', 'zero_metric']);
  assert.equal(attr.raw_metric_count, 5);
  assert.equal(attr.deduplicated_metric_count, 4);
  assert.equal(attr.repeated_step_count, 1);
  assert.equal(existsSync(join(runDirectory(store, runA.id), 'tensorboard.snapshot.json')), true);

  // 2. Idempotent re-import in Study A returns existing run; refresh creates new snapshot
  const repeatA = await importTensorBoard(store, studyA.id, {
    logdir: tbLogdir,
    external_id: 'tb-exp-001',
    name: 'tb-baseline-import',
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'cifar100-v1', split: 'val', evaluation: 'top1-acc' },
  });
  assert.equal(repeatA.id, runA.id, 'idempotent re-import must return existing run');

  const refreshedA = await importTensorBoard(store, studyA.id, {
    logdir: tbLogdir,
    external_id: 'tb-exp-001',
    name: 'tb-baseline-import-refreshed',
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'cifar100-v1', split: 'val', evaluation: 'top1-acc' },
    refresh: true,
  });
  assert.notEqual(refreshedA.id, runA.id);
  const refreshedAttr = refreshedA.annotations?.tensorboard_import as TensorBoardImportAttribution;
  assert.equal(refreshedAttr.previous_snapshot_id, runA.id);

  // 3. Study-scoped isolation: Study B imports the exact same logdir + external_id independently
  const runB = await importTensorBoard(store, studyB.id, {
    logdir: tbLogdir,
    external_id: 'tb-exp-001',
    name: 'tb-study-b-import',
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'cifar100-v1', split: 'val', evaluation: 'top1-acc' },
  });
  assert.equal(runB.study_id, studyB.id);
  assert.notEqual(runB.id, runA.id);
  assert.notEqual(runB.id, refreshedA.id);

  // 4. Protected-split enforcement: un-frozen holdout/test import is BLOCKED
  await assert.rejects(
    () =>
      importTensorBoard(store, studyA.id, {
        logdir: tbLogdir,
        external_id: 'tb-unfrozen-holdout',
        name: 'unfrozen-holdout',
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'cifar100-v1', split: 'holdout', evaluation: 'top1-acc' },
        split_role: 'holdout',
      }),
    /Protected split.*before freezing finalists/i,
  );
  await assert.rejects(
    () =>
      importTensorBoard(store, studyA.id, {
        logdir: tbLogdir,
        external_id: 'tb-unfrozen-test',
        name: 'unfrozen-test',
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'cifar100-v1', split: 'blind-test-v1', evaluation: 'top1-acc' },
      }),
    /Protected split.*before freezing finalists/i,
  );
  assert.equal(store.listEvalPeeks({ split_role: 'holdout' }).length, 0);
  assert.equal(store.listEvalPeeks({ split_role: 'test' }).length, 0);

  // 5. Freeze finalist and verify post-freeze bound import succeeds & records eval_peeks
  const finalist = seedManagedFinalist(store, projectRoot, studyA.id, {
    name: 'managed-finalist-s7',
    seed: 7,
    accuracy: 0.86,
    sourceCode: '# finalist model v1\n',
    checkpointBytes: 'finalist-weights-bytes-v1',
  });
  completeStudy(store, studyA.id);
  freezeFinalists(store, studyA.id, [finalist.run.id]);
  const frozenEntry = store.study(studyA.id).finalists!.runs[0]!;

  // 5a. Post-freeze validation import refused
  await assert.rejects(
    () =>
      importTensorBoard(store, studyA.id, {
        logdir: tbLogdir,
        external_id: 'tb-post-freeze-val',
        name: 'post-freeze-val',
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'cifar100-v1', split: 'val', evaluation: 'top1-acc' },
        split_role: 'validation',
      }),
    /After freeze only protected imports/i,
  );

  // 5b. Post-freeze test import with wrong checkpoint digest refused
  await assert.rejects(
    () =>
      importTensorBoard(store, studyA.id, {
        logdir: tbLogdir,
        external_id: 'tb-post-freeze-bad-ckpt',
        name: 'post-freeze-bad-ckpt',
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'cifar100-v1', split: 'blind-test-v1', evaluation: 'top1-acc' },
        split_digest: 'sha-blind-test-v1',
        split_role: 'test',
        parent_run_id: finalist.run.id,
        seed: 7,
        source_digest: frozenEntry.source_digest,
        checkpoint_sha256: 'a'.repeat(64),
      }),
    /checkpoint/i,
  );

  // 5c. Post-freeze test import properly bound to frozen finalist succeeds and records eval_peeks
  const boundHoldout = await importTensorBoard(store, studyA.id, {
    logdir: tbLogdir,
    external_id: 'tb-post-freeze-bound-test',
    name: 'post-freeze-blind-test',
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'cifar100-v1', split: 'blind-test-v1', evaluation: 'top1-acc' },
    split_digest: 'sha-blind-test-v1',
    split_role: 'test',
    parent_run_id: finalist.run.id,
    seed: 7,
    source_digest: frozenEntry.source_digest,
    checkpoint_sha256: finalist.checkpointSha256,
  });

  assert.equal(boundHoldout.kind, 'imported');
  assert.equal(boundHoldout.evidence_provenance, 'imported');
  assert.equal(boundHoldout.final_evaluation?.source_digest, frozenEntry.source_digest);
  assert.equal(boundHoldout.final_evaluation?.checkpoint_sha256, finalist.checkpointSha256);
  const boundAttr = boundHoldout.annotations?.tensorboard_import as TensorBoardImportAttribution;
  assert.equal(boundAttr.source, 'tensorboard');
  assert.equal(boundAttr.external_id, 'tb-post-freeze-bound-test');

  const testPeeks = store.listEvalPeeks({ split_role: 'test' });
  assert.equal(testPeeks.length, 1);
  assert.equal(testPeeks[0]?.peek_count, 1);
  assert.ok(testPeeks[0]?.run_ids.includes(boundHoldout.id));

  // 6. Corrupt TFRecord fails closed through importTensorBoard without polluting ledger
  const corruptDir = makeTempDir(t, 'mlstack-r6-tb-bad-import-');
  const validBytes = Buffer.from(readFileSync(join(tbLogdir, 'events.out.tfevents.1')));
  validBytes[validBytes.length - 6] = validBytes[validBytes.length - 6]! ^ 0x80;
  writeFileSync(join(corruptDir, 'events.out.tfevents.1'), validBytes);
  const beforeCount = store.runsForStudy(studyB.id).length;
  await assert.rejects(
    () =>
      importTensorBoard(store, studyB.id, {
        logdir: corruptDir,
        external_id: 'tb-corrupt',
        name: 'corrupt-import',
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'cifar100-v1', split: 'val', evaluation: 'top1-acc' },
      }),
    /CRC32C/i,
  );
  assert.equal(store.runsForStudy(studyB.id).length, beforeCount);
});

// ---------------------------------------------------------------------------
// 5. MLflow provenance-preserving import with repeated steps & source attribution
// ---------------------------------------------------------------------------

test('R6 Item 2: MLflow provenance-preserving import collapses repeated steps by timestamp, preserves source attribution, isolates studies, and binds post-freeze imports', async t => {
  const projectRoot = makeTempDir(t, 'mlstack-r6-mlflow-prov-');
  const store = new Store(projectRoot);
  t.after(() => store.close());

  const studyA = createStudy(store, 'MLflow Provenance A', 'Verify repeated steps and attribution');
  const studyB = createStudy(store, 'MLflow Provenance B', 'Verify study isolation');

  // Verify the exact repeated-step latest-timestamp collapsing semantics used by python/mlflow_helper.py
  const collapsedFromPython = JSON.parse(
    execFileSync(
      'python3',
      [
        '-c',
        `
import json
raw = [
    {"name": "val_acc", "value": 0.71, "step": 1, "timestamp": 1000},
    {"name": "val_acc", "value": 0.79, "step": 2, "timestamp": 2000},
    {"name": "val_acc", "value": 0.85, "step": 2, "timestamp": 2500},
    {"name": "val_acc", "value": 0.77, "step": 2, "timestamp": 1800},
]
latest = {}
for point in sorted(raw, key=lambda p: p["timestamp"]):
    latest[(point["name"], point["step"])] = point
print(json.dumps({"schema_version": 1, "metrics": list(latest.values())}))
`,
      ],
      { encoding: 'utf8', timeout: 10000 },
    ),
  ) as { schema_version: 1; metrics: Array<{ name: string; value: number; step: number; timestamp: number }> };

  const uri = 'sqlite:///offline/mlflow-prov.sqlite';
  const extRunId = 'mlflow-run-repeated-1';
  const details = {
    name: 'mlflow-repeated-baseline',
    metric: 'val_acc',
    direction: 'maximize' as const,
    protocol: { dataset: 'cifar100-v1', split: 'val', evaluation: 'top1-acc' },
  };

  const mockFetch = async () => ({
    run_id: extRunId,
    status: 'FINISHED',
    artifact_uri: 'file:///offline/mlflow-artifacts/run-1',
    params: { lr: '0.003', batch_size: '64' },
    tags: { 'mlstack.revision_digest': 'rev-repeated-001', 'mlflow.user': 'researcher' },
    document: collapsedFromPython,
  });

  // Uncollapsed duplicate steps from a broken source must fail closed in validateMetrics
  await assert.rejects(
    () =>
      importMlflow(store, studyA.id, uri, 'mlflow-run-uncollapsed', details, {
        fetchRun: async () => ({
          run_id: 'mlflow-run-uncollapsed',
          status: 'FINISHED',
          document: {
            schema_version: 1,
            metrics: [
              { name: 'val_acc', step: 2, value: 0.79, timestamp: 2000 },
              { name: 'val_acc', step: 2, value: 0.85, timestamp: 2500 },
            ],
          },
        }),
      }),
    /Duplicate metric\/step/,
  );

  // Collapsed repeated-step import succeeds with strict 'imported' provenance and source attribution
  const runA = await importMlflow(store, studyA.id, uri, extRunId, details, { fetchRun: mockFetch });
  assert.equal(runA.kind, 'imported');
  assert.equal(runA.evidence_provenance, 'imported');
  assert.equal(resolveEvidenceProvenance(runA), 'imported');
  assert.equal(runA.provenance, null);
  assert.equal(runA.import_source?.uri, uri);
  assert.equal(runA.import_source?.run_id, extRunId);
  assert.equal(runA.import_source?.artifact_uri, 'file:///offline/mlflow-artifacts/run-1');
  assert.ok(runA.import_source?.captured_at);

  const ptsA = metricPoints(store, runA);
  assert.equal(ptsA.length, 2);
  assert.equal(ptsA.find(p => p.step === 2)?.value, 0.85, 'latest timestamp must win for repeated step');

  // Verify import.snapshot.json preserves external params, tags, and source_uri
  const snapshotPath = join(runDirectory(store, runA.id), 'import.snapshot.json');
  assert.equal(existsSync(snapshotPath), true);
  const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
    source_uri: string;
    params: Record<string, string>;
    tags: Record<string, string>;
  };
  assert.equal(snapshot.source_uri, uri);
  assert.equal(snapshot.params.lr, '0.003');
  assert.equal(snapshot.tags['mlstack.revision_digest'], 'rev-repeated-001');

  // Study-scoped isolation
  const runB = await importMlflow(store, studyB.id, uri, extRunId, details, { fetchRun: mockFetch });
  assert.equal(runB.study_id, studyB.id);
  assert.notEqual(runB.id, runA.id);

  // Freeze Study A finalist and verify bound post-freeze MLflow import records eval_peeks
  const finalist = seedManagedFinalist(store, projectRoot, studyA.id, {
    name: 'mlflow-finalist-s3',
    seed: 3,
    accuracy: 0.88,
    sourceCode: '# mlflow finalist model\n',
    checkpointBytes: 'mlflow-finalist-ckpt-bytes',
  });
  completeStudy(store, studyA.id);
  freezeFinalists(store, studyA.id, [finalist.run.id]);
  const frozenEntry = store.study(studyA.id).finalists!.runs[0]!;

  const postFreeze = await importMlflow(
    store,
    studyA.id,
    uri,
    'mlflow-post-freeze-test',
    {
      name: 'mlflow-blind-test',
      metric: 'val_acc',
      direction: 'maximize',
      protocol: { dataset: 'cifar100-v1', split: 'blind-test-v1', evaluation: 'top1-acc' },
      split_digest: 'sha-mlflow-blind-test',
      split_role: 'test',
      parent_run_id: finalist.run.id,
      seed: 3,
    },
    {
      source_digest: frozenEntry.source_digest,
      checkpoint_sha256: finalist.checkpointSha256,
      fetchRun: async () => ({
        run_id: 'mlflow-post-freeze-test',
        status: 'FINISHED',
        artifact_uri: 'file:///offline/mlflow-artifacts/blind-test',
        tags: { 'mlstack.revision_digest': 'rev-blind-test-001' },
        document: {
          schema_version: 1,
          metrics: [{ name: 'val_acc', step: 2, value: 0.87, timestamp: 3000 }],
        },
      }),
    },
  );
  assert.equal(postFreeze.kind, 'imported');
  assert.equal(postFreeze.evidence_provenance, 'imported');
  assert.equal(postFreeze.final_evaluation?.checkpoint_sha256, finalist.checkpointSha256);
  const peeks = store.listEvalPeeks({ split_role: 'test' });
  assert.equal(peeks.length, 1);
  assert.ok(peeks[0]?.run_ids.includes(postFreeze.id));
});
