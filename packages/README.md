# Package boundaries

Sprint 1 reserves five private npm workspace names. Their manifests have no entry points or dependencies yet. Run `npm run check`, `npm run build` and `npm test` from the repository root. Check local workspace links with `npm ls --workspaces --depth=0`.

| Workspace | Intended responsibility | First extraction |
| --- | --- | --- |
| `@mlstack/contracts` | Portable records, schemas and validation | Sprint 2 |
| `@mlstack/engine` | Authorized execution, monitoring and durable evidence | Sprint 3 |
| `@mlstack/evaluate` | Analysis of supplied evidence and promotion eligibility | Sprint 4 |
| `@mlstack/autonomy` | Iteration, research state and agent coordination | Sprint 6 |
| `@mlstack/cli` | Operational commands and output formatting | Sprint 6 |

The root package owns both binaries and all build output until their callers migrate. Keep relative resource paths, detached worker entry points and existing imports working at each step. The [source map](../docs/architecture/module-ownership.md) lists the current responsibilities. [Workflows](../workflows/), [integrations](../integrations/) and [benchmarks](../benchmarks/) have their own migration notes.
