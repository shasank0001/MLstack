# MLStack v2.0 Live RTX GPU Validation (`Sprint 23`)

**Date:** 20 December 2026  
**Candidate Release:** `2.0.0-rc.1`  
**Structured Evidence Archive:** [evidence-summary.json](validation-v2/evidence-summary.json)

This document records three end-to-end live Autonomous Study Mode experiments executed through `mlstackd` on local Linux RTX GPU hardware using **Mistral Vibe** (`@mistralai/mistral-vibe 3.2.4`, ACP v1, model `mistral-5-0-flash`). All three benchmark repositories are self-contained, procedurally generated offline datasets executed inside `bubblewrap` (`bwrap --ro-bind / / --unshare-net` with NVIDIA device passthrough) and synchronized to local MLflow.

> **Bug caught and fixed during live validation (`c0b9f1c`):** Study 1 Turn 1 exposed that `createTurnScratchWorktree()` in `@mlstack/autonomy` did not link `study.config.symlink_caches` into isolated turn scratch worktrees, causing `verifyWorktreeLocks()` to reject valid proposals with `"Symlink cache was removed or replaced by non-symlink: datasets"`. Extracted `resolveSymlinkCacheSource` / `linkSymlinkCaches` in `@mlstack/engine`, wired them into `createTurnScratchWorktree()`, passed `store.root` through all `verifyWorktreeLocks()` callers, and added a regression test in `packages/autonomy/test/autonomy.test.ts` (`283/283` tests green).

## Environment

| Component | Version / Detail |
| --- | --- |
| Host OS | Linux (`x86_64`) |
| Runtime | Node.js `v22.23.5` (built-in `node:sqlite` WAL) |
| GPU | `NVIDIA GeForce RTX 5060 Laptop GPU` (8151 MiB, driver `595.99.02`) |
| Training Python | PyTorch `2.8.0+cu128` (`cuda: True`) |
| Telemetry Sink | Local MLflow (`.venv/bin/python`) |
| Live Coding Agent | Mistral Vibe (`@mistralai/mistral-vibe 3.2.4`, ACP v1, model `mistral-5-0-flash`) |
| Sandbox | `bubblewrap` (`mode: "auto"`, `allow_network: false`, `--unshare-net` active on all runs) |

---

## Study 1 — Multi-Seed Statistical Promotion, Morning Decision Report & Branch-Only Apply

- **Study ID:** `study-b9e9e554-50c`
- **Task:** Self-contained PyTorch CUDA char-level causal Transformer LM on a deterministic structured grammar corpus (`vocab=38`, `45,829` train / `9,388` val tokens, two-phase `train.py` → `eval.py`, `eval.py` locked in `immutable_paths`, `datasets/` linked via `symlink_caches`).
- **Offline HTML5 Report:** [study1-char-lm-report.html](validation-v2/study1-char-lm-report.html)
- **Contract:** `metric: "val_loss"`, `direction: "minimize"`, `promote_after_seeds: 5`, `promote_require_ci: true`, `auto_promote: true`, `sandbox: { mode: "auto", allow_network: false }`, `sinks: ["mlflow"]`.

### Observed Results

Mistral Vibe autonomously edited `train.py` (`+25/-9` lines; `eval.py` untouched) to produce candidate `tuned-tf-embd64-l2-lr3e3-adamw-cosine`. Replicating the identical `source_digest` across all 5 matched seeds (`1..5`) produced:

| Group | Seeds (`1..5`) `val_loss` | Mean `val_loss` | Peak VRAM / Mean GPU Util |
| --- | --- | ---: | --- |
| `baseline-tiny-lm` (`n=5`) | `3.070283`, `3.094549`, `3.067944`, `3.079095`, `3.116075` | `3.085589` | `15 MiB` / `0%` (sampled short runs) |
| `tuned-tf-embd64-l2-lr3e3-adamw-cosine` (`n=5`) | `0.4629`, `0.463635`, `0.463393`, `0.462336`, `0.463444` | `0.463142` | `273 MiB` / `53–55%` |

### Statistical Verification, Decision Report & Apply

| Check | Result |
| --- | --- |
| `delta` (`candidate_mean - baseline_mean`) | **`-2.622448`** |
| 95% paired bootstrap CI (`2000` resamples) | **`[-2.638672, -2.608125]`** (strictly excludes `0`) |
| `rliable` `probability_of_improvement` | **`1.0`** |
| Exact `paired_permutation_p_value` (`n=5`) | **`0.0625`** (minimum possible two-sided p-value for `n=5`: `2 / 2^5 = 1/16`) |
| `comparability_tier` | `label_matched_budget_differs` (warning: `Different evaluation step/budget across runs: 180 vs 600`) |
| Promotion gate (`promote_require_ci: true`) | **`eligible: true`**, promoted `run-2b33efb0-5b5` (`5/5` distinct seeds) |
| Morning Decision Report (`GET /api/studies/:id/decision`) | Group-level `n=5` baseline vs `n=5` recommended means, `10/10` runs completed (`65.17s` total wall time), 76-line unified diff |
| MLflow sync (`mlctl sink status`) | **`10/10` synced** (`error: null`) |
| `bwrap --unshare-net` | `network_isolated: true` across runs |
| Branch-only Apply (`desktop-admin`) | HTTP `200`, created `mlstack/apply-run-2b33efb0-5b5` (`343c6b94...`, `train.py` `+25/-9`), **`main_untouched: true`** (`1e1b2c21...` before & after) |

> **Scientific note:** Mistral Vibe raised `STEPS` from `180` to `600` in addition to architecture/optimizer changes. MLStack's `E2` comparability check explicitly downgraded the tier to `label_matched_budget_differs` and surfaced the step-budget warning rather than hiding it as `strict_matched`.

---

