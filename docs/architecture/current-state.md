# Sprint 0 · v1.2.0 baseline

This reference describes the tree at `103acb2a154ad4a9c6871dbd9e62578b1d30e50e`, tagged locally as `v1.2.0` on 12 December 2026. Use that commit if the tag is unavailable. The audit covers the main repository and read-only evidence from two local studies. Feature development is frozen for the modularization cycle.

## Measured baseline

A Git archive of the tag started with no `dist/` or project state. It reused this checkout's installed `node_modules` and `.venv` via symlinks. This measures an isolated source build with existing dependencies. A fresh dependency install remains a Sprint 1 check.

| Check | Wall time | Result |
| --- | ---: | --- |
| `npm run check` | 4.50 s | TypeScript passed |
| `npm run build` | 4.44 s | Fresh output, 1,555,702 apparent bytes including tests, declarations and maps |
| `npm test` | 34.71 s | Includes another build. Node reported 29.907 s, 121 passed, 0 failed, 0 skipped, 0 cancelled, 0 todo |

These are single local observations, not performance limits. The suite exercised local MLflow with its Python environment. The Trackio test supplies a stub and the live sandbox branch depends on host capabilities. No live model evaluation, GPU training or new soak was run.

| Environment | Recorded value |
| --- | --- |
| Platform | Linux 7.0.0-44-generic x86_64, Git 2.43.0 |
| Toolchain | Node 22.23.5, npm 10.9.9, TypeScript 5.9.3, Python 3.13.5 |
| Direct runtime packages | `@earendil-works/pi-coding-agent` 1.3.0, `typebox` 1.3.27 |
| Direct development packages | `@types/node` 22.19.0, `typescript` 5.9.3 |
| npm footprint | 121 lockfile package paths excluding the root, all present. `node_modules` measured 141,334,469 apparent bytes |
| Adapter footprint | 47 installed distributions, 139,021,979 apparent bytes in `.venv`. [Requirements](../../python/requirements.txt) pin mlflow-skinny 3.17.2, SQLAlchemy 2.0.48 and Alembic 1.20.0 |
| Source | 108 tracked files, 35 non-test TypeScript files (9,618 lines), 22 test/support TypeScript files (4,509 lines), four Python helpers and one Python example |

To repeat from a provisioned repository root, use a temporary source tree. Keep test output outside the source checkout.

```bash
set -euo pipefail
root=$PWD
d=$(mktemp -d)
mkdir "$d/baseline"
git archive 103acb2a154ad4a9c6871dbd9e62578b1d30e50e | tar -xC "$d/baseline"
ln -s "$root/node_modules" "$d/baseline/node_modules"
ln -s "$root/.venv" "$d/baseline/.venv"
(
  cd "$d/baseline"
  export PI_OFFLINE=1 MLFLOW_DISABLE_AGENT_HINT=1
  for task in check build test; do
    /usr/bin/time -f '%e s real, %M KiB max RSS' -o "$d/$task.time" \
      npm run "$task" > "$d/$task.log" 2>&1
    cat "$d/$task.time"
  done
  tail -10 "$d/test.log"
  npm ls --depth=0
  node -p 'Object.keys(require("./package-lock.json").packages).length - 1'
  du -sb "$root/node_modules" "$root/.venv"
  du -sb dist
)
```

CI uses a fresh install as specified in [ci.yml](../../.github/workflows/ci.yml).

## Compatibility inventory

[package.json](../../package.json) is private and exposes two binaries. There is no published library export map. Keep command names, return shapes, exit codes, stdout/stderr, host approvals and side effects under test during extraction. The following groups cover the dispatchers at the tag.

