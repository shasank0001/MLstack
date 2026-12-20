# Contributing to MLStack

MLStack is a Linux-first, Apache-2.0 licensed project. Use GitHub issues for reproducible bugs and feature discussions; include the command, expected behavior, and relevant redacted output. Do not attach credentials, private datasets, or local `.mlstack/` state directories.

This repository is licensed under the [Apache License, Version 2.0](LICENSE). Third-party attributions live in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Contributions submitted to this repository are governed by Section 5 of the Apache License 2.0.

## Local setup

Use Node.js 22.19+ and npm:

```bash
npm ci --ignore-scripts
npm ls --workspaces --depth=0
npm run check
npm test
```

For real MLflow integration tests, create the adapter environment first:

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -r python/requirements.txt
npm test
```

Alternatively, set `MLSTACK_TEST_MLFLOW_PYTHON` to an interpreter with those dependencies. Without it or `.venv/bin/python`, the MLflow tests report explicit skips. The ordinary test suite makes no AI generation calls.

The optional synthetic CPU demo also needs a training interpreter with PyTorch. Set `MLSTACK_TRAIN_PYTHON` if `python3` lacks PyTorch.

## Repository layout

Run commands from the repository root. `npm ci --ignore-scripts` links all **8 private workspaces** (`packages/*` and `apps/*`). See the [workspace map](packages/README.md) for dependency rules. TypeScript strict mode checks unused locals and parameters as part of `npm run check`.

```text
cli.ts                    Thin wrapper delegating to canonical mlctl
mlctl.ts                  Canonical agent-agnostic control plane CLI (--json)
mlstackd.ts               Headless control-plane daemon entrypoint
packages/contracts/       Shared experiment/protocol/metrics contracts (zero deps, zero node:*)
packages/engine/          Execution, detached worker, bwrap sandbox, worktrees, SQLite ledger, scheduler
packages/evaluate/        Pure comparability, bootstrap/permutation stats, diagnostics, report data
packages/autonomy/        Context-resetting Auto Mode loop, state packets, Decision Reports
packages/cli/             Canonical mlctl --json CLI, shared operations, offline HTML5 report renderer
packages/daemon/          Headless mlstackd: REST/SSE routes, scoped auth, approvals, mlstack-mcp, remote/QR
apps/workbench/           React 19 + Vite 6 Workbench UI (@pierre/diffs, @base-ui/react, lucide-react)
apps/desktop/             Lean Linux Electron shell (AppImage/.deb only, stdin desktop-admin secret)
integrations/             Optional adapters (agents/{acp,antigravity,codex,claude}, mlflow, trackio, dataset-inspect, memory)
workflows/                Standalone workflow definitions, skill allowlist, and profile discovery
skills/                   Bundled portable Markdown ML methodology skills
profiles/                 Declarative agent profiles (researcher, perf-optimizer, data-curator)
python/                   MLflow & Trackio helpers, dataset_inspect.py, mlstack_log.py, pinned requirements
examples/pytorch-project/ Synthetic CPU training example and run specifications
benchmarks/               Index of examples, offline evidence, and evaluation records
src/                      Thin compatibility re-exports for public imports and detached workers
test/                     Unit, boundary/cycle, regression, and integration tests
docs/                     Guides, validation records (including docs/validation-v2.md), architecture notes
plan.md                   Persistent project progress and roadmap
```

Use the [documentation index](docs/README.md) to distinguish current guidance from historical records. Keep fixes focused. For execution, approval, or persistence changes, verify refusal, retry, source-change invalidation, and process-lifecycle invariants. A passing software test does not validate an ML result or scientific claim.

## Workbench & Desktop testing

- Offline browser Workbench: `node dist/mlctl.js ui --project /absolute/path --mock-acp`
- Desktop dev launch: `env -u ELECTRON_RUN_AS_NODE npm -w @mlstack/desktop start`
- Desktop package build: `npm -w @mlstack/desktop run dist:appimage`
- Live provider configuration: [docs/configuration.md](docs/configuration.md)

Never commit credentials, generated provider configuration, local databases, `work/` outputs, or raw conversations.

## Documentation

Keep `README.md` focused on getting started. Put detailed contracts in `docs/`, link them from `README.md`, and update `plan.md` when milestones, scope, or validation results change. Keep historical validation separate from current checks.

## Dependency maintenance

The repository maintains zero `@earendil-works/` or `typebox` dependencies and zero retired `undici`/`zod` overrides; `electron` and `electron-builder` are isolated strictly to `apps/desktop/package.json`. `test/package-boundaries.test.ts` enforces these rules and zero TypeScript import cycles automatically.
