# Sprint 15 — Experiment inspector

## Assignment

Read [AGENTS.md](../AGENTS.md), [plan.md](../plan.md) and this note completely. Implement Sprint 15 autonomously through focused Git commits, tests and documentation. Stop before Sprint 16. Use mock ACP and disposable local fixtures. Do not run live provider evaluations.

A user should be able to open **Experiments** in Version A, select a run, follow real measurements as they arrive, inspect supporting evidence and compare compatible runs. A run with only a final result must be as understandable as a streaming run.

## Starting point

- Baseline `7ec0b7c` on local `main`. Check current status and history before editing. The last offline check passed type checking and 230 tests with zero skips. Independent re-review of the earlier safety remediation remains pending.
- Sprint 13 added project isolation and private conversations. Sprint 14 added the opt-in [Version A workspace](workbench-history.md#version-a-workspace). Classic remains the default. Preserve both, including drafts, background work, navigation guards, scoped cancellation and focus restoration.
- Workbench uses Antigravity ACP. The previous host had only a Snap IDE launcher. Use `--mock-acp`. The Pi evaluation commands were removed. Keep the optional Pi terminal and pinned dependencies intact.
- Start with `npm run check` and `npm test`. From the built checkout, launch `node dist/mlctl.js ui --project /absolute/path/to/disposable-repo --mock-acp`. Open the printed loopback URL with `?ui=a`. Use an isolated XDG_STATE_HOME outside all repositories. Keep generated evidence and private state out of Git.

## Implementation sequence

1. **Trace the existing panel.** Start in [App.tsx](../apps/workbench/src/App.tsx), [VersionA.tsx](../apps/workbench/src/VersionA.tsx), [ChartsAndTree](../apps/workbench/src/components/ChartsAndTree.tsx) and [EvidenceAndDecision](../apps/workbench/src/components/EvidenceAndDecision.tsx). Reuse existing report, lineage, diff and log views. Keep the conversation central. Preserve resize, expand, full-width mobile layout and composer focus on close.
2. **Wire scoped reads.** Extend [api.ts](../apps/workbench/src/api.ts) and [types.ts](../apps/workbench/src/types.ts) using the existing project client. Inspect [HTTP handlers](../apps/workbench/server/http.ts) and [CLI operations](../packages/cli/src/operations.ts). Use GET /api/runs?study=… for summaries, /api/runs/:id for detail and /api/compare?baseline=…&candidate=… for explicit selections under the project prefix. Retain legacy launch-root routes. The client currently adds study to /api/runs/:id paths. Explicitly scope list and comparison too. Validate every comparison ID against the requested study on the server before returning evidence. Preserve existing callers and canonical comparison rules.
3. **Show real measurements.** Use `opShowRun` (run, job, metrics, optional metric_error, live). Keep actual training step values on the x-axis, including irregular steps and zero. Separate metrics, study trajectories and protocol epochs. A single final observation gets a labeled value or point. Never fabricate intermediate samples or use run order as training step. Distinguish waiting, unavailable, ingestion error and genuine zero. Show provenance and separate process, ingestion, capture and publication outcomes.
4. **Bound live refresh.** Fetch on selection. While the panel is visible and the selected run active, allow one detail request in flight with a documented interval and bounded retries. Coordinate with existing background refresh. Reconcile on visibility return or reconnect. Render the terminal response and cease polling. Invalidate pending reads on selection change, navigation, close and unmount. Reject late responses even for identical run IDs in different projects. Closing a view must never stop a job.
5. **Connect evidence and comparison.** Make run links, lineage and Pareto selections open the exact run. Keep inspected, baseline, candidate and recommended identities distinct. Use existing Engine/Evaluate results for compatibility, direction, aggregation, uncertainty and per-protocol frontier. Explain refusals and insufficient evidence. Show recorded CPU/GPU resources, bounded logs, watchdog events, checkpoint and artifact references with available hashes and source IDs. Show missing samples explicitly. Add narrow read-only projections only where needed. Never accept arbitrary filesystem paths or expose raw secrets, private chats or unbounded logs.

## Acceptance evidence

Add focused tests alongside [workspace interactions](../apps/workbench/test/projects.test.tsx) and [server isolation](../test/sprint13.test.ts). Prefer deterministic clocks and delayed responses over real sleeps.

| Scenario | Required observation |
| --- | --- |
| Streaming run | Sparse steps arrive incrementally, no overlapping polls, terminal values remain visible and polling ends. |
| Final-only and failed runs | One observation stays one observation. Missing telemetry, malformed metrics and a failed process remain distinguishable. |
| Comparison | Explicit selections drive results. Mixed studies are rejected, incompatible epochs stay separate and insufficient seeds produce no unsupported significance claim. |
| Isolation | Two disposable projects share IDs. Switch during delayed detail, log and comparison reads. No stale data, events or errors appear in the new context. |
| Lifecycle | Hide, reopen, reconnect and navigate during refresh. No duplicate loops, unintended writes, job cancellation or approval replay. |
| Browser | Exercise both run types with mock ACP, evidence links and comparison. Check desktop, 390 × 844, keyboard focus, both themes and classic UI fallback. |

Keep ledger schemas 2 and 3 readable. Preserve read-only Discuss, host approvals, digest revalidation, canonical paths, private history and detached job ownership. Leave readiness, unlock, supervision, steering, cancellation changes, morning summary and Apply work for Sprint 16. Default cutover belongs to Sprint 17.

Run `npm run check`, `npm test` and `git diff --check` after implementation. Record fixture provenance, exact results, skipped checks and limitations in [plan.md](../plan.md). Update the workbench guide. Report commits and remaining risks. Mark Sprint 15 complete only after verifying both streaming and final-only rendering. Synthetic fixtures establish UI behavior only.
