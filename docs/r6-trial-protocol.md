# R6.3 Matched Trial Protocol (Preregistration)

**Status:** Pinned & separately authorized by user on 28 December 2026 (`main` base `62f6ecc`, earlier loop `v2.0.0-rc.1` `56fdf07`).

### Pinned Snapshot & Split Digests (Recorded Before First Launch)

| Dataset | Initial Snapshot Commit | Public Train/Val Split SHA-256 | External Protected Holdout SHA-256 |
| --- | --- | --- | --- |
| `cal-housing-r6-v1` | `0295dcc34c4be2e9b3d1ccd84c965700cb1ad4e7` | `e76e4a669dc29267203dc4aee2f79b7564ba8eba0fe8b7c4fd857b85c279f58c` (`14,448` train / `3,096` val) | `8ce4047f3cee531aab46550e58b2a179daea7036216825feae4384d6d8f6e4f5` (`3,096` holdout) |
| `cifar100-r6-v2` | `9756bbb78beafb42b726566b7d85d160bdf04d8e` | `e8d388e76b552f0abbfe1f9c916737f55c0011cca5268f681832dfa632b6626d` (`45,000` train / `5,000` val; train batch `735e79b0...`) | `4b67687d9933c4db8f0831104447f15b93774f4f464bd0516f0f0f2ac83b7864` (`10,000` `test_protected`) |