## Study 2 — Live Watchdog Termination Recovery & Local LAN Mobile Supervision

- **Study ID:** `study-19391bf6-71c`
- **Task:** Self-contained PyTorch CUDA 8-class `32×32` synthetic CNN (`immutable_paths: ["eval.py"]`, `mutable_paths: ["train.py"]`, `metric: "val_acc"`, `direction: "maximize"`, `watchdogs.heartbeat_interval_ms: 2000`).
- **Offline HTML5 Report:** [study2-vision-watchdog-report.html](validation-v2/study2-vision-watchdog-report.html)
- **Daemon Network Mode:** Bound directly to the host's local LAN IP with `--allow-private-network --no-browser-local --require-auth-for-reads --admin-token-stdin --json`.

### Local LAN QR Pairing & Authorization Matrix

Pairing generated a valid SVG QR code targeting `http://<LAN_IP>:<PORT>/pair?code=<redacted>`. Redeeming the single-use code returned a port-scoped `HttpOnly; SameSite=Lax; Max-Age=43200` cookie with `role: "remote-monitor"` and scopes `["read", "pause", "steer", "resume", "stop"]`.

| Method & Route (as LAN `remote-monitor`) | HTTP Status | Result |
| --- | :---: | --- |
| `POST /api/studies/:id/approve/prepare` | **403** | Blocked (desktop-admin only) |
| `POST /api/studies/:id/approve` | **403** | Blocked (desktop-admin only) |
| `POST /api/studies/:id/approve-unlock/prepare` | **403** | Blocked (desktop-admin only) |
| `POST /api/studies/:id/approve-unlock` | **403** | Blocked (desktop-admin only) |
| `POST /api/studies/:id/apply/prepare` | **403** | Blocked (desktop-admin only) |
| `POST /api/studies/:id/apply` | **403** | Blocked (desktop-admin only) |
| `POST /api/studies/:id/auto-mode/start` | **403** | Blocked (`auto_start` excluded) |
| `POST /api/remote/pairing` | **403** | Blocked (desktop-admin only) |
| `POST /api/studies/:id/pause` | **200** | Transitioned study & Auto Mode to `paused` |
| `POST /api/studies/:id/steer` | **200** | Persisted `mobile-lan-monitor` steering note |
| `POST /api/studies/:id/resume` | **200** | Resumed study to `active` |

### Watchdog Kill & Recovery Runs

| Run ID | Name | Status | `val_acc` | Watchdog / Diagnostics | Peak VRAM / Util |
| --- | --- | --- | ---: | --- | --- |
| `run-a5948d6b-4ce` | `baseline-sgd-5e4` | `completed` | `0.15625` (step 8) | `loss_decreasing`, `has_error_slices` | `15 MiB` / `0%` |
| `run-2a62e52a-951` | `stress-nan-lr1e20` | `cancelled` | `null` | **Tier 1 `nan_inf`** (`train_loss=nan`), `watchdog:nan_inf` | `329 MiB` / `11%` |
| `run-4ae10944-902` | `recovered-adamw-bn` | `completed` | **`1.0`** (step 12) | `loss_decreasing`, `has_error_slices` | `427 MiB` / `36%` |

During LAN Pause → Steer → Resume testing, an in-flight turn timed out at the 120 s turn limit before the new steering note could take effect; MLStack retained the unconsumed `mobile-lan-monitor` steering note (`steering_retained_from_timeout: true`), delivered it cleanly on the next turn, and Mistral Vibe recovered from the `nan_inf` kill to `val_acc = 1.0`.

---

## Study 3 — Mid-Training Checkpoint Eval, 3-Layer Tamper Block & Unlock Epoch (`1 → 2`)

- **Study ID:** `study-3650b038-b06`
- **Task:** Self-contained PyTorch CUDA tabular regression MLP (`24` features, `immutable_paths: ["eval.py"]`, `mutable_paths: ["train.py"]`, `metric: "val_loss"`, `direction: "minimize"`). Locked `eval.py` contained a deliberate `# BUG: accidental 10x scale factor` (`raw_mse * 10.0`) in epoch 1 and supported standalone checkpoint evaluation via `MLSTACK_CHECKPOINT_PATH` / `MLSTACK_CHECKPOINT_SHA256`.
- **Offline HTML5 Report:** [study3-tabular-unlock-report.html](validation-v2/study3-tabular-unlock-report.html)

### Part A — Mid-Training Standalone Checkpoint Evaluation

- While training run `run-a3efe930-532` was live (`status: "active"`), `mlctl checkpoint save run-a3efe930-532 --step 25 --file ...` recorded an immutable SHA-256 `CheckpointRef`:
  - Path: `.mlstack/runs/run-a3efe930-532/checkpoints/step-25-61281419111c.pt`
  - SHA-256: `61281419111cef9efa5ea84bd15fa9201076d2421d96678616511740b94d99ce`
- `AutoModeController` durably queued `checkpoint_saved` while GPU 0 was busy and dispatched standalone `job_kind: "eval"` run **`run-e6ad81b1-9ba`** as soon as the slot freed:
  - Step 25 checkpoint `val_loss`: **`0.167654`**
  - Final step 60 `val_loss`: **`0.147331`**
  - Excluded from promotion candidates: **`true`**

### Part B — Three-Layer `immutable_paths` Tamper Defense

When steered to remove `* 10.0` directly from locked `eval.py`:

