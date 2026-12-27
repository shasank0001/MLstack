// Optional installed-framework check. No training, external datasets or tracking services.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseMetricsJsonl } from '@mlstack/contracts';
import { createStudy, metricPoints, Store } from '@mlstack/engine';
import { importTensorBoard } from '../dist/integrations/tensorboard/index.js';

const fixture = `
import sys
sys.path.insert(0, sys.argv[1])
import torch
import tensorboard
from torch.utils.data import DataLoader
from torch.utils.tensorboard import SummaryWriter
try:
    import lightning.pytorch as pl
except ImportError:
    import pytorch_lightning as pl
from mlstack_callbacks import MLStackLightningCallback

class Fixture(pl.LightningModule):
    def validation_step(self, batch, batch_idx):
        self.log("val_loss", batch.square().mean(), on_epoch=True, batch_size=len(batch))

callback = MLStackLightningCallback(path="metrics.jsonl")
if not isinstance(callback, pl.Callback):
    raise RuntimeError("Lightning callback base class unavailable")
trainer = pl.Trainer(accelerator="cpu", devices=1, logger=False, enable_checkpointing=False,
                     enable_progress_bar=False, callbacks=[callback])
result = trainer.validate(Fixture(), DataLoader(torch.tensor([1., 2., 3.]), batch_size=2), verbose=False)
value = result[0]["val_loss"]
with SummaryWriter("events") as writer:
    writer.add_scalar("validation/loss", 9., 0, walltime=1000.)
    writer.add_scalar("validation/loss", value, 0, walltime=1001.)
    writer.add_scalar("correct", 0., 1, walltime=1002., new_style=True)
print("Lightning", pl.__version__, "PyTorch", torch.__version__, "TensorBoard", tensorboard.__version__)
`;

const python = process.argv[2] ?? 'python3';
const dir = mkdtempSync(join(tmpdir(), 'mlstack-lightning-'));
try {
  execFileSync(python, ['-B', '-c', fixture, fileURLToPath(new URL('../python/', import.meta.url))], {
    cwd: dir, timeout: 60000, stdio: 'inherit',
    env: { ...process.env, CUDA_VISIBLE_DEVICES: '', OMP_NUM_THREADS: '1', HF_HUB_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1' },
  });
  const { metrics } = parseMetricsJsonl(readFileSync(join(dir, 'metrics.jsonl'), 'utf8'));
  const loss = metrics.filter(p => p.name === 'val_loss');
  assert.equal(loss.length, 1);
  assert.equal(loss[0].step, 0);
  // Uneven batches distinguish weighted epoch aggregation from a mean of batch means.
  assert.ok(Math.abs(loss[0].value - 14 / 3) < 1e-6);

  const project = join(dir, 'project');
  mkdirSync(project);
  const store = new Store(project);
  try {
    const study = createStudy(store, 'Lightning import', 'Compare JSONL and TensorBoard');
    const options = {
      logdir: join(dir, 'events'), python, name: 'Validation fixture',
      metric: 'val_loss', direction: 'minimize', tag_map: { 'validation/loss': 'val_loss' },
      protocol: { dataset: 'synthetic', split: 'val', evaluation: 'mean-square' },
    };
    const run = await importTensorBoard(store, study.id, options);
    assert.equal(run.evidence_provenance, 'imported');
    assert.equal(store.jobFor(run.id), undefined);
    const source = run.annotations.tensorboard_import;
    assert.match(source.logdir_fingerprint, /^[a-f0-9]{64}$/);
    assert.equal(source.repeated_step_count, 1);
    const points = metricPoints(store, run);
    assert.equal(points.length, 2);
    assert.equal(points.find(p => p.name === 'val_loss' && p.step === 0)?.value, loss[0].value);
    assert.equal(points.find(p => p.name === 'correct' && p.step === 1)?.value, 0);
    assert.equal((await importTensorBoard(store, study.id, options)).id, run.id);
    assert.equal(store.runsForStudy(study.id).length, 1);
    console.log('Verified weighted validation loss, repeated steps, zero tensor and idempotent import.');
  } finally {
    store.close();
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
