# Sprint 0 · Refactoring decisions

**Scope on 12 December 2026.** Preserve the working v1.2.0 system while separating responsibilities. This audit establishes a baseline. It authorizes no deletions, runtime changes, data migration in user projects, new product features or provider calls. The [plan](../../plan.md) tracks the sprint sequence.

Use the [current state](current-state.md) to check compatibility, the [dependency map](dependency-map.md) to find callers and the [ownership map](module-ownership.md) to choose the destination and tests.

## Decisions for the refactoring cycle

| Decision | Reason and verification |
| --- | --- |
| Keep one repository, TypeScript, NodeNext and SQLite initially. | The engine and state recovery already work. Introduce workspace boundaries incrementally while preserving both compiled entry points and testing a clean build. |
| Separate shared records before moving their consumers. | Store and core have many consumers. Keep compatibility exports until the last caller moves. Keep filesystem validation and approval enforcement with the host. |
| Separate evidence acquisition, analysis and authorized mutation. | A comparison should be possible from supplied evidence. Engine remains responsible for identity checks, budgets, promotion writes and events. Avoid an Engine ↔ Evaluate import cycle by passing analysis inputs and results across an explicit interface. |
| Keep CLI, terminal and agent adapters thin. | Two command surfaces currently have distinct behavior. Characterize their differences before sharing operations. Keep Pi resource loading and permissions together until adapter tests pass. |
| Preserve existing ledgers and historical evidence. | Read schema 2 and 3 and retain the v0.5 migration path. Use fresh copies of the [replay fixtures](current-state.md#historical-replay-fixtures) for every migration test. Keep raw evidence ignored. |
| Separate corrective changes from moves. | Each behavior change needs a failing example, a decision on intended semantics and a focused test. Review the differences against the baseline before accepting a new reference result. |

## Sprint 1 cleanup candidates

The normal checks passed. An additional read-only probe, `node_modules/.bin/tsc --noEmit --noUnusedLocals --noUnusedParameters`, returned exit 2 with seven TS6133 findings. Those two flags are outside the current tsconfig. The lines below refer to the tag.

| Source | Candidate | Constraint |
| --- | --- | --- |
| [agent.ts](../../src/agent.ts) lines 1, 12, 16 | Unused local imports of `readFileSync`, `ApprovalRequest`, `executionDigest` | Preserve the separate public type re-export and use sites in other modules. |
| [mlflow.ts](../../src/mlflow.ts) line 11 | Unused `store` argument of private `pythonFor` | Check all callers and interpreter fallback behavior. |
| [study.ts](../../src/study.ts) line 3 | Unused `statSync` import | Retain the independent filesystem checks that use other functions. |
| [worker.ts](../../src/worker.ts) line 174 | Unused `phaseElapsedSec` local | Keep the separate sampled phase clock and remaining timeout calculation. |
| [autonomous.test.ts](../../test/autonomous.test.ts) line 8 | Unused `approve` import | Preserve approval assertions. |

Start with one small cleanup commit, rerun the probe and the normal suite, then address the following duplication one boundary at a time.

| Repeated behavior | Evidence | Next step |
| --- | --- | --- |
| Temporary Git setup | Ten `git init -b main` setups across autonomous, mlctl, review-regressions, v07-watchdogs, v08-driver and v12-upgrades tests | Share initialization and identity configuration. Keep project contents, staged states and failure scenarios per test. |
| Profile registration | [profile.ts](../../src/profile.ts) and [workflows.ts](../../src/workflows.ts) enumerate the same three bundles | Use one reviewed manifest and verify every required file. Keep the explicit read allowlist. |
| Process sampling | [process.ts](../../src/process.ts), [supervisor.ts](../../src/supervisor.ts) and [watchdogs.ts](../../src/watchdogs.ts) parse Linux process data for different purposes | Share parsing only after tests distinguish liveness, process groups and CPU ticks. Preserve boot, PID and start-time checks. |
| CLI command and confirmation handling | [cli.ts](../../cli.ts) and [mlctl.ts](../../mlctl.ts) overlap on studies, jobs, logs, approvals, comparisons and events | Record output and mutation differences before delegating to shared operations in Sprint 6. Keep host confirmation explicit. |
| Python resolution | [MLflow](../../src/mlflow.ts), [Trackio](../../src/telemetry-sink.ts) and [inspection](../../src/dataset-inspect.ts) use similar fallback logic | Document and test override order, missing interpreters and optional dependencies before sharing resolution. |

**Hold for review.** No in-tree caller was found for `resetSandboxProbeCache` or the exported `runPiAutonomousStudy` wrapper. The wrapper is documented, while the terminal extension submits a single follow-up through Pi. Test callers still use the researcher-specific profile wrappers. Git history, existing export users and compatibility plans matter before removing any of them. Keep legacy research migration, local context memory, the optional adapters and original evidence until a deliberate replacement decision.

## Behavior issues to track separately

| ID | Baseline observation | Characterization or decision needed |
| --- | --- | --- |
| E1 | [Promotion](../../src/study.ts) checks a requested interval only when `n >= 5` and an interval exists. [Comparison](../../src/compare.ts) omits it below five. On a read-only demo copy, an in-memory study override of `promote_require_ci=true` returned eligible for the original baseline against two candidate seeds, with no interval. No promotion was written. | Specify whether strict mode should return insufficient evidence. Add tests for insufficient, crossing and favorable intervals, separately from candidate seed counts. |
| E2 | [Comparison facts](../../src/core.ts) use declared dataset, split, evaluation, epoch, metric and direction. In the [GPU demo](../demo-v10.json) a 300-step baseline and 500-step candidate were comparable. Split digest and role are used in peek accounting but are not explicit equality checks here. | Define the claims supported by matched labels, matched budgets, matched seeds and held-out evaluation. Preserve historic values during extraction. |
| A1 | [Study guidance](../../src/study-driver.ts) counts two failed or regressed children as a dead branch even when other children improved. Replaying the overnight ledger flagged `run-fca08245-fd5` (five) and `run-b4acff0a-c87` (three). Both are ancestors of the best observed result. | Add a mixed-success lineage example before changing guidance. Keep search advice distinct from execution authority. |
| A2 | The overnight study finished its budget with 23 validation peeks, two eligible groups, original root and active study status. Its notes still said confirmation was pending. The second measurement is 1.546714. Auto-promotion was unset. | Decide what a final summary should say when the budget ends. An eligible group does not authorize promoting it. Keep the existing opt-in final-slot test. |
| C1 | `max_concurrent_runs` appears in the study input, stored config and types. No execution consumer of this field was found. | Do not promise configurable scheduling. Decide whether to reject, reserve or implement the field in a separate change. |
| R1 | [HTML report](../../src/report.ts) collects completed points by metric across epochs. [Study step](../../src/study-driver.ts) selects its best value within the current epoch and [compare](../../src/compare.ts) refuses cross-epoch comparisons. | Characterize an unlock with a changed evaluator. Decide how to separate epochs in plots before changing presentation. |
| I1 | [Live agent](https://github.com/shasank0001/MLstack-V1/blob/v1.2.0/scripts/agent-eval.ts) and [skill](https://github.com/shasank0001/MLstack-V1/blob/v1.2.0/scripts/skill-eval.ts) scripts contain model defaults. [Contributor guidance](../../CONTRIBUTING.md) requires an explicit model. | Preserve the opt-in rule. Decide separately how to enforce explicit selection in the scripts. No live evaluations were run. |

## Documentation reconciliation

- The [project brief](../project-brief.md) captures the early product scope. The current implementation supports approved autonomous studies, five routes, one research skill and three profiles. The early eleven-route inventory and autonomous-search exclusion describe an earlier release.
- The [validation log](../validation.md) contains historical runs on different revisions. The Sprint 0 measurements have their own environment and evidence scope. A passing suite cannot certify a scientific improvement.
- Trackio, error slices and local ledger replay shipped before this refactor. Remote workers, distributed scheduling, additional sinks and new agent strategies remain deferred. The [architecture plan](../../plan.md) separates the active checklist from historical milestones.

## Sprint 1 handoff

1. Start from the measured baseline. Clean the seven local findings and compare the test results.
2. Consolidate only proven duplicates, beginning with temporary Git initialization. Review any removal that affects callers, persisted records or study evidence.
3. Prepare the workspace layout in a separate commit. Exercise both binaries, child processes, Python helpers and bundled resources from a fresh build.
4. Keep a clean checkout, green deterministic suite and readable prior ledgers at the checkpoint. Leave shared contract extraction to Sprint 2.
