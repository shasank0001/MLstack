# Working on MLStack

MLStack is an early Linux-only project. Use GitHub issues for reproducible bugs and feature discussions; include the command, expected behavior and relevant redacted output. Do not attach credentials, private datasets or complete local state directories.

The repository currently has no project license. No contribution license agreement is defined.

## Local setup

Use Node.js 22.19+ and npm:

```bash
npm ci --ignore-scripts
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

The optional synthetic CPU demo also needs a training interpreter with PyTorch. See the [quick start](README.md#try-the-synthetic-cpu-demo).

## Repository layout

The [workspace map](packages/README.md) explains the ongoing extraction. Run commands from the root. A clean `npm ci --ignore-scripts` links the five private workspaces. Use `npm ls --workspaces --depth=0` to verify the links. The root build still owns both executables. TypeScript checks unused locals and parameters as part of `npm run check`.

```text
cli.ts                    Thin wrapper delegating to canonical mlctl (legacy Pi terminal retired)
mlctl.ts                  Canonical agent-agnostic control plane CLI (--json)
packages/                 Private workspace manifests for contracts, engine, evaluate, autonomy and CLI
apps/workbench/           React 19 + Vite 6 Version A Workbench UI and HTTP/SSE server
workflows/                Standalone workflow definitions, skill allowlist, and profile discovery
integrations/             Optional adapters (Antigravity ACP, MLflow, Trackio, dataset-inspect, memory)
benchmarks/               Index of examples, offline evidence and optional evaluations
src/                      Thin compatibility re-exports for Engine, Evaluate, Autonomy, workflows, and adapters
python/                   MLflow & Trackio adapters, dataset_inspect.py, mlstack_log.py, pinned requirements
skills/ml-research/       Bundled entry skill and 6 on-demand workflow references
profiles/                 Declarative agent profiles (researcher, perf-optimizer, data-curator)
examples/pytorch-project/ Synthetic CPU training example and run specifications
test/                     Unit, regression and integration tests
docs/                     Guides, contracts, design notes and validation summaries
plan.md                   Persistent project progress and roadmap
```

Use the [documentation index](docs/README.md) to distinguish current guidance from historical records. Keep fixes focused. For execution or persistence changes, check the relevant refusal, retry, source-change and process-lifecycle behavior. A software test passing does not validate an ML result or scientific claim.

## Workbench testing

Use `npm test` for offline coverage or launch `node dist/mlctl.js ui --project /absolute/path --mock-acp` against a disposable project. Live workbench chat uses [Antigravity ACP](docs/configuration.md).

Never commit credentials, generated provider configuration, local databases or full raw conversations.

## Documentation

Keep the README focused on getting started. Put detailed contracts and procedures in `docs/`, link them from the README and update `plan.md` when project scope or validation changes. Describe limitations and observed results accurately; keep historical validation separate from current checks.

## Dependency maintenance

The repository carries zero `@earendil-works/` or `typebox` dependencies and zero retired `undici`/`zod` overrides; `test/package-boundaries.test.ts` enforces this automatically. Keep lockfile updates consistent and run `npm audit` to inspect the current registry advisory state.