| Surface | Commands and behavior |
| --- | --- |
| [mlctl](../../mlctl.ts) project | `help`, `init`, `status`, `reconcile`, `events`. No command shows help. Project resolution uses `--project`, then `MLSTACK_PROJECT`, then cwd |
| `mlctl study` | `create`, `list`, `show`, `approve`, `adopt-baseline`, `stop`, `complete`, `resume`, `propose-unlock`, `approve-unlock`, `reject-unlock`, `candidates`, `promote`, `prune`, `step`, `report`. Preserve dry runs, prompt output and HTML output |
| `mlctl run` | `propose` via spec file, inline JSON or template flags, `approve`, `launch`, `wait`, `show` |
| `mlctl` queries and operations | `runs`, `runs tree` / `tree`, `diff`, `compare` by pair or groups, `logs`, `cancel` including orphan handling, `sink list/status/retry`, `dataset inspect` / `inspect`, `profile list/show` (bare profile defaults to researcher) |
| [mlstack](../../cli.ts) project and studies | `help`, `ml`, `init`, `study`, `studies`, `study-approve`, `study-unlock`, `study-step`, `runs`, `runs-tree`, `status`, `events` |
| `mlstack` runs | `propose`, `show`, `approve`, `launch`, `run`, `logs`, `ingest`, `sync-mlflow`, `capture-artifacts`, `import-mlflow`, `compare`, `inspect`, `wait`, `cancel` |
| `mlstack` interaction | `chat` (also the default), `--plain`, `models`, `research`, `export-research`, `memory status/list/search/record/forget`. See [terminal commands](../terminal-ui.md) and [provider configuration](../configuration.md) |
| Host APIs | `runMlctl(argv, {confirm})` returns a promise of `{code, output}` and can reject. The binary formats compact JSON with `--json`, sends thrown errors to stderr and exits 1. The legacy host exports `execute`, `createTerminalRuntime` and `runPiAutonomousStudy` |
| Pi tools and routes | Six project tools plus `experiment_read`, `experiment_run` and `memory`. Host modes are discuss, plan and act. Routes are define, onboard, experiment, review and resume. [Workflows](../workflows.md) and [tool registration](../../src/agent.ts) describe the interface |

The two command sets differ. For example, `mlctl compare` reads a statistical comparison while `mlstack compare` saves a comparison record. Legacy status and show reconcile jobs. Canonical status and run show open read-only. `mlctl inspect` profiles data while `mlstack inspect` reads runs. A read-only ledger can still accompany a file export. Never collapse commands by spelling alone.

### Configuration and process boundaries

| Format | Owner at the tag and details to preserve |
| --- | --- |
| Run JSON | [RunSpec](../../src/types.ts) and [validateSpec](../../src/provenance.ts). Name, argv, primary metric, direction, protocol (dataset, split and evaluation, each nullable), timeout in seconds. Optional evaluation argv, seed, lineage, split role/digest, source selection, artifacts and metrics path. [Example](../../examples/pytorch-project/baseline.json) |
| Study JSON | [Input and approval binding](../../src/study.ts) and [example](../mlctl.md). Templates, mutable/immutable/output paths, caches, run/time caps, optional protocol, sandbox, watchdogs, promotion, retention and sinks. Keep generated digests, approval timestamps and protocol epochs separate from requested inputs |
| Execution environment | [Worker](../../src/worker.ts) supplies `MLSTACK_` variables `RUN_ID`, `PHASE`, `WORKTREE_DIR`, `OUTPUT_DIR`, `CHECKPOINT_DIR`, `METRICS_PATH`, `METRICS_JSONL_PATH`, `ERROR_SLICES_PATH` and optional `SEED`. Keep phase-specific paths, helper discovery via PYTHONPATH, `CUDA_VISIBLE_DEVICES` and `MLSTACK_NODE_ID` |
| Evidence | [Metrics contract](../metrics.md), [JSON schema](../metrics.schema.json), streaming JSONL, `eval_slices.json`, diagnostics, logs, environment, source, patches, [capture manifests and blobs](../artifacts.md). Python clients call `mlstack_log.log` and `log_slices` |
| Project storage | SQLite WAL `.mlstack/ledger.db`. Read schemas 2 and 3, migrate to 3 on writable open. Preserve v0.5 `state.sqlite` migration, legacy research export and backup. Preserve event sequence cursors, `wakeups.jsonl`, run IDs, split counters and evidence hashes |
| Preferences and notes | `MLSTACK_HOME` or XDG configuration directory for `memory/context.sqlite`, scoped by user/project. Project and research Markdown have a separate lifecycle. See [memory](../memory.md) |
| Adapters | `.mlstack/sinks.json` selects sinks and Trackio project, space ID or interpreter. Study selection can override names. Preserve `MLSTACK_PYTHON`, `MLSTACK_TRACKIO_PYTHON`, `MLSTACK_TRAIN_PYTHON` for the demo and `MLSTACK_TEST_MLFLOW_PYTHON` for integration tests |
| Permissions | Canonical study, unlock, run and orphan approvals require human confirmation or explicit host authorization under the [CLI contract](../mlctl.md). The legacy CLI handles `--yes` separately. Preserve source binding, post-wait checks and refusal semantics. No implicit model selection changes |
| Resources | `skills/ml-research/SKILL.md`, six references and three profile bundles with `profile.yaml`, `SKILL.md` and `AGENTS.md`. The loader exposes YAML as text. Keep the host's explicit read allowlist |

