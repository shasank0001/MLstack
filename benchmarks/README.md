# Benchmark entry points

| Purpose | Existing source | Requirements |
| --- | --- | --- |
| CPU workflow smoke test | [demo.ts](../demo.ts) and [PyTorch example](../examples/pytorch-project/) | Run `npm run demo` with a PyTorch training interpreter. |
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

`node benchmarks/r6-export.mjs` is a read-only exporter that connects sanitized attempt records to study evidence and verifies completeness and comparability **before** scoring. It opens `.mlstack/ledger.db` with `node:sqlite` in immutable read-only mode -- the ledger bytes are never modified.

```sh
node benchmarks/r6-export.mjs --ledger /path/to/project \
  [--register setup-failures.json] \
  [--study study-id] \
  [--require-checkpoints] \
  [--out report.json]
```

| Flag | Purpose |
| --- | --- |
| `--ledger <path>` | Project root (containing `.mlstack/ledger.db`) or direct path to the database. Required. |
| `--register <file>` | Optional JSON register of setup attempts recorded before ledger creation. Each entry needs `attempt_id`, optional `run_id` (nullable), `started_at`, `ended_at`, `outcome`, `reason`. |
| `--study <id>` | Restrict export to a single study. |
| `--require-checkpoints` | Verify every verified attempt has a frozen checkpoint reference whose SHA-256 matches bytes on disk, plus an explicit split-use record. |
| `--out <file>` | Write JSON to a file instead of stdout. |

The exporter pages events by `seq` through a stable high-water mark (never truncates at 500 events) and counts distinct execution identities (runs/attempts), not repeated events.

### Output

The JSON output has two top-level keys:

- **`scorecard_input`** -- a sanitized `{ schema_version: 1, attempts: [...] }` object that pipes directly into `r6-scorecard.mjs`. It contains ONLY opaque trial-local identifiers and measurements. No raw paths, prompts, commands, environment variables, tokens, or checkpoint data are emitted.
- **`verification`** -- a report object checking all acceptance criteria from [Acceptance checks before comparing arms](../docs/validation-v2.md#acceptance-checks-before-comparing-arms):

| Check | What it verifies |
| --- | --- |
| `completeness.ok` | Two-way reconciliation: every sanitized attempt ID traces to both the ledger (proposals, runs, jobs, outcomes) AND the setup-failure register. Dropping a failed attempt, double-counting a retry, or a register/ledger run_id collision sets `ok: false` with explicit discrepancy details. |
| `comparability.ok` | Observed isolation (`sandbox.effective_mode`, `network_isolated`), evaluation steps/budgets, timeouts, and protocol epochs are consistent across arms. Mismatched step budgets (e.g. Study 1's 180 vs 600) or isolation block an `equal_budget_comparable` claim even if seeds match or a historical promotion exists. |
| `gpu_time` | Unmeasured GPU/compute time is reported as `null`, never coerced to `0`. A measured `0` is distinct from an unmeasured `null`. |
| `checkpoint_integrity.ok` | When `--require-checkpoints` is set or frozen finalists have checkpoints: verifies checkpoint references against captured bytes on disk (SHA-256 match) and requires an explicit split-use/protected-eval record. Missing references or changed bytes set `ok: false` and keep the outcome unresolved. |
| `sanitization.ok` | Scans the emitted `scorecard_input` for leaked paths, secrets, commands, or prompts. |

The CLI exits `0` when all checks pass and `1` when any verification fails (the JSON report is still emitted). Exit `2` indicates a usage error.

### Pipeline

```sh
node benchmarks/r6-export.mjs --ledger /path/to/project --register setup.json \
  | python3 -c "import json,sys; print(json.dumps(json.load(sys.stdin)['scorecard_input']))" \
  | node benchmarks/r6-scorecard.mjs -
```

See [test/r6-export.test.ts](../test/r6-export.test.ts) for positive and negative controls covering every acceptance check.

## R7 strategy replay

After the workspace build, run `node benchmarks/r7-strategies.mjs --seed 42 --budget 10 --json` from the repository root. The benchmark uses synthetic data and never launches a study. Compare default and disabled guidance on the same history. In the search simulation, a scripted selector chooses candidates separately from the guidance implementation. The seed rotates the 125-point grid order, so seeds 125 apart give the same order. A budget of 1–125 includes the common starting point. Grid search takes the next unused point. Disabled guidance should reproduce that order. Default guidance lets the selector try nearby points after stagnation and diversify after three misses. Each score comes from a synthetic function. This checks reproducibility and budget accounting only. It cannot establish the effectiveness of a research agent or the quality of an ML model.
