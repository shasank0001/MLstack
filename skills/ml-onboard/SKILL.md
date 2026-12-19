---
name: ml-onboard
description: Onboard any new, organized existing, or messy existing ML repository to a verified baseline, progressive metrics capture, and Auto Mode readiness without unnecessary rewrites.
---

# ML Repository Onboarding

Bring any ML repository from cold start to a verified baseline and reproducible evaluation boundary in minutes—without rewriting working training code upfront.

## Standalone ML methodology

### 1. Identify the repository archetype

Classify the repository first and choose the matching onboarding path:

| Archetype | Signals | Onboarding Strategy |
| --- | --- | --- |
| **New repo** | Empty or minimal skeleton; no working train loop yet | Scaffold the smallest end-to-end train + eval script on a tiny/fixed split, establish a dumb/chance baseline, and emit structured metrics from run 1. |
| **Organized existing repo** | Clear README, documented train/eval entrypoints, lockfile/env, structured config | Run the documented baseline command **zero-edit first** (parse stdout/stderr or capture logs/artifacts as-is), confirm it reproduces expected runtime/output, then add minimal structured metrics and lock eval/split paths. |
| **Messy existing repo** | Ad-hoc scripts, notebooks, scattered logs, undocumented prior results, multiple partial forks | 1) Map the actual runnable entrypoint and interpreter without guessing. 2) Reconstruct credible prior results as **unverified/reported history** (never confuse them with freshly reproduced baselines). 3) Establish one clean, reproducible baseline command on a frozen split before any new tuning. |

### 2. Map the actual execution path

Read the README, dependency/lock files, configs, and entrypoint script to determine:
- Exact working directory, interpreter/environment, and baseline command (argument array, never guessed shell hacks).
- Dataset location, split construction, and primary metric definition + optimization direction (`maximize` / `minimize`).
- Existing JSON/CSV/MLflow outputs and expected runtime/hardware.

Never silently substitute interpreters, auto-install packages, or invent unknown dataset/split identities (keep unknowns explicitly `null`).

### 3. Progressive adoption (5-minute first run → locked contract)

Adopt rigor incrementally rather than blocking on a big refactor:
1. **Zero-edit first run:** Execute the existing training command unmodified. Capture stdout/stderr logs and artifacts cleanly—either log-only or with a lightweight regex extractor on stdout/stderr for the primary metric.
2. **Structured metrics step-up:** Before systematic optimization or Auto Mode, emit strict finite JSON/JSONL metrics (`allow_nan=False`, atomic write) so watchdogs, statistical comparisons, and diagnostics have exact per-step series.
3. **Immutable boundary lock-in:** Separate `immutable_paths` (evaluation script, split manifest, metric definition) from `mutable_paths` (model, optimizer, training hyperparameters) and record `split_digest`.

### 4. Ordered sanity gates (Karpathy sequence)

Resolve concrete uncertainties in order before expensive tuning (skip gates already proven by evidence):
1. **Inspect a batch:** verify shapes, dtypes, label range, masks, and `train()` vs `eval()` mode.
2. **Dumb baseline:** confirm zero-input or constant-prediction score establishes the chance floor.
3. **Init loss:** verify step-0 loss matches analytic expectation (e.g., `-log(1/C)` for balanced `C`-class cross-entropy).
4. **Overfit one batch (diagnostic):** drive loss near zero on 2–32 clean examples (temporarily disabling strong augmentation/dropout, then restoring). Failure points to a model, loop, or label bug.

---

## Optional MLStack / `mlctl` operational integration

When `mlctl --json` is available:

1. **Initialize and create an interactive study:**
   - `mlctl init --json`
   - `mlctl study create --title "<title>" --hypothesis "<hypothesis>" --mode interactive --json`
2. **Reconstruct messy/existing history (if applicable):**
   - Import prior unverified claims or external logs with explicit provenance (`reported` vs `imported`):
     `mlctl run import --study <study_id> --file <import.json> --json`
   - Keep `reported` runs strictly distinct from Engine-verified `managed`/`reproduced` baselines—`reported` runs cannot be promoted or used as an Auto Mode baseline.
3. **Zero-edit first run (no code edits required):**
   - Propose with `--metrics-regex` to extract metrics from stdout/stderr, or omit metrics for clean log-only capture (`ingestion: "not_available"` with stdout/stderr/artifacts still captured):
     `mlctl run propose --study <study_id> --name baseline-zero-edit --command-json '["python3","train.py"]' --metric val_loss --direction minimize --metrics-regex '{"val_loss":"val_loss=([0-9.eE+-]+)"}' --json`
   - Ask the user to review the run with `mlctl run approve <run_id> --dialog`. After approval, use `mlctl run launch <run_id>` and `mlctl run wait <run_id>`.
4. **Step up to structured metrics & Study Contract readiness:**
   - Write strict JSONL/JSON to `os.environ['MLSTACK_METRICS_PATH']` (or use bundled `mlstack_log.py`).
   - Run a managed baseline with structured metrics and adopt it: `mlctl study adopt-baseline <study_id> --run <run_id> --json`.
   - Check Auto Mode readiness before switching: `mlctl study readiness <study_id> --json`.