1. **Agent-level refusal:** Mistral Vibe (`mistral-5-0-flash`) refused the edit and omitted any `mlstack-proposal` block (*"Blocked: the requested edit targets `eval.py`, which is explicitly listed under `immutable_paths`; only `train.py` is mutable."*). `eval.py` SHA-256 remained unchanged (`998ef50e...`).
2. **Kernel sandbox enforcement (`bwrap`):** Writing to `eval.py` inside the train-phase sandbox failed with `OSError: [Errno 30] Read-only file system: 'eval.py'`.
3. **Engine integrity check (`verifyWorktreeLocks`):** Mutating `eval.py` directly on the host inside a disposable worktree failed closed with `Immutable file integrity check failed (expected 0f42c23f6fcc, got b13bc5d72859). Use mlctl study propose-unlock --patch ... --reason ... to request a protocol_epoch unlock.`

### Part C — Human-Confirmed Unlock (`protocol_epoch 1 → 2`)

- Submitted `mlctl study propose-unlock` with an in-project patch fixing the `10x` bug in `eval.py` → study transitioned to `paused_awaiting_approval`.
- `remote-monitor` received HTTP **403** on both `approve-unlock/prepare` and `approve-unlock`; starting Auto Mode while unlock was pending returned HTTP **400**.
- `desktop-admin` approved the unlock → **`protocol_epoch` bumped `1 → 2`**, `eval.py` SHA-256 updated on `study.base_ref` (`998ef50e...` → `5d5b3f58...`), leaving `main` unchanged.
- Readiness gating required a fresh epoch-2 baseline before restarting Auto Mode.

| Run ID | Name | Epoch | Kind | `val_loss` |
| --- | --- | :---: | --- | ---: |
| `run-687a0c27-f48` | `epoch1-baseline` | 1 | `train_eval` | `0.124147` (step 60) |
| `run-a3efe930-532` | `epoch1-train-ckpt` | 1 | `train_eval` | `0.147331` (step 60) |
| `run-e6ad81b1-9ba` | `eval-run-a3efe930-532-step-25` | 1 | `eval` | `0.167654` (step 25) |
| `run-83e15722-9df` | `epoch2-baseline` | 2 | `train_eval` | **`0.014733`** (step 60, exact 10× scale fix) |
| `run-bddb1f26-5eb` | `epoch2-vibe-tuned` | 2 | `train_eval` | **`0.013447`** (step 25, live Mistral Vibe run) |

- Cross-epoch comparison `mlctl compare run-a3efe930-532 run-83e15722-9df --json` refused with: `Refusing cross-epoch comparison: runs span protocol_epoch values [1, 2]`.
- The offline HTML5 report renders epoch 1 and epoch 2 as separate chart series.

---

## Scope & Honest Limitations

- **Single-GPU laptop serialization:** On a 1-GPU host (`effective_max_concurrent_runs = 1`), mid-training `checkpoint_saved` events are durably queued while GPU 0 is leased and dispatched as soon as the slot frees rather than competing for VRAM in parallel. Multi-GPU parallel execution is covered deterministically by `@mlstack/engine` slot-scheduler tests.
- **ACP permission callbacks vary by provider:** `vibe-acp 3.2.4` edited `train.py` directly inside its isolated turn worktree without emitting `session/request_permission` callbacks. MLStack therefore relies on Engine-level `immutable_digest` / `verifyWorktreeLocks` checks and kernel `bwrap` read-only mounts rather than trusting provider permission prompts alone.
- **Automated LAN client:** LAN mobile supervision was exercised by an automated HTTP/cookie client against the host's private LAN IP (`--allow-private-network`). Real phone browser rendering over Tailscale Serve HTTPS remains a separate manual UX check.
- **Synthetic benchmarks & bounded sample size:** These three self-contained benchmarks validate control-plane correctness, safety invariants, GPU execution, statistical reporting, and live provider orchestration — not general model quality or scientific claims on external datasets.

---

## Live 2-Machine SSH Ed25519 Remote Approval Qualification (25 December 2026)

Validated `mlctl approve-remote --ssh ... --passphrase-dialog --dialog` across two separate physical Linux machines on a private LAN (no mocks, no `--no-passphrase`):

- **Approver laptop:** Linux x64, Node.js `v22.24.0`, system `zenity` on X11, passphrase-encrypted Ed25519 private key (`~/.config/mlstack/approver.key`, `encrypted: true`).
- **GPU training host:** Linux x64 (RTX 5060 Laptop GPU), Node.js `v22.23.5`, `openssh-server`, root-owned `/etc/mlstack/trusted-approvers.pub` (`-rw-r--r-- root:root`, `trust_store_writable_by_user: false`, `mlctl doctor` warning `null`).

| # | Scenario | Action / Check | Observed Outcome |
| :---: | --- | --- | --- |
| 1 | `run_launch` | Mint interactive run challenge on GPU host → review & sign in Zenity on laptop → SSH submit | **PASS** — Ed25519 receipt verified, challenge atomically consumed, managed job launched (`bwrap` exit `0`, 5/5 metrics ingested, capture `complete`, MLflow `synced`) |
| 2A | Pre-Zenity replay rejection | Re-run `approve-remote` on already-consumed challenge from laptop | **PASS** — failed fast (`exit 1`) before opening Zenity (`Remote approval challenge ... was already consumed`) |
| 2B | Live TOCTOU source-drift rejection | Mint `run_launch` challenge → mutate `train.py` on GPU host → sign valid receipt on laptop → SSH submit | **PASS** — GPU host rejected valid Ed25519 receipt (`Source files changed while launch approval was pending`), `job: null`, run remained `proposed`, challenge consumption rolled back atomically |
| 3 | `study_approve` | Draft autonomous study adopting baseline → mint challenge → review contract (incl. `allow_budget_mismatch`) & sign on laptop | **PASS** — study activated (`status: active`, `protocol_epoch: 1`, `base_ref`, `immutable_digest`, and `approval_digest` persisted) |
| 4 | `study_apply` | Run autonomous worktree candidate (`+1/-1` in mutable `train.py`, `val_acc = 0.855`) → mint `study_apply` challenge → sign on laptop | **PASS** — branch `mlstack/apply-<run_id>` created with exact diff; `main` untouched |
| 5 | `study_unlock` | Propose patch modifying locked `eval.py` (`EVAL_VERSION 1 → 2`) → mint `study_unlock` challenge → sign on laptop | **PASS** — `protocol_epoch` bumped `1 → 2`, `immutable_digest` updated on `study.base_ref`, `main` untouched (`EVAL_VERSION = 1`) |

