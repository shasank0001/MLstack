# MLStack — project plan and progress

**v2.0 Desktop Refactor Plan locked · 19 December 2026.** See [v2.0 Desktop Architecture & Refactor Plan](docs/architecture/v2-desktop-refactor-plan.md) for the complete blueprint, Reference & Port attribution table (MIT patterns from `pingdotgg/t3code`, `@pierre/diffs`, `@base-ui/react`), Two-Plane security model, and post-refactor new GitHub repository migration steps.

### Active v2.0 Refactor Roadmap (Sprints 18–23 · Post-Sprint 17)

- [x] **Sprint 18 · Legacy Retirement & Clean Baseline:** Retire `integrations/pi/` (drop Pi 1.3.0 pin, `typebox`, `undici`/`zod` overrides) and Classic Web UI (`?ui=classic`, `ProjectPicker.tsx`, `ChatPanel.tsx`); preserve `mlctl --json`, offline HTML5 reports, `npm run demo`, and all non-Pi regression coverage.
- [x] **Sprint 19 · Headless `mlstackd` Extraction & Core P0/P1 Fixes:** Extracted `packages/daemon/` (`@mlstack/daemon` / `mlstackd`, commits `fb3cc7d`, `7dc0774`, `cccb26e`, `57229f4`, `a101d16`) with scoped auth (`desktop-admin`, loopback-only `browser-local` CSRF, `remote-monitor`, `coordinator`) and private-network socket filter; removed P0 CLI/agent approval forgery bypass (`MLSTACK_ALLOW_NON_INTERACTIVE_APPROVAL=1` / `--yes`, added `--dialog` with `zenity --no-markup`); wired durable `onCheckpointSaved` checkpoint evals in SQLite WAL `meta` table (zero schema bump); fixed group-level Morning Decision Report stats (`decision-report.ts` / `study.ts`); added headless `mlctl study auto <study_id>` (`--detach|--show-status|--stop`). Clean rebuild verified: **229/229 tests** (`9` contracts + `10` engine + `7` evaluate + `6` autonomy + `6` cli + `3` daemon + `16` workbench + `172` root), `0` failures, `0` skips, `0` cycles, `npm run demo` (`val_accuracy` `0.484375` → `0.71875`, `delta=+0.234375`, `strict_matched`), `git diff --check` clean.
- [ ] **Sprint 20 · Study-First Workspace & UI Ports:** Decouple Experiments/Charts/Auto Mode from requiring an active chat thread (`Project → Studies` + Repo Threads); add `zenity` Linux folder picker fallback, `@pierre/diffs` syntax-highlighted diffs, `@base-ui/react` collapsible tool-call rows & `Cmd+K` palette, image/file attachments, and persisted theme/layout.
- [ ] **Sprint 21 · Lean Electron Desktop App (`apps/desktop/`, ~870 LOC):** Separate Node 22 `mlstackd` spawner (detached ML jobs survive quit), `contextBridge` + `isTrustedSender` preload holding per-launch `desktop-admin` secret, native `dialog.showOpenDialog` folder picker, Linux "Open in IDE" launcher (`--version` probe), native notifications, and AppImage/`.deb` packaging (no Snap/Flatpak).
- [ ] **Sprint 22 · Multi-Provider Subscriptions, `mlstack-mcp` Subagents & Tailscale Mobile:** Generic `AcpAgentAdapter` (Antigravity, Mistral Vibe, Gemini CLI, ACP registry) + `CodexAppServerAdapter` (`codex app-server`, ChatGPT sub) + `ClaudeAgentAdapter` (`claude-agent-sdk`, Claude sub); ~300-LOC `mlstack-mcp` (read/propose ML tools + cross-provider `delegate_task` subagents); ~300-LOC Tailscale Serve + QR pairing (`read/pause/steer/resume/stop` on phone, `approve/unlock/apply` desktop-only).
- [ ] **Sprint 23 · Live RTX GPU Validation & New Git Repository Migration:** Run 2–3 real overnight GPU Auto Mode studies (multi-seed promotion, watchdog recovery + mobile steer, tamper block + unlock epoch bump, checkpoint eval), add explicit `LICENSE` + `THIRD_PARTY_NOTICES.md`, verify clean install/AppImage/secret scan, create new GitHub repository, push, and verify CI green.

---

