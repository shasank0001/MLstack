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

## R7 strategy replay

After the workspace build, run `node benchmarks/r7-strategies.mjs --seed 42 --budget 10 --json` from the repository root. The benchmark uses synthetic data and never launches a study. Compare default and disabled guidance on the same history. In the search simulation, a scripted selector chooses candidates separately from the guidance implementation. The seed rotates the 125-point grid order, so seeds 125 apart give the same order. A budget of 1–125 includes the common starting point. Grid search takes the next unused point. Disabled guidance should reproduce that order. Default guidance lets the selector try nearby points after stagnation and diversify after three misses. Each score comes from a synthetic function. This checks reproducibility and budget accounting only. It cannot establish the effectiveness of a research agent or the quality of an ML model.
