# Sprint 0 · Source and test ownership

This is a proposed extraction map for maintainers. The files remain at their v1.2.0 locations. A slash between owners signals a responsibility split. Move the smallest independently testable behavior first. See the [dependency map](dependency-map.md) before changing import paths.

## Module goals

| Owner | Goal |
| --- | --- |
| Contracts | Describe shared data, validation and version compatibility without I/O. |
| Engine | Execute, authorize, monitor and preserve evidence locally without an AI provider. |
| Evaluate | Analyze supplied evidence and explain comparability, uncertainty and eligibility. |
| Skills | Make ML guidance usable from a preferred coding agent. |
| Workflows | Coordinate reusable skills while leaving execution authority with the host. |
| Autonomy | Coordinate bounded research iterations through agent adapters. |
| CLI | Provide stable operational commands for people and programs. |
| Integrations | Isolate optional host, tracking, context and dataset dependencies. |
| Benchmarks | Measure correctness and usefulness independently of product code. |

## TypeScript inventory

Counts use physical lines in the tagged sources. Every non-test TypeScript file is listed once.

| Source | Lines | Proposed owner | Current role and extraction boundary |
| --- | ---: | --- | --- |
| [cli.ts](../../cli.ts) | 347 | CLI / Pi | Legacy dispatcher, terminal sessions and Pi autonomous loop. Keep the command adapter separate from session creation. |
| [mlctl.ts](../../mlctl.ts) | 659 | CLI | Canonical parser, confirmation callbacks, JSON formatting and direct store reads. Extract handlers behind the same runMlctl entry. |
| [demo.ts](../../demo.ts) | 62 | Benchmarks | End-to-end CPU example, notes and context recall. |
| [scripts/agent-eval.ts](https://github.com/shasank0001/MLstack-V1/blob/v1.2.0/scripts/agent-eval.ts) | 167 | Benchmarks | Live agent and workflow checks. Keep provider access opt-in. |
| [scripts/skill-eval.ts](https://github.com/shasank0001/MLstack-V1/blob/v1.2.0/scripts/skill-eval.ts) | 87 | Benchmarks | Live skill evaluation. Isolate provider setup from offline tests. |
| [src/agent.ts](../../src/agent.ts) | 387 | Pi integration | Model selection, SDK session, tool definitions, approval and mode checks, host context. Keep permissions in host code. |
| [src/artifacts.ts](../../src/artifacts.ts) | 246 | Engine | Interpreter/environment probe, selection, capture manifest, frozen bytes and verification. |
| [src/backend.ts](../../src/backend.ts) | 27 | Engine | ExecutionBackend interface, local node and device identification. Preserve the local implementation. |
| [src/compare.ts](../../src/compare.ts) | 436 | Evaluate / Engine | Aggregation, resampling and comparisons go to Evaluate. Load snapshots, resolve Git diff and build lineage in Engine. |
| [src/core.ts](../../src/core.ts) | 387 | Engine / Evaluate | Study creation, proposals, approval, paths, metrics and ingestion in Engine. Extract comparison facts. Persist recorded comparisons in Engine. |
| [src/dataset-inspect.ts](../../src/dataset-inspect.ts) | 171 | Dataset integration | File selection, cache key, compact result and Python dispatch. Preserve independent CLI access. |
| [src/diagnostics.ts](../../src/diagnostics.ts) | 212 | Evaluate / Engine | Extract calculations and slice ranking. Engine collects telemetry, reads files, persists diagnostics and emits events. |
| [src/evidence.ts](../../src/evidence.ts) | 48 | Engine | Bounded log reads, content-addressed writes, reads and digest validation. |
| [src/inspection.ts](../../src/inspection.ts) | 102 | Engine | Bounded evidence summaries and waits. Separate reconciliation from read-only requests and consume comparison values. |
| [src/memory.ts](../../src/memory.ts) | 209 | Context integration | User/project preferences in a separate SQLite store. Preserve home resolution, scoping, receipts and forget behavior. |
| [src/mlflow.ts](../../src/mlflow.ts) | 92 | MLflow integration | Python request transport, synchronization, imports and revision tracking. Engine owns local evidence. |
| [src/process.ts](../../src/process.ts) | 15 | Engine | Linux process identity and liveness checks. |
| [src/profile.ts](../../src/profile.ts) | 57 | Skills | Bundle metadata, discovery and resource loading. Preserve generic and researcher-specific entry points initially. |
| [src/provenance.ts](../../src/provenance.ts) | 125 | Engine / Contracts | Keep filesystem, launcher and digest operations in Engine. Extract portable run spec shapes and structural validation. |
| [src/report.ts](../../src/report.ts) | 277 | CLI / Evaluate | Separate HTML rendering and output paths from report data. Replace the whole study packet dependency with explicit inputs. |
| [src/research.ts](../../src/research.ts) | 113 | Context integration / Engine | Markdown discovery and export. Preserve the record exporter needed during ledger migration in a storage-independent helper. |
| [src/retention.ts](../../src/retention.ts) | 156 | Engine | Protect active, unknown, baseline and selected runs. Verify archives before cleanup. |
| [src/sandbox.ts](../../src/sandbox.ts) | 260 | Engine | Linux capability probes and command wrapping. Preserve required, auto and off outcomes. |
| [src/store.ts](../../src/store.ts) | 459 | Engine | SQLite lifecycle, migrations, tables, events and peek counters. Move read queries behind explicit APIs. |
| [src/study-driver.ts](../../src/study-driver.ts) | 649 | Autonomy | State packet assembly, guidance, prompt rendering, continuation and bounded iteration. Keep study authorization in Engine. |
| [src/study.ts](../../src/study.ts) | 1102 | Engine / Evaluate | Engine owns policy checks, caps, approval, unlock, worktree preparation and promotion writes. Evaluate computes eligibility. |
| [src/supervisor.ts](../../src/supervisor.ts) | 287 | Engine | Local backend, launch serialization, reconciliation, process groups and cancellation. |
| [src/telemetry-sink.ts](../../src/telemetry-sink.ts) | 296 | Engine / Integrations | Keep publication status and dispatch in Engine. Extract built-in sinks and retain the detached runner. |
| [src/terminal-ui.ts](../../src/terminal-ui.ts) | 179 | Pi integration | Extension commands, confirmation dialogs, UI output and shell/session guards. |
| [src/types.ts](../../src/types.ts) | 216 | Contracts | Move shared domain records, evidence and wire shapes first. Keep implementation-specific options with their owners. |
| [src/wakeups.ts](../../src/wakeups.ts) | 159 | Engine / Pi | Event cursor and JSONL consumption in Engine. Terminal formatting belongs to Pi. |
| [src/watchdogs.ts](../../src/watchdogs.ts) | 707 | Engine | GPU and process sampling, idle tracking, tier rules, throughput and notification writes. Separate collection from decision logic. |
| [src/worker.ts](../../src/worker.ts) | 516 | Engine | Detached entry, phase orchestration, launch rechecks, cancellation, exit accounting and finalization. |
| [src/workflows.ts](../../src/workflows.ts) | 100 | Workflows / Pi | Separate routes, skill manifest and request parsing from interactive prompts and completions. Preserve host mode defaults. |
| [src/worktree.ts](../../src/worktree.ts) | 306 | Engine | Git refs, path validation, caches, snapshots, patches and removal. Extract run paths before moving this file. |

## Python, resources and build support

| Source | Proposed owner | Role |
| --- | --- | --- |
| [mlstack_log.py](../../python/mlstack_log.py) | Engine client | Dependency-free JSONL and slice writer available to training scripts. |
| [dataset_inspect.py](../../python/dataset_inspect.py) | Dataset integration | Bounded data summaries, including optional Parquet handling. |
| [mlflow_helper.py](../../python/mlflow_helper.py) and [requirements.txt](../../python/requirements.txt) | MLflow integration | Python transport, local locking, publication and retrieval with pinned dependencies. |
| [trackio_helper.py](../../python/trackio_helper.py) | Trackio integration | Python transport to the optional Trackio package. |
| [Example training script](../../examples/pytorch-project/train.py), [baseline](../../examples/pytorch-project/baseline.json) and [candidate](../../examples/pytorch-project/candidate.json) | Benchmarks | Synthetic PyTorch example and two run specifications consumed by the demo. |
| [ML research entry](../../skills/ml-research/SKILL.md) and [references](../../skills/ml-research/references) | Skills / Workflows | Define, onboard, experiment, review and resume references plus debugging. Keep names and resource allowlists aligned. |
| [Researcher](../../profiles/researcher), [performance](../../profiles/perf-optimizer) and [data](../../profiles/data-curator) bundles | Skills / Integrations | Each contains profile YAML, skill Markdown and an agent shim. Preserve discovery by name. |
| [package.json](../../package.json), [lockfile](../../package-lock.json), [tsconfig](../../tsconfig.json), [CI](../../.github/workflows/ci.yml), [.gitignore](../../.gitignore) | Repository | Preserve both bins, dependency pins and overrides, strict NodeNext ESM, source maps, test discovery and private-state exclusions. |

## Regression inventory

Counts refer to the tagged suite. Keep an equivalent behavioral check when moving a test. A combined integration test can protect several owners. The common [fixtures.ts](../../test/fixtures.ts) supports temporary projects and is excluded from test counts.

| Test file | Tests | Behavior protected |
| --- | ---: | --- |
| [agent.test.ts](../../test/agent.test.ts) | 22 | Host modes, approval changes and refusals, model selection, path boundaries and SDK tools |
| [artifacts.test.ts](../../test/artifacts.test.ts) | 6 | Capture selection, frozen outputs, environment probing and verification |
| [autonomous.test.ts](../../test/autonomous.test.ts) | 3 | Study caps, worktree isolation, two-phase execution, unlock and epoch separation |
| [core.test.ts](../../test/core.test.ts) | 6 | Approval digests, metrics, comparisons, v0.5 migration, peeks and run validation |
| [evidence.test.ts](../../test/evidence.test.ts) | 7 | Evidence integrity, bounded inspection, interrupted waits and legacy reads |
| [memory.test.ts](../../test/memory.test.ts) | 8 | Scoped persistence, corrections, read-only access, forget and failure reporting |
| [metrics-jsonl.test.ts](../../test/metrics-jsonl.test.ts) | 3 | Streaming parser, merged ingestion and Python logger |
| [mlctl.test.ts](../../test/mlctl.test.ts) | 2 | CLI dispatch, WAL reads, Pi-free imports, epochs and bootstrap behavior |
| [mlflow.test.ts](../../test/mlflow.test.ts) | 2 | Real MLflow retry, frozen revisions, import and refresh when Python is available |
| [orphan-stop.test.ts](../../test/orphan-stop.test.ts) | 6 | Process groups, orphan identity checks and cancellation escalation |
| [research.test.ts](../../test/research.test.ts) | 3 | Markdown discovery, legacy export, restart and path rejection |
| [review-regressions.test.ts](../../test/review-regressions.test.ts) | 14 | Cross-module regressions covering phase boundaries, approvals, concurrency, event order, retention and watchdogs |
| [supervisor.test.ts](../../test/supervisor.test.ts) | 8 | Detached execution, cancellation, duplicate prevention, stale metrics and supervisor loss |
| [terminal-runtime.test.ts](../../test/terminal-runtime.test.ts) | 1 | Offline SDK lifecycle and terminal guards |
| [terminal-ui.test.ts](../../test/terminal-ui.test.ts) | 7 | Native commands, confirmations, mode routing, output and session restrictions |
| [v04-integration.test.ts](../../test/v04-integration.test.ts) | 2 | Host memory refresh and CLI write failures |
| [v07-watchdogs.test.ts](../../test/v07-watchdogs.test.ts) | 4 | Tier rules, live NaN termination, diagnostics, promotion, retention and sink dispatch |
| [v08-driver.test.ts](../../test/v08-driver.test.ts) | 5 | Fresh packets, profiles, wakeup cursor, candidates and final-slot auto-promotion |
| [v09-inspect-profiles.test.ts](../../test/v09-inspect-profiles.test.ts) | 2 | Dataset sampling and cache invalidation, profiles and skill allowlist |
| [v12-upgrades.test.ts](../../test/v12-upgrades.test.ts) | 5 | Telemetry, ledger v3, lifecycle, sandbox, Trackio stub, comparisons, steering and reports |
| [workflows.test.ts](../../test/workflows.test.ts) | 5 | Route parsing, skill references, help and read-only inspection |
| **Total** | **121** | **21 suites by file, plus shared fixtures** |

The suite validates software behavior. Model quality, transfer to unfamiliar training repositories and scientific validity need separate experiments. Preserve live evaluations as explicitly requested, provider-consuming activities.
