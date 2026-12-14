# Package boundaries

Five private npm workspaces are registered under `packages/`. `@mlstack/contracts` (Sprint 2), `@mlstack/engine` (Sprint 3), and `@mlstack/evaluate` (Sprint 4) are active; the remaining two workspaces are reserved for Sprint 6. Run `npm run check`, `npm run build` and `npm test` from the repository root. Check local workspace links with `npm ls --workspaces --depth=0`.

| Workspace | Intended responsibility | Allowed package deps | First extraction |
| --- | --- | --- | --- |
| `@mlstack/contracts` | Portable records, schemas and validation (zero runtime deps, no I/O) | None | Sprint 2 |
| `@mlstack/engine` | Authorized execution, monitoring, GPU/worktree isolation and durable evidence | `@mlstack/contracts` | Sprint 3 |
| `@mlstack/evaluate` | Analysis of supplied evidence and promotion eligibility (no DB/Git required) | `@mlstack/contracts` | Sprint 4 |
| `@mlstack/autonomy` | Single-agent research loop, state packets and `AgentAdapter` coordination | `@mlstack/contracts`, `@mlstack/engine`, `@mlstack/evaluate` | Sprint 6 |
| `@mlstack/cli` | Canonical `mlctl` operational commands and output formatting | Public package APIs | Sprint 6 |

The root package owns both binaries and all build output until their callers migrate. Keep relative resource paths, detached worker entry points and existing imports working at each step. See [plan.md](../plan.md) for the locked product direction (including Phase 2 Workbench UI and Antigravity ACP integration) and the [source map](../docs/architecture/module-ownership.md) for current responsibilities. [Workflows](../workflows/), [integrations](../integrations/) and [benchmarks](../benchmarks/) have their own migration notes.