## Historical replay fixtures

The local, ignored directory `work/sprint-0/v1.2.0/` contains the measurement logs, timing files and two minimal, checksum-listed snapshots. Each has the ledger, metric evidence, snapshots, diagnostics and patches. Neither source ledger had pending WAL bytes at capture. Never copy a live SQLite database this way. Use an online backup for an active database. The snapshots and raw logs stay outside Git.

| Fixture | Demo | Overnight |
| --- | --- | --- |
| Source | `work/demo-bundle-v10` | `work/benchmarks/luna-overnight-study` |
| Study | `study-71e5627d-16c` | `study-479b44df-3d9` |
| Runs / jobs / events | 4 / 4 / 53 | 25 / 25 / 378 |
| Validation peeks | 3 | 23 |
| Step result | `ready_for_iteration` | `budget_exhausted` |
| Best observed validation loss | 1.733805 | 1.544355 |
| Schema 2 ledger SHA-256 | `1e3089af52b22f0ad196e6b2d65f469a5ce6fbb4b899108990a2a0a856f5cdeb` | `ee5ffe64548f3061b425464dcaf0fc1b532b3604441a6d34072e16c120e30d8a` |

Both databases passed SQLite integrity checks. All 29 metric references matched their SHA-256 digests. On disposable copies, `status`, `runs tree` and `study step` left both ledger files byte-identical. A writable `init` then migrated each copy to schema 3. All rows in studies, runs, jobs, comparisons, events and eval_peeks were unchanged and JSON status was byte-identical before and after migration.

To check a later build from the repository root, run these commands on fresh copies of the saved snapshots.

```bash
set -euo pipefail
fixtures=work/sprint-0/v1.2.0
(cd "$fixtures" && sha256sum --check --quiet SHA256SUMS)
scratch=$(mktemp -d)
cp -r "$fixtures/demo" "$fixtures/overnight" "$scratch/"
for fixture in demo overnight; do
  study=study-71e5627d-16c
  if [ "$fixture" = overnight ]; then study=study-479b44df-3d9; fi
  ctl=(node dist/mlctl.js --project "$scratch/$fixture" --json)
  "${ctl[@]}" status > "$scratch/$fixture.before"
  "${ctl[@]}" runs tree > "$scratch/$fixture.tree"
  "${ctl[@]}" study step "$study" > "$scratch/$fixture.step"
  cmp "$fixtures/$fixture/.mlstack/ledger.db" "$scratch/$fixture/.mlstack/ledger.db"
  "${ctl[@]}" init > "$scratch/$fixture.init"
  "${ctl[@]}" status > "$scratch/$fixture.after"
  cmp "$scratch/$fixture.before" "$scratch/$fixture.after"
done
node dist/mlctl.js compare --project "$scratch/demo" --json \
  --baseline run-cd02b497-4c7 --candidate run-4fdaa4c9-33b,run-f5f7b087-851
```

Expect an unpaired comparison of one baseline against two candidate runs, means 2.449232 and 1.746485, delta approximately −0.702747 and no confidence interval. The tagged build also reports a three-line addition and three-line removal in the tie-breaker diff. The historical [demo summary](../demo-v10.json) records a null diff and predates the probability and permutation fields. Compare stable facts across versions. The summary alone cannot rebuild a database. On another machine, use the synthetic fixtures in `test/` for portable coverage. These checks establish replayability of recorded measurements, not the scientific validity of a result.
