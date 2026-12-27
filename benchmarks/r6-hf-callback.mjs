// Optional offline integration using the installed Trainer, with no downloaded model or dataset.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseMetricsJsonl } from '@mlstack/contracts';

const fixture = `
import sys
sys.path.insert(0, sys.argv[1])
import torch
import transformers
from transformers import Trainer, TrainerCallback, TrainingArguments
from mlstack_callbacks import MLStackHFCallback

class Fixture(torch.nn.Module):
    def forward(self, input_ids, labels):
        logits = input_ids.float()
        return {"loss": ((logits - labels.float()) ** 2).mean(), "logits": logits}

callback = MLStackHFCallback(path="fixture.jsonl")
if not isinstance(callback, TrainerCallback):
    raise RuntimeError("TrainerCallback base class unavailable")
trainer = Trainer(
    model=Fixture(),
    args=TrainingArguments(output_dir="out", report_to=[], use_cpu=True,
                           disable_tqdm=True, dataloader_pin_memory=False),
    eval_dataset=[{"input_ids": [1], "labels": [0]}, {"input_ids": [2], "labels": [0]}],
    callbacks=[callback],
)
trainer.state.global_step = 7
trainer.log({"loss": 0.5})
trainer.evaluate()
print("Transformers", transformers.__version__, "PyTorch", torch.__version__)
`;

const dir = mkdtempSync(join(tmpdir(), 'mlstack-hf-'));
try {
  execFileSync(process.argv[2] ?? 'python3', ['-B', '-c', fixture, fileURLToPath(new URL('../python/', import.meta.url))], {
    cwd: dir, timeout: 60000, stdio: 'inherit',
    env: {
      ...process.env, HF_HOME: dir, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1',
      HF_HUB_DISABLE_TELEMETRY: '1', CUDA_VISIBLE_DEVICES: '', OMP_NUM_THREADS: '1',
    },
  });
  const raw = readFileSync(join(dir, 'fixture.jsonl'), 'utf8');
  const { metrics } = parseMetricsJsonl(raw);
  for (const [name, expected] of [['loss', 0.5], ['eval_loss', 2.5]]) {
    const points = metrics.filter(p => p.name === name);
    assert.equal(points.length, 1, `Expected one ingested ${name} point`);
    assert.equal(points[0].step, 7);
    assert.equal(points[0].value, expected);
  }
  console.log(`Verified loss and eval_loss at step 7 (${raw.trim().split('\n').length} records, ${metrics.length} unique points).`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