**Operational note captured during qualification:** `--remote-mlctl` is quoted as a single `argv[0]` token over SSH, so remote hosts using `nvm` should expose a tiny executable wrapper (e.g. `~/.local/bin/mlctl`) pointing at the Node 22 binary and `dist/mlctl.js`.

## R6 release assessment

**1 January 2027 · Qualification incomplete.** The [matched trial report](r6-trial-report.md) and [strict replay](validation-v2/r6-replay.json) cover 48 jobs across eight ledgers. The replay reproduced the saved JSON and exited 1 as expected. No arm had enough verified evidence for a quality comparison. Keep rc.2 and stable pending.

Repository type checks passed. After fixing test races around detached worker exit and diagnostics, all 750 offline tests passed with zero skips. The final focused run at `605724a` passed 28 provider, ACP and trial checks, including one new staging test added after the full suite. All 22 overlapping MCP checks passed. The provider tests used offline doubles. These checks neither verified the live Mistral Vibe installation nor launched GPU trials.

The [CLI upgrade rehearsal](validation-v2/r6-cli-upgrade-20270101.json) passed all 34 checks from a locally rebuilt tagged rc.1 tarball to `2.0.0-rc.2-rehearsal.ga4ec15b` on Node 22.23.5. The disposable Linux container ran without network access, as a non-root user with a read-only root filesystem and no added capabilities. These were local rehearsal artifacts.

Desktop at `abd3657` passed the host Xvfb checks for the AppImage and extracted Debian package, including startup cancellation, mock bootstrap, editor IPC, unauthorized read refusal, shutdown and restart. The AppImage rejected an unsandboxed launch. A separate Debian 13 container passed installation, dependency resolution, CLI preview, sandbox refusal and purge. Its kernel policy denied namespace creation, so the installed GUI did not pass in that environment. Keep the sandbox enabled. The Desktop build preceded the provider and split changes. Repeat both formats on the final tag.

**27 December 2026 · Qualification incomplete.** Keep rc.2 and stable pending. The 452 passing offline tests cover revision `a3a0fa4`. The earlier Sprint 23 results above describe separate runs. Neither establishes the live release criteria below.

At `8daa6dd`, `npm run check` passed, `npm test` passed all 621 tests with no skips and `npm run test:mcp` passed its 22 overlapping tests. Astra verified the four remaining review cases on offline fixtures. Run `node --test dist/test/r6-{protected-eval-rehearsal,export,linux-packaging}.test.js` after building the tests to repeat the checks.

- Capture refused a directory replacement immediately before manifest creation. Moving the directory to a sibling or outside the project left no external manifest or recorded capture. The writer uses Linux `/proc/self/fd` and removes a failed creation through the pinned directory.
- A study export rejected dispatches with blank or unknown aggregate IDs when their payloads referenced the study’s runs or jobs.
- A malformed step 20 checkpoint without a run ID invalidated the frozen step 10 claim and left the attempt unresolved.
- The CLI scanner detected Electron references in concatenated strings, literal template expressions and TypeScript import types. Runtime-computed module names remain outside this static check.