**Sprint 17 cutover completed · 17 December 2026.** See [Cutover qualification, rollback and limitations](#sprint-17-implementation-and-verification). **Version A** is now the default workbench UI at `/`; Classic UI remains selectable at `?ui=classic` for one transition release. Independent re-review of Sprint 12.1 and sign-offs for Sprints 13, 15 (`f01645c`), 16 (`30ca1a6`), and 17 (`7fc8273`) remain pending. See [remediation results](#sprint-121-remediation).

**Provider cleanup · 16 December 2026.** Retired the Pi agent, workflow and skill evaluation commands and their argument-only regression test. The workbench uses Antigravity ACP. The optional Pi terminal remains supported. Historical evaluation results apply to their original versions. `npm run check` and `npm test` passed with 230 tests, zero failures and zero skips. No live calls were made during cleanup.

This is the persistent project tracker for MLStack. Update it as the project develops: keep the roadmap, locked decisions, completed work, current focus, verification results, and remaining work in one place. A written implementation is not considered validated until its behavior has been checked.

## Target product direction — locked 13 December 2026

MLStack is **ML experiment infrastructure, evaluation rigor, and research methodology for coding agents**—not its own AI model or general-purpose coding agent. The user's coding agent provides reasoning and code edits; MLStack owns durable experiment state, isolated execution, monitoring, evidence integrity, statistical verification, and unattended coordination.

### Locked architectural & UX decisions

1. **Core user journey:** Open on any new or existing ML repository → agent-assisted **Onboarding** (reconstruct past runs as `reported`/`imported` history or establish a fresh baseline) → **Interactive Mode** (work normally with the coding agent, debug, and refine the Study Contract) → review a concise **Study Contract readiness card** and **Switch to Auto Mode** (with `Pause → Steer → Resume`) → morning-after decision report + reviewable diff with an explicit **Apply** action (main branch stays untouched by default).
2. **Primary interface & harnesses:**
   - **Portable core (`mlctl` + Skills):** Any coding agent can use MLStack Skills standalone and drive `mlctl --json` directly.
   - **Workbench UI (Phase 2):** A thin local **web app first** (`apps/workbench/`, launched via `mlctl ui` in the browser; optionally wrapped into a desktop app later without rewriting the UI) backed by the exact same Engine, Evaluate, Autonomy APIs, and event stream (live GPU/metrics charts, experiment lineage tree, Study Contract approval card, Auto Mode controls, evidence diff + **Apply** button).
   - **Agent harness priority:** **Antigravity** first (via ACP / `AgentAdapter`), with **Codex** as the extended goal. No MLStack-owned AI agent; keep the isolated `integrations/pi/` runtime as an optional backup adapter for free-tier testing, and allow low-cost adapters (e.g., Mistral Vibe credits for DeepSeek/GLM) behind `AgentAdapter` for stress/overnight testing without consuming Antigravity credits.
3. **Single-agent, multi-GPU Auto Mode (v1):** One sequential, event-driven agent loop drives a **multi-GPU slot pool** managed by Engine. Parallelism lives in Engine (isolated Git worktrees + GPU slot scheduling), not parallel competing agents—eliminating duplicate hypotheses and branch-coordination races while still filling multiple GPUs.
4. **Mid-training checkpoint evaluation:** Treat checkpoints as first-class immutable artifacts (`checkpoint_ref`: `{ run_id, step, path, sha256 }`) and allow standalone `eval` jobs (`job_kind`: `train` | `eval` | `train_eval`) in the same GPU queue so another GPU can evaluate/test a live training run's checkpoint without interrupting training (while still accounting for `eval_peeks`).
5. **External & historical experiments:** Support both managed runs and externally supplied/imported experiment results with explicit provenance classifications (`reported`, `imported`, `managed`, `reproduced`), keeping unverified claims distinct from Engine-verified evidence.
6. **Multi-machine compute (Phase 3):** Extend the single-agent multi-GPU pool across Linux machines through Engine's `ExecutionBackend` (`SSHBackend` first, `git diff`/`bundle` code sync, pre-cached read-only datasets with hash verification, on-demand checkpoint fetch).
7. **Strict separation of refactoring vs. features:** Phase 1 (Sprints 2–7) extracts clean package boundaries with zero silent behavioral changes, preserving existing approval digests, ledger schemas 2 & 3, and all replay fixtures. Known behavioral fixes (`E1`, `E2`, `A1`, `A2`, `C1`, `R1`, `I1` in [refactoring decisions](docs/architecture/refactoring-decisions.md)) and new product capabilities land in Phase 2 with dedicated regression tests.

### Target module boundaries

| Package / Directory | Responsibility | Allowed dependencies |
| --- | --- | --- |
| `@mlstack/contracts` | Shared experiment, protocol, metrics, evidence, diagnostic and status records + structural validators (zero runtime deps, no I/O) | None |
| `@mlstack/engine` | Authorized execution, GPU/sandbox isolation, worktrees, watchdogs, SQLite ledger, immutable evidence, event stream, `ExecutionBackend` | `@mlstack/contracts` |
| `@mlstack/evaluate` | Scientific comparability, matched-seed statistics, uncertainty, diagnostics math, promotion eligibility, report data (works on supplied evidence without DB/Git) | `@mlstack/contracts` |
| `@mlstack/autonomy` | Deterministic single-agent research coordinator, state packet assembly, `AgentAdapter` interface, Pause/Steer/Resume lifecycle | `@mlstack/contracts`, `@mlstack/engine`, `@mlstack/evaluate` |
| `@mlstack/cli` | Canonical `mlctl --json` operational CLI and formatting | Public APIs of the packages above |
| `skills/`, `workflows/` | Portable Markdown ML methodology and reusable research workflows (usable without installing Engine) | None (optional `mlctl` integration) |
| `integrations/` | Optional external hosts & adapters (`agents/antigravity`, `agents/codex`, legacy `pi`, `mlflow`, `trackio`, `dataset-inspect`, `memory`) | `@mlstack/contracts` + target module public API |
| `@mlstack/daemon` | Headless `mlstackd` control-plane daemon: modular REST/SSE routes, scoped auth, private-network socket filter, TOCTOU approvals, durable `AutoModeController`, sanitization, and daemon client | `@mlstack/contracts`, `@mlstack/engine`, `@mlstack/evaluate`, `@mlstack/autonomy`, `@mlstack/cli` |
| `apps/workbench/` | Local React workbench (Version A) and thin compatibility launcher (`apps/workbench/server/index.ts`) wiring static assets + Antigravity ACP into `@mlstack/daemon` | Public module APIs |

---

## Phase 1 · Modular refactoring cycle (feature freeze)

The active goal is to separate the existing v1.2 system into independently usable components while preserving public behavior, approval boundaries, local experiment data, dependency pins, and a working repository at every checkpoint.

### Sprint 0 · Audit and baseline (Completed 12 December 2026)

- [x] Freeze feature work and tag the original tree locally as `v1.2.0` at `103acb2a154ad4a9c6871dbd9e62578b1d30e50e`.
- [x] Reconcile the roadmap, original design and shipped interfaces. Record CLI, API, configuration, dependency footprint and build timings in [current state](docs/architecture/current-state.md).
- [x] Inventory every source file, proposed owner and regression suite in [module ownership](docs/architecture/module-ownership.md).
- [x] Map imports, cycles, coupling and runtime resources in the [dependency map](docs/architecture/dependency-map.md).
- [x] Audit duplicate and unused code. Separate cleanup candidates from behavioral findings in [refactoring decisions](docs/architecture/refactoring-decisions.md).
- [x] Run the type check, isolated build and full deterministic suite. All 121 tests passed with zero skips. Build took 4.44 s and the test command took 34.71 s including its own build.
- [x] Preserve local replay fixtures under ignored `work/sprint-0/v1.2.0/`. Verify all 29 metric hashes, replay two schema 2 studies and check schema 3 migration on disposable copies. Original studies remain untouched.

### Sprint 1 · Cleanup (Completed 12 December 2026)

- [x] Remove all seven unused bindings and two obsolete test placeholders. Enable `noUnusedLocals` and `noUnusedParameters` in the normal TypeScript check.
- [x] Share Git fixture setup across six suites, derive profile resources from the reviewed list and preserve the read allowlist. Share [Python interpreter selection](docs/configuration.md) while keeping each adapter’s precedence.
- [x] Consolidate Linux process stat parsing. Three characterization tests passed before and after the change, covering identity, group membership, zombies and CPU accounting.
- [x] Register [five private npm workspaces](packages/README.md) and document migration destinations. Correct root lockfile version and binary metadata. All 121 existing external dependency records are unchanged. Both binaries and runtime code remain in the root package.
- [x] Separate [current guides and historical records](docs/README.md). Keep behavioral findings and CLI consolidation on the [separate refactoring track](docs/architecture/refactoring-decisions.md).
- [x] Verify an offline clean install with lifecycle scripts disabled, workspace resolution, type check and build from an archive of `d51d277`. All 126 tests passed with zero skips, including real MLflow tests using the existing Python environment. CLI and workflow help matched the first cleanup checkpoint byte for byte. No live evaluations or retraining ran.
- [x] Verify all 29 metric hashes and compare status, run trees, study steps and comparisons with Sprint 0 JSON. Both schema 2 studies migrated successfully on disposable copies. Original ledgers still match the baseline byte for byte.

### Sprint 2 · Contracts (`@mlstack/contracts`) (Completed 14 December 2026)

Goal: Extract shared, pure-data experiment contracts and structural validators with zero runtime dependencies and zero I/O, preserving existing serialized formats and approval digests byte for byte.

- [x] Classify every symbol in [src/types.ts](src/types.ts) as shared contract, module-owned internal, or legacy—keep execution/PID/SQLite/sandbox/watchdog-config/approval/worktree/MLflow/legacy-memory internals out of `@mlstack/contracts`.
- [x] Wire workspace TypeScript compilation (`types: []` in `packages/contracts/tsconfig.json`), subpath `exports`, and unit tests for `packages/contracts/` (`experiment.ts`, `protocol.ts`, `metrics.ts`, `evidence.ts`, `diagnostics.ts`, `status.ts`) into root `npm run check`, `npm run build`, and `npm test` while preserving root `dist/cli.js`, `dist/mlctl.js`, and relative `python/` / `skills/` / `profiles/` paths.
- [x] Extract `MetricsDocument`, `MetricPoint`, `RunSummaryMetrics`, `validateMetrics`, and `parseMetricsJsonl` from [src/core.ts](src/core.ts) without changing parsing semantics.
- [x] Extract `RunSpec`, `Protocol`, `EvalPeek`, `inferSplitRole`, `validateProtocol`, and `validateSpec` from [src/provenance.ts](src/provenance.ts) and [src/core.ts](src/core.ts) while keeping filesystem/launcher/digest hashing in Engine.
- [x] Extract portable evidence, provenance, diagnostic summary, error-slice, status, and experiment (`Project`, `StudyRecord`, `RunRecord`, `Comparison`) definitions; expose clean Phase 2 extension points (`RunKind`, `JobKind`, `CheckpointRef`) without altering existing digests or schemas.
- [x] Preserve compatibility re-exports from `src/types.ts`, `src/core.ts`, and `src/provenance.ts`, and add an automated AST-based dependency-boundary check ([package-boundaries.test.ts](test/package-boundaries.test.ts)) enforcing cross-package import rules.
- [x] Verify: `@mlstack/contracts` builds and passes 6/6 unit tests independently with zero runtime deps and zero `node:*` imports; `npm run check` and `npm test` pass (134/134 total: 6 contract tests + 128 root tests, zero skips); golden `executionDigest` and Sprint 0 replay fixtures (`work/sprint-0/v1.2.0/`, 29/29 SHA-256 hashes, schema 2 → 3 migrations, and `mlctl compare`) match byte for byte.

### Sprint 3 · Engine (`@mlstack/engine`) (Completed 14 December 2026)

Goal: Isolate authorized execution, worktree/sandbox isolation, watchdogs, SQLite ledger, immutable evidence, and `ExecutionBackend` into a standalone package depending **only** on `@mlstack/contracts` (zero AI/Pi or Evaluate dependencies).

- [x] Break the single TypeScript source cycle (`store.ts → research.ts → store.ts`) by extracting the storage-independent legacy record exporter (`packages/engine/src/legacy-export.ts`) first, and add an automated cycle check in [package-boundaries.test.ts](test/package-boundaries.test.ts).
- [x] Extract execution & isolation (`supervisor.ts`, `worker.ts`, `process.ts`, `backend.ts`, `sandbox.ts`, `worktree.ts`) and split `worker.ts` cleanly across phase execution (`worker-phase.ts`), monitoring (`worker-monitor.ts`), and finalization (`worker-finalize.ts`).
- [x] Extract monitoring (`watchdogs.ts` split into `telemetry.ts` collection vs. `watchdogs.ts` rules) and persistence/evidence (`store.ts`, `artifacts.ts`, `evidence.ts`, `provenance.ts`, `retention.ts`, `inspection.ts`, `diagnostics.ts`, event/wakeup cursor from `wakeups.ts` leaving terminal formatting in `src/wakeups.ts`).
- [x] Split `study.ts`, `core.ts`, and `telemetry-sink.ts` so Engine owns study/run lifecycle, policy checks, approvals, unlocks, budget caps, authorized promotion writes, and pluggable sink dispatch **without importing Evaluate (`compare.ts`) or `mlflow.ts`** (using `PromotionComparator` and `registerBuiltinSinkFactory` / `setAsyncSinkRunnerScript` ports).
- [x] Define clean public Engine APIs and subpath exports (`@mlstack/engine`) with root `src/*` compatibility re-exports preserving `dist/cli.js`, `dist/mlctl.js`, detached `worker.js` resolution, and `python/mlstack_log.py` discovery.
- [x] Verify: `@mlstack/engine` builds and passes standalone end-to-end detached execution, promotion-port, and sink tests (3/3) without Pi, Evaluate, or any AI SDK; `test/package-boundaries.test.ts` passes with zero cycles across `src/` and `packages/*/src/` and zero forbidden deps; `npm run check` and `npm test` pass (139/139 total: 6 `@mlstack/contracts` + 3 `@mlstack/engine` + 130 root tests, zero skips, including real MLflow tests and detached-worker `promote_require_ci` regression); Sprint 0 replay fixtures (`work/sprint-0/v1.2.0/`, 29/29 SHA-256 hashes, schema 2 → 3 migrations, and `mlctl compare`) match byte for byte.

### Sprint 4 · Evaluate (`@mlstack/evaluate`) (Completed 14 December 2026)

Goal: Separate scientific analysis, comparability checks, statistics, and promotion eligibility from SQLite storage and live Git worktrees so Evaluate can analyze any supplied evidence.

- [x] Extract statistical aggregation, resampling, `probability_of_improvement`, `paired_permutation_p_value`, and comparison calculations from `compare.ts` and `core.ts` into `@mlstack/evaluate` (`packages/evaluate/src/compare.ts`, `types.ts`) operating on portable `ExperimentResult` inputs, keeping `src/compare.ts` as a thin Engine/Git adapter.
- [x] Extract pure diagnostic math and error-slice ranking (`packages/evaluate/src/diagnostics.ts`) and pure promotion eligibility & promotable-group discovery (`packages/evaluate/src/promotion.ts`), preserving Engine's standalone execution and authorized promotion writes without introducing an `engine → evaluate` dependency.
- [x] Separate pure report data construction (`buildReportData` in `packages/evaluate/src/report.ts`) from HTML rendering and file output (`renderStudyReportHtmlFromData`, `renderStudyReportHtml`, `writeStudyReportHtml` in `src/report.ts`), removing direct `Store`/`study-driver` coupling from Evaluate.
- [x] Keep existing statistical outputs characterized (deferring `E1`/`E2`/`R1` to Phase 2) and add standalone JSON-fixture unit tests (`packages/evaluate/test/evaluate.test.ts`, `fixtures/evidence-bundle.json`) plus compatibility re-export checks in `test/package-boundaries.test.ts`.
- [x] Verify: `@mlstack/evaluate` builds with `"types": []` (zero Node built-ins, zero SQLite/Git/Engine/AI deps) and passes 5/5 standalone JSON-fixture tests; `test/package-boundaries.test.ts` passes (`@mlstack/evaluate` → `@mlstack/contracts` only, zero cycles across `src/` and `packages/*/src/`); `npm run check` and `npm test` pass (144/144 total: 6 `@mlstack/contracts` + 3 `@mlstack/engine` + 5 `@mlstack/evaluate` + 130 root tests, zero skips, including real MLflow tests); Sprint 0 replay fixtures (`work/sprint-0/v1.2.0/`, 118/118 SHA-256 hashes, `demo-status.json`, `demo-runs.json`, `demo-compare.json` with `baseline_mean=2.449232`, `candidate_mean=1.746485`, `delta=-0.702747`, `+3/-3` tie-breaker diff, `overnight-status.json`, `overnight-runs.json`, `demo-study.json`, `overnight-study.json`) match byte for byte.

### Sprint 5 · Skills, workflows and integrations (Completed 14 December 2026)

Goal: Decouple portable ML methodology and optional external hosts/adapters from the core runtime.

- [x] Audit bundled `skills/ml-research/` and `profiles/`; separate agent-agnostic ML methodology from MLStack-specific `mlctl` operational instructions; keep skills usable as plain Markdown with zero installation.
- [x] Separate reusable workflow definitions and profile discovery (`workflows/index.ts`, `workflows/profiles.ts`) from Pi command routing, completions (`integrations/pi/workflows.ts`), and host permission enforcement while keeping thin `src/workflows.ts` and `src/profile.ts` compatibility re-exports.
- [x] Move optional external integrations behind explicit boundaries under `integrations/` (`pi/`, `mlflow/`, `trackio/`, `dataset-inspect/`, `memory/`, `helper-python.ts`), keeping Pi's existing tests green while isolating Pi SDK and TypeBox completely out of core packages and non-Pi integrations.
- [x] Verify: `skills/` and `workflows/` validate standalone (`test/skills-workflows-standalone.test.ts`); `test/package-boundaries.test.ts` enforces zero cycles across `src/`, `workflows/`, `integrations/`, and `packages/*/src/` plus Pi/TypeBox isolation; core packages (`@mlstack/contracts`, `@mlstack/engine`, `@mlstack/evaluate`) build and test independently with zero Pi/TypeBox/MLflow/Trackio runtime requirements; `npm run check` and `npm test` pass (147/147 total: 6 `@mlstack/contracts` + 3 `@mlstack/engine` + 5 `@mlstack/evaluate` + 133 root tests, zero skips, including real MLflow tests); Sprint 0 replay fixtures (`work/sprint-0/v1.2.0/`, 118/118 SHA-256 hashes, `demo-status.json`, `demo-runs.json`, `demo-study.json`, `demo-compare.json`, `overnight-status.json`, `overnight-runs.json`, `overnight-study.json`) match byte for byte.

### Sprint 6 · Autonomy (`@mlstack/autonomy`) and CLI consolidation (`@mlstack/cli`) (Completed 14 December 2026)

Goal: Separate deterministic research orchestration from agents behind an `AgentAdapter` interface, and establish `mlctl` as the single canonical operational CLI.

- [x] Extract the context-resetting iteration loop, state packet assembly (`buildStudyStatePacket`), prompt rendering (`renderFreshTurnPrompt`), unlock review formatting (`formatUnlockReviewPrompt`), and Engine/Evaluate analysis adapters (`buildRunTree`, `compareRunsStatistical`, `runMutableDiffVsParent`) from `src/study-driver.ts` and `src/compare.ts` into `@mlstack/autonomy` (`packages/autonomy/`), preserving thin `src/study-driver.ts` / `src/compare.ts` compatibility re-exports and updating `integrations/pi/terminal-ui.ts` to import from `@mlstack/autonomy`.
- [x] Isolate prescriptive search heuristics (`A1`) behind a pluggable `SearchStrategy` interface (`defaultSearchStrategy` preserving byte-identical v1.2 guidance, plus `nullSearchStrategy` for disabling or independent benchmarking).
- [x] Define the minimal `AgentAdapter` interface (`{ worktreeDir, statePacket, prompt, permissions, timeout } → { summary, proposedRunSpec?, status, transcriptRef }`) and `runAutonomousStudyWithAdapter`, verified end-to-end with a deterministic mock agent (`packages/autonomy/test/autonomy.test.ts`, 3/3 passing without Pi/TypeBox/MLflow).
- [x] Establish `mlctl` as the single canonical operational CLI inside `@mlstack/cli` (`packages/cli/src/operations.ts`, `mlctl.ts`, `report.ts`, `extensions.ts`) calling only public package APIs (zero Pi/TypeBox deps), and consolidate overlapping operational commands between `cli.ts` and `mlctl.ts` behind one shared implementation while preserving documented command, exit-code, confirmation, and JSON contracts (`dist/mlctl.js` and `dist/cli.js`).
- [x] Verify: `@mlstack/autonomy` (3/3) and `@mlstack/cli` (2/2) build and pass standalone tests; `test/package-boundaries.test.ts` passes with zero cycles and full compatibility re-export checks; `npm run check` and `npm test` pass (**152/152 total**: 6 `@mlstack/contracts` + 3 `@mlstack/engine` + 5 `@mlstack/evaluate` + 3 `@mlstack/autonomy` + 2 `@mlstack/cli` + 133 root tests, 0 skips, including real MLflow tests); Sprint 0 replay fixtures (`work/sprint-0/v1.2.0/`, 118/118 SHA-256 hashes, `demo-status.json`, `demo-runs.json`, `demo-study.json`, `demo-compare.json`, `overnight-status.json`, `overnight-runs.json`, `overnight-study.json`) match byte for byte.

### Sprint 7 · Integration, independent installation and Phase 1 sign-off (Completed 14 December 2026)

Goal: Prove every package works independently and together before unfreezing feature development.

- [x] Run independent build/type-check/test checks for `@mlstack/contracts` (6/6), `@mlstack/engine` (3/3), `@mlstack/evaluate` (5/5), `@mlstack/autonomy` (3/3), `@mlstack/cli` (2/2), and standalone `skills/` + `workflows/` (2/2) — all passing with zero skips and zero external/Pi coupling in core packages.
- [x] Verify zero circular package or module dependencies (`test/package-boundaries.test.ts`, 4/4), sync workspace dependency entries in `package-lock.json` (zero external dependency changes), and enforce workspace links, package boundaries, cycle checks, and standalone skills checks in `.github/workflows/ci.yml`.
- [x] Run fresh-checkout clean install (`git archive HEAD` → `npm ci --ignore-scripts --offline` → `npm ls --workspaces --depth=0` → `npm run check` → `npm test`: **152/152 passing, 0 skips** including real MLflow tests), end-to-end CPU PyTorch experiment (`npm run demo`: `val_accuracy` `0.484375` → `0.71875`, `delta=+0.234375`, scoped memory & research recovery verified), and offline replay of both Sprint 0 GPU studies (`work/sprint-0/v1.2.0/`, 118/118 SHA-256 hashes, all 7 JSON outputs byte-for-byte identical, and schema 2 → 3 migrations verified on disposable copies).
- [x] Audited `src/` compatibility re-exports (zero leftover Sprint 6 TODOs or stale shims; all remaining `src/*` files are thin compatibility re-exports or detached worker/sink entry points) and synced `README.md`, `AGENTS.md`, and `packages/README.md` with the modular layout.

### Sprint 7.1 · Phase 1 stabilization & review fixes (Completed 14 December 2026)

- [x] **P0 Approval source coverage:** Added `.mjs`, `.cjs`, `.mts`, `.cts`, `.tsx`, `.jsx` to `sourceExtensions` and auto-included project-local scripts referenced in `spec.command` / `spec.eval_command` in `packages/engine/src/provenance.ts` so post-approval edits invalidate `assertApproval()`.
- [x] **P1 `mlctl` detached worker comparator wiring:** Registered `./src/supervisor.js` in `mlctl.ts` so detached workers launched via `dist/mlctl.js run launch` load the statistical comparator, verified end-to-end with both improving (promoted) and noisy (rejected) 5-seed `promote_require_ci` candidates.
- [x] **P1/P2 Permission, legacy CLI & orphan-cancel guards:** Enforced mode-derived `allow_execution` and fail-closed rejection of contradictory `AgentAdapterPermissions` in `packages/autonomy/src/loop.ts`; preserved v1.2 non-autonomous `cli.ts propose` semantics via `opProposeRun(..., { autonomousMode: false })`; made `opCancelRun({ orphan: true })` fail closed when `confirm` is omitted.
- [x] **P2 Canonical promotion port & standalone Engine packaging:** Added `registerPromotionEvaluator` in `@mlstack/engine` delegating production promotion eligibility to `@mlstack/evaluate`'s `evaluatePromotionEligibility` (with parity test); bundled `packages/engine/python/mlstack_log.py` and verified isolated packed `@mlstack/engine` installs with a real Python `from mlstack_log import log` run.
- [x] **Verify:** `npm run check` and `npm test` pass (**157/157 total**: 6 `@mlstack/contracts` + 4 `@mlstack/engine` + 5 `@mlstack/evaluate` + 5 `@mlstack/autonomy` + 3 `@mlstack/cli` + 134 root tests, 0 skips).

---

## Phase 2 · Product capabilities, behavioral fixes & validation (starts after Sprint 7)

### Sprint 8 · Behavioral correctness & evaluation rigor (Completed 14 December 2026)

- [x] Fix recorded Sprint 0 behavioral issues with dedicated regression tests: `E1` (`promote_require_ci` fails closed when `n < 5` across `@mlstack/evaluate` and `@mlstack/engine`), `E2` (`split_digest` mismatch fails comparability; additive `comparability_tier`: `strict_matched` | `label_matched_budget_differs` | `unmatched` + step/seed/holdout warnings), `A1` (dead-branch detection requires `>= 2` failed/regressed children, `0` improved children, and excludes `best_run` ancestors), `A2` (additive `budget_summary` reconciliation block on `budget_exhausted` without silent promotion), `R1` (epoch-separated HTML report trajectory and Pareto charts), `I1` (fail-fast exit 2 in `scripts/agent-eval.ts` and `scripts/skill-eval.ts` when `MLSTACK_LIVE_MODEL`/`--model` is omitted), and `C1` (`AutonomousStudyConfig.max_concurrent_runs` validation + `effective_max_concurrent_runs: 1` surfacing with note when `> 1`).
- [x] Add explicit evidence provenance classifications (`reported` | `imported` | `managed` | `reproduced`) cleanly compatible with existing `Run.kind` (`managed` | `imported`), plus external-experiment import/validation in `@mlstack/contracts` (`validateExternalExperimentImport`, `externalImportToRunRecord`), `@mlstack/evaluate` (`validateExternalExperimentResult`, provenance warnings, blocking `reported` promotions), `@mlstack/engine` (`importExternalRun`), and `@mlstack/cli` (`mlctl run import`).
- [x] Add additive contract & Engine support for `job_kind` (`train` | `eval` | `train_eval`) and first-class immutable `checkpoint_ref` artifacts (`{ run_id, step, path, sha256 }`, atomic `saveCheckpoint`, `verifyCheckpointRef`, `checkpoint_saved` event, and `'checkpoint'` role in `CapturedFile` / `EvidenceRef`).
- [x] **Verify:** `npm run check` and `npm test` pass (**167/167 total**: `8` `@mlstack/contracts` + `5` `@mlstack/engine` + `7` `@mlstack/evaluate` + `6` `@mlstack/autonomy` + `5` `@mlstack/cli` + `136` root tests, 0 skips, zero live model calls, including real MLflow tests, AST boundary/cycle checks, and disposable Sprint 0 replay-fixture regressions).

### Sprint 9 · Frictionless onboarding & real-repo validation (Completed 14 December 2026)

- [x] Delivered 5 standalone portable Markdown skills (`skills/ml-onboard/`, `skills/ml-design/`, `skills/ml-debug/`, `skills/ml-evaluate/`, `skills/ml-review/`) covering all 3 repo archetypes (new, organized existing, messy existing) while preserving `skills/ml-research/SKILL.md` as a compatibility router, wired into `workflows/index.ts` and validated standalone + against Pi's read allowlist (`test/skills-workflows-standalone.test.ts`).
- [x] Implemented progressive zero-edit adoption ("5-minute first run") in `@mlstack/contracts` (`RunSpec.metrics_regex`), `@mlstack/engine` (`extractMetricsFromLogs`, regex fallback in `ingest`/`readLiveMetrics`, and clean `not_available` log-only capture with stdout/stderr/artifacts preserved), and `@mlstack/cli` (`mlctl run propose --command-json ... --metrics-regex ...`), preserving byte-identical `executionDigest` when optional fields are omitted.
- [x] Implemented the deterministic **Study Contract readiness checklist** (`evaluateStudyReadiness` in `@mlstack/engine`, exposed via `mlctl study readiness <study_id> --json`) validating study status, contract presence, verified non-`reported` baseline, commands, non-overlapping verified `immutable_paths`/`mutable_paths`, budgets, structured metrics step-up gate, concurrency (`effective_max_concurrent_runs`), and approval state across `blocked`, `partially_ready`, and `ready` outcomes.
- [x] Validated onboarding, progressive adoption, readiness gating, provenance separation, and multi-seed statistical evaluation across 3 genuinely different offline local benchmark repos (`test/sprint9-repo-validation.test.ts`: char-level language model / new repo, synthetic vision classifier / organized existing repo with 5-seed CI comparison, and LoRA adapter fine-tuning / messy existing repo with `reported` provenance blocking).
- [x] **Verify:** `npm run check` and `npm test` pass (**174/174 total**: `9` `@mlstack/contracts` + `7` `@mlstack/engine` + `7` `@mlstack/evaluate` + `6` `@mlstack/autonomy` + `6` `@mlstack/cli` + `139` root tests, 0 skips, 0 live model calls, 0 import cycles).

### Sprint 10 · Antigravity ACP adapter & single-agent multi-GPU Auto Mode (Completed 15 December 2026)

- [x] Implemented `integrations/agents/antigravity/` (`discovery.ts`, `permissions.ts`, `protocol.ts`, `adapter.ts`, `index.ts`) behind `AgentAdapter` with deterministic binary discovery + explicit `executablePath` override, JSON-RPC 2.0 stdio ACP client (`initialize`, `session/new`, `session/prompt`, `session/update`, `session/request_permission`, `session/cancel`), streaming thoughts/tool calls, fail-closed host permission enforcement, cancellation/timeout, fresh per-turn sessions, JSONL transcripts, and offline mock-ACP tests (`test/antigravity-acp.test.ts`).
- [x] Implemented the local **multi-GPU/CPU slot scheduler** in `@mlstack/engine` (`packages/engine/src/scheduler.ts`) activating `AutonomousStudyConfig.max_concurrent_runs`, `Job.device_ids`, and `Job.lease` for `CUDA_VISIBLE_DEVICES` allocation, heartbeat lease renewal & release, parallel isolated worktrees, standalone mid-training `eval` jobs (`job_kind: 'eval'` + immutable `checkpoint_ref`) on separate GPUs without interrupting live training, CPU-slot fallback, and deterministic `MLSTACK_GPU_IDS` override; updated `resolveStudyConcurrency` and `evaluateStudyReadiness` to reflect live slot capacity.
- [x] Wired single-agent event-driven Auto Mode in `@mlstack/autonomy` (`runAutoModeStudy` in `packages/autonomy/src/auto-mode.ts` waking on free slots / run finish / `checkpoint_saved` events and dispatching 1..K jobs), durable `Pause → Steer → Resume` (`pauseStudy`, `steerStudy`, `consumeSteeringNotes`, steering injection in `StudyStatePacket`), morning-after decision report + reviewable Git patch (`buildDecisionReport` / `writeDecisionReport`), and safe TTY-confirmed `mlctl study apply <study_id> --run <run_id>` creating `mlstack/apply-<run_id>` from `study.base_ref` while leaving `main` untouched.
- [x] **Verify:** End-to-end offline integration suite (`test/sprint10-auto-mode.test.ts` + `test/antigravity-acp.test.ts`) plus `npm run check` and `npm test` pass (**180/180 total**: `9` `@mlstack/contracts` + `8` `@mlstack/engine` + `7` `@mlstack/evaluate` + `6` `@mlstack/autonomy` + `6` `@mlstack/cli` + `144` root tests, 0 skips, 0 live model calls, 0 import cycles); `integrations/pi/` remains isolated and untouched as an optional backup.

### Sprint 10.1 · Phase 2 hardening & review fixes (Completed 15 December 2026)

- [x] **P0 ACP & Auto Mode safety:** Hardened `integrations/agents/antigravity/` (`realpathSync` + per-segment `lstatSync` symlink rejection, full path-key extraction, destructive-kind precedence, `immutable_paths` before `plan` rules, `allow_always` refusal, `fs`/`terminal: false` capability advertisement, `null`/EPIPE/deduplicated `close()` guards, `isFile()+X_OK` discovery) and isolated per-turn scratch worktrees in `runAutoModeStudy` so direct agent edits propagate to candidate worktrees without ever touching `main`.
- [x] **P0/P1 Engine & Evaluate hardening:** Enforced project-root containment, `0o400` permissions, `run_id` traversal rejection, and streaming copy/hash in `saveCheckpoint`/`verifyCheckpointRef` + in-place checkpoint capture; fixed `applyStudyRunToBranch` rollback order, `--binary`, `--no-verify`, and checked-out branch refusal; enforced `requestedDeviceIds` slot caps, dead-worker lease release, and CPU-mode GPU hiding (`CUDA_VISIBLE_DEVICES=""` + `/dev/nvidia*` skip); excluded standalone `job_kind=eval` runs from promotion/decision reports and pinned their `checkpoint_ref.run_id` in `retention.ts`; fixed `readLiveMetrics` `metrics_regex` fallback + ReDoS/capture validation; fixed `evaluateStudyReadiness` (`study.base_ref` hashing, epoch check, explicit `approved`/`can_start_auto_mode`) and `buildDecisionReport` (cross-epoch & regression guards); fixed Auto Mode spin-loop, steering retention on failure, busy checkpoint queuing, and `auto_mode.*` event persistence; added `slot_pool` to `status`/`study show` and `mlctl checkpoint save`.
- [x] **Verify:** `npm run check` and `npm test` pass (**184/184 total**: `9` `@mlstack/contracts` + `8` `@mlstack/engine` + `7` `@mlstack/evaluate` + `6` `@mlstack/autonomy` + `6` `@mlstack/cli` + `148` root tests including `test/sprint10-hardening.test.ts`, 0 skips, 0 live model calls, 0 import cycles).

### Sprint 11 · Thin ML Workbench UI (Web App First) (Completed 15 December 2026)

- [x] Built `apps/workbench/` (`@mlstack/workbench`: React 19 + Vite 6 + TypeScript frontend isolated from core zero-dep packages, plus pure `node:http`/SSE backend under `apps/workbench/server/` wired into `mlctl ui [--port <n>] [--host <addr>] [--project <dir>] [--mock-acp]`) strictly as a stateless client of SQLite WAL (`@mlstack/cli` operations, `@mlstack/engine`, `@mlstack/evaluate`, `@mlstack/autonomy`, and `integrations/agents/antigravity/`).
- [x] Enforced localhost-only binding (`127.0.0.1`), DNS-rebinding `Host` header validation, per-launch random CSRF session token (`X-MLStack-Token` injected into `index.html`, never exposed on unauthenticated JSON endpoints), and explicit human-confirmation modals (`confirmed: true`) on `Approve Study`, `Approve Unlock`, and `Apply Change`.
- [x] Implemented all core screens/controls: Interactive Antigravity ACP chat + Onboarding quick-prompts (with host-enforced `discuss`/`plan`/`act` mode badges and automatic offline mock ACP fallback), Study Contract Readiness & Approval card, Auto Mode control bar (`Start`/`Stop`, `Pause → Steer → Resume`, live GPU/CPU `slot_pool` occupancy & leases), epoch-separated metric trajectory + Pareto frontier SVG charts + live GPU/job telemetry strip + Experiment Lineage Tree, and Evidence/Diff/Logs Inspector + Morning-After Decision Report + explicit branch-only **Apply Change** (`mlstack/apply-<run_id>`, leaving `main` untouched).
- [x] **Verify:** Offline API/SSE/security/`mlctl ui` integration suite (`test/sprint11-workbench.test.ts`, 4/4), package boundary & cycle checks (`test/package-boundaries.test.ts`), `npm ls --workspaces --depth=0`, `npm run check`, and `npm test` pass (**188/188 total**: `9` `@mlstack/contracts` + `8` `@mlstack/engine` + `7` `@mlstack/evaluate` + `6` `@mlstack/autonomy` + `6` `@mlstack/cli` + `152` root tests, 0 failures, 0 skips, 0 live model calls, 0 import cycles).

### Sprint 11.1 · Workbench & ACP hardening (Completed 15 December 2026)

- [x] **Interactive transcript boundary & bounded failure sanitization:** Added `AgentTurnRequest.persistTranscript` in `@mlstack/autonomy` and enforced zero repository transcript writes in `AntigravityAcpAdapter` for interactive chat turns (`completed`, `proposed`, `paused`, `failed`, `timeout`, `cancelled`, and client disconnect) and all `discuss` turns, leaving autonomous evidence separate and pre-existing `.mlstack/transcripts/*.jsonl` files untouched. Hardened `apps/workbench/server/sanitize.ts`, `http.ts`, and `auto-mode-controller.ts` to strip hidden `thought` reasoning, raw `tool_call.input`, raw `tool_result.output`, raw `status.detail`, and `transcriptRef`, and to replace failed/timeout/cancelled ACP `result.summary` and thrown adapter/Auto Mode errors with bounded app-owned failure messages so raw RPC errors and subprocess stderr never leak into public UI responses or SSE events while safe visible replies are preserved.
- [x] **Fail-closed chat study context & separated creation vs persisted autonomous config validation:** Separated pure creation-input validation (`validateAutonomousStudyConfig`, rejecting persisted-only digest/approval fields) from pure persisted config validation (`validatePersistedAutonomousStudyConfig`, reusing shared common execution validation) in `@mlstack/engine`, added explicit field-by-field `validateWatchdogConfig` (all 12 `WatchdogConfig` members: booleans, `heartbeat_interval_ms` 2000–5000 integer, `startup_grace_sec` 0–604800, `idle_window_sec` >0–604800, `flatline_steps` 0 or >=4 integer, `prune_after_fraction` `(0, 1]`, `prune_margin_fraction` `>= 0`, `baseline_prune_align` `'step' | 'wall_time'`, finite `asha_rungs` fractions strictly in `(0, 1)` with `[]` allowed, unknown-key rejection) and `validateSandboxConfig` (unknown-key & control-char rejection), enforced required 64-hex SHA-256 `immutable_digest`, required nullable ISO-8601 `approved_at`, required nullable 64-hex `approval_digest`, and draft/approved nullability pairing on persisted configs (verified compatible with Sprint 0 historical studies), and wired `validatePersistedAutonomousStudyConfig` into `apps/workbench/server/http.ts` (`POST /api/chat/turn`) before packet construction and ACP invocation while preserving legitimate creation, valid draft/approved autonomous studies, interactive studies (`mode: 'interactive'`, `config: null`), and explicit no-study onboarding when `study_id` is omitted or `null`.
- [x] **Strictly read-only decision preview & GET:** Added read-only `buildDecisionReportPreview` in `@mlstack/autonomy` (defaulting `buildDecisionReport` to `writePatch: false`) and switched `GET /api/studies/:id/decision` to `Store(..., { readOnly: true })` so page loads and refreshes compute diffs in memory without writing `.mlstack/studies/*.patch` or mutating `ledger.db`; preserved explicit CLI `mlctl study decision` export (`writeDecisionReport`) and `mlctl study apply`.
- [x] **TOCTOU-bound approvals, canonical branch & CAS-only rollback, lossless preview & scrollable modal:** Hardened `packages/engine/src/study.ts` (`prepareStudyApproval`, `approveAutonomousStudy`, `prepareStudyUnlockApproval`, `approveStudyUnlock`, `prepareStudyRunApply`, `applyStudyRunToBranch`), `packages/cli/src/operations.ts`, and `apps/workbench/server/approvals.ts` to bind complete pre-unlock configuration (`studyApprovalDigest`), prior approval (`approved_at`, `approval_digest`), `protocol_epoch`, `root_run_id`, pinned `base_ref_sha` / `run_branch_sha`, and patch SHA-256 across the human wait; required the canonical direct study branch (`refs/heads/mlstack/study-<id>-base`) on unlock and rejected checked-out targets in any main or linked Git worktree both at preparation and immediately before ref update (failing closed if Git worktree/HEAD inspection fails); removed the unconditional `git branch -f` fallback on unlock rollback CAS failure so concurrent commits are preserved and an explicit reconciliation error carrying the original `cause` is surfaced; enforced lossless UTF-8 decoding with exact byte-roundtrip verification (`TextDecoder(..., { fatal: true, ignoreBOM: true })` + byte equality) in `prepareUnlock` returning HTTP 409 before issuing any challenge on invalid UTF-8 (including raw `0xff`); removed the 64 KiB unlock preview truncation up to Engine's 4 MiB limit; updated `ReadinessCard.tsx`, `ConfirmModal.tsx`, and `styles.css` to display exact command arrays/limits inside a scrollable `.modal-body` with pinned reachable `.modal-actions` on narrow/short viewports while preserving CLI callers.
- [x] **Scoped UI state, SSE isolation, idempotent run selection, owner-matched evidence & race guards:** Added tab (`client_id`) and `study` scoping on `GET /api/events/stream`, separated Auto Mode turn events onto `auto_mode_turn_event`, isolated chat messages/drafts/live turn events and steering drafts per study in `apps/workbench/src/state.ts` + `App.tsx`, added monotonic `AsyncEpochGuard` checks discarding stale study/run/approval async results on navigation, made re-selecting the currently selected lineage node strictly idempotent via `applyRunSelectionChange` (for both in-flight and resolved runs, preventing stuck loading states), auto-dismissed open approval modals on study change, retained failed steering notes in place, and made `App.tsx` + `EvidenceAndDecision.tsx` render run `diff`/`logs` strictly when the evidence owner matches `(selectedStudyId, selectedRunId)` with synchronous clearing on selection change and explicit loading/error states.
- [x] **Paused vs running status, busy-slot `waitOnPause`, post-await abort & steering transaction safety:** Fixed `AutoModeController` (`state`, `running`, `paused`, `stopping`, `loop_active`) reconciled against live `study.status` and `resolveAutoModeDisplay` so paused Auto Mode reports `Auto Mode Paused` (`running: false`); routed refreshed paused packets during busy-slot waits (`awaiting_active_run`) back through the pause / `waitOnPause` loop; rechecked `signal.aborted` and active study status after awaited checkpoint callbacks and before `wake`, scratch worktree creation, `turn_started`, adapter invocation, and dispatch; checked active study status inside `consumeSteeringNotes`'s SQLite transaction; added `POST /api/chat/cancel` + disconnect abort + abort-aware `MockAntigravityAcpAdapter`; kept detached training jobs independent of Auto Mode pause/stop and interactive chat cancellation.
- [x] **Independent Astra sign-off.** Cleared `66cb311` for Sprint 12 after 25/25 focused Engine and Workbench tests passed. Invalid ASHA rungs, invalid OOM flags, missing or malformed immutable digests and invalid approval timestamps all returned HTTP 500 with zero ACP calls. Checks covered drafts and an approved study generated by Sprint 0 code (`f6b8245`). Valid historical studies, interactive studies and onboarding still worked. The independent review did not repeat the full suite.
- **Offline verification evidence (15 December 2026):**
  - `packages/engine/test/engine.test.ts` (10/10): standalone Engine suite including unlock rollback CAS preservation of concurrent third commits with explicit reconciliation error + original `cause`, normal CAS rollback preserving `oldBaseSha` and branch integrity, canonical study branch & non-symref validation, main and linked worktree checkout rejection before and after preparation (and immediately before ref change inside transaction) with untouched HEAD/index/files, fail-closed worktree inspection, clean unlock, and separated `validateAutonomousStudyConfig` / `validatePersistedAutonomousStudyConfig` / `validateWatchdogConfig` / `validateSandboxConfig` checks across all 12 `WatchdogConfig` fields, creation rejection of persisted fields, valid draft/approved/historical configs, and malformed digest/approval cases.
  - `test/sprint11-hardening.test.ts` (6/6): fake ACP `completed`/`paused`/`failed`/`cancelled` zero-transcript & SSE sanitization checks, fail-closed study context, read-only decision preview vs CLI export, stale/mismatched/expired/replayed approvals, paused-vs-running & no-dispatch-after-stop & detached job independence, and tab/study SSE isolation + UI state guards.
  - `test/sprint11-remediation.test.ts` (5/5): unlock pre-unlock config (`command_template`, `eval_command_template`, budgets) & prior-approval binding inside Engine txn + linked-worktree HTTP 409 before/after prepare + CLI caller preservation + pinned-commit apply check; full persisted autonomous config corruption rejection before packet construction and ACP with zero adapter calls across disposable spy HTTP tests including `watchdogs: { asha_rungs: 'oops' }`, `watchdogs: { oom_enabled: 'no' }`, missing `immutable_digest`, `immutable_digest: 'oops'`, `approved_at: 123`, plus bad watchdog ranges/types/enums/rungs, unknown watchdog/sandbox fields, sandbox control chars, empty sinks, missing/malformed/half-approved `approved_at`/`approval_digest`, and `config: null`/commands/budgets/protocol/paths while retaining valid draft, approved, interactive `config: null`, and onboarding controls; synthetic private markers in crashed subprocess stderr, RPC error, and thrown adapter exception bounded out of HTTP/SSE responses alongside real offline fake ACP `proposed`, `timeout` (1s), and HTTP socket `disconnect` outcomes; busy-slot `waitOnPause` pause/steer/resume, top-of-loop checkpoint-callback abort with zero post-abort `wake`/`turn_started`/adapter/steering-consumption, and direct `consumeSteeringNotes` transaction status checks; real React 19 SSR (`vite.ssrLoadModule` + `react-dom/server` `renderToStaticMarkup`) verification of `ReadinessCard` + `ConfirmModal` + `styles.css` (full commands/limits/sandbox, untruncated >64 KiB unlock patch tail, fail-closed disabled confirmation when truncated, 409 on >4 MiB patch, 409 before challenge issuance on lossy UTF-8 `0xff` and truncated UTF-8 with exact byte roundtrip on valid multibyte UTF-8 previews, scrollable `.modal-body` + pinned `.modal-actions` narrow/short viewport CSS invariants), `App.tsx` SSR load + idempotent same-run lineage selection (in-flight and resolved), and `EvidenceAndDecision` (owner-matched `diff`/`logs` never showing Run A under Run B, plus loading/error/clearing/race coverage).
  - `test/sprint11-workbench.test.ts` (4/4), `test/package-boundaries.test.ts` (4/4), `npm run check`, `npm test`, and `git diff --check` pass (**201/201 total**: `9` `@mlstack/contracts` + `10` `@mlstack/engine` + `7` `@mlstack/evaluate` + `6` `@mlstack/autonomy` + `6` `@mlstack/cli` + `163` root tests, 0 failures, 0 skips, 0 live model calls, 0 import cycles).
  - The first full run encountered a temporary-directory cleanup error (`ENOTEMPTY`) in `v12-upgrades.test.ts`. The full rerun passed. The cause of the intermittent cleanup failure remains unverified.
- **Remaining limitations & follow-ups (carried into Sprints 12–17):** CLI unlock preview parity (`mlctl study approve-unlock` / `formatUnlockReviewPrompt` still defaults to a 4000-byte tail preview and does not yet enforce full untruncated lossless UTF-8 preview parity with the Workbench UI — tracked as a follow-up outside Sprint 11.1 scope); React component checks verify static SSR rendered output (`renderToStaticMarkup`), CSS layout invariants, and pure state reducers rather than live headless-browser DOM/EventSource click-through automation (deferred to Sprints 12 and 17); server-prepared approval challenges are stored in memory per server process (restarting `mlctl ui` invalidates pending modals and requires fresh review); interactive chat history remains in-memory in the current single-project UI until private storage and multi-repository routing land in Sprint 13; real live Antigravity ACP provider runs remain opt-in; pre-existing `.mlstack/transcripts/*.jsonl` files from earlier versions are preserved untouched on disk.

---

## Conversation-first workbench

**First release scope · 15 December 2026 (Cutover completed 17 December 2026).** Ship a T3 Code-style workspace in the existing Linux web app. Version A is the selected design and is now the default at `/`; Classic UI remains selectable at `?ui=classic` for one transition release. Users can switch between several local repositories in one workbench and reopen their conversations after a restart. Keep chat history in private local application storage, outside every repository and its experiment ledger.

### User workflow

1. Launch `mlctl ui` with the existing project flag. Open another local repository from the sidebar without restarting the first. Show the path when names collide. An invalid path gets a correction action. An uninitialized repository gets onboarding and an explicit setup action.
2. Expand **Project → Study → Thread**. Start a conversation before creating a study, or open several threads that share one study’s evidence. Switching projects restores the last thread and draft. Jobs continue in their original project. A background indicator shows activity and pending decisions without inserting messages into the open thread.
3. Keep the conversation central, with a bottom composer and visible mode, agent and connection state. Distinguish a real connection, mock mode, reconnecting and failed initialization. Support thread search, new threads, keyboard navigation, dark and light themes, and a collapsible sidebar.
4. Open **Experiments** in one click. Resize the right panel or expand it to the workspace. Use a full-width view on small screens. Closing it restores the conversation and focus. A link to a run selects that exact run.
5. Review a short readiness checklist in chat. Open the full contract for the goal, evaluation protocol, mutable paths, limits and blockers. Approve and start separately. During Auto Mode, show progress, CPU or GPU occupancy and Pause. Explain what continues while paused. Allow steering, resume and stop. Give individual run cancellation a distinct action.
6. Return to a short morning summary with provenance, caveats and links to comparisons, logs and the candidate patch. Clearly distinguish the inspected and recommended runs. Show the exact project, study, candidate and destination branch before applying. Report the actual branch and commit on success. Leave main untouched.

### Reuse and migration boundaries

| Area | Reuse | Change for the first release |
| --- | --- | --- |
| Browser | React 19, Vite, `apps/workbench/src` | Replace the dashboard with Version A. Evaluate assistant-ui as a rendering layer over MLStack state. Keep credentials, execution and approvals on the host. |
| Local server | `apps/workbench/server/http.ts`, Node HTTP, SSE, localhost binding, Host checks and per-launch token | Replace the single captured root and global event audience with explicit project contexts and scoped subscriptions. |
| Agent | `integrations/agents/antigravity`, existing permission checks, cancellation and mock adapter | Add interactive thread continuity and connection diagnostics. Preserve fresh context per autonomous turn. Keep Pi isolated, its SDK pin and dependency overrides intact. Codex stays in Phase 3. |
| Experiments | Engine, Evaluate, Autonomy, CLI operations and existing per-repo ledgers | Add project routing and connect missing UI controls. Preserve readable ledger schemas 2 and 3, replay fixtures, approvals, jobs, evidence hashes and run IDs. No experiment data conversion is planned. |
| Chat | Existing turn events and study state packets | Add private, app-owned history with independent versioning. Current React messages are transient; Sprint 11.1 prevents interactive workbench ACP turns from writing repository transcripts while keeping autonomous turn transcripts separate, and any pre-existing `.mlstack/transcripts/*.jsonl` files from earlier runs are left untouched rather than migrated or backfilled. Never import native agent sessions automatically. |

### Project and API migration

- **Registration.** Retain `mlctl ui --project <dir>` as the initial project. Use a deliberate local user action to register another root. Canonicalize and validate it, reject symlinks, ambiguous paths and duplicate registrations, and assign an opaque project ID. Only registered roots can serve requests. Keep missing projects offline. Require explicit relinking if ownership of a path changes. Never attach old history to a replacement checkout by name alone.
- **Routing.** Proposed endpoints are `/api/projects` for registration and listing, with existing study, run, chat and event routes under `/api/projects/:projectId/…`. Keep legacy unscoped routes bound to the original launch root throughout migration. Resolve the project once per request. Never use whichever project a browser tab last selected. Verify the study, thread, run and job belong to the requested context before reads and mutations.
- **Isolation.** Bind each store, working directory, agent turn, patch read, event audience and Auto Mode controller to its project. The current controller keys sessions by study ID. Give each project its own controller or use composite keys. Coordinate reservations for shared physical GPUs across projects before permitting concurrent scheduling. Until safe coordination is verified, queue conflicting launches with a visible reason.
- **Events.** Include project, study, source and applicable thread, turn and run IDs. Keep ledger cursors per project and chat ordering per turn. Reconnect from the correct cursor, deduplicate events and refresh canonical state after gaps. Discard stale responses after navigation. Closing the chat view must never send a stop command.
- **Approvals.** Keep pending decisions with their originating project. Dismiss an open confirmation on navigation and require fresh review when returning. Revalidate permission mode, source digest, config, command or patch and target identity at execution time. Never replay a refusal, retry a launch automatically or treat a mode change as approval.

### Private storage and interactive context

The proposed Linux location is `$XDG_STATE_HOME/mlstack/workbench.sqlite`, falling back to `~/.local/state/mlstack/workbench.sqlite`. Use a server-owned SQLite database with a private directory (0700) and files (0600), including journal files. Reject unsafe or in-repository locations. On storage failure, surface the issue and offer a clearly marked temporary session. Never fall back to writing chats into the project.

| Record | Stored information |
| --- | --- |
| Projects | Stable ID, validated root, identity check, display name and last active thread |
| Threads | ID, project ID, optional study ID for onboarding, title, timestamps and archive state |
| Turns and messages | Thread ID, client request ID, sequence, role, visible text, mode, safe tool summaries, evidence references and completion state |
| Local preferences | Theme, panel widths and scoped drafts. Keep separate from study configuration. |

- Initialize a versioned schema transactionally. Back up before later schema upgrades, reject unknown newer versions and test recovery. Enforce foreign keys and unique request IDs. Mark interrupted turns explicitly on restart. Restoring a transcript must never rerun a command, resume a provider session implicitly or resubmit a prompt.
- Keep chat bookkeeping separate from agent tools. Preserve zero database mutations, file writes and approval prompts from Discuss turns. Keep Discuss content in memory during the turn and provide an explicit user-initiated save outside the read-only operation. Make unsaved state visible. Test this boundary before enabling automatic persistence in any mode.
- Store only user-visible content. Exclude credentials, session tokens, hidden reasoning and raw tool payloads. Limit transcript access to the local workbench session. Provide clear-history and forget-project controls with distinct confirmation and effects. Neither operation deletes a repository or ledger. Block forgetting a project with active work until it is settled.
- A saved transcript and agent context have separate lifecycles. First use a bounded selection of that thread’s visible messages plus current study state for interactive follow-ups. Keep prior text untrusted. Do not forward unrelated threads, prior approval authority or hidden events. Use native continuity only after capability and permission checks. Keep automated study turns independent.

### Delivery checklist

Each sprint ends with a testable increment. Keep the existing UI selectable until the release checks pass.

- [x] **Sprint 12 — Chat integration.** Implemented and verified offline on 16 December 2026. The current panel remains the default. See Sprint 12.1 for follow-up fixes.
- [x] **Sprint 13 — Multi-project server and private history.** Implemented the scoped server and minimal project and thread controls. See [validation and limits](#sprint-13-implementation-and-verification). Independent sign-off remains pending.
- [x] **Sprint 14 — Version A workspace.** Implemented the opt-in workspace and verified project switching, draft recovery and scoped evidence offline. See [validation](#sprint-14-implementation-and-verification).
- [x] **Sprint 15 — Experiment inspector.** Implemented and verified offline and in headless Chromium on 16 December 2026. See [validation and limits](#sprint-15-implementation-and-verification). Both streaming and final-only runs render honestly; classic UI remains the default.
- [x] **Sprint 16 — Supervision and review.** Implemented and verified offline and in headless Chromium on 17 December 2026. See [validation and limits](#sprint-16-implementation-and-verification) and the [implementation handoff](docs/sprint-16-handoff.md). Connected chat readiness checklist, full contract view, bound unlock approval/rejection, Auto Mode supervision, individual run cancellation, project+study scoped steering notes, morning summary, and branch-only candidate apply (`main` untouched). Classic UI remains the default.
- [x] **Sprint 17 — Cutover.** Qualified and cut over on 17 December 2026. See [qualification, rollback and limits](#sprint-17-implementation-and-verification). Exercised the complete workflow, resilience matrix, and rollback validation on disposable local repositories (`--mock-acp`, isolated `XDG_STATE_HOME`) in both automated suites and headless Chromium before switching the default to Version A (`/`), while keeping Classic selectable at `?ui=classic` for one transition release.

### Sprint 18 · Legacy Retirement & Clean Baseline (Completed 19 December 2026)

**19 December 2026 · Linux, Node 22.23.5.** Retired both `integrations/pi/` and Classic Web UI (`?ui=classic`) cleanly with zero Pi/TypeBox dependencies remaining and Version A as the sole frontend.

- **Preserved helpers & migrated coverage (`ca8340f`):** Moved `resolveBundledSkillRead` from `integrations/pi/agent.ts` into standalone `workflows/index.ts` (and re-exported via `src/workflows.ts`); migrated symlink/traversal/allowlist checks into `test/skills-workflows-standalone.test.ts`, pending-approval TOCTOU and symlink-escape checks into `test/core.test.ts`, and corrupt-DB `forget` check into `test/memory.test.ts`; detached `test/v08-driver.test.ts`, `test/v09-inspect-profiles.test.ts`, `test/v12-upgrades.test.ts`, `test/review-regressions.test.ts`, `test/workflows.test.ts`, and `test/supervisor.test.ts` from Pi modules and `dist/cli.js launch` onto canonical `@mlstack/engine`, `src/workflows.ts`, and `dist/mlctl.js run launch`.
- **Retired Pi runtime & dependencies (`3361b38`):** Deleted `integrations/pi/`, `src/agent.ts`, `src/terminal-ui.ts`, `src/wakeups.ts`, Pi-only tests (`test/agent.test.ts`, `test/terminal-runtime.test.ts`, `test/terminal-ui.test.ts`, `test/v04-integration.test.ts`), and the `workflowCompletions` re-export in `src/workflows.ts`. Replaced root `cli.ts` with a thin zero-Pi wrapper delegating to `mlctl` (keeping `mlstack ml --help` and `bin.mlstack` functional). Removed `@earendil-works/pi-coding-agent`, `typebox`, and `undici`/`zod` overrides from `package.json`, regenerated `package-lock.json` (109 packages removed), removed unused `PI_OFFLINE` from `.github/workflows/ci.yml`, and tightened `test/package-boundaries.test.ts` to enforce zero Pi/TypeBox dependencies/imports repo-wide.
- **Retired Classic Web UI (`1112792`):** Moved `SteeringSubmitStatus`, `Registry`, `Thread`, `Conversation`, and `ChatPanelProps` into pure leaf `apps/workbench/src/types.ts` (re-exporting `SteeringSubmitStatus` from `state.ts`), deleted `apps/workbench/src/ProjectPicker.tsx` and `apps/workbench/src/components/ChatPanel.tsx`, removed `resolveWorkbenchUi` / `?ui=classic` branching and unused `recentEvents` state in `App.tsx`, and removed the `Classic workbench` link in `VersionA.tsx`. Updated `apps/workbench/test/{chat,projects,cutover,supervision,inspector}.test.tsx` and `test/sprint17-cutover.test.ts` to test Version A only while preserving multi-project isolation, private-history, schema 2 & 3, and detached-job assertions.
- **Verification:** `npm run check`, `npm test`, `npm run demo`, and `git diff --check` passed with **222/222** tests passing (`9` `@mlstack/contracts`, `10` `@mlstack/engine`, `7` `@mlstack/evaluate`, `6` `@mlstack/autonomy`, `6` `@mlstack/cli`, `16` `@mlstack/workbench`, `168` root; 0 failures, 0 skipped, 0 cancelled, 0 import cycles, including real local MLflow tests and Vite production build). Demo completed cleanly (`val_accuracy` `0.484375` → `0.71875`, `delta=+0.234375`, 1 project preference and 1 research document recovered).

### Sprint 17 implementation and verification

**17 December 2026 · Linux, Node 22.23.5.** At `7fc8273`, `npm run check`, `npm test`, and `git diff --check` passed. All **250** offline tests passed with zero failures, skips, or import cycles (`9` Contracts, `10` Engine, `7` Evaluate, `6` Autonomy, `6` CLI, `15` Workbench, and `197` root, including real local MLflow integration and the Vite production frontend build). Synthetic fixtures and `--mock-acp` establish software, storage, and transport behavior only, not ML claims or live provider behavior.

- **Qualification fixes & default cutover.**
  - **Adopted-baseline read scope (`053e2ba`):** Allowed read-only `GET /api/compare?study=…` and `GET /api/runs/:id[/(diff|logs)]?study=…` to access a study's explicitly adopted baseline (`root_run_id` / `adopted_baseline_run_id`) so Morning Summary **Compare baseline vs recommended** works on autonomous studies with adopted interactive baselines, while keeping unrelated cross-study runs and `POST /api/runs/:id/cancel` strictly rejected (HTTP 409).
  - **Temporary-session & onboarding UX hardening (`68f8b24`, `532f08f`):** Passed `temporary` into `AutoModeBar` to disable **Start Auto Mode** with an explicit storage-unavailable banner matching the server 409 guard; exposed `acpDetail` tooltip on the `AgentChat` status badge; skipped redundant `/status` polling on uninitialized onboarding projects until explicit setup (eliminating spurious HTTP 400 browser console errors).
  - **Default cutover (`7fc8273`):** Switched `apps/workbench/src/App.tsx` via `resolveWorkbenchUi` so **Version A** is now the default at `/` (and `?ui=a`), while **Classic workbench** remains selectable at `?ui=classic` (and `?ui=classic&chat=assistant`) for one transition release. Updated bidirectional navigation links in `VersionA.tsx` (`?ui=classic`) and `App.tsx` (`./`).
- **Regression coverage (`d08f9e0`, `7fc8273`).**
  - [sprint17-cutover.test.ts](test/sprint17-cutover.test.ts) (4/4): full multi-repo E2E qualification (`--mock-acp`, fresh-repo onboarding without writes, explicit setup, Discuss/Plan/Act chat + server-restart persistence with zero `.mlstack/transcripts` writes, approval launching nothing, Auto Mode `Start → Pause → Steer → Resume → Stop`, Experiment Inspector + adopted-baseline Compare + read-only Morning Summary + branch-only Apply leaving `main` untouched, unlock review bumping epoch `1 → 2`); storage migration failure (`v1 → v2` forced `ALTER TABLE` error preserving original DB bytes), newer schema, and in-repo `XDG_STATE_HOME` falling back to Temporary session with Auto Mode blocked (409) and zero in-repo writes; failing ACP adapter redaction (zero raw stderr/RPC leaks), Stop without agent, and active detached jobs surviving server close/project switch + ownership-checked per-run cancellation; rollback validation verifying legacy unscoped routes stay bound to the launch project without redirecting background projects, private history persists across projects, ledger schemas 2 and 3 remain readable with schema 2 bytes untouched, evidence SHA-256 hashes match byte-for-byte, and background detached jobs survive rollback untouched.
  - [cutover.test.tsx](apps/workbench/test/cutover.test.tsx) (3/3, `15/15` workbench suite): temporary-session UI guards (`Start Auto Mode` disabled + warning banner), offline mock badge/tooltip + ACP failure alerts + Stop-without-agent enabled; SSE disconnect (`Reconnecting…`) and reconnect canonical thread reconciliation + `Ctrl+K` focus + `Escape` closing Experiments with composer focus restoration; `resolveWorkbenchUi` and DOM verification of default `/` (Version A + `?ui=classic` link) and rollback `?ui=classic` (Classic UI pinned to launch project + `./` link).
- **Browser verification (pre-cutover and post-cutover).** Launched real `node dist/mlctl.js ui --project <disposable-repo-alpha> --port 0 --mock-acp` (plus dedicated temporary-session and ACP-unavailable instances) with isolated `XDG_STATE_HOME` outside all repositories and executed a 13-stage headless Chromium (Playwright) qualification matrix both before cutover (`532f08f`, `/?ui=a`) and after cutover (`7fc8273`, default `/`) with **0 page errors** and **0 console errors**: multi-project registration/switching, fresh-repo onboarding/setup, Discuss/Plan/Act chat + reload persistence, readiness checklist + Full Contract modal + Approve Study, Auto Mode (`Start → Pause → Steer → Resume → Stop`), Experiment Inspector + adopted-baseline Compare + Morning Summary + branch-only Apply (`mlstack/apply-<run_id>` with `main` untouched), Unlock review + bound rejection, `Escape` composer focus restoration + `Ctrl+K` + dark/light themes, `390 × 844` mobile layout (`0px` horizontal overflow across sidebar drawer, chat, experiments panel, and modal), per-run Cancel modal with `--orphan` boundary copy, bidirectional rollback (`Manage workspace → Classic workbench` `?ui=classic` pinned to launch project and back to `/`), Temporary session warning with zero in-repo writes, and ACP-offline labeling.
- **Fixture provenance, skipped checks & limits.** All qualification and browser checks used synthetic disposable local Git repositories created under `/tmp/` with Node-scripted synthetic metrics, offline `--mock-acp`, and isolated `XDG_STATE_HOME` outside all repositories (zero real datasets, zero live provider calls, zero hardware GPU workloads). No live Antigravity ACP provider evaluation or independent acceptance review ran (Sprint 12.1 re-review and sign-offs for Sprints 13, 15, 16, and 17 remain pending). Classic UI remains selectable at `?ui=classic` for one transition release and can be retired after transition sign-off.

### Sprint 16 implementation and verification

**17 December 2026 · Linux, Node 22.23.5.** At `638d367`, `npm run check`, `npm test` and `git diff --check` passed. All **243** offline tests passed with zero failures, skips or import cycles (`9` Contracts, `10` Engine, `7` Evaluate, `6` Autonomy, `6` CLI, `12` Workbench and `193` root, including real local MLflow integration and the production frontend build). Synthetic fixtures establish software and transport behavior only, not ML claims.

- **Delivery.**
  - **Readiness & Full Study Contract:** Added a compact Study Contract readiness checklist strip directly in the chat column (`ReadinessCard` `compact` mode) alongside a read-only **Full Study Contract** modal accessible for any study (blocked, unapproved, approved, or interactive) displaying goal/hypothesis, baseline run and provenance, evaluation protocol, exact `command_template`/`eval_command_template` arrays, mutable/immutable paths, limits, concurrency, sandbox, and actionable blockers. Enriched `GET /api/status` with `baseline_run` summary and browser-safe `projectBrowserJob` projections. Approval remains strictly separate from Start and launches nothing on its own; open modals dismiss on project/study navigation.
  - **Bound Immutable-Path Unlock Approval & Rejection:** Added `RejectStudyUnlockOptions` (`expectedUnlockId`, `expectedPatchSha256`, `expectedProtocolEpoch`) inside `rejectStudyUnlock`'s SQLite transaction in `@mlstack/engine`, `opRejectStudyUnlock` in `@mlstack/cli`, `affected_paths` extraction + `commitUnlockRejection` in `ApprovalBindingStore`, and navigation/confirmation/binding validation on `POST /api/studies/:id/reject-unlock`. Both **Confirm & Approve Unlock** and **Confirm & Reject Unlock** bind to the exact reviewed pending proposal so a delayed rejection cannot reject a replacement proposal.
  - **Auto Mode Supervision & Individual Run Cancellation:** Enhanced `AutoModeBar` with budget consumption (`runs_used/max_runs`, wall time), `last_error`, queue reason, CPU/GPU slot occupancy + per-active-run telemetry, explicit detached-job independence copy, Stop remaining available when the agent is unavailable, and distinct per-run **Cancel Run** controls in both `AutoModeBar` and `ExperimentInspector` showing exact Project, Study, and Run identity plus the CLI `--orphan` boundary. Hardened `POST /api/runs/:id/cancel` to enforce project/study ownership (HTTP 409 on mismatch), refuse HTTP `orphan: true` (409), and return `cancellation_state: 'requested' | 'terminated'` distinct from terminal `cancelled`.
  - **Project+Study Scoped Steering Notes:** Lifted `steeringDrafts` and `steeringStatus` maps into `VersionA` and `ProjectPicker` keyed by `steeringScopeKey(projectId, studyId)` so unsent notes survive project and thread switching even across identical study IDs, failed submissions retain exact text with visible `Pending` / `Saved` / `Failed` status, and delayed acknowledgements never clear newer edits or another study's draft.
  - **Morning Summary & Safe Apply:** Expanded `EvidenceAndDecision` from the read-only `buildDecisionReportPreview` (sanitizing `patch` via `sanitizeBrowserText` on `GET /api/studies/:id/decision`) with completed/failed/cancelled counts, budget usage, protocol epoch, baseline and recommended candidate provenance badges, uncertainty/comparability (`n`, paired/unpaired, CI or omitted-CI notice, `P(improve)`, `p`), caveats, explicit inspected-vs-recommended badge distinction, direct links to Compare/Logs/Patch, and an honest missing-recommendation state. Updated Apply confirmation to display pinned candidate commit (`run_branch_sha`), destination branch (`mlstack/apply-<run_id>`), changed files, digest, and complete patch, and to report the **actual returned branch and commit SHA** while leaving `main`, `HEAD`, index, and working files untouched.
- **Regression coverage.**
  - `test/sprint16-supervision.test.ts` (4/4): Engine-matched readiness + zero-launch approval + expired/replayed/mismatched/navigation-invalidated challenge 409s; bound unlock approve (epoch 1 → 2) and reject where delayed rejection of proposal 1 fails with 409 and preserves replacement proposal 2; individual run cancellation project/study ownership 409s, orphan 409, pause/stop independence, and requested-vs-terminal distinction; read-only morning summary parity with zero `.patch` exports and safe apply creating exclusively `mlstack/apply-<run_id>` with verified tree while leaving `main`, `HEAD`, index, and uncommitted files untouched.
  - `apps/workbench/test/supervision.test.tsx` (4/4, `12/12` workbench suite): chat readiness checklist + full contract modal on approved study + bound unlock reject + project navigation dismissal; project+study scoped steering retention across identical study IDs and delayed ack protection; `AutoModeBar` budget/occupancy/queue/Stop-without-agent/per-run cancel modal; `EvidenceAndDecision` honest missing recommendation + full morning summary + Apply modal pinned candidate commit + actual returned branch/commit reporting.
- **Browser verification.** Launched `node dist/mlctl.js ui --project <disposable-repo> --port 0 --mock-acp` with isolated `XDG_STATE_HOME` outside all repositories and verified in headless Chromium (Playwright) with zero page or console errors: chat readiness checklist, Full Contract modal + Escape dismissal, Approve Study, Pause → Steering note (`Saved`) → Resume, Unlock review (`Affected paths: ["eval.py"]`) + bound rejection, Morning Summary + Apply Change creating `mlstack/apply-<run_id>` with verified `LR = 0.005` while `HEAD` stayed unchanged, composer focus restoration on closing Experiments, dark/light theme toggle, `390 × 844` mobile layout (`0px` horizontal overflow), and Classic UI (`/?`) fallback.
- **Skipped checks & limits.** No live ACP provider evaluation, real hardware GPU workload, or independent Sprint 16 acceptance review ran. Classic UI remains the default; default cutover, release qualification, and rollback validation belong to Sprint 17. Steering notes remain at-least-once across process crashes between turn completion and `consumeSteeringNotes`, and orphaned process groups remain intentionally CLI-only (`mlctl cancel <run_id> --orphan`).

### Sprint 15 implementation and verification

**16 December 2026 · Linux, Node 22.23.5.** At `f01645c` (following Astra independent review and remediation in `e361c61` and `f01645c`), `npm run check`, `npm test` and `git diff --check` passed. All 235 offline tests passed with zero failures, skips or import cycles (9 Contracts, 10 Engine, 7 Evaluate, 6 Autonomy, 6 CLI, 8 Workbench and 189 root, including real local MLflow integration and the production frontend build). Synthetic fixtures establish UI and transport behavior only, not ML claims.

- **Delivery.** Wired study-scoped `GET /api/runs?study=…`, `GET /api/runs/:id?study=…` (reusing `opShowRun` plus read-only `captured_files` SHA-256 projections and bounded `watchdog_events` without exposing host paths), and `GET /api/compare?study=…&baseline=…&candidate=…` (validating every comparison ID against the requested study on the server with HTTP 409 on cross-study mismatch, while retaining legacy launch-root routes). Built [ExperimentInspector](apps/workbench/src/components/ExperimentInspector.tsx) and connected clickable/keyboard-accessible run list, lineage tree, study trajectory and per-epoch Pareto frontier selections. Plots use actual training steps on the x-axis (supporting irregular steps and genuine zero), render final-only runs as labeled single observations without fabricating intermediate points, separate process/ingestion/capture/publication outcomes, display CPU/GPU telemetry, watchdog triggers, checkpoints, captured artifact hashes and bounded logs, and keep inspected, baseline, candidate and recommended run identities distinct. Active visible runs refresh via a single non-overlapping 2 s loop (capped at 3 consecutive errors, reconciling on visibility return or SSE reconnect, ceasing on terminal status, and aborting on close/navigation/unmount without ever cancelling detached jobs). Updated [the workbench guide](docs/workbench-history.md).
- **Regression coverage.** [inspector.test.tsx](apps/workbench/test/inspector.test.tsx) (3 new tests, 7/7 workbench tests) verifies final-only single observations, genuine zero at step 0, irregular sparse streaming steps (0, 5, 17), ingestion errors, failed runs with missing telemetry/watchdog triggers/checkpoints, omitted-CI notices, cross-project late-response rejection across identical study/run IDs, bounded retry caps, non-overlapping live polling, terminal stop, and zero job cancellation on close. [sprint15-inspector.test.ts](test/sprint15-inspector.test.ts) verifies scoped runs, detail projections without raw host paths, wrong-study and mixed-study 409 refusals, cross-epoch refusal, omitted-CI single-seed comparison, cross-project log isolation with identical IDs, legacy launch-root routes, and zero `ledger.db` mutations during read-only GETs.
- **Browser checks.** Launched `node dist/mlctl.js ui --project <disposable-repo> --port 0 --mock-acp` with isolated `XDG_STATE_HOME` outside all repositories and verified in headless Chromium (Playwright) with zero page or console errors: mock ACP chat turn, real managed streaming run (sparse steps 0, 5, 17 transitioning to terminal and ceasing polling), final-only baseline run (labeled single observation at step 100), failed run with missing metrics (`exit 1`), explicit baseline-vs-candidate comparison (`delta=-1.05` and omitted-CI notice), bounded logs, light and dark theme switching, desktop and 390 × 844 mobile layouts (zero horizontal overflow), composer focus restoration on closing Experiments, and Classic UI (`/?`) fallback.
- **Review remediation (`e361c61`, `f01645c`).** Astra review identified browser redaction gaps, a deferred-updater polling bug, SSE bypass of visibility/terminal guards, an object `mutable_diff` crash on empty patches, and several P2 ergonomics/accessibility items. Added explicit allowlisted browser-safe projections (`sanitizeBrowserText`, `sanitizeUri`, `projectBrowserJob`, `sanitizeLedgerEventPayload`) across run/diff/log/report-data/SSE routes, effect-driven bounded polling with coalesced post-terminal evidence reconciliation, accurate `step_provenance` (`metricsPath`/`metricsJsonlPath` + named `(?<step>...)` check), independent sink error display, safe `TieBreakerDiffSummary` rendering with distinct missing-patch messaging, comparison reset on close/input change, lifecycle-owned evidence aborts, preserved run-list errors, cross-study baseline guard, canonical `resolveJobKind`, and accessible button/SVG semantics. Independent sign-off on `f01645c` remains pending.
- **Skipped checks & limits.** No live ACP provider evaluation, real hardware GPU workload, or final post-remediation sign-off ran. Sprint 16 ([handoff](docs/sprint-16-handoff.md)) and Sprint 17 (default UI cutover) remain out of scope.

### Sprint 14 implementation and verification

**16 December 2026 · Linux, Node 22.23.5.** At `51010ca`, `npm run check`, `npm test` and `git diff --check` passed. All 231 offline tests passed, including 4 workbench component tests and 189 root tests, with zero failures, skips or import cycles.

- **Delivery.** [Version A](docs/workbench-history.md#version-a-workspace) is opt-in at `?ui=a`. The searchable project, study and thread sidebar shows background activity and review state. Onboarding supports an explicit first-time setup action, interactive studies, autonomous drafts and baseline adoption. The workspace reuses assistant-ui, private storage, scoped cancellation, the existing study controls and evidence views. Sprint 15 inspector work and default cutover remain pending.
- **Regression coverage.** The scoped setup test checks confirmation, unchanged registration and onboarding ownership, duplicate setup refusal and study isolation. The component test exercises matching IDs, duplicate repository names, title search, background indicators, scoped drafts and delayed navigation.
- **Browser checks.** In headless Chromium with disposable repositories and mock ACP, switched projects mid-response and returned to the original completed reply and unsent draft. Verified onboarding, setup, study and thread creation, a synthetic completed baseline, run selection, diff and fixture log ownership, panel expansion, dark and light themes, and composer focus after closing Experiments at 390 × 844. No training claim follows from the synthetic fixture.
- **Limits.** Theme, panel size and sidebar visibility are transient. Search covers thread titles. Background polling runs about every four seconds. First-time setup refuses existing `.mlstack` state. No live provider, hardware GPU or independent acceptance review ran.

### Sprint 13 implementation and verification

**16 December 2026 · Linux, Node 22.23.5.** At `13f6ff0`, `npm run check` and `npm test` passed. All 229 offline tests passed with zero failures, skips or import cycles (9 Contracts, 10 Engine, 7 Evaluate, 6 Autonomy, 6 CLI, 3 Workbench and 188 root). This includes the production frontend build and the local MLflow integration suite. `git diff --check` passed. This verifies software behavior only.

- **Delivery.** The original chat panel remains the default. Both panels use the same project and conversation controls. Each checkout has an opaque registration, identity checks, scoped HTTP and SSE, separate approval challenges and its own Auto Mode controller. Legacy routes stay on the launch registration. Navigation discards stale reads and reviews. See the [operating and recovery guide](docs/workbench-history.md).
- **Privacy.** Private SQLite schema 2 supports scoped threads, ordered turns, visible messages, bounded tool labels, run references, saved drafts and mode. Schema 1 is backed up before migration. Newer schemas and unsafe paths fall back to a labeled temporary session with Auto Mode unavailable. Discuss stays in memory until explicit Save. Plan and Act save their own turns. Pending durable turns become interrupted on restart. Repository transcripts and ledger schemas are unchanged.
- **Offline evidence.** The baseline at `3cd8fa6` passed 222 tests. The new [server tests](test/sprint13.test.ts) use isolated XDG state, copied ledgers with matching IDs, two client identities, a barrier adapter, a managed baseline and simulated GPU 0. They cover cancellation, scoped events, evidence, conflicting and concurrent retries, stale approvals, queue release, active removal, restart with a different launch project, sidecars, replacement, relinking, unknown versions, migration and Discuss filesystem stability. The [component test](apps/workbench/test/projects.test.tsx) delays a history read across project navigation. The fake ACP process verifies bounded prior messages and unchanged autonomous prompts. A disposable initialized project served the opt-in assistant URL via `mlctl ui --mock-acp` and completed a Discuss request and explicit save over HTTP.
- **Test isolation.** One full rerun observed 21 ledger events against 19 expected in the Sprint 11 decision preview test. Its fixture could still have post-ingestion workers and detached telemetry writers at the baseline. The test now waits for both workers to exit and isolates fixture telemetry. The exact source of the two events was not traced. Another run hit an `ENOTEMPTY` cleanup race in the Sprint 10 checkpoint test with captures and diagnostics left in the run directory. That fixture now waits for both detached workers, and the server treats finalizing workers as active for removal and GPU handoff. The event-count assertion and dedicated MLflow tests remain enabled.
- **Limits.** GPU serialization is conservative across projects registered with one server. It does not arbitrate independent CLI processes or other registries. Offline projects can hold the queue until relinked. Local storage uses Unix permissions without encryption. Redaction cannot identify every arbitrary secret. No live provider, real GPU contention or interactive browser layout verification ran. Independent re-review of Sprint 12.1 and sign-off for Sprint 13 remain outstanding.

#### Sprint 13 change map

| Area | Changed files | Implementation commits |
| --- | --- | --- |
| Workbench server | `apps/workbench/server/{history,http,index,auto-mode-controller,sanitize}.ts` | `f5b2b42`, `6a200bd`, `70eab80`, `2301602`, `7042006`, `13f6ff0` |
| Browser | `apps/workbench/src/{App,ProjectPicker}.tsx`, `{api,state,types}.ts`, `components/{AgentChat,AutoModeBar,ChatPanel}.tsx` | `9452c01`, `70eab80`, `2301602` |
| Agent and dispatch | `integrations/agents/antigravity/context.ts`, `packages/autonomy/src/{adapter,auto-mode}.ts` | `6a200bd` |
| Execution and evidence | `packages/engine/src/{core,evidence,store,study}.ts`, `packages/cli/src/{mlctl,operations}.ts` | `e4d58af`, `70eab80`, `7042006` |
| Tests | `apps/workbench/test/projects.test.tsx`, `test/workbench-state.ts`, `test/sprint13.test.ts` and the Sprint 10 Auto Mode, Sprint 11 hardening, remediation and workbench, Sprint 12 ACP, chat and workbench safety suites | New coverage in `f5b2b42`, `9452c01`, `02b1357`, `70eab80`, `2301602`, `7042006`. Fixture isolation in `6a200bd`, `68037cd`, `13f6ff0`. |
| Guides | `docs/README.md`, `docs/mlctl.md`, `docs/workbench-history.md`, `plan.md` | Sprint 13 operating guide and validation record |

### Sprint 12.1 remediation

Astra's review identified six defects and three additional risks. The fixes through `7daa083` cover all nine.

- Both autonomous loops deny direct execution. ACP cannot authorize commands, even in Act mode. The agent receives proposal instructions and the Engine retains managed dispatch. Refused, malformed and incomplete replies cannot dispatch proposals or consume steering notes.
- CLI and HTTP enforce loopback binding and reject invalid Host headers. The shared Start control requires an available agent. Stop remains independent. Each autonomous turn owns its streaming redaction state and discards late events.
- Apply uses a private detached checkout, verifies the exact Git tree and base, and publishes only to an absent ref. It refuses lossy UTF-8 reviews and retains patches with exclusive writes. Concurrent unlock attempts own separate checkouts.
- Cancellation and timeout escalate against the ACP process group even after its leader exits. A process that independently leaves that group is outside this cleanup mechanism.
- `npm run check` and `npm test` passed with 222 tests, zero failures, zero skips and zero import cycles. Coverage includes fake ACP, a termination-resistant helper, split credential patterns, concurrent Git writers, overlapping unlocks and shared controls in jsdom. No live provider or browser validation was performed. Pattern-based redaction has the limitations recorded below.

### Sprint 12 implementation notes

- **Validation.** `npm run check` passed. `npm test` passed 212 tests with zero failures, skips or import cycles, including the workbench production build, DOM interaction suite, fake ACP, approval and isolation regressions. The 201-test baseline required isolating the Sprint 9 local fixtures from detached MLflow publication after two cleanup races. Dedicated MLflow integration tests remained enabled. The earlier v12 cleanup issue did not recur on the passing run.

- **Rollout.** Run `node dist/mlctl.js ui --mock-acp` after building. Open the printed localhost URL with `?chat=assistant` for the new conversation panel. Remove the parameter for the original panel. Reloading clears temporary chat, so finish active turns before switching. Existing readiness, approval, Auto Mode, evidence and run controls stay in place.
- **Runtime.** The [assistant-ui external store](https://www.assistant-ui.com/docs/api-reference/external-store/runtime) projects the tab's scoped state into a keyed thread. A stable assistant ID joins the SSE preview to the HTTP result. Duplicate frames are ignored. A sequence gap freezes the visible prefix until HTTP completion. The assistant-ui viewport handles following the conversation. The controlled composer keeps drafts and modes per study. Only a failed or timed-out Discuss message in Discuss mode offers direct retry. Restore prompt requires an empty draft and never submits it.
- **Dependencies.** Verified the MIT-licensed `@assistant-ui/react` 0.15.40 ESM package (React 18/19 peers, published December 2026) with React 19.1, TypeScript 5.9 and Vite 6.3. The workbench uses react-markdown and remark-gfm for an element allowlist, tables and lists. Links, images and raw HTML are inert. The BSD-3-Clause Highlight.js core loads Python, shell, JSON and TypeScript/JavaScript grammars. jsdom and its types are test-only. The lockfile adds 221 package entries including dev dependencies. Existing package versions, Pi 1.3.0 and overrides are unchanged. No cloud runtime or frontend model SDK is configured.
- **Connection.** [Google documents `agy acp`](https://antigravity.google/docs/ide/extensions/acp/) over stdio. A configured executable enables an attempt. Check connection performs a CSRF-protected ACP handshake and session creation without sending a prompt, then closes the process. A separate session starts on each turn. The local discovery check rejected the Snap desktop launcher. Use `agy` to sign in outside the workbench. Missing ACP disables agent starts until setup or explicit mock launch. No live provider evaluation was run.
- **Context.** Previously HTTP built a study packet but ACP forwarded only the prompt. Interactive turns now include bounded study evidence and host mode. Interactive chat keeps visible messages in tab memory. It neither writes transcripts to the repository nor forwards prior messages, approvals or hidden events. Autonomous iterations still receive their freshly rendered packet prompt. Sprint 13 owns private storage, thread identity, bounded prior-turn context, request deduplication and durable recovery.
- **Verification limits.** Offline fixtures exercise the transport and jsdom covers the runtime and composer. Real credentials, provider behavior and browser layout/scroll physics remain unverified. The UI omits private event types and raw payloads. Pattern redaction cannot guarantee detection of arbitrary secrets in free-form model text.

### Rollout and rollback

Introduce a temporary UI selector in the existing launcher. Start with the current UI as default and Version A opt-in. Validate both against the same disposable project, then flip the default while keeping the old UI available for one transition release. Keep private history migrations independent of frontend selection.

If rollback is needed, select the previous UI for the original root. Preserve other project contexts and active jobs, and keep private history intact. Never redirect a background project into the legacy view. Before a server downgrade, check active Auto Mode loops and coordinate their shutdown separately from detached jobs. An older server can ignore the private database. Restore a compatible private backup only after closing writers and preserving the newer file. Verify job status, evidence hashes and ledger readability before and after rollback.

**Planning baseline.** `npm run check` passed. The compiled workbench, Antigravity ACP, Auto Mode and package-boundary suites passed 13/13 offline. This checks the existing implementation only.

---

## Phase 3 · Scale-out & extended harnesses

- [ ] **Multi-machine compute (`SSHBackend`):** Plug remote Linux GPU boxes into Engine's `ExecutionBackend` (`git diff`/`bundle` code sync, read-only cached datasets with hash verification, live metrics/heartbeat streaming, on-demand checkpoint transfer for cross-machine mid-training evals).
- [ ] **Codex harness (extended goal):** Implement `integrations/agents/codex/` behind the exact same `AgentAdapter` interface.
- [ ] **Optional later items (demand-driven):** Persistent `mlworker` daemon, additional tracking sinks (e.g., W&B), parallel multi-agent scheduling (only if single-agent + multi-GPU becomes a bottleneck), and comparative research-strategy benchmarks (`MLE-bench` / `RE-Bench` style).

---

## Release history and deferred work

### Completed: v0.1–v0.5 (Initial Prototype)
Delivered a standalone Pi-based local experiment workbench (`study → proposal → approval → detached execution → metrics/artifacts → comparison → scoped memory`) with 85 passing tests and verified local MLflow sync.

### Completed v0.6–v1.0 (Single-Machine Workbench & Autonomous Study Loop)
Evolve MLStack from a Pi-only interactive prototype into an **agent-agnostic single-machine ML experiment control plane** usable from both Pi Terminal UI and external coding agents (Claude Code, Codex, OpenCode) via `mlctl --json`, culminating in an end-to-end autonomous study loop validated on a real GPU PyTorch repository.

- **`Pre-v0.6` — v0.5 Audit & Polish:** Audit all existing `v0.5` skills (2 entry skills + 15 reference playbooks), 11 workflow routes, Pi UI/mode friction, 9 agent tools, and legacy CLI/memory commands (`remember`/`recall`/`supersede`) to produce an explicit keep / condense / cut list before building `v0.6`.
- **`v0.6` — Execution Control Plane, `mlctl --json` & Real-Repo Testbed:** `ledger.db` (parent-child run DAG, `protocol_epoch`, drop legacy `memories`), Interactive vs. Autonomous Study Mode, local git worktrees + symlinked read-only caches + parent `git diff`, `immutable_paths` (CLI escape hatch + epoch bump) & `mutable_paths`, two-phase `train → eval`, live `metrics.jsonl` streaming + tiny Python logger helper, real GPU/CUDA/lockfile fingerprinting, core `mlctl --json` CLI, and validation on a real 1–3 min GPU PyTorch benchmark.
- **`v0.7` — Zero-Token Watchdogs, Diagnostics & Async MLflow:** Upgraded detached supervisor (2–5s heartbeats, `nvidia-smi` GPU util/VRAM + NaN/Inf/OOM/idle/divergence + opt-in 25% pruning), automatic `diagnostics_json`, `mlctl runs tree --json`, multi-seed promotion gate, checkpoint/worktree retention policy, and pluggable async telemetry sink (shipping async MLflow first).
- **`v0.8` — Autonomous Study Driver & Core Agent Upgrade:** Context-resetting outer study loop (fresh turn per iteration with bounded state packet), consolidated 5 core workflows (`define`, `onboard`, `experiment`, `review`, `resume`), 1 rock-solid declarative `Researcher` profile backed by quantitative signals, and Pi UI wakeups via `.mlstack/wakeups.jsonl` / `events`.
- **`v0.9 → v1.0` — `mlctl inspect`, Hardening & Final-Year Demo:** Fast-cached `mlctl inspect` (head 64 KB + tail 64 KB hash cache, <300 tokens), optional `Perf Optimizer` / `Data Curator` profiles if time permits, full real-repo autonomous study demo, and pre-recorded offline-replayable study evidence.

### Historical v2.0 deferral note (superseded by Phases 2 & 3 above)
- Local multi-GPU slot allocation (`Job.device_ids` / `lease`) moved into **Phase 2 · Sprint 10** under single-agent Auto Mode; remote SSH execution (`SSHBackend`), persistent `mlworker`, and optional parallel multi-agent scheduling are tracked under **Phase 3** above. Local ledger replay, Trackio, and error slices already shipped in v1.1–v1.2.

## Original prototype scope

Build a Linux-only standalone terminal application using Pi's TypeScript SDK. The first version must support a complete local experiment workflow: study → proposal → approval → persistent execution → metric capture → comparison → research memory. Use TypeScript, SQLite, a small Python MLflow adapter, and an existing PyTorch environment. Do not use OpenCode.

## Milestone 1 — work tracker

- [x] Inspect the workspace, available runtimes, full project brief, and current Pi SDK.
- [x] Create the TypeScript project, pinned dependencies, and build configuration.
- [x] Implement initial SQLite schema, structured records, event journal, and full-text memory search.
- [x] Implement initial run proposal/approval validation, source fingerprints, metrics validation, comparisons, and findings.
- [x] Write detached supervisor/worker implementation, process identity checks, limits, and cancellation.
- [x] Write Python MLflow helper and TypeScript sync/import adapter.
- [x] Build the terminal command interface and explicit approval prompts.
- [x] Embed Pi with project-scoped coding tools and application-controlled execution tools.
- [x] Add the small CPU PyTorch demonstration and document the JSON metrics schema and ingestion behavior.
- [x] Type-check and fix integration errors against the installed SDK.
- [x] Test approval enforcement, source changes, retries, persistent jobs, failures, cancellation, invalid/missing metrics, comparison warnings, and memory history.
- [x] Test local MLflow sync/import and retry behavior with a real MLflow installation.
- [x] Test Pi session/tool initialization without making paid model calls.
- [x] Run the complete PyTorch workflow in a temporary project and inspect its saved evidence.
- [x] Review implementation, document limitations and launch instructions, and deliver the runnable project.

## Decisions for this prototype

- Standalone terminal UI with deterministic commands available without model credentials; Pi chat is an additional interface.
- Node.js built-in SQLite; Node 22.19+ required.
- One detached supervisor process per job; jobs survive application closure. Reboot/checkpoint resumption is outside this version.
- One launch per managed run. A retry with a changed configuration uses a new run; duplicate launch requests return the existing job.
- JSON metrics are ingested after process exit. Snapshot evidence remains available if MLflow synchronization fails; sync errors are visible and retryable.
- SQLite records own structured research facts. Editable Markdown notes are separate narrative context; automatic bidirectional synchronization is deferred.
- External extensions and MCP discovery are disabled in the embedded agent. Ordinary shell diagnostics use a bounded, explicitly approved Pi tool; persistent experiments use managed execution.
- No OpenCode. Ordinary automated tests make no generation calls; the separate opt-in live evaluator uses an explicitly selected free model.

## Verification log

- Environment: Linux, Node 22.23.3, npm 10.9.9, Python 3.13.5, PyTorch 2.8.0 available.
- Dependency installation: completed with pinned npm dependencies; npm reported zero vulnerabilities.
- MLflow validation environment: isolated virtual environment with mlflow-skinny 3.17.2 and SQLAlchemy 2.0.48 installed under the workspace scratch directory.
- First behavioral pass: 12 of 13 tests passed. A symlink alias bypass of protected state was found, fixed with canonical path resolution, and passed on the next run.
- Second pass: 13 of 14 tests passed, including actual Pi SDK initialization. The real MLflow test identified missing Alembic in the lightweight Python setup; the dependency setup was subsequently corrected by adding Alembic.
- Initial PyTorch demonstration: both CPU runs completed; final validation accuracy was 0.484375 and 0.71875 on the same declared protocol. The comparison retained the single-seed limitation, and a fresh connection recalled the saved finding. MLflow synchronization correctly reported the missing dependency instead of losing local evidence.
- After adding Alembic and serializing local MLflow initialization with a file lock: all 14 tests passed, including real MLflow sync/import/retry and Pi SDK tool initialization. The final PyTorch run synchronized both runs successfully to MLflow; final code review is complete.

- Final verification: `npm run check` passed; `npm test` passed all 17 tests with zero skipped, using the application-local MLflow virtual environment. Additional tests covered concurrent CLI launches, stale output rejection, and actual supervisor death with a live child.
- Application-local `.venv` installed from the documented requirements; npm dependencies installed and `dist/` built.
- Manual terminal smoke test: opened the completed demonstration, listed both completed/synced runs, recalled the saved finding, and exited.
- Detailed validation record: `docs/validation.md`.

## Historical next steps after the prototype

1. Validate the complete workflow on representative existing PyTorch repositories and evaluate the quality of model explanations beyond the synthetic task.
2. Implement configurable concurrency/resource policies and bounded batch approvals.
3. Extend evaluation identities, diagnostics, and optional instrumentation based on observed needs.
4. Evaluate whether richer memory retrieval improves on the current evidence-pinned SQLite/notes baseline before adding another engine.

## Version 0.2 — rethink and agent workflow validation (completed)

User direction: reconsider whether each feature needs a dedicated model tool, build useful improvements, run the complete workflow through the actual agent, and adjust the implementation based on that experience. Do not use the OpenCode tool.

Decision rule: a dedicated application primitive is justified for durable state, reliable evidence retrieval, approvals, or execution lifetime/identity. Code understanding, hypotheses, arithmetic, explanations, and diagnosis usually belong to the model and ordinary coding tools.

- [x] Review every existing model tool and supporting capability against that rule.
- [x] Record the feature decisions and reduce the model-facing tool surface (9 specialized tools → 3 coherent tools; see `docs/tool-design-v02.md`).
- [x] Preserve occasional workflows through slash commands and a bundled Pi research/debugging skill, following the user's clarification.
- [x] Remove canned diagnostic reasoning; return useful evidence for the model to investigate.
- [x] Make run inspection provide compact metrics, logs, compatibility facts, and a bounded wait for completion.
- [x] Add immutable evidence references and atomic memory corrections, with behavioral tests.
- [x] Restore an approval-controlled general command path for ordinary coding/diagnostics.
- [x] Resolve configured model IDs reliably and prohibit silent model substitution.
- [x] Add focused regression tests for changed behavior and run the existing reliability checks (43 passed).
- [x] Run actual free-model conversations through onboarding, training, follow-up experiment, result interpretation, memory, a fresh session, and refusal/failure scenarios (six-stage flow passed).
- [x] Fix friction found in live use and rerun affected local checks.
- [x] Finish the expanded live evaluator after the usability refinements, including cancellation through the agent (MiniMax free, seven phases passed).
- [x] Finalize README, validation record, and this tracker with the actual final result.

Live-test configuration discovery: Pi already has an OpenRouter free-model configuration. Use that configuration first, with synthetic project data only. Do not print credentials or silently switch to a paid model. A live agent test must be reported separately from deterministic and scripted tests.

The configured `nex-n2.5-mini:free` model is absent from both Pi's catalog and the current OpenRouter API catalog. Its non-free replacement is not used. The live test explicitly selects `openrouter/cohere/north-mini-code:free`, advertised with zero input/output price and tool support. Global Pi settings are unchanged. Version 0.2 builds successfully; live connectivity/tool-use smoke and a complete six-stage workflow passed.

### Version 0.2 validation and iteration notes

- Real free-model smoke test passed: the agent read the bundled skill and inspected the synthetic project through actual SDK tool calls.
- First regression pass: 24 tests passed, including real MLflow integration.
- Initial live workflow completed baseline (0.484375), candidate (0.71875), evidence-linked finding, fresh-session recall, and atomic supersession. It did not complete diagnostic training: the model chose the general shell, those requests were denied by the fixture's approval policy, and it described an expected failure without actual evidence. This is recorded as a failed full-flow attempt, not a pass.
- Fixes from that experience: clearer startup note locations/inventory; concise evidence-focused instructions; recognized training entrypoints route back to managed execution; identical refused requests do not re-prompt in the same user turn; compact memory responses avoid copying server-generated evidence metadata into new requests.
- Parallel review: safe approved orphan stopping is implemented and wired into agent/CLI; evidence reads are bounded and resilient; mismatched metrics do not produce a numeric delta; changed MLflow documents publish immutable external revisions, while unchanged retries reuse the same revision.
- Follow-up regression suite: `npm test` passed 40 tests, zero failed or skipped, including actual MLflow revisions/import and verified orphan process-group termination.
- Successful six-stage live evaluation: two completed runs (baseline 0.484375, candidate 0.71875), evidence-linked finding, fresh-session recall, history-preserving correction, actual NaN diagnostic failure, and a refused launch that created no job. The failure was JSON serialization rejecting nonfinite metrics, not the optimizer rejecting the learning rate.
- Added exact metric/evidence counts, broad recent-memory recall, and a boolean bounded wait based on observed model mistakes and unnecessary tool friction.
- Added the reproducible opt-in `npm run test:agent` evaluator with tightly scoped synthetic CPU approvals, live free-pricing verification, persistent reports, and an additional cancellation phase.
- The first expanded attempt was blocked at its first generation by OpenRouter's daily free quota. The user authorized MiniMax M3.1 Flash free, then NVIDIA Nemotron 3.5 Super VL free as fallback. MiniMax completed all seven phases; the fallback was not needed. Both completed experiment runs synchronized to MLflow; the diagnostic failed as expected; the refusal left only a proposal with no job; approved cancellation ended the child with SIGTERM before timeout.
- New explicit model selections refresh only their provider's catalog when missing, bounded to 15 seconds and respecting PI_OFFLINE. Default/cached selection remains offline and unavailable models are never silently substituted. For this live test, fresh model metadata from the public catalog was supplied through isolated Pi configuration; credentials were referenced without copying, and global settings were unchanged.
- Final regression suite: 43 tests passed, zero failed or skipped. Manual terminal checks passed for `/inspect`, `/wait`, `/compare`, `/diagnose`, `/models`, and `/exit`.
- The model still produced overly long responses and minor inaccurate descriptions of evidence counts/proposal state. Passing live assertions establish the measurements, state transitions, approvals, recall/correction, and job outcomes; they do not validate every sentence of generated prose.
- A live evaluation artifact was included in an automatic source scan for the cancellation-only run. Future evaluator reports now live inside `.mlstack/`, excluded from that scan; build/type-check and a direct source-fingerprint check verified this cleanup. The successful live transcript remains unmodified.
- Saved final evidence summary: `docs/live-eval-v02.json`; detailed validation and reproduction: `docs/validation.md`.

## Skill pack expansion — research, integration, and initial usefulness checks (completed)

User direction: add the suggested ML playbooks, inspect other skills and cookbooks, and adapt only workflows with a practical benefit. Preserve the small tool surface; no OpenCode or global skill installation.

- [x] Establish a bounded source-review plan in `work/research_ml_skills/research_plan.md`.
- [x] Review general engineering and official ML sources; record adopt/defer/reject decisions with links.
- [x] Expand the bundled entry point with on-demand onboarding/capture, debugging, and evaluation references.
- [x] Decide whether an additional measured-performance cookbook earns its place.
- [x] Allow read-only access to reviewed references without broadening external file access or adding model tools.
- [x] Validate skill structure, resource access boundaries, and actual agent decisions on isolated realistic tasks.
- [x] Review behavioral limitations, document invocation and source provenance, and finalize this tracker.

## Historical limitations before v0.5

- This is an initial implementation, not the complete V1 acceptance sign-off.
- Approval controls govern application execution paths; they are not a sandbox for hostile code.
- No automatic scientific-validity guarantees, distributed execution, cloud orchestration, graphical dashboard, or Hindsight dependency.
- Full environment locking, GPU telemetry, profiler integration, and bounded batch approvals remain deferred. Version 0.4 captures best-effort interpreter metadata for direct Python commands.

## Version 0.3 — bundled workflows and controlled modes

Authorized after the discussion of eleven workflows and a final review of reputable sources. Work moved to `MLstack-V1` on 22 October 2026; the original workspace copy is retained.

- [x] Final broad source pass: official HF/MLflow skills, established planning/coding sources, and primary ML cookbooks.
- [x] Start the shared workflow registry and exact bundled resource manifest.
- [x] Complete `/ml` routing, discoverable help/completion, and discuss/plan/act controls.
- [x] Finish two entry skills and all focused references; no new domain tools or global installs.
- [x] Verify mode restrictions before approvals/state changes, including read-only inspection.
- [x] Run skill validation, behavioral tests, terminal checks, and free-model workflow checks where available.
- [x] Finalize source decisions, workflow docs, actual validation results, and this tracker.

Default interactive chat is discuss; named routes use registry defaults unless overridden. Mode changes remain active for subsequent plain chat. Explicit operational commands retain their existing behavior. Mode-controlled conversations stay in memory, while saved research/job state persists. Broad external packs, cloud execution defaults, GenAI tracing, and autonomous search are outside this increment.


### Version 0.3 completion evidence

- Implemented eleven `/ml` routes, help and tab completion, two entry skills and fifteen focused references. Kept nine model tools total: three ML primitives and six scoped coding tools. `/compare` and `/cancel` remain direct commands.
- Discuss permits reads; plan adds exact named Markdown paths and experiment proposals; act permits approved execution. Enforcement happens in application tools, including a second check after an approval wait. Selecting act does not approve a job.
- Reviewed eighteen source groups spanning planning, engineering, documentation, data and ML. Original local adaptations draw on official Cursor, Anthropic, Hugging Face, MLflow, Google, PyTorch and scikit-learn sources and established maintainer guidance. No wholesale pack installation or global changes. Decisions and links: `docs/skill-source-review.md`.
- Type-check/build passed; final runtime suite passed 55/55 with real local MLflow. Both entry skills passed metadata validation and local reference checks. Terminal help, mode-only transitions and exit passed without a provider call.
- Actual MiniMax free nine-phase workflow passed: discussion, saved plan, baseline, candidate/finding, fresh-session recall, correction, observed diagnostic failure, refusal and cancellation. Both completed runs synchronized to MLflow. Evidence: `docs/live-eval-v03.json` and `docs/validation.md`. No paid fallback or OpenCode was used.
- A matched read-only evaluation probe completed both conditions. Both detected preprocessing leakage and the simultaneous parameter change. Guidance did not demonstrate an improvement: the skill answer used 720 words/16 calls versus 584/14 without it, and introduced unsupported directional/causal statements and an inconsistent ablation. Manual assessment: `docs/skill-probe-v03.json`.
- Tightened the evaluation reference after that observation: do not infer leakage's direction/magnitude, split identity or mechanisms from insufficient evidence; repair invalid preprocessing first; keep proposed controls internally consistent. This wording revision passed structural checks but has not been retested in a live matched probe. The original probe results are retained unchanged.

### Next validation scope

Validate on representative user repositories and repeated task samples before claiming general skill quality improvements. Prioritize concise, supported conclusions over extra ceremony. Resource/concurrency policies, broader diagnostics and the full V1 acceptance gate remain roadmap work, not completed features. See `docs/workflows.md` for the usable interface and `docs/validation.md` for observed limits.

## Version 0.4 — scoped context memory and experiment capture (completed)

Authorized: complete the researched next version; use Luna agents for testing when useful. Do not use OpenCode or silently use paid providers.

Updated ownership: simple local SQLite context memory owns user preferences/lasting project context; freeform research Markdown owns research reasoning; MLflow owns published measurements/artifacts; local SQLite retains execution/approval state, immutable evidence, synchronization receipts and legacy history. Preserve existing research records during a verifiable export instead of deleting them. No mandatory research-document schema.

- [x] Record implementation scope and inspect existing boundaries/research decisions.
- [x] Implement simple scoped SQLite memory with persistent user/project scopes, keyed corrections, forgetting and ordinary text search. Remove Mem0/vector/embedding dependencies following the user’s explicit simplification.
- [x] Replace recency-only startup research memory with a bounded, refreshable preference/context snapshot and on-demand memory lookup; keep existing host mode/approval rules.
- [x] Support flexible research files and a repeatable legacy export preserving source IDs, limitations, corrections and evidence links.
- [x] Capture selected artifacts and actual execution metadata with immutable hashes/manifests; publish changed outputs as distinct revisions and report publication state.
- [x] Implement external MLflow refresh preserving old snapshots, and maintain retry behavior.
- [x] Update commands, skills, product docs and migration instructions without adding a tool per operation.
- [x] Run deterministic/integration checks, real local memory persistence checks, terminal smoke and suitable actual-agent workflow checks; use Luna review/testing when useful.
- [x] Resolve observed issues, record validation/limitations, and finalize this tracker.

Implementation acceptance: persistence across fresh processes; cross-project isolation; explicit preference corrections outrank old entries; successful edits invalidate snapshots; reads respect mode rules; retry does not duplicate confirmed writes; memory outages leave execution usable. Artifact bytes round-trip with verified hashes, unchanged retry preserves identity, changed artifacts change capture identity, partial publication is retryable, and explicit imports refresh without erasing previously cited evidence. New live provider calls remain explicitly free or local.

### Version 0.4 scope correction during implementation

The user questioned vector-search complexity and explicitly selected replacing Mem0 with simple scoped memory. The initially implemented Mem0/CPU-embedding experiment is superseded and its dependencies are removed from the shipped version. Retain preferences/context as compact local SQLite records with explicit user/project scope, stable keys, corrections, forgetting, ordinary text search and refreshed snapshots. No memory framework, vector index, embedding download or background extraction. The successful earlier SDK experiments are historical exploration, not shipped functionality. Artifact/MLflow work continues unchanged.

### Version 0.4 verification log

- Final local suite: 77 tests passed, zero failed/skipped. Actual MLflow roundtrips, partial publication retry, changed-artifact revisions, immutable imported snapshots and a source-change-during-probe refusal were exercised.
- Scoped memory uses only Node built-in SQLite, stable project identity, user/project key precedence and ordinary text matching. Eight memory tests include fresh-process persistence and pure read behavior; Luna integration checks additionally cover agent scoping and CLI failures.
- Luna reproduced a CLI failed-save acknowledgement returning success; fixed record/forget to exit nonzero and retained a child-process regression. Root fixed scope-specific empty memory search and duplicate snapshot text.
- CPU demo completed both runs (0.484375/0.71875), synchronized both to MLflow, saved freeform research and recovered a preference/document after reconnecting. Manual terminal checks passed memory listing, research discovery, mode-only plan/discuss switches and exit without generation.
- Both skills validate, local documentation links resolve, npm audit reports zero vulnerabilities, and the dependency list contains only the original Pi/Typebox runtime and TypeScript tooling.
- The first v0.4 live attempt stopped at a test assertion expecting README.md instead of the correct outputs/README.md capture name. Runtime capture was correct; assertion fixed and the full corrected eleven-stage free-model rerun passed. Its failed report is retained rather than counted as a pass.

### Version 0.4 final result

- All 77 tests passed, zero skips/failures; deterministic CPU demo, terminal checks, both skill validators, documentation links and zero-vulnerability npm audit passed. Luna supplied independent integration checks and reproduced the CLI failure-status defect that was fixed.
- Actual MiniMax free eleven-phase run passed: discussion, planning, scoped preference, baseline, candidate/research document, fresh-session recall, keyed preference correction, research correction, diagnostic failure, refused launch and approved cancellation. All executed runs synchronized to MLflow with complete captures; all recorded processes stopped. Evidence summary: `docs/live-eval-v04.json`; reproduction/limits: `docs/validation.md`.
- Shipped dependency set is the original Pi/Typebox runtime plus TypeScript tooling. No Mem0, embedding/vector dependency, memory model download, paid provider fallback or OpenCode. Earlier SDK prototype scratch is historical and not used by the application.
- Nine tools remain: six reused scoped Pi tools plus experiment_read, experiment_run and memory. Eleven workflows and two entry skills/fifteen references remain. Research documents are freely organized; original research records remain recoverable through explicit export/archive compatibility.

Next work remains representative user repositories, scientific explanation quality, larger-artifact/data reproducibility requirements and measured resource policies. This release does not claim full V1 acceptance, automatic statistical validity or general skill efficacy.

## Version 0.5 — reuse Pi's interactive terminal UI

User direction: use Pi's UI with MLStack changes. Replace the prototype readline chat with the public Pi interactive mode and a reviewed inline MLStack extension. Keep the execution, memory, research and capture backend; preserve nine model tools and existing mode/approval constraints. No OpenCode, paid provider substitution or external extension discovery.

- [x] Verify public SDK runtime/UI integration and lifecycle contracts against installed Pi 1.3.0.
- [x] Mount Pi InteractiveMode with MLStack commands, visible mode/status, native approval dialogs and refreshed context.
- [x] Preserve scoped tools across new sessions/model changes and route/block native shell shortcuts consistently with host policy.
- [x] Keep deterministic CLI commands usable without credentials and provide a plain terminal fallback when explicitly requested.
- [x] Exercise terminal behavior and meaningful mode/approval/session regressions, using Luna testing where useful.
- [x] Update launch instructions, actual validation results and this tracker.

### Version 0.5 final verification

- Final suite: 85 passed, zero failed/skipped (`work/test-v05-final.log`). Luna’s offline actual SDK lifecycle regression passed with no implementation defects found.
- Real terminal smoke: native Pi startup, mode change, run listing, blocked shell shortcut with file absence verified, fresh conversation, help and exit passed (`work/terminal-smoke-v05.ansi`). No generation request was made.
- Default chat now uses Pi InteractiveMode; `--plain` retains the original prompt. Native approvals, mode footer, trusted workflow/operation commands and per-turn context use the existing scoped backend. Nine tools, dependencies and persistent experiment/memory formats retained.
- Previously requested MiniMax/NVIDIA free IDs were missing from the current catalog. UI checks used a catalogued free model offline; prior v0.4 live workflow results are not counted as v0.5 generation validation.
- Launch and boundaries documented in `docs/terminal-ui.md`; deterministic CLI remains usable without a terminal/provider credentials.

### Local provider setup — 22 October 2026

- Validated the existing environment OpenRouter key against the authenticated key endpoint; saved it in Pi's private credential store without logging its value.
- Replaced the unavailable saved default with the user's previously authorized `nvidia/nemotron-3.5-super-vl:free`, confirmed in OpenRouter's current live catalog. Added explicit Pi-compatible model metadata to the private agent configuration because the bundled catalog lacks this free ID.
- Confirmed `createTerminalRuntime` resolves the configured default without `--model`. No application source changes or paid model requests were needed.


## Public repository preparation — 24 October 2026

Target: public `shasank0001/MLstack-V1`. The user chose to leave the project unlicensed for now.

- [x] Review README guidance and established project examples; rewrite onboarding and documentation links.
- [x] Exclude credentials, generated files, environments, run state and scratch work; preserve local copies.
- [x] Validate a clean source checkout, check documentation links and scan the staged content for secrets.
- [x] Create the public GitHub repository, push the initial commit and verify its visibility and contents.

Preparation notes: used GitHub’s `create-readme` skill after source review, with Pi/MLflow/Typer README examples. Scratch research was moved under ignored `work/`; local environments and run state were preserved. Added setup/contributor guides and a Linux CI workflow with pinned action revisions. A clean source export revealed an environment-dependent memory-path test; it now explicitly tests override precedence and restores environment values. Updated only the Undici/Zod transitive resolutions to patched versions while retaining Pi 1.3.0. Known-key and token-pattern scanning plus staged Markdown link checks passed; generated/local files are excluded.

Final local preparation: fresh npm install, type-check, all 85 tests (zero skips), README init/status commands, staged link/credential checks and zero-vulnerability npm audit passed on 24 October 2026. Detailed scope is recorded in `docs/validation.md`.

Published repository: https://github.com/shasank0001/MLstack-V1 — public, default branch `main`. Initial source commit `269bef7` was pushed and its remote hash and root contents verified. Local dependency environments, keys, scratch research and experiment state were retained outside Git. GitHub CI runs independently of the passing local clean-checkout checks. The project remains unlicensed by explicit user choice.

---

## Version 0.6 → 1.0 Master Plan — locked 10 December 2026

### Core Architectural Decisions

1. **Agent-agnostic control plane first (`mlctl --json`):** Worktrees, locks, ledger, watchdogs, and diagnostics live underneath the agent with zero LLM/Pi dependencies, so Pi, Claude Code, Codex, and OpenCode drive the exact same contract. Read-only `mlctl` commands always read `.mlstack/ledger.db` directly in WAL mode.
2. **Interactive Mode vs. Autonomous Study Mode:**
   - *Interactive Mode:* per-run approval, optional worktrees, no file locks (keeps day-to-day human work fast).
   - *Autonomous Study Mode:* study-level approval, required git worktrees + symlinked read-only caches + parent `git diff`, file-tier locks (`immutable_paths` / `mutable_paths`), fixed command template, hard caps (`max_runs`, `max_wall_time_sec`, `max_total_wall_time_sec`), and full watchdogs. Autonomous studies can adopt an existing interactive baseline run as their root `parent_run_id`.
3. **File-tier locks + CLI escape hatch + `protocol_epoch`:**
   - Lock small eval/split scripts and manifests only (never multi-GB datasets).
   - Support two-phase `train → eval` so locked evaluation runs in a separate process from mutable training code.
   - Before every autonomous launch, verify `git status --porcelain` in the worktree (reject untracked files outside allowed outputs, reject edits outside `mutable_paths`, verify SHA-256 of every `immutable_paths` entry).
   - Escape hatch is a CLI state machine usable by external agents and Pi alike: `mlctl study propose-unlock --patch ... --reason ...` (`paused_awaiting_approval`) → human approves via `mlctl study approve-unlock` (or Pi modal) → applies patch, bumps `protocol_epoch` / `immutable_digest`, and marks pre-fix vs. post-fix runs `not_directly_comparable`.
4. **No `mlstackd` daemon in v1.0:** Keep v0.5's battle-tested detached per-job supervisor (`worker.ts`) with PID-reuse-safe `/proc` cleanup; relax heartbeat writes from 250ms to 2–5s so SQLite WAL (`busy_timeout=10000`, `BEGIN IMMEDIATE`) stays contention-free. Deliver Pi wakeups via `.mlstack/wakeups.jsonl` / `events` polling while Pi is open. Revisit `mlstackd` only in v2.0 for parallel/remote workers.
5. **Opt-in 25% baseline pruning & safe GPU-idle detection:** Default auto-pruning only stops clear divergence, flatlining, NaN/Inf, OOM, or budget overruns; 25% baseline pruning is opt-in per study. Tier 1 GPU-idle watchdog requires a startup grace period before step 1, a configurable sustained window (default 180–300s), and confirmation that process CPU/stdout is also stalled.
6. **Context-resetting autonomous study driver:** Each autonomous iteration runs in a fresh turn fed a bounded state packet (`study goal + locks/budget remaining + runs tree + latest diagnostics_json + latest git diff + research/summary.md`) so run #25 stays as sharp as run #1.
7. **Explicit v1.0 cuts / deferrals:** Defer `mlstackd`, remote `mlworker` / Tailscale / `git bundle` / offline replay, parallel multi-agent scheduling, `max_cost_usd`, standalone `py-spy` profiler CLI, W&B/Trackio sinks (keep pluggable sink interface, ship async MLflow first), and `error_slices` until post-v1.0.

### Pre-v0.6 — v0.5 Audit & Polish (Completed 10 December 2026)

- [x] Audit `skills/ml-project/` and `skills/ml-research/` (all 15 reference playbooks): classified every file as keep / condense / cut and consolidated **17 files (6,161 words) → 1 entry skill (`skills/ml-research/SKILL.md`) + 6 lean references (`define`, `onboard`, `experiment`, `review`, `resume`, `debugging`) (1,839 words, 70% reduction)** incorporating Karpathy's `autoresearch`/`program.md` & Recipe, Google Brain's Deep Learning Tuning Playbook, AIDE/R&D-Agent patterns, Kapoor-Narayanan leakage checks, Dwork/Roelofs adaptive-overfitting guards, Bouthillier/Agarwal/Picard tiered comparison gates, and Anthropic's context-engineering / `prompt-audit` discipline.
- [x] Audit `src/workflows.ts` and `src/terminal-ui.ts`: consolidated **11 workflow routes → 5 core routes** (`define`, `onboard`, `experiment`, `review`, `resume`), slimmed `workflowPrompt()`, and stopped wrapping ordinary non-`/ml` chat in forced workflow-selection prompts.
- [x] Audit `src/agent.ts`, `cli.ts`, and `src/core.ts`: deduplicated `appendSystemPrompt`, removed dead legacy CLI/Pi slash commands (`remember`, `recall`, `supersede`, `diagnose` alias; internal `src/core.ts` archive compatibility retained until v0.6 drops `memories`), and kept the 9 model tools clean for v0.6.

### v0.6 — Execution Control Plane, `mlctl --json` & Real-Repo Testbed

- [x] Migrate `.mlstack/state.sqlite` → `.mlstack/ledger.db` with `parent_run_id`, `worktree_branch`, `protocol_epoch`, eval-peek counter keyed to split identity (`dataset_version + split_digest`, never reset on `protocol_epoch` bump, tracking validation vs. holdout/test separately; noting ad-hoc `project_bash` runs bypass it), study lock/cap schema, and drop legacy `memories` FTS5 table *after* a one-time `export-research` migration step.
- [x] Implement Interactive vs. Autonomous Study Mode, including adopting an interactive baseline run as a study root and enforcing a clean-repo / `mlstack/study-<id>-base` ref policy before creating worktrees.
- [x] Implement local git worktree isolation (`worktrees/RUN_ID`), symlinked read-only caches (datasets, HF cache, uv cache), isolated per-run outputs/checkpoints, and archived parent-child `git diff`.
- [x] Implement `immutable_paths` + `mutable_paths` pre-launch verifier (`git status --porcelain` + SHA-256 checks), two-phase `train → eval` execution, and CLI escape hatch (`propose-unlock` / `approve-unlock` with `protocol_epoch` bump).
- [x] Implement live `metrics.jsonl` streaming ingestion (backward-compatible with v0.5 `metrics.json`) + ~30-line zero-dependency Python helper (`mlstack_log.py`) for 3-line PyTorch onboarding.
- [x] Replace hardcoded 6-package env probe with real GPU/CUDA/driver + `uv.lock`/`requirements` fingerprinting.
- [x] Build the core `mlctl --json` CLI (`study`, `run`, `runs`, `tree`, `diff`, `compare`, `logs`, `cancel`, `status`, `events`) with daemon-independent WAL reads; in `mlctl compare`, report `lines_added`/`lines_removed` vs. `parent_run_id` on `mutable_paths` only (tie-breaker, ignoring whitespace/generated files) and deterministic statistics (`n`, paired/unpaired, fixed RNG seed, refuse cross-epoch comparisons, declare aggregation point, omit bootstrap CI when `n < 5`).
- [x] Validate end-to-end on a real 1–3 minute GPU PyTorch benchmark repository (e.g., CIFAR-10 / TinyStories / small nanoGPT).

#### v0.6 Verification Notes (10 December 2026)

- **Deterministic & integration suite:** `npm run check` and `npm test` pass **91/91** tests (0 failed, 0 skipped, including real local MLflow via `.venv/bin/python`, `state.sqlite → ledger.db` migration with one-time `export-research` before dropping `memories`/`memory_fts`, `eval_peeks`, autonomous study locks/caps/worktrees/two-phase `train → eval`/unlock escape hatch, `metrics.jsonl` streaming + `mlstack_log.py`, GPU/lockfile fingerprinting, and `mlctl --json` WAL reads + statistical `compare`).
- **Real GPU PyTorch benchmark (`work/benchmarks/nanogpt-gpu`):** Validated end-to-end via `mlctl --json` on an NVIDIA GeForce RTX 5060 Laptop GPU (8151 MiB, driver `595.99.02`, CUDA `13.2`, PyTorch `2.8.0+cu128`) using TinyShakespeare char-level nanoGPT with symlinked read-only `datasets/`, locked `eval.py`, mutable `train.py`, two-phase `train.py → eval.py`, and 3-line `mlstack_log.py` streaming.
  - Baseline (`lr=3e-4`, `n_embd=128`, 400 steps): `val_loss = 2.396075` (`val_bpb = 3.4568`, 6.1s on `cuda`).
  - Candidate (`lr=1.5e-3`, `n_embd=192`, 600 steps, child of baseline): `val_loss = 1.68` (`delta = -0.716075`, mutable-only diff `+3/-3` lines on `train.py`, `n=1`, `paired=true`, `bootstrap_ci=null` omitted for `n < 5`, `eval_peeks=2`).
  - Hardware validation caught a cold-GPU `nvidia-smi` wakeup timeout at 1500ms; increased `probeGpu` timeout cap to 5000ms.

### v0.7 — Zero-Token Watchdogs, Diagnostics & Async MLflow

- [x] Upgrade detached supervisor (`worker.ts`) to 2–5s heartbeats + `nvidia-smi` GPU utilization, peak VRAM, and step/sec telemetry capture.
- [x] Implement Tier 1 process-local watchdogs (NaN/Inf loss, CUDA OOM, sustained GPU+CPU/stdout idle with startup grace, per-run wall-time) and Tier 2 study watchdogs (clear divergence/flatlining, study `max_runs` / `max_total_wall_time_sec` caps, opt-in 25% baseline pruning).
- [x] Implement automatic post-run `diagnostics_json` (loss slopes, train/val gap, step throughput, peak VRAM) and compact `mlctl runs tree --json`.
- [x] Add optional multi-seed confirmation gate (`promote_after_seeds`) before promoting a candidate to the new parent baseline.
- [x] Add worktree & checkpoint disk retention policy (keep checkpoints for `baseline + top-K + latest`; prune losing worktrees after archiving diff, metrics, and diagnostics).
- [x] Refactor MLflow into a pluggable non-blocking async telemetry sink interface (shipping async MLflow in v1.0).

#### v0.7 Verification Notes (10 December 2026)

- `npm run check` and `npm test` pass **95/95** tests (0 failed, 0 skipped, including real detached async MLflow publication via `TelemetrySink` / `MlflowTelemetrySink`, Tier 1 NaN/OOM/idle+grace and Tier 2 divergence/flatline/wall-time/opt-in 25% pruning watchdogs, live supervisor NaN termination with `diagnostics.json` + `.mlstack/wakeups.jsonl`, `mlctl runs tree --json`, `promote_after_seeds` multi-seed gate, and `mlctl study prune` retention policy).

### v0.8 — Autonomous Study Driver & Core Agent Upgrade

- [x] Build the context-resetting outer autonomous study loop (`mlctl study step`, `runAutonomousStudyLoop`, Pi `/study-step` + `runPiAutonomousStudy`) with a compact per-iteration state packet usable by Pi, Claude Code, and Codex.
- [x] Replace static prose playbooks with a tight, progressive declarative `Researcher` profile (`profile.yaml` + `SKILL.md` + `AGENTS.md` shim) driven by `runs tree`, `git diff`, and `diagnostics_json`, wired into both `mlctl profile show` and Pi's bundled skills (building on the 5 core workflows consolidated in Pre-v0.6).
- [x] Wire compact watchdog & run-completion wakeups into Pi Terminal UI via `.mlstack/wakeups.jsonl` / `events`, plus native Pi `/study-approve` and `/study-unlock` confirmation modals.

#### v0.8 Verification & Hardening Notes (10 December 2026)

- Initial v0.8 pass: **101/101** tests passed (0 failed, 0 skipped).
- Post-v0.8 Opus + Neon full-codebase audit hardening:
  - Enforced human TTY confirmation boundary on `mlctl study approve`, `mlctl study approve-unlock`, and `mlctl run approve` (failing closed for non-TTY agents unless explicit host callback or `MLSTACK_ALLOW_NON_INTERACTIVE_APPROVAL=1` + `--yes`).
  - Passed `MLSTACK_SEED` to child processes so multi-seed autonomous confirmation (`promote_after_seeds > 1`) works with locked `command_template` and identical `source_digest`.
  - Isolated two-phase `train → eval` metrics paths (preventing mutable `train` from forging primary eval metrics), terminated lingering `train` process-group descendants before `eval`, and re-checked `assertAutonomousStudyReady` between phases.
  - Hardened `verifyWorktreeLocks` against `.gitignore`d files (`__pycache__/*.pyc`, `.env`), validated `approveStudyUnlock` staged diffs strictly against `immutable_paths` regular files, pinned optional `metric`/`direction`/`protocol` + restricted `metrics_file` on autonomous studies, fixed dangling-symlink checks and stale `.ledger-migrate.lock` recovery, shortened `launch()` SQLite `BEGIN IMMEDIATE` hold time, deduplicated JSONL/dual-file ingestion, fixed CPU-tick idle watchdog when DataLoader workers exit, protected `unknown` runs in `applyRetentionPolicy`, fixed custom async `TelemetrySink` dispatch, wired `experiment_run` for autonomous studies, and implemented Pi `/study-step --run`, `/study-approve`, `/study-unlock` modals, and `runPiAutonomousStudy`.
  - Noted environment boundaries honestly: GPU telemetry uses `nvidia-smi` polling (not embedded NVML C bindings), and `symlink_caches` rely on host directory permissions / OS mounts rather than kernel read-only bind mounts.

### v0.9 → v1.0 — `mlctl inspect`, Hardening & Final-Year Demo (Completed 10 December 2026)

- [x] Implement fast-cached `mlctl inspect` in MLStack's isolated Python env (schema, nulls, cardinality, class balance, memory footprint, 3 sample rows in <300 tokens; cached by `realpath + size_bytes + mtime_ns + head 64 KB + tail 64 KB` hash).
- [x] Add declarative `Perf Optimizer` and `Data Curator` profiles (`profiles/perf-optimizer/`, `profiles/data-curator/`) alongside `Researcher`, wired into `mlctl profile list|show` and Pi's bundled skill allowlist.
- [x] Execute full real-repo autonomous study demo (including Tier 1 `nan_inf` watchdog kill recovery and 2-seed winner promotion via `MLSTACK_SEED`) on RTX 5060 GPU and archive an offline-replayable `.mlstack/ledger.db` demo bundle (`work/demo-bundle-v10/` + verified summary in `docs/demo-v10.json`).

#### v1.0 Final Verification & Real GPU Demo Notes (10 December 2026)

- **Deterministic & integration suite:** `npm run check` and `npm test` pass **109/109** tests (0 failed, 0 skipped), including real local MLflow sync/import/retry, fast-cached `mlctl inspect` (<300 tokens, head+tail cache invalidation), all 3 declarative profiles, and post-review security/watchdog/two-phase regressions.
- **Real GPU autonomous study demo (`work/demo-bundle-v10`, evidence in `docs/demo-v10.json`):** Executed end-to-end via `mlctl --json` on NVIDIA GeForce RTX 5060 Laptop GPU (`torch 2.8.0+cu128`, CUDA) on TinyShakespeare nanoGPT with locked `eval.py`, mutable `train.py`, symlinked `datasets/`, two-phase `train → eval`, and `promote_after_seeds: 2`:
  - `mlctl inspect`: 40,000 lines inspected in 564 chars (~140 tokens); cache miss → hit verified (`cached: true`).
  - Baseline (`run-cd02b497-4c7`, seed 42): `val_loss = 2.449232`, `peak_vram_mib = 511`, `steps_per_sec = 68.767`, `flags = ["loss_decreasing"]`.
  - Watchdog kill (`run-18a3d32e-899`, `lr=50.0` unclipped): stopped live by Tier 1 `nan_inf` watchdog (`status = cancelled`, `flags = ["watchdog:nan_inf"]`), logged wakeup to `.mlstack/wakeups.jsonl`, and surfaced cleanly in `mlctl study step`.
  - Multi-seed winner (`run-4fdaa4c9-33b` seed 42 & `run-f5f7b087-851` seed 43 via `MLSTACK_SEED`): identical `source_digest`, mean `val_loss = 1.746485` (`delta = -0.702747` vs baseline), promoted via `mlctl study promote`, `eval_peeks = 3`.
  - Retention & offline replay: `mlctl study prune` reclaimed losing/killed worktrees after archiving `diff.patch`, `metrics.snapshot.json`, and `diagnostics.json`; `work/demo-bundle-v10/.mlstack/ledger.db` (104 KB) replays offline via read-only WAL `mlctl status`, `runs tree`, `study step`, and `compare`.

### v1.0.1 → v1.2 — Pre-v2 Hardening, Linux Sandboxing, v2 Seams & Agent Research Intelligence (Completed 11 December 2026)

- [x] **Security & audit hardening:** TOCTOU pre-confirmation binding on `mlctl run approve`, `study approve`, and `study approve-unlock`; human TTY gate on `mlctl cancel --orphan`; post-unlock epoch-2 baseline reset; ascending `events({ since_seq })` pagination; `inspectDataset` post-`realpath` `.mlstack` exclusion + `maxColumns` cache key + wide `--label` preservation; concurrent `.launch.lock`; zero circular ESM imports.
- [x] **v1.0.1 Watchdogs, Diagnostics & Docs Sync:** Per-metric `computeStepsPerSec`, `CUDA_VISIBLE_DEVICES` & descendant process-tree GPU/CPU telemetry, `primary_metric_slope_*` for maximize metrics, multi-seed `tie_breaker_diff`, failure `error_excerpt` forensics in `StudyStatePacket`, and full `README.md` + `docs/` sync (including `docs/mlctl.md`).
- [x] **v1.1 Scale, Linux Sandbox, v2 Seams & CLI Parity:** `ledger.db` schema v3 with JSON expression indexes & `migrations` table, cached `summary_metrics` on `Run`, `ExecutionBackend` seam (`src/backend.ts`), `events.seq` multi-consumer wakeup cursor + `wakeups.jsonl` rotation, `sandbox.mode: "auto" | "required" | "off"` (`bwrap` read-only `/` + `--unshare-net` + read-only `immutable_paths`/`eval` + GPU passthrough + `systemd-run --user --scope` cgroups v2), config-driven async `TelemetrySink` registry (MLflow + Hugging Face Trackio), and canonical `mlctl` lifecycle commands (`init`, `reconcile`, `study stop|complete|resume|candidates|report`, `run wait`, `sink list|status|retry`, `dataset inspect`).
- [x] **v1.2 Search Steering, Statistical Rigor, Error Slices & Reports:** Windowed `runs_tree` for 100+ run studies, zero-token `search_guidance` (`stagnation_count`, `pareto_frontier`, `dead_branches`, `recent_sibling_attempts`, `eval_peeks_warning`, `duplicate_digest_warning`), `rliable` `probability_of_improvement`, exact/MC `paired_permutation_p_value`, optional `promote_require_ci` gate, wall-time-aligned baseline pruning + ASHA-lite rungs, bounded `error_slices` (`mlstack_log.log_slices`), and self-contained offline HTML5 `mlctl study report` with inline SVG trajectory & Pareto charts.

### Historical v2.0 notes (superseded by Phases 2 & 3 above)

Previously deferred items (zero-setup SSH runner via `ExecutionBackend`, local multi-GPU slot allocation via `Job.device_ids` / `lease`, persistent `mlworker`, and optional parallel multi-agent scheduling) are now organized into the active roadmap under **Phase 2 · Sprint 10** (single-agent local multi-GPU) and **Phase 3** (remote SSH compute and demand-driven scale-out).
