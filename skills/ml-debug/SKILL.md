---
name: ml-debug
description: Evidence-driven ML debugging for training crashes, NaN/Inf divergence, OOMs, dataloader stalls, and missing or invalid metric ingestion.
---

# Evidence-Driven ML Debugging

Locate the earliest failing boundary before modifying training code. Never rerun training to fix a tracking-only error, and never drop or clamp NaNs to manufacture valid metrics.

## Standalone ML methodology

### 1. Separate failure layers first

Treat execution exit status, metric ingestion, artifact capture, and external tracker sync as independent failure surfaces:

| Observation | Investigate first |
| --- | --- |
| Nonzero exit or signal | Bounded stdout/stderr traceback, timeout/resource limits, implicated code line |
| Exited 0, metrics unavailable | Metric writer path, eval branch execution, regex pattern (if zero-edit), or atomic file write |
| Exited 0, ingestion failed | Non-finite floats (`NaN`/`Inf` with `allow_nan=False`), schema/type mismatch, or stale pre-existing file |
| Local metrics valid, external sink failed | Tracking URI/env/dependency error; preserve local evidence, do not retrain |
| Missing supervisor or orphaned process | Verify process identity before signalling; never kill unverified PIDs |

### 2. Targeted diagnosis ladders

- **NaN / Inf divergence:**
  1. Find the earliest non-finite boundary: raw inputs → forward activations → loss → backward gradients → optimizer update → JSON serialization.
  2. Under AMP/bf16/fp16, check `GradScaler` scale collapse; cast `log`, `softmax`, variance, and divisions to `fp32`.
  3. Enable `torch.autograd.set_detect_anomaly(True)` briefly on a tiny batch to isolate the exact op, then remove it.
  4. Check learning rate warmup, gradient clipping, and weight decay coupling.
- **Out-of-Memory (OOM):**
  1. Inspect allocator error message, peak tensor shapes, and batch/sequence dimensions.
  2. Check for retained computation graphs (logging tensors without `.item()` / `.detach()`), accumulating lists across steps, or missing `torch.no_grad()` during eval.
  3. Note that exit code 137 (`SIGKILL`) alone does not prove GPU OOM—check host RAM/cgroups and external killers too.
- **Slow training / GPU-idle:**
  1. Compare steps/sec at `num_workers=0` vs `>0`; check `pin_memory`, `persistent_workers`, and CPU data transforms.
  2. Look for per-step host-device syncs (`.item()`, `.cpu()`, `print(tensor)`) inside the inner loop.
  3. Confirm tensors and model are actually on the expected device.

### 3. Fix and verify minimally

Fix the smallest supported root cause and verify with a cheap local check or bounded diagnostic run. Report: observed failure, root boundary, verification evidence, and remaining uncertainty.

---

## Optional MLStack / `mlctl` operational integration

When `mlctl --json` is available:

- **Inspect bounded logs and diagnostics (never dump full logs into context):**
  - `mlctl run show <run_id> --json` (check `status`, `ingestion`, `ingestion_error`, `diagnostics`, `sink_status`)
  - `mlctl logs <run_id> --tail 6000 --json`
  - `mlctl diff <run_id> --json` (verify exact mutable changes against parent)
- **Recovering or stopping stuck jobs:**
  - `mlctl reconcile --json` to reconcile dead supervisors or stale job records.
  - `mlctl cancel <run_id> --json` (or `--orphan` with human confirmation for verified orphaned process groups).
- **Retrying tracking-only failures without retraining:**
  - `mlctl sink status <run_id> --json`
  - `mlctl sink retry <run_id> --json`