This protocol pins every precondition required by [plan.md](../plan.md#3-run-matched-trials-and-measure-the-workflow) and [R6 and R7 trial design](validation-v2.md#r6-and-r7-trial-design) before comparing the earlier loop, the repaired single-agent loop, and conventional parameter search on **CIFAR-100** and **California Housing**.

## 1. Pinned Arms & Loop Revisions

| Arm | Revision / Implementation | Provider / Model / Effort | Intent Verification |
| --- | --- | --- | --- |
| **Earlier loop** | Tagged `v2.0.0-rc.1` (`56fdf07f69d00b8097e0b78f682f1635ab7114d2`) built in an isolated worktree | `mistral-vibe` (`/home/shasank/.local/bin/vibe-acp`, `vibe 3.2.7`), model `mistral-5-0-flash`, default effort | `unknown` (legacy loop predates R1 `startup_check_report`; never backfilled as verified) |
| **Repaired single-agent loop** | Current `main` (pinned at the protocol/harness commit SHA before first launch; base `d8f1dba`) | `mistral-vibe` (`/home/shasank/.local/bin/vibe-acp`, `vibe 3.2.7`), model `mistral-5-0-flash`, default effort | Enforced via `MLSTACK_STARTUP_CHECK=1` (`startup_check_report`) |
| **Conventional parameter search** | Deterministic seeded random search over the identical documented hyperparameter space, executed through the repaired MLStack engine | None (no LLM calls) | Enforced via `MLSTACK_STARTUP_CHECK=1` (`startup_check_report`) |

- **No provider substitution:** Both agent arms must record requested vs acknowledged provider, model, and effort on every turn. If `mistral-5-0-flash` is unavailable or substituted, abort the arm immediately.
- **Human approval invariant:** Every study contract or interactive run launch requires explicit human confirmation via `--dialog` (system Zenity). Never bypass approval or infer batch approval outside an approved bounded Study Contract.

## 2. Pinned Hardware, Environment & Isolation

| Component | Pinned Specification |
| --- | --- |
| Host | `Beru`, Ubuntu 24.04.5 x64 |
| GPU | `NVIDIA GeForce RTX 5060 Laptop GPU` (`8151 MiB` VRAM, driver `595.99.02`), single-GPU serialized (`CUDA_VISIBLE_DEVICES=0`, `max_concurrent_runs = 1`) |
| Runtime | Node.js `v22.23.5` (built-in `node:sqlite` WAL) |
| Training Python | `/home/shasank/anaconda3/bin/python3` (`torch 2.8.0+cu128`, `scikit-learn 1.6.1`) |
| Mandatory Isolation | `sandbox: { mode: "required", allow_network: false }` (`bwrap --unshare-net`, NVIDIA device passthrough). Any fallback to `none` or loss of network isolation aborts the arm rather than counting as comparable evidence. |
| Telemetry Sink | Local MLflow (`.venv/bin/python`), failure tracked independently of process exit, metric ingestion, and artifact capture. |

## 3. Pinned Datasets, Fresh Splits & Initial Snapshots

All three arms for a given dataset clone the **identical pinned initial Git snapshot commit** (recorded in the trial runbook before launch) into separate isolated workspaces under `work/r6-trials/<dataset>/<arm>/`.

### Dataset 1 — CIFAR-100 (`cifar100-r6-v2`)

- **Source archive:** Local `cifar-100-python.tar.gz`, SHA-256 `85cd44d02ba6437773c5bbd22e183051d648de2e7d6b014e1ef29b855ba677a7`.
- **Fresh validation split:** New stratified 45,000 train / 5,000 validation partition generated with seed `20261228` (disjoint from Study 5's `split_45k_5k.json`). Split JSON SHA-256 pinned before launch.
- **Fresh protected external holdout:** The untouched 10,000-image CIFAR-100 `test` set (verified `0` accesses in Study 5 `eval_peeks`) stored **outside** every arm workspace. Accessed at most once per frozen finalist via an isolated external evaluator importing aggregate-only results.
- **Model & fixed budget:** `Cifar100ResNet18` (PyTorch CUDA, `bfloat16` autocast), fixed **`10` epochs** per run (~`45 s` wall time on RTX 5060 Laptop GPU), primary metric **`val_acc`** (`maximize`).
- **Mutable / immutable boundary:**
  - `immutable_paths`: `data_split.py`, `eval.py`, `mlstack_log.py`
  - `mutable_paths`: `train.py`, `model.py`
- **Conventional search space (documented identically in agent steering):** `optimizer ∈ {sgd, adamw}`, `lr ∈ [5e-4, 0.2]` (log-uniform), `weight_decay ∈ [1e-5, 1e-2]` (log-uniform), `scheduler ∈ {step, cosine, onecycle}`, `label_smoothing ∈ {0.0, 0.05, 0.1}`, `cutout ∈ {0, 4, 8}`, `mixup_alpha ∈ {0.0, 0.2, 0.4}`, `dropout ∈ {0.0, 0.1, 0.2}`, `width_mult ∈ {1.0, 1.25}` (fixed `10`-epoch budget enforced by `eval.py`).

### Dataset 2 — California Housing (`cal-housing-r6-v1`)

- **Source dataset:** `sklearn.datasets.fetch_california_housing` (20,640 samples, 8 numeric features, median house value target; ~1.4 MB one-time download into a local read-only cache outside arm workspaces, SHA-256 pinned before launch).
- **Fresh deterministic split (seed `20261228`):** 14,448 train (70%) / 3,096 validation (15%) inside the dataset cache, plus 3,096 protected external holdout (15%) stored **outside** every arm workspace and never opened during exploration or confirmation.
- **Model & fixed budget:** PyTorch tabular Residual MLP on CUDA, fixed **`40` epochs** per run (~`6–10 s` wall time on RTX 5060 Laptop GPU), primary metric **`val_rmse`** (`minimize`, standardized features computed strictly on the training split).
- **Mutable / immutable boundary:**
  - `immutable_paths`: `data_split.py`, `eval.py`, `mlstack_log.py`
  - `mutable_paths`: `train.py`, `model.py`
- **Conventional search space (documented identically in agent steering):** `hidden_dim ∈ {64, 128, 256, 512}`, `depth ∈ {2, 3, 4}`, `dropout ∈ {0.0, 0.05, 0.1, 0.2}`, `optimizer ∈ {adamw, sgd}`, `lr ∈ [1e-4, 3e-2]` (log-uniform), `weight_decay ∈ [0.0, 1e-5, 1e-4, 1e-3, 1e-2]`, `scheduler ∈ {cosine, onecycle, step}`, `batch_size ∈ {128, 256, 512}`, `activation ∈ {relu, silu, gelu}`, `use_layernorm ∈ {false, true}` (fixed `40`-epoch budget enforced by `eval.py`).

## 4. Budgets, Confirmation Reserve, Seeds, Thresholds & Stopping Rules

| Parameter | CIFAR-100 (`cifar100-r6-v2`) | California Housing (`cal-housing-r6-v1`) |
| --- | --- | --- |
| Shared baseline seeds | `201, 202, 203, 204, 205` (`n = 5`) | `201, 202, 203, 204, 205` (`n = 5`) |
| Per-arm exploration cap | `6` exploration runs | `8` exploration runs |
| Per-arm elapsed wall-clock cap | `15 min` (`±30 s` tolerance to finalize an already-launched in-flight run) | `10 min` (`±30 s` tolerance to finalize an already-launched in-flight run) |
| Per-run timeout | `180 s` | `90 s` |
| Exploration seed (disjoint) | `101` | `101` |
| Confirmation reserve | `5` paired seeds (`201, 202, 203, 204, 205`) for the arm's single best verified exploration candidate | `5` paired seeds (`201, 202, 203, 204, 205`) for the arm's single best verified exploration candidate |
| Total runs per arm (`max_runs`) | `11` (`6` explore + `5` confirm) | `13` (`8` explore + `5` confirm) |
| Trial repetitions | `1` trial per arm × `5` paired confirmation seeds | `1` trial per arm × `5` paired confirmation seeds |
| Quality improvement threshold | 95% paired bootstrap CI on `delta(val_acc)` strictly `> 0` AND mean `delta >= +0.005` (+0.5 pp) | 95% paired bootstrap CI on `delta(val_rmse)` strictly `< 0` AND mean `delta <= -0.01` RMSE |
| Stopping rules | Stop exploration at `6` runs, `15 min` elapsed, `2` consecutive unrecoverable failures, or any loss of required `bwrap` isolation | Stop exploration at `8` runs, `10 min` elapsed, `2` consecutive unrecoverable failures, or any loss of required `bwrap` isolation |

- **Explicit sample-size note (preregistered):** With `n = 5` paired confirmation seeds, the minimum attainable two-sided exact paired permutation p-value is `2 / 2^5 = 0.0625`, so `p < 0.05` cannot be achieved at `n = 5`. Results will report paired differences, 95% paired bootstrap confidence intervals (`2000` resamples), `rliable` probability of improvement, exact paired permutation p-values, and an explicit note when sample size is insufficient for two-sided `α = 0.05` significance.

## 5. Verification, Accounting & Reporting Gate

Before any cross-arm comparison is published:

1. **Setup failure accounting:** Every arm maintains a pre-ledger setup register (`setup-register.json`) recording failed or interrupted attempts before ledger creation.
2. **Pre-scoring export gate:** Run `node benchmarks/r6-export.mjs --ledger <arm> --register <reg>` (plus `--require-checkpoints` on repaired/conventional arms) and verify `completeness.ok`, `comparability.ok`, `gpu_time.ok`, and `sanitization.ok` before piping `scorecard_input` into `node benchmarks/r6-scorecard.mjs -`. Any discrepancy blocks a completeness or equal-budget claim.
3. **Separate time & compute reporting:** Report elapsed wall time (including agent turns and approval waits) separately from worker execution time and measured GPU-hours (`compute_seconds / 3600`), grouped by hypothesis. Unmeasured GPU time stays `null`, never `0`.
4. **Required scorecard outputs:** Time to first verified result, intended vs implemented changes per attempt, interruptions, unintended/wasted compute, duplicate launches, unauthorized launches, unresolved jobs, restart recovery, confirmed validation quality at fixed elapsed time, and protected external holdout quality (aggregate-only import on verified frozen checkpoints).
