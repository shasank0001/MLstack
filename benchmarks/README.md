# Benchmark entry points

| Purpose | Existing source | Requirements |
| --- | --- | --- |
| CPU workflow smoke test | [demo.ts](../demo.ts) and [PyTorch example](../examples/pytorch-project/) | Run `npm run demo` with a PyTorch training interpreter. |
| Lightning validation and TensorBoard import | [r6-lightning-tensorboard.mjs](r6-lightning-tensorboard.mjs) | After `npm run build`, run `node benchmarks/r6-lightning-tensorboard.mjs` with PyTorch, Lightning and TensorBoard available to `python3`, or pass an absolute Python executable path. Uses CPU validation and a temporary ledger. |
| Hugging Face Trainer callback | [r6-hf-callback.mjs](r6-hf-callback.mjs) | After building contracts, run `node benchmarks/r6-hf-callback.mjs` with PyTorch, Transformers and Accelerate available to `python3`. Optionally pass an absolute Python executable path. Uses CPU evaluation on two synthetic samples. |
| Offline regression suite | [test/](../test/) | Run `npm test`. The [contributor guide](../CONTRIBUTING.md) explains MLflow setup. |
| Historical GPU evidence | [Demo summary](../docs/demo-v10.json) and [replay instructions](../docs/architecture/current-state.md#historical-replay-fixtures) | Full replay uses local fixtures. Work on copies. |
| Offline ACP integration | [Antigravity adapter tests](../test/antigravity-acp.test.ts) | Included in `npm test` using a local test double. |

Keep generated studies, datasets and logs in ignored local storage. A passing smoke test establishes workflow behavior only.

## R6 workflow scorecard

Run `node benchmarks/r6-scorecard.mjs --schema` for fields and `node benchmarks/r6-scorecard.mjs attempts.json` for one study arm. For a small offline example, run this from the repository root.

```sh
node benchmarks/r6-scorecard.mjs - <<'JSON'
{
  "schema_version": 1,
  "attempts": [
    {"attempt_id":"setup","started_at":"2026-01-01T00:00:00Z","ended_at":"2026-01-01T00:00:30Z","outcome":"failed","duplicate_launches":0},
    {"attempt_id":"retry","started_at":"2026-01-01T00:01:00Z","ended_at":"2026-01-01T00:02:00Z","verified_at":"2026-01-01T00:02:00Z","outcome":"verified","duplicate_launches":0}
  ]
}
JSON
```

The example includes the failed setup and the wait before retry. Time to first verification is 120 seconds. Both attempts report zero duplicate launches. Authorization and input-loss observations are missing, so those checks remain unknown.

Use sanitized identifiers and measurements only. Attempt IDs appear in the output. Incomplete field totals are null. An observed violation fails its gate even if other attempts lack observations. Include all attempts, including setup failures before any job started. Omit measurements you cannot establish from evidence. The tool summarizes supplied observations and cannot independently verify their provenance or completeness. Keep fixed-time quality separate from compute totals and compare only matched budgets. See the [trial design](../docs/validation-v2.md#r6-and-r7-trial-design).

## R6 attempt export and pre-scoring verification

`node benchmarks/r6-export.mjs` is a read-only exporter that connects sanitized attempt records to study evidence and verifies completeness and comparability **before** scoring. When `.mlstack/ledger.db-wal` exists, it copies `ledger.db` and `ledger.db-wal` (omitting `-shm`) into a private temporary directory and reads inside a single `BEGIN` transaction so live uncheckpointed WAL commits are visible while `.mlstack/` bytes remain completely untouched. When no WAL sidecar exists, it opens `ledger.db` directly in `immutable=1` read-only mode.

```sh
node benchmarks/r6-export.mjs --ledger /path/to/project \
  [--register setup-failures.json] \
  [--study study-id] \
  [--require-checkpoints] \
  [--out report.json] \
  [--allow-failed-output]
```

| Flag | Purpose |
| --- | --- |
| `--ledger <path>` | Project root (containing `.mlstack/ledger.db`) or direct path to the database. Required. |
| `--register <file>` | Optional JSON register of setup attempts recorded before ledger creation. Each entry requires non-empty `attempt_id`, valid ISO 8601 `started_at` (with timezone), optional `run_id` (nullable), optional `ended_at` (ISO 8601 >= `started_at`), `outcome` (`failed`, `interrupted`, or `unresolved`), and optional `reason`. |
| `--study <id>` | Restrict export to a single study. |
| `--require-checkpoints` | Verify every verified attempt has a frozen checkpoint reference contained inside canonical `.mlstack/` whose SHA-256 matches bytes on disk, plus an explicit split-use record (and recorded `eval_peeks` for protected splits). |
| `--out <file>` | Atomically write JSON via an exclusive mode-`0o600` temp file (`O_CREAT \| O_EXCL \| O_WRONLY \| O_NOFOLLOW`). Refuses symlinks (target or ancestors), `.mlstack/`, ledger/sidecar/register/evidence paths, and refuses writing failed verification output unless `--allow-failed-output` is set. |
| `--allow-failed-output` | Allow `--out` to be written even when verification fails (unsafe target paths and symlinks are still refused). |

The exporter captures `highWaterSeq` inside its read transaction, bounds every event page with `seq > ? AND seq <= highWaterSeq` (never truncating at 500 events), separates controller `attempt_id` from execution identity (`run.dispatch_id ?? run.id`), excludes unlaunched non-training final-eval proposals and imported protected runs from the training denominator, and emits strictly opaque trial-local `attempt_id`s (`attempt-001`, ...).

### Output

The JSON output has two top-level keys:

- **`scorecard_input`** -- a sanitized `{ schema_version: 1, attempts: [...] }` object validated directly via `parseInput` from `benchmarks/r6-scorecard.mjs`. It contains ONLY opaque trial-local identifiers (`attempt-001`, ...) and measurements. Any attempt failing checkpoint integrity is downgraded to `outcome: "unresolved"` (`verified_at: null`) before `scorecard_input` is constructed.
- **`verification`** -- a path-redacted report object checking all acceptance criteria from [Acceptance checks before comparing arms](../docs/validation-v2.md#acceptance-checks-before-comparing-arms):

| Check | What it verifies |
| --- | --- |
| `completeness.ok` | Independent reconciliation across raw ledger `runs` (excluding unlaunched non-training final-eval proposals), `jobs`, `events` (including `auto_mode.job_dispatched`, `auto_mode.checkpoint_eval_dispatched`, and turn-completion dispatch lists), and `--register` entries. Separates controller `attempt_id` from execution identity (`run.dispatch_id ?? run.id`), catching duplicate dispatches, orphan jobs, missing event runs/jobs, or register/ledger `run_id` collisions. |
| `comparability.ok` | Compares per-run observed step budgets from verified metric evidence only (never declared `spec.parameters.steps`), mandatory isolation evidence (`sandbox.effective_mode`, `network_isolated`), opaque hashed protocol identity (including `split_digest`), timeouts, and protocol epochs both within-study and cross-arm. Missing isolation evidence or missing verified step observations block `equal_budget_comparable`. |
| `gpu_time.ok` | Separates GPU compute time from CPU-only elapsed wall time: `compute_seconds` is populated only when GPU devices or GPU telemetry are observed; CPU-only and unmeasured GPU times remain `null` (never coerced to `0`), distinct from a measured `0`. Computed honestly from telemetry and coverage checks. |
| `checkpoint_integrity.ok` | Requires an actual `study.frozen_finalists` / `study.finalists` record for checkpoint-based / protected-final-eval claims, matches protected imports ONLY against the exact frozen finalist entry (`study_id`, `protocol_epoch`, `source_digest`, `seed`, exact frozen `checkpoint.sha256`), enforces canonical `.mlstack/` containment (rejecting escapes and symlinks), verifies SHA-256 bytes on disk, and requires matching `eval_peeks` (`dataset_version` + `split_digest` + protected `split_role`). Failures downgrade affected outcomes to `unresolved`. |
| `sanitization.ok` | Scans the full output (`scorecard_input` and `verification`) for leaked paths, secret field names, commands, prompts, or tokens. Raw protocol strings are replaced with opaque `proto-<sha256[:12]>` hashes. |

The CLI exits `0` when all checks pass and `1` when any verification fails (refusing to write `--out` unless `--allow-failed-output` is set). Exit `2` indicates a usage error.

### Pipeline

Write to a temporary file gated by `&&` so a failed verification (exit `1`) halts before scoring and never feeds unverified output into `r6-scorecard.mjs`:

```sh
node benchmarks/r6-export.mjs --ledger /path/to/project --register setup.json --out /tmp/r6-export.json \
  && node -e "const fs=require('node:fs'); process.stdout.write(JSON.stringify(JSON.parse(fs.readFileSync('/tmp/r6-export.json','utf8')).scorecard_input));" \
  | node benchmarks/r6-scorecard.mjs -
```

See [test/r6-export.test.ts](../test/r6-export.test.ts) for positive and negative controls covering every acceptance check.

## R7 strategy replay

After the workspace build, run `node benchmarks/r7-strategies.mjs --seed 42 --budget 10 --json` from the repository root. The benchmark uses synthetic data and never launches a study. Compare default and disabled guidance on the same history. In the search simulation, a scripted selector chooses candidates separately from the guidance implementation. The seed rotates the 125-point grid order, so seeds 125 apart give the same order. A budget of 1–125 includes the common starting point. Grid search takes the next unused point. Disabled guidance should reproduce that order. Default guidance lets the selector try nearby points after stagnation and diversify after three misses. Each score comes from a synthetic function. This checks reproducibility and budget accounting only. It cannot establish the effectiveness of a research agent or the quality of an ML model.

## R6 matched trial diagnostics

Use the offline planner before creating a fresh study. It only prints JSON. It validates the exact public file list and SHA-256 digests, rejects symlinks and extra files, and never opens the external holdout. Use the public cache directory alone. The output contains an exploration budget and a separate `config` object for study creation.

```sh
node benchmarks/r6-matched.mjs plan cifar100 repaired work/r6-trials/protected-data/cifar100/public /absolute/path/to/python
node benchmarks/r6-replay.mjs work/r6-trials
```

Choose `cifar100` or `cal-housing` and `baseline`, `conventional`, `repaired` or `earlier`. Charge the initial point to exploration. This leaves five CIFAR-100 or seven Housing candidates, then five paired confirmations. Use purpose `confirmation` with the selected parent for each reserved run. The earlier runtime lacks split binding and confirmation reserves, so the runner must enforce the schedule and preserve unknown legacy evidence. The engine's worker-time limit cannot enforce an end-to-end deadline across provider calls and restarts.

Replay reads the eight project directories and their sibling `<arm>-setup-register.json` files under each dataset. It applies `--require-checkpoints` even to legacy runs for a conservative inventory. Exit 1 indicates evidence blockers and exit 2 indicates unusable input. An empty blocker list alone cannot establish cross-arm equivalence or authorize a launch. See the [trial report](../docs/r6-trial-report.md) for the December records and known limitations.

### Stage a new validation trial

The December setup script can delete existing trial directories. Preserve those directories and create a fresh draft from the original local snapshots and public cache instead.

```sh
mkdir -p work/r6-verification
node benchmarks/r6-stage.mjs cal-housing work/r6-trials work/r6-verification /absolute/path/to/python
node benchmarks/r6-stage.mjs cifar100 work/r6-trials work/r6-verification /absolute/path/to/python
```

Each command checks the pinned source files and public data, then prints the path of a new private directory. It writes one shared `source/` tree, a `source-sha256.json` manifest and four proposed study contracts. It does not copy datasets, create projects, contact providers or launch runs. The drafts use a new evaluation version because loaders now check the bytes they parse and evaluators require matching checkpoint seeds and split digests. The evaluator uses PyTorch's weights-only loader. A live compatibility check remains outstanding.

Before launching, pin the resulting shared source and revised protocol, replicate that source for each arm, and expose only the checked public cache as `datasets/`. Use an approved provider and a separate human-reviewed contract for each study. The earlier engine cannot bind split metadata. Keep the original results separate and leave protected data outside all study directories.
