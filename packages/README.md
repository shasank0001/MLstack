# Package boundaries

All six private npm workspaces under `packages/` are active, built, and independently tested. Run `npm run check`, `npm run build`, and `npm test` from the repository root, or target any package directly with `npm -w <name> test`. Verify workspace links with `npm ls --workspaces --depth=0`.

| Workspace | Responsibility | Allowed workspace deps | Status |
| --- | --- | --- | --- |
| `@mlstack/contracts` | Portable records, schemas and structural validators (zero runtime deps, zero `node:*`) | None | Active (Sprint 2) |
| `@mlstack/engine` | Authorized execution, monitoring, GPU/worktree isolation, SQLite ledger, and durable evidence | `@mlstack/contracts` | Active (Sprint 3) |
| `@mlstack/evaluate` | Scientific comparability, matched-seed statistics, diagnostics math, promotion eligibility, and report data (zero DB/Git/Node deps) | `@mlstack/contracts` | Active (Sprint 4) |
| `@mlstack/autonomy` | Single-agent context-resetting loop, state packets, pluggable `SearchStrategy`, and `AgentAdapter` interface | `@mlstack/contracts`, `@mlstack/engine`, `@mlstack/evaluate` | Active (Sprint 6) |
| `@mlstack/cli` | Canonical `mlctl --json` operational CLI (including `mlctl study auto`), shared operational actions, and offline HTML report rendering | `@mlstack/contracts`, `@mlstack/engine`, `@mlstack/evaluate`, `@mlstack/autonomy` | Active (Sprint 6) |
| `@mlstack/daemon` | Headless `mlstackd` control-plane daemon: modular REST/SSE routes, scoped auth, private-network socket filter, TOCTOU approvals, durable `AutoModeController`, sanitization, and daemon client | `@mlstack/contracts`, `@mlstack/engine`, `@mlstack/evaluate`, `@mlstack/autonomy`, `@mlstack/cli` | Active (Sprint 19) |

Package dependency policies, zero Pi/TypeBox dependencies repo-wide, and zero TypeScript import cycles across `src/`, `workflows/`, `integrations/`, `apps/workbench/server/` (now a thin compatibility launcher over `@mlstack/daemon`), and `packages/*/src/` (including `packages/daemon/src/`) are enforced automatically by `test/package-boundaries.test.ts` and CI. The root package preserves `dist/mlctl.js`, `dist/mlstackd.js`, the thin `dist/cli.js` wrapper delegating to `mlctl`, thin `src/*` compatibility re-exports, and relative `python/` / `skills/` / `profiles/` paths. See [plan.md](../plan.md) for active priorities, [plan-history.md](../plan-history.md) for the v2.0 refactor history, and [workflows/](../workflows/), [integrations/](../integrations/), and [benchmarks/](../benchmarks/) for standalone methodology and optional adapters.