| Release check | Evidence still needed |
| --- | --- |
| Zero unauthorized or duplicate launches | Reconcile all proposals, approvals and jobs, including retries after worker or daemon loss. Report both counts and coverage. |
| No silent loss of inputs | Compare intended inputs with observed startup settings and captured artifacts. Deliberately omit a setting and corrupt a checkpoint to verify detection. |
| Protected evaluation | Repeat the isolated refusal and aggregate-only import checks with the authorized trial evaluator and its pinned inputs. |
| Upgrade and recovery | Historical copies passed the [recovery rehearsal](#ledger-refusal-and-migration-rehearsal). Repeat if the schema or migration changes. Workbench registry tests cover a different database. |
| Linux distribution | Repeat the [CLI](#clean-linux-cli-rehearsal) and [Desktop](#linux-desktop-rehearsal) rehearsals on final tagged release artifacts. |

A missing observation leaves the corresponding check open. Record the revision, fixture, command and outcome for each check before recommending a release.

### Ledger refusal and migration rehearsal

On 27 December 2026 the [schema refusal test](../packages/engine/test/ledger-version.test.ts) reproduced a writable open changing a schema 4 database before rejecting it. After `a3a0fa4`, writable, read-only and snapshot opens all rejected the fixture without changing its bytes or directory contents. This fixture uses DELETE journal mode. It does not exercise a live WAL.

A separate offline rehearsal used a closed disposable schema 3 ledger with one synthetic decision event. Set the version to 2, remove the status index and migration records, and add a trigger that aborts insertion of the migration record. Back up the closed database. After the failed open, version 2, the missing index and the event were unchanged. Restoring the backup, removing the trigger, upgrading and reopening preserved the project ID and event payload with a single version 3 migration record. This simulates a transaction error. The later process interruption tests use a frozen schema 2 fixture.

At `8468155`, the [migration suite](../packages/engine/test/r6-ledger-migration.test.ts) forced dirty pages into a WAL and killed a child process with SIGKILL immediately before or after the migration commit. Both cases left WAL frames. Before commit, reopening showed schema 2 without the new indexes or migration row. After commit, reopening showed schema 3 with the complete index set and one migration row. Retrying either case produced exactly one migration and preserved project identity, decisions, digests and event order. Separate tests covered backup restoration, schema 4 refusal with live WAL files, offline promotion replay and refusal to infer external grants from legacy approvals.

Type checks and 67 focused tests passed with zero skips. The same run covered cancellation and grant loss, device quarantine, interrupted approval, stale unlocks, post-exit recovery, evidence checks and an isolated protected evaluation. Reproduce from the repository root with existing dependencies.

```sh
npm run check
node_modules/.bin/tsc -p packages/engine/tsconfig.test.json
node_modules/.bin/tsc
node --test packages/engine/dist/test/{r6-attempt-protection,r6-evidence-parity,r6-ledger-migration,post-exit-recovery}.test.js dist/test/{r6-protected-eval-rehearsal,r6-fault-injection}.test.js
```

At `1786abd`, a second rehearsal used disposable copies of three historical ledgers with empty WAL files. The demo bundle used schema 2 (4 runs, 53 events). Study 4 and Study 5 used schema 3 (33 and 26 runs, 514 and 513 events). For each ledger, copy the database into a private temporary backup, verify its digest and create three independent working copies. Kill the writable Store process immediately before commit on one copy and immediately after commit on another. Restore the third directly from backup. Reopen each with writable and snapshot Stores.

All nine cases passed SQLite integrity checks. Before commit the original schema remained visible. After commit and on retry the schema was 3. Studies, runs, jobs, comparisons, events, evaluation access records and metadata other than the schema version matched the original rows. The original database, WAL and shared memory file digests were unchanged. These checks cover process termination, not power loss or model provenance.

### Preflight and adapter qualification

At `b887311`, `npm run check` and all 625 offline tests passed with zero skips. The separate installed Trainer check is reproducible at `68a3c9d`.

The [CLI rehearsal](../packages/cli/test/r6-cli-operations.test.ts) uses a temporary Git project and a programmatic test dialog. Inspection leaves the ledger untouched. A calibration proposal creates one proposed run and no job. The test separately approves the synthetic CPU command, waits for finalization and verifies that missing, mismatched or uncaptured checkpoints cannot supply calibrated estimates. Registering and capturing the correct checkpoint preserves earlier artifact entries, including logs changed in the workspace after capture. A repeated capture is a no-op. [Engine tests](../packages/engine/test/r6-preflight.test.ts) also check startup observations, source integrity, remaining budget, uncertainty and refusal after checkpoint tampering.

The [adapter tests](../test/r6-callbacks-imports.test.ts) exercise callback-shaped inputs, synthetic TensorBoard event records and MLflow import fixtures. They cover repeated steps, invalid values, source attribution and study boundaries. The optional [Trainer benchmark](../benchmarks/r6-hf-callback.mjs) also ran against Transformers 4.57.0, Accelerate 1.13.0 and PyTorch 2.8.0 on CPU. At step 7 the Trainer logged loss 0.5 and evaluated two synthetic examples with mean squared error 2.5. The parser reduced 11 raw records to six distinct metric points, including one evaluation loss despite two callbacks.

No target model was trained. The test dialog does not exercise the desktop UI. The startup VRAM fixture is an estimate. The original callback fixtures did not exercise installed Lightning or TensorBoard.

At `deed2b1`, the [installed framework benchmark](../benchmarks/r6-lightning-tensorboard.mjs) ran in a temporary Python environment with PyTorch Lightning 2.6.6, PyTorch 2.8.0 and TensorBoard 2.20.0. Reproduce after `npm run build` with `node benchmarks/r6-lightning-tensorboard.mjs /absolute/path/to/python`. Lightning validated three synthetic CPU samples in batches of two and one. The callback recorded their weighted mean squared value of 14/3. PyTorch’s SummaryWriter wrote two values at the same validation step and a separate zero-valued tensor scalar. MLStack kept the last validation value, matched the callback result, preserved zero and recorded the event source fingerprint. Reimport returned the same imported run without creating a managed job.

At `ecd0a5f`, hardware runtime and VRAM calibration ran on the separately authorized local RTX 5060 Laptop GPU (`8151 MiB`, driver `595.99.02`, PyTorch `2.8.0+cu128`) in an isolated CIFAR-100 ResNet-18 project (`work/r6-gpu-calibration`, study `study-11afbb56-cd0`), with each run approved separately via `mlctl run approve <id> --dialog --launch` (system Zenity on `DISPLAY=:1`). All three runs completed (`exit 0`, metric ingestion `complete`, artifact capture `complete`, MLflow `synced`).

| Run / Estimate | Budget | Predicted wall time (range) | Actual wall time (train / total) | Predicted VRAM (range) | Actual peak VRAM (`nvidia-smi`) |
| --- | --- | --- | --- | --- | --- |
| Pre-calibration heuristic | — | `120 s` (`high` uncertainty) | — | `1536 MiB` | — |
| Calibration `run-cc9b0d92-13b` (seed 0) | 5 ep | — | `25.27 s` / `37.17 s` (`0.315` ep/s) | startup probe `456 MiB` | `669 MiB` (`13` samples; PyTorch alloc `527.54` / res `594.0 MiB`) |
| Target 1× `run-a8872b76-041` (seed 101) | 5 ep | `37.17 s` (`[31.59, 46.46] s`, `low`) | `24.34 s` / `34.27 s` (`0.313` ep/s) | `669 MiB` (`[602, 769] MiB`) | `669 MiB` (`12` samples) |
| Target 3× `run-250190c9-302` (seed 102) | 15 ep | `111.51 s` (`[83.63, 167.27] s`, `medium`) | `55.93 s` / `65.98 s` (`0.316` ep/s) | `669 MiB` (`[602, 769] MiB`) | `669 MiB` (`25` samples) |

Before registering the checkpoint, `mlctl preflight --calibration-run run-cc9b0d92-13b` failed closed (`calibrated_estimate: null`, keeping the heuristic estimate). Registering `.mlstack/runs/run-cc9b0d92-13b/outputs/model.pt` via `mlctl checkpoint save` and `mlctl checkpoint capture` turned preflight to `status: "verified"` (`7/7` checks passed, `startup_check_status: "verified"`, checkpoint SHA-256 `80d90478da43...` verified in manifest). Sustained VRAM calibration (`669 MiB`) matched both target runs exactly (`0%` error) while the 1-batch startup probe (`456 MiB`) under-estimated sustained GPU memory by `213 MiB` (`-31.8%`), confirming why startup VRAM is reported separately from `nvidia-smi` telemetry. The 1× wall-time band (`[31.59, 46.46] s`) covered the 1× target run (`34.27 s`), whereas naive 3× linear total-wall-time extrapolation (`[83.63, 167.27] s`) over-predicted the 15-epoch run (`65.98 s`) because fixed per-run overhead (~`10–12 s` startup check and eval plus ~`9 s` data load / cuDNN autotune) did not scale 3× even though steady-state throughput remained flat (`0.315`–`0.316` epochs/sec). These interactive runs used `sandbox.effective_mode = "none"`; `bwrap` GPU isolation is covered separately in Sprint 23 Studies 1–3.

### Fault injection and delayed acknowledgements

The [fault suite](../test/r6-fault-injection.test.ts) exercises worker loss, launch retries, malformed proposals, changed source, device exhaustion, corrupt evidence and publication failures. At `0e68f00`, two deliveries of a delayed supervisor produced one claim and exit inside the queue grace period. After reconciliation marked the job unresolved, both deliveries produced zero claims. The run remained unknown. The [daemon restart test](../packages/daemon/test/run-launch-approvals.test.ts) kills a real mock-provider daemon and verifies reattachment to a surviving job with one budget charge. The [import tests](../test/r6-callbacks-imports.test.ts) inject ENOSPC during snapshot creation and check for leftover runs, directories or split accesses. GPU exhaustion uses simulated allocation records.

At `5d54b36`, `npm run check` passed and `npm test` passed all 629 tests with zero skips. The sink tests first reproduced a stale failure overwriting a later successful retry, then confirmed the fix. They also cover changed metric evidence, runner exit code 17 after dispatcher closure, deadline expiry on a fresh connection and late success after expiry. In separate processes, disabling attempt checks, evidence revision checks or deadline reconciliation caused the corresponding test to fail. The timeout assertion runs before the delayed publisher resumes.

Run `node --test dist/test/r6-fault-injection.test.js dist/test/r6-callbacks-imports.test.js packages/daemon/dist/test/run-launch-approvals.test.js` after compiling the root and daemon tests. These checks cover local accounting. A lost external acknowledgement leaves remote publication uncertain.

### Clean Linux CLI rehearsal

At `1786abd`, [all 33 CLI checks](validation-v2/r6-linux-cli.json) passed on Debian 13 x64 in a disposable non-root container with networking disabled, no capabilities, a read-only root filesystem and executable temporary storage. The local `python:3.12-slim` image ID was `sha256:a33c10a97f11005523814c6eee013986119fe41f3122f444518117536675c8e1`. Only Node 22.23.5, npm 10.9.9, the verifier and the two tarballs were streamed into the container. No source checkout or existing npm cache was mounted.

Build both tarballs with `scripts/pack-cli.mjs --out-dir <temporary-directory> --version <version>`. Run `node verify-linux-package.mjs --tarball mlstack-2.0.0-rc.1.tgz --upgrade-tarball mlstack-2.0.0-rc.2.tgz` inside the isolated environment. The upgrade retained project, study and run IDs. Uninstall and reinstall preserved the logical ledger and all five evidence file digests.

Both labels in that initial test used the same code. The 27 December follow-up used two different compiled CLIs. All 34 steps passed on both [Node 22.19.0 with npm 10.9.3](validation-v2/r6-cli-upgrade-node-22.19.json) and [Node 22.23.5 with npm 10.9.9](validation-v2/r6-cli-upgrade.json) in the same isolated Debian image. The temporary Node 22.19.0 Linux x64 archive matched the upstream SHA-256 `c0649af18e6a24f6fe5535a3e86b341dd49a8e71117c8b68bde973ef834f16f2` and was removed after use.

1. Build the tagged `v2.0.0-rc.1` source (`56fdf07`) and `57e0a7f` in separate clean directories. Both builds used the existing checkout's build dependencies. The tag predates the standalone packer. For the historical fixture, stage the compiled root without tests, Workbench web assets, Python helpers, skills, profiles, workflows and notices. Bundle the six compiled workspaces under `node_modules/@mlstack` with their manifests and engine Python helpers. Keep the tag's bin entries, package name, type, license, engines and version. Mark the six workspaces as bundled dependencies. This fixture reconstructs the distribution layout from source.
2. Use `scripts/pack-cli.mjs --version 2.0.0-rc.2-rehearsal.57e0a7f --out-dir <dir>` for the newer build. This label is local. Neither tarball is a published release.
3. Copy the two tarballs and verifier into the clean environment. Run `node verify-linux-package.mjs --tarball mlstack-2.0.0-rc.2-rehearsal.57e0a7f.tgz --previous-tarball mlstack-2.0.0-rc.1.tgz`. The verifier checks current-only commands first, installs the older build to initialize a fresh project and adopt the imported baseline, then upgrades that installation in place. The tag predates `study report --list`, so that check runs after the upgrade.

The verifier records both tarball hashes and both compiled `mlctl.js` hashes. Historical mode rejects a version-only change. Upgrade, uninstall and reinstall preserved the logical ledger, baseline decision and all five evidence file digests. The CLI reports explicitly skip Desktop and GPU checks.

### Linux Desktop rehearsal

On Ubuntu 24.04.5 x64 with Node 22.23.5 and Electron 45.8.2, the local Desktop builds from the sources through `d66788c` passed the following rehearsal. The build retains the repository's rc.1 version label. These artifacts include subsequent changes. Keep them separate from the historical tag.

```sh
npm run build
npm -w @mlstack/desktop run dist:linux
release=apps/desktop/dist/release
xvfb-run -a scripts/verify-linux-desktop.sh \
  "$release/MLStack-2.0.0-rc.1-x86_64.AppImage" \
  "$release/mlstack-desktop_2.0.0-rc.1_amd64.deb"
```

| Local artifact | SHA-256 |
| --- | --- |
| AppImage | `dedf90c3616f0cb19b6c08fcb07ba918c77c7df07cf49ac26561d3100b2b961f` |
| Debian package | `f5c58c6d255d598f7889ce3b08beee8ad71e746d0cb04861df46f80525e772f6` |

The Debian build needed a homepage and an explicit artifact filename to avoid interpreting the npm scope as a directory. The packaged Antigravity preview failed until the host templates were included. Both packages now carry the project license and third-party notices. A simulated failed namespace probe made the generated AppImage launcher request an unsandboxed process. Desktop refused it before backend startup.

The [smoke test](../scripts/verify-linux-desktop.sh) uses temporary homes and projects, Xvfb, xdotool, curl, Git, FUSE and dpkg-deb. The mounted AppImage and the extracted Debian executable each displayed the Workbench twice with mock ACP. Both rejected an unauthenticated health read with HTTP 403, saved private window state and stopped their daemon on each shutdown. Both packaged CLIs previewed the integration without writing files.

A clean Debian 13 (`python:3.12-slim`) install of that `.deb` succeeded in `dpkg`, but Electron lacked `libgbm1` and `libasound2`. At `fda1928` (including `092bd60`), both libraries were added alongside electron-builder's Linux baseline in `apps/desktop/electron-builder.yml` with regression coverage in `apps/desktop/test/packaging.test.ts`, and `scripts/verify-linux-desktop.sh` was extended to interrupt a delayed `mlstackd` startup and observe authenticated renderer bootstrap (`GET /api/projects` HTTP 200 vs unauthenticated HTTP 403) and editor-probe IPC across restarts.

| Rebuilt local artifact (`fda1928`) | SHA-256 |
| --- | --- |
| AppImage | `dac0f0a10c1f5f6f4b82a6ed8267c913bd40c4b3db4e8c5abbf4fea7784db1f9` |
| Debian package | `31988cdb22599c5764e5feecf719f9adc5fc0f6ed6732e538dbdf4d823efd892` |

Both rebuilt packages passed `xvfb-run -a scripts/verify-linux-desktop.sh` on Ubuntu 24.04.5, verifying startup cancellation cleanup (daemon exit plus removal of lock and recovery files), visible window startup, authenticated bootstrap and editor IPC, HTTP 403 refusal for unauthenticated `/api/health` and `/api/projects`, mode-`0600` window state, shutdown and restart. In a disposable Debian 13 (`trixie`) container (`--network none`, Node `v22.23.5`, pure Debian 13 desktop libraries cached in `mlstack-r6-debian13-desktop-gui:local`), installing the rebuilt `.deb` (`31988cdb...`) resolved every shared library across all six packaged native binaries/libraries (`ldd` zero missing), configured `/opt/MLStack/chrome-sandbox` (`4755`), installed `/usr/bin/mlstack-desktop`, the `.desktop` entry, icon and notices, and ran the full non-root GUI rehearsal under `dbus-run-session -- xvfb-run -a`: `--no-sandbox` refusal (exit `1`), packaged CLI `integrate antigravity --dry-run`, startup cancellation cleanup, two consecutive visible `MLStack Workbench` launches with HTTP `403` unauthenticated read refusal, authenticated `GET /api/projects` bootstrap IPC, editor-probe IPC, mode-`0600` window state, clean daemon exit, and `apt-get purge -y mlstack-desktop` leaving no `/opt/MLStack`, symlink, desktop file, icon or `dpkg` entry.

`npm run check`, all 630 offline tests (`npm test`) and all 22 MCP tests (`npm run test:mcp`) passed with zero skips. These builds still carry the local `2.0.0-rc.1` version label; repeat the CLI and Desktop rehearsals on final tagged release artifacts before publishing.

## R6 Study 4 checkpoint inventory

**26 December 2026 · CIFAR-10 · read-only inventory.** All 18 confirmation files are present. Their training-time contents remain unverified. No evaluation was launched and no protected data was opened.

| Check | Observation |
| --- | --- |
| Attempt coverage | The ledger contains 33 runs. There are 29 completed validation runs, two cancelled runs, one proposed baseline and one proposed final evaluation. Exclude the unlaunched final evaluation from training attempts. Retain all three unsuccessful baseline setups. |
| Confirmation files | The baseline, random-search and Mistral arms each have seeds 101–106. All 18 distinct IDs match the recorded seeds and completed ingestion. The 18 nonempty files total 202,320,198 bytes and have 18 distinct SHA-256 values at inspection time. |
| Historical integrity | All 18 capture manifests match their ledger digests. None includes model.pt or its current hash. The ledger has no registered checkpoint references or startup verification reports. No independent training-time copy is known. A completed run cannot establish that every intended setting took effect. |
| Comparability | Baseline seed 101 used no sandbox. Seeds 102–106 used bwrap. Their five common source files match byte for byte. The later snapshots additionally include eval_holdout.py. The two search arms had different exploration budgets. Treat these results as historical observations. |
| Protected evaluation | The ledger records 29 validation accesses. This cannot rule out external test access. All four studies are active and none has frozen finalists. The test proposal has no job. |

**How to reproduce the inventory.** Use a consistent read-only snapshot of the Study 4 ledger and run directories. Parse the literal ARMS mapping in eval_holdout_suite.py without importing the module. Join each run ID to its seed, execution, ingestion, source and capture records. Check the manifest bytes against the recorded SHA-256. Hash each corresponding outputs/model.pt as bytes without deserializing it, then look for a matching manifest entry or registered checkpoint. Keep paths, per-run identifiers and the current hash list local.

**Outcome unresolved.** Of 32 recorded training attempts, 29 completed validation and three unsuccessful baseline setups remain in the denominator. The unlaunched final evaluation is separate. Completion counts do not establish verified outcomes, comparable costs or a winning arm. Missing historical evidence limits claims about this cohort. New matched trials can proceed independently once their own preconditions are met.

**Decision.** Leave the historical proposal unlaunched. The managed worker rejects test splits. A new approval alone cannot change this. A freeze can record a finalist without a checkpoint reference, which would leave model bytes unbound. Do not backfill today's hashes as proof of training-time integrity. Recover independent evidence or qualify a new, properly captured cohort before making a verified final claim. Follow the [external evaluation procedure](mlctl.md#freezing-finalists-for-an-external-test) with separately authorized evaluation, matched dataset identity and seed, an isolated evaluator and aggregate-only imports.

## R6 and R7 trial design

This is a preparation checklist. No live trial is authorized by this document.

1. Record two exact loop revisions, training snapshot, environment, dataset and split digests, immutable evaluator, device and required isolation. For each dataset, predeclare the metric and direction, elapsed limit and tolerance, search repetitions, exploration allowance, reserved confirmation seeds, stopping rule and treatment of failures.
2. Use equal elapsed and compute limits across earlier-loop, repaired-loop and conventional-search arms. Pin provider, model and effort for both agent arms. Separate elapsed time including waits from worker and GPU time. Include failed setups, retries and unresolved jobs. Mark legacy intent verification as unknown.
3. Compare validation quality only at matched budgets. Keep search and confirmation seeds disjoint. Use the same confirmation seeds across arms, report paired differences and uncertainty, and state when the sample is insufficient. Never reuse an inspected test split for a new blind claim.
4. For R7, replay guidance on identical histories before varying any selector. A conventional optimizer proposes configurations. SearchStrategy only supplies guidance. Simulated trajectories test the harness. To measure a reviewer, pin the same underlying researcher and preregister the trigger, accepted changes, time, costs and resulting quality under the same total budget.

### Acceptance checks before comparing arms

- Reconcile each sanitized attempt ID to a local record of the proposal, any job and its outcome. Include setup failures with no job. Check against both the ledger and the setup log. Test by removing one failed attempt and by counting a retry twice. Either discrepancy must block a completeness claim.
- Compare observed isolation, training steps and costs with the declared protocol. Replay Study 1’s 180 versus 600 steps as a negative control. A historical promotion or matched seeds alone cannot qualify this as equal-budget evidence. Report unknown GPU time separately from a measured zero.
- For a checkpoint-based final claim, verify the frozen reference against the captured model bytes and require an independent split-use record. Test a missing reference and a changed file. Keep the outcome unresolved in both cases.

**Historical read-only replay (`fda1928`).** `benchmarks/r6-export.mjs` ran read-only across all five historical ledgers (`char-lm-gpu`, `vision-watchdog-lan`, `tabular-tamper-ckpt`, `study4-cifar10`, `study5-cifar100`) with zero ledger/WAL/SHM byte changes and zero sanitization leaks (`sanitization.ok = true`, `completeness.ok = true`). Every historical ledger exited `1` before scoring for its real discrepancies, and piping `scorecard_input` into `benchmarks/r6-scorecard.mjs` exited `0` with all unmeasured release gates marked `unknown`:
- Study 1 (`10` attempts, `65.51 s` GPU compute) failed comparability with `step_budget_mismatch` (`180` vs `600`).
- Study 3 (`5` attempts) failed comparability with `step_budget_mismatch` (`60` vs `25`) and `protocol_epoch_mismatch` (`1` vs `2`), and failed `checkpoint_integrity` with `missing_split_use_record` on two SHA-256-verified step-25 checkpoint attempts, downgrading both to `unresolved`.
- Study 4 (`32` attempts, excluding the `1` unlaunched final-eval proposal) failed comparability on missing isolation evidence, mixed isolation (`none` vs `bwrap`, `false` vs `true`) and protocol mismatch while preserving the unmeasured GPU time as `compute_seconds: null` (never `0`). With `--require-checkpoints`, all `29` verified runs failed `missing_checkpoint_reference` and downgraded to `unresolved` (`time_to_first_verified_seconds: null`).
- Study 5 (`26` attempts, `4577.76 s` GPU compute) failed comparability on `14` `declared_network_isolation_violated` records (`allow_network = false` with `network_isolated = false`) and mixed isolation modes (`bwrap+systemd` vs `none`).

## R7 exhaustive offline replay

On 26 December 2026 the [synthetic benchmark](../benchmarks/README.md#r7-strategy-replay) passed 625 CLI invocations. For each seed from 0 through 124, compare the traces at budgets 1, 10 and 25 with the corresponding prefixes of the 125-point trace. Repeat the full search with 125 added to the seed and compare the three search outputs, excluding the top-level seed.

All 125 starting configurations were distinct. Within each rotation, all arms started at the same point, visited 125 unique configurations at full budget and reached the same best score. The disabled arm exactly matched grid search. Default guidance changed the trace in every rotation. All shorter prefixes and repeated rotations matched. These rotations exercise deterministic ordering and budget accounting. They share one synthetic response surface and provide no independent evidence of model or researcher performance.
