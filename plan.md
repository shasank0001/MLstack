# MLStack development plan

**26 December 2026 · R6 in progress · R7 offline preparation only**

The release goal is one reproducible study history from baseline to confirmed result. A researcher should be able to change who proposes experiments, recover after a restart and explain why a candidate won or lost.

[R0–R5 and previous roadmaps](plan-history.md) preserve the original decisions, validation logs and release history. R0–R5 shipped offline regression coverage, intent checks, bounded approvals, handoffs, crash recovery and protected evaluation. The [operating guides](docs/README.md) describe current behavior.

## R6 · Qualify the workflow and release

### 1. Verify Study 4 evidence

- [x] Inventory the 18 CIFAR-10 confirmation files across three arms and six seeds. [Evidence and limitations](docs/validation-v2.md#r6-study-4-checkpoint-inventory).
- [ ] Recover a trusted training-time digest or independent immutable copy for each model. Record unresolved provenance and any exclusions before scoring. Never present a newly calculated digest as historical verification.
- [ ] Establish prior split use and review the external evaluator, environment, manifest and approval. Keep labels and credentials outside the research project. The old managed holdout proposal stays unlaunched. Follow the [protected evaluation procedure](docs/mlctl.md#freezing-finalists-for-an-external-test) and document any legacy incompatibility.
- [x] Record Study 4 as unresolved. The 32 training attempts include 29 completed validation runs and three unsuccessful setups.

### 2. Run matched trials and measure the workflow

- [x] Establish an offline [workflow scorecard](benchmarks/README.md). Distinguish missing observations from measured zeros. Count failed and interrupted attempts in the denominator.
- [ ] Connect sanitized attempt records to study evidence and verify [completeness and comparability](docs/validation-v2.md#acceptance-checks-before-comparing-arms) before scoring a live comparison.
- [ ] Before live trials, pin both loop revisions, model, initial snapshot, data splits, hardware, isolation, elapsed budget, confirmation reserve, repetitions, paired seeds, quality threshold and stopping rules. Obtain separate live authorization.
- [ ] Compare the earlier loop, repaired single-agent loop and conventional parameter search on CIFAR-100 and California Housing. Use fresh protected data for new blind claims if prior holdouts were inspected.
- [ ] Report time to first verified result, changes implemented per attempt, interruptions, unintended compute, duplicate or unauthorized launches, unresolved jobs, recovery and confirmed quality at fixed time. Include GPU-hours by hypothesis where measured. Publish uncertainty and insufficient sample sizes.

### 3. Qualify onboarding, recovery and packaging

- [ ] Detect the training entry point. Offer a separately approved calibration run to check device, inputs, observed parameters, metrics and checkpoint capture. Label runtime and VRAM estimates with their assumptions.
- [ ] Verify Lightning and Hugging Face Trainer callbacks and provenance-preserving TensorBoard and MLflow imports.
- [ ] Exercise worker and daemon loss, delayed acknowledgements, malformed proposals, source drift, unavailable GPUs, full disks, corrupt checkpoints and sink failures. Use targeted mutations to prove critical checks fail.
- [ ] Test schema 2 and 3 upgrades on copies, interrupted migration, backup and restore, newer-schema refusal and offline replay. Preserve IDs, decisions and digests. Never infer grants from legacy state.
- [ ] Verify global CLI install, upgrade, offline replay and removal on clean Linux. Record skipped checks, limitations and the decision on rc.2 and stable release.

**[Release gate](docs/validation-v2.md#r6-release-assessment) remains open.** Require zero unauthorized or duplicate launches, no silent loss of inputs and no regression in protected evaluation. Separate software checks from evidence about model quality.

## R7 · Test optional extensions

Start offline harnesses alongside R6. Keep live comparisons and adoption decisions dependent on the R6 baseline.

- [x] Replay default and disabled guidance on identical synthetic histories. The [offline benchmark](benchmarks/README.md#r7-strategy-replay) separates a scripted selector from guidance and charges the same initial point to every arm.
- [ ] Compare conventional search, branch exploration, combined changes and ablations with equal budgets. Reserve independent confirmation seeds. Report the contribution and cost of each change.
- [ ] Compare a single researcher with an explicitly selected reviewer triggered by stagnation or a costly decision. Record acceptance, added latency, compute and verified benefit. No provider substitution.
- [ ] Revisit remote Linux execution through ExecutionBackend only after local identity, restart, isolation and evidence tests pass. Remote approval alone does not qualify remote execution.

**Offline validation (26 December 2026).** Type checks and all 451 tests passed with no skips. Live comparisons and historical model verification remain open.

## Engineering and product backlog

| Order | Change | Acceptance evidence |
| --- | --- | --- |
| First | Give onboarding its own typed context or construct a complete study packet. Remove the unsafe cast. | Both onboarding and active-study prompts work without missing fields. |
| First | Expand Engine and Evaluate parity tests for diagnostics, provenance, objectives, paired seeds and promotion. | Shared inputs agree where rules match. Standalone Engine still refuses decisions requiring unavailable statistics. |
| After parity | Extract shared pure calculations only where duplication warrants it. Keep execution and statistical policy separate. | Package boundaries stay acyclic and replayed decisions are stable. |
| Incremental | Split study lifecycle, authority, budgets, preparation, unlocks, promotion and apply out of study.ts. Inject evaluator and sink dependencies explicitly. | Existing imports work and tests can construct isolated engines without import-order effects. |
| After R6 | Retrieve evidence-backed findings across long studies using SQLite. Explain each recommendation with prior evidence, the changed variable, alternatives, cost and a falsification criterion. | Old findings retain run and protocol references. Setup failures stay distinct from negative results. |
| After R6 | Add portable reproduction bundles with source changes, environment, dataset references, configuration, metrics and checkpoint hashes. | Offline verification detects missing or changed artifacts. Reproduction previews require normal execution approvals. |

Defer new dashboards, vector infrastructure, distributed orchestration, persistent remote workers, additional sinks and parallel research agents until measurements justify them.

## Delivery rules

Keep Linux, SQLite, detached workers, Git worktrees, the Desktop approval surface and CLI/MCP workflows. Host-enforced discuss, plan and act modes never confer execution approval. Verify provider and worker isolation independently. Stop dispatch on scope drift or loss of required isolation.

Land versioned readers before writers. Preview changes before enforcement. On rollback, stop new dispatch, reconcile workers and preserve newer events before restoring a compatible copy. Run focused tests, `git diff --check` and `npm run check`, plus `npm run test:mcp` for MCP changes and `npm test` at integration gates. Use offline providers by default. Keep detailed validation logs in docs.
