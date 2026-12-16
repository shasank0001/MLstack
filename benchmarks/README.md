# Benchmark entry points

| Purpose | Existing source | Requirements |
| --- | --- | --- |
| CPU workflow smoke test | [demo.ts](../demo.ts) and [PyTorch example](../examples/pytorch-project/) | Run `npm run demo` with a PyTorch training interpreter. |
| Offline regression suite | [test/](../test/) | Run `npm test`. The [contributor guide](../CONTRIBUTING.md) explains MLflow setup. |
| Historical GPU evidence | [Demo summary](../docs/demo-v10.json) and [replay instructions](../docs/architecture/current-state.md#historical-replay-fixtures) | Full replay uses local fixtures. Work on copies. |
| Offline ACP integration | [Antigravity adapter tests](../test/antigravity-acp.test.ts) | Included in `npm test` using a local test double. |

Keep generated studies, datasets and logs in ignored local storage. A passing smoke test establishes workflow behavior only.
