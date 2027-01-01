# MLStack development plan

**1 January 2027 · R6 qualification incomplete · R7 offline preparation only**

The release goal is one reproducible study history from baseline to confirmed result. A researcher should be able to change who proposes experiments, recover after a restart and explain why a candidate won or lost.

[R0–R5 and previous roadmaps](plan-history.md) preserve the original decisions, validation logs and release history. R0–R5 shipped offline regression coverage, intent checks, bounded approvals, handoffs, crash recovery and protected evaluation. The [operating guides](docs/README.md) describe current behavior.

## R6 · Qualify the workflow and release

**Study 4 remains unresolved.** The [inventory](docs/validation-v2.md#r6-study-4-checkpoint-inventory) covers all 18 model files and 32 training attempts, including three unsuccessful setups. Reopen historical verification only if independent training-time evidence becomes available. Prior split use remains unknown. Leave the old holdout proposal unlaunched.

### 1. Resolve six release blockers before live trials

The [full audit and implementation plan](docs/architecture/r6-r7-audit.md) gives evidence, counterexamples and acceptance tests for each item. Start with a failing offline test for each change. Keep automatic pruning off for irreplaceable studies until retention is verified.

- [x] Require one effective training configuration across confirmation seeds. Reject mixed learning rates even when source hashes match.
- [x] Exclude protected and ineligible results from early stopping and retention rankings. Verify that adding a protected score leaves decisions unchanged.
- [x] Pin frozen checkpoints and their dependencies before pruning. Verify every retained reference after a dry run and deletion on disposable fixtures.
- [x] Recheck approved source and command bindings before each process starts, including interactive evaluation.
- [x] Reject ambiguous or incomplete proposal blocks before dispatch. Account for every entry in a valid array.
- [x] Persist process exit before telemetry writes. Report failures in telemetry, ingestion and publication independently.

**Independent review passed.** All six blockers passed independent verification (Mistral 5 Flash for P0 #5 and cross-consumers at `c2983c4`; Gemini Neon high for P0 #1–#4 and #6 at `97a6079`, plus final edge-case polish in `strategy.ts`, `proposal-preview.ts`, and `retention.ts`). Type checks and all 511 offline tests passed with no skips. Keep automatic pruning conservative on irreplaceable studies until section 2 recovery rehearsals complete.

### 2. Protect attempts and evidence before live trials

- [x] Test cancellation and grant loss between preparation and launch. Account for approved runs without jobs. Never revive cancelled work automatically. Keep devices reserved while child ownership is unresolved.
- [x] Interrupt approval between writing a grant and committing the ledger. Require consistent authority or explicit reconciliation. Test unlocks against stale transitions and unresolved workers.
- [x] Interrupt finalization after process exit. Surface pending ingestion and recover once without relaunching training or publishing duplicate results.
- [x] Check finalist evidence and checkpoint integrity before making checkpoint-based claims. Require the same startup verification for baselines and candidates in both promotion paths.
- [x] Rehearse the [protected evaluation procedure](docs/mlctl.md#freezing-finalists-for-an-external-test) with isolated fixtures. Keep labels and credentials outside the project.

**Offline recovery at `8468155`** passed 67 focused tests with no skips, including process death on both sides of the migration commit. See the [rehearsal record](docs/validation-v2.md#ledger-refusal-and-migration-rehearsal). These checks used disposable fixtures.

**Offline review through `8daa6dd`** covered capture directory swaps, scoped dispatch records, malformed checkpoint histories and Electron imports in CLI packages. All 621 offline tests passed with no skips. See the [regression evidence](docs/validation-v2.md#r6-release-assessment). Live trials and final release qualification remain open.

### 3. Run matched trials and measure the workflow

- [x] Establish an offline [workflow scorecard](benchmarks/README.md). Distinguish missing observations from measured zeros. Count failed and interrupted attempts in the denominator.
- [x] Connect sanitized attempt records to study evidence and verify [completeness and comparability](docs/validation-v2.md#acceptance-checks-before-comparing-arms) before scoring a live comparison. Replayed read-only across all five historical ledgers at `fda1928` (`r6-export.mjs` + `r6-scorecard.mjs`) with zero ledger mutations and zero sanitization leaks.
- [x] Before live trials, pin both loop revisions, model, initial snapshot, data splits, hardware, isolation, elapsed budget, confirmation reserve, repetitions, paired seeds, quality threshold and stopping rules ([pinned protocol](docs/r6-trial-protocol.md)). Separate live authorization obtained on 28 December 2026.
- [x] Audit the [December trials](docs/r6-trial-report.md) across all eight ledgers. All 48 jobs ended. None met the strict checkpoint and split evidence requirements. Both conventional searches exceeded their registered caps by one. The repaired agent stopped before proposing any candidates.
- [x] Bind declared [validation splits](docs/mlctl.md#pinning-a-validation-split) to new autonomous study approvals and require a [host-approved provider read](docs/configuration.md#unattended-provider-verification) for unattended operation. Verify these controls offline.
- [x] [Stage fresh source and contract drafts](benchmarks/README.md#stage-a-new-validation-trial) without changing historical runs. Count the initial point within the budget, reserve five confirmations and check split bytes, checkpoint digest and seed.
- [ ] Before a repeat, pin the revised evaluator and loop, verify the actual provider under the execution account, retain the original elapsed deadline through restarts, and obtain new approvals. Wait for exclusive access to the GPU. Keep historical holdouts out of blind evaluation.
- [ ] Compare the earlier loop, repaired single-agent loop and conventional parameter search on CIFAR-100 and California Housing. Use fresh protected data for new blind claims if prior holdouts were inspected.
- [ ] Report time to first verified result, changes implemented per attempt, interruptions, unintended compute, duplicate or unauthorized launches, unresolved jobs, recovery and confirmed quality at fixed time. Include GPU-hours by hypothesis where measured. Publish uncertainty and insufficient sample sizes.

### 4. Qualify onboarding, recovery and packaging

- [x] Verify [preflight and separate calibration](docs/mlctl.md#inspect-inputs-and-calibrate) on a disposable CPU fixture. Check the entry point, declared inputs, device, observed parameters, metrics and checkpoint capture before using calibrated estimates. Label runtime and VRAM assumptions.
- [x] Check [callback and import fixtures](docs/validation-v2.md#preflight-and-adapter-qualification) for Lightning, Hugging Face Trainer, TensorBoard and MLflow. Replay the installed Hugging Face Trainer on synthetic CPU samples.
- [x] Verify [installed Lightning and TensorBoard](docs/validation-v2.md#preflight-and-adapter-qualification) with CPU validation, repeated scalar steps, a zero tensor and idempotent import.
- [x] Validate [runtime and VRAM estimates](docs/validation-v2.md#preflight-and-adapter-qualification) on separately authorized target hardware (RTX 5060 Laptop GPU, 5-epoch calibration vs 1× and 3× CIFAR-100 ResNet-18 runs via Zenity `--dialog --launch`).
- [x] Rehearse [offline failure recovery](docs/validation-v2.md#fault-injection-and-delayed-acknowledgements) for worker and daemon loss, delayed acknowledgements, malformed proposals, source drift, unavailable GPUs, full disks, corrupt checkpoints and sink failures. Verify the publication checks with targeted mutations.
- [x] Test schema 2 and 3 upgrades on disposable fixture copies, interrupted migration, backup and restore, newer-schema refusal and offline replay. Preserve IDs, decisions and digests. Never infer grants from legacy state.
- [x] Rehearse [clean Linux CLI upgrades](docs/validation-v2.md#clean-linux-cli-rehearsal) from the tagged rc.1 source to a distinct local build on Node 22.19.0 and 22.23.5. All 34 checks passed on each runtime. [Historical recovery](docs/validation-v2.md#ledger-refusal-and-migration-rehearsal) also passed on three copied ledgers.
- [x] Build and [smoke-test Desktop](docs/validation-v2.md#linux-desktop-rehearsal) using the AppImage and Debian package (`fda1928`). Verify sandbox refusal, startup cancellation, mock startup, authenticated bootstrap and editor IPC, HTTP 403 read refusal, daemon shutdown, restart, and clean Debian 13 installation, `ldd` resolution, non-root Xvfb GUI/IPC launch, and purge (including `libgbm1` and `libasound2`).
- [ ] Repeat the CLI and Desktop rehearsals on final tagged release artifacts.

**1 January rehearsal.** The [CLI upgrade](docs/validation-v2/r6-cli-upgrade-20270101.json) passed 34 checks at `a4ec15b`. Both Desktop formats at `abd3657` passed host Xvfb checks. The Debian container prevented the installed GUI from starting with its required sandbox. See the [validation record](docs/validation-v2.md#r6-release-assessment).

**[Release gate](docs/validation-v2.md#r6-release-assessment) remains open.** Require zero unauthorized or duplicate launches, no silent loss of inputs and no regression in protected evaluation. Separate software checks from evidence about model quality.

## R7 · Test optional extensions

Start offline harnesses alongside R6. Keep live comparisons and adoption decisions dependent on the R6 baseline.

- [x] Replay default and disabled guidance on identical synthetic histories. The [offline benchmark](benchmarks/README.md#r7-strategy-replay) separates a scripted selector from guidance and charges the same initial point to every arm.
- [ ] Compare conventional search, branch exploration, combined changes and ablations with equal budgets. Reserve independent confirmation seeds. Report the contribution and cost of each change.
- [ ] Compare a single researcher with an explicitly selected reviewer triggered by stagnation or a costly decision. Record acceptance, added latency, compute and verified benefit. No provider substitution.
- [ ] Revisit remote Linux execution through ExecutionBackend only after local identity, restart, isolation and evidence tests pass. Remote approval alone does not qualify remote execution.

**Earlier offline validation (27 December 2026).** Type checks and all 511 tests passed with no skips. Live comparisons and historical model verification remain open.

## Workbench improvements · 28 December 2026

- [x] Manage [local preferences](docs/memory.md#use-memory-in-desktop) from Desktop, reject stale edits and attach a selected copy to one message.
- [x] Preview [interactive Act permissions](docs/workbench-history.md#review-interactive-permissions) and review a proposed run in chat. Keep closing, declining and launching separate.
- [x] Save [Auto Mode limits](docs/workbench-history.md#set-auto-mode-limits-and-review-activity) per study, retain attempt budgets through recovery and review recent coordinator events and warnings.
- [x] Improve [Workbench navigation and evidence inspection](docs/adaptive-workbench.md) across chat, project search, Inbox, runs, logs, comparisons and lineage. Preserve drafts during contract conversion, explain baseline eligibility and exclude protected scores from run-list summaries.
- [x] Keep conversation navigation and attachment previews local, simplify Settings and first-run setup, and add file navigation to multi-file patches. Support searching recent Auto Mode events by reason, run and ledger sequence.
- [x] Add a searchable Monitor overview, comparison search with retained selections, log filtering and parent navigation. Defer Monitor and Review until opened. Explain seed pairing, epochs and uncertainty in Review separately from promotion eligibility.
- [x] Return to the mounted Chat from the sidebar or palette, combine checkout and study context in sidebar searches, share exact seed and epoch filters, and isolate focused file permission controls between requests.

**Pre-merge review on 28 December.** Restricted each interactive edit decision to one call, cancelled abandoned provider prompts and bound fresh starts to the reviewed prior attempt. Show the early-stop count with guidance disabled. The full offline suite passed 676 tests with zero skips. After the additional Workbench fixes, all 140 UI tests and the production build passed. Mock Chromium at 320, 390, 768 and 1366 px verified provider refresh and draft retention through run inspection. Monitor accepts the adopted reference in both comparison positions and rejects other cross-study curves. Keyboard and list semantics and interrupted-send recovery have regression coverage.

**Auto Mode and study drafts through `12b2f60`.** Show start blockers and link to the relevant controls. Keep separate candidate and contract buffers while editing, invalidate stale previews, compare contract fields and inspect saved proposals. Desktop can review project-wide reconciliation when a run needs finalization. The confirmation explains promotion, pruning and telemetry effects. Repository type checks, the production build and all 675 offline tests passed with zero skips, including 139 Workbench tests. Mock Chromium checks at 320, 390, 768 and 1366 px covered keyboard navigation, JSON error selection, switching draft types, preview and save, cancellation and project reconciliation. No live studies were changed.

**Study setup.** Confirm before discarding edited study forms and warn when creating an interactive study would omit contract edits. The production build and 138 Workbench tests passed. Mock Chromium at 320, 390, 768 and 1366 px verified keyboard cancellation, focus restoration, JSON retention and explicit discard.

**Inbox and draft discovery through `7ab5ff4`.** Added Inbox search with study labels, preserved alerts received during clear confirmation and added `has:draft` to conversation search without indexing draft contents. Repository type checks, the production build and all 138 Workbench tests passed. Mock Chromium verified Inbox, draft searches and cross-project sidebar navigation at 320, 390, 768 and 1366 px.

**Workbench review through `a4b6cd9`.** Addressed five review findings across Review aggregation, comparison search, attachment previews, clipboard feedback and log following. Repository type checks, the production build and all 138 Workbench tests passed. Mock Chromium checks at 320, 390, 768 and 1366 px covered mean-to-final comparison navigation, keyboard preview scrolling and clipboard success and refusal. Screen reader speech was not tested.

**Navigation verification through `7160351`.** All 674 tests passed with zero skips. Mock Chromium at 320, 390, 768 and 1366 px checked exact filters in the palette and baseline picker, keyboard sidebar search across projects, returning to Chat with four pending files from both navigation surfaces, comparison results and the Review explanation.

**Offline verification on 28 December.** The full suite passed 674 tests with zero skips at the Monitor keyboard navigation checkpoint. After the Review and comparison refinements through `36b70e8`, all 138 Workbench tests, the production build and repository type checks passed. Chromium walkthroughs at 320, 390, 768 and 1366 px used mock data to check delayed panel loads, search, clipboard refusal, parent links, comparisons, missing axes and evidence explanations. The main JavaScript bundle fell from 745.58 to 662.78 kB in the panel loading comparison. Vite still flags large chunks.

**Offline Workbench validation through `baeaa0a`** passed `npm run check` and all 673 tests with zero skips. Mock Chromium walkthroughs at 320, 390, 768 and 1366 px covered setup, baseline selection, contract conversion, provider retry, chat search, prompt reuse, attachment preview and retention, dialog cancellation, run inspection, multi-file diffs, charts, logs and comparison. A 740 × 370 landscape check kept four attachment controls and Send accessible. No live provider or study qualification was attempted.

**Offline validation at `467d7bb`** passed `npm run check` and all 637 tests with zero skips. A disposable Desktop API rehearsal across two mock daemon ports retained limits and preferences. Closing and declining a proposal created no job, and the repeat request was blocked. These checks cover software behavior only. The research memory milestone below remains open.

## Research memory · 29 December 2026

- [x] Save project-wide lessons, hypotheses, constraints, validation observations and failures in a [Desktop research library](docs/memory.md#research-memory-in-desktop). Keep suggestions local until reviewed. Check saved observations against their source and the current study.
- [x] Offer optional pinned or keyword-based recall in study chat and fresh Auto Mode attempts. Show the exact research block, omissions, attached files and approximate text usage. Recheck the preview before provider calls.
- [ ] Evaluate the effect of recall on repeated experiments, verified outcomes and compute use after the R6 baseline. Keep recall off for pinned comparisons unless the protocol explicitly includes it.

**Offline verification through `d11bd54`** passed `npm run check`, the production Workbench build and all 720 tests with zero skips. A disposable project with the React composer in jsdom, a Desktop bootstrap stub, the real daemon and a mock provider verified saving a pinned constraint, loading the library, previewing recall and sending one message. The provider received one copy. Auto Mode tests checked the preview before startup and again at the provider call. No live ML outcomes were measured.

**Neon review follow-up through `0daab5c`** verified comparison anchors, limited Auto Mode to the cards reviewed at startup, and stopped context drift before charging a turn. The library preserves drafts across provider loading and offers reload after conflicts. The offline suite passed all 725 tests with zero skips, along with type checks and the production build. A disposable Desktop API and React rehearsal blocked a stale send, restored the draft and delivered only the updated card on explicit resend.

## Architecture improvements

| Order | Change | Acceptance evidence |
| --- | --- | --- |
| First | Compare Engine and Evaluate on diagnostics, provenance, objectives, seed pairing, candidate selection and promotion. Then consider a pure shared scientific core for common calculations. | Matching rules produce identical decisions. Engine remains conservative without Evaluate statistics. |
| After recovery and parity tests | Split `study.ts` by lifecycle, approval, authority, budget, preparation, validation, unlock, baseline, promotion and apply. | Existing imports work through the compatibility entry point. Recorded decisions replay unchanged. |
| Incremental | Replace global registration with explicit injection of the evaluator, comparator, execution backend and telemetry sinks. | Two isolated engines in one process behave independently of import order. |
| During onboarding | Replace the unsafe packet cast with distinct typed onboarding and active-study contexts. | Both prompt paths work without missing fields. |

## Features I would build next

| Timing | Feature | Acceptance evidence |
| --- | --- | --- |
| R6 · first | Experiment preflight and dry run | Check data access, entry point, GPU and evaluator integrity. Separately approve calibration to verify parameters, metrics and checkpoints. Show runtime and VRAM estimates, uncertainty and remaining budget. |
| R6 | Compute budgeting | Track GPU-hours by hypothesis, wasted compute, estimated completion and confirmation reserves. Report verified quality change per measured GPU-hour for comparable runs. Use only comparable validation curves for early stopping. |
| After R6 | Research memory qualification | Add confidence filters backed by matched-seed comparisons and richer environment checks. Measure the effect of recall before changing defaults. |
| After R6 | Explainable recommendations | Show prior evidence, proposed change, expected outcome, alternatives, cost, risks, stopping rule and what would disprove the hypothesis. |
| After R6 | Reproduction bundles | Export source changes, environment, dataset references, configuration, metrics, checkpoint hashes and evidence. Detect changed artifacts offline. Preview without execution and require normal approval and isolation to reproduce. |
| R7 | Automated ablation studies | Optionally propose matched-seed comparisons that isolate each change within budget. Show costs and contributions. Require execution approval before running the proposed study. |

Defer new dashboards, vector infrastructure, distributed orchestration, persistent remote workers, additional sinks and parallel research agents until measurements justify them.

## Delivery rules

Keep Linux, SQLite, detached workers, Git worktrees, the Desktop approval surface and CLI/MCP workflows. Host-enforced discuss, plan and act modes never confer execution approval. Verify provider and worker isolation independently. Stop dispatch on scope drift or loss of required isolation.

Land versioned readers before writers. Preview changes before enforcement. On rollback, stop new dispatch, reconcile workers and preserve newer events before restoring a compatible copy. Run focused tests, `git diff --check` and `npm run check`, plus `npm run test:mcp` for MCP changes and `npm test` at integration gates. Use offline providers by default. Keep detailed validation logs in docs.
