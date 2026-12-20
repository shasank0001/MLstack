# AGENTS.md — MLStack Development Guide

MLStack (`2.0.0-rc.1`, Apache-2.0) is a Linux-only local ML experiment workbench and Desktop control plane built with Node.js 22.19+, TypeScript (`NodeNext` ESM), built-in `node:sqlite`, multi-provider subscription-backed coding agents, a React 19 + Vite 6 Workbench UI, an Electron Linux Desktop shell (`AppImage`/`.deb`), and an isolated Python MLflow adapter.

Always check [plan.md](plan.md) before starting substantial work — it holds the locked product direction, Phase 1 modular refactoring roadmap (Sprints 2–7, feature-frozen), Phase 2–3 plans, and active checklist.

## Git Workflow: Keep Making Small Commits

- **Commit early and often as you work.** Make small, focused commits for each coherent unit of change.

## Delegation & Subagent Model Policy

- For redundant or simple non-coding work (e.g., summarizing logs, repetitive bookkeeping, simple doc/checklist checks), delegate using the **GLM Flash** model through **Mistral Vibe**.
- **Never use GLM Flash / Mistral Vibe for writing, editing, or reviewing code** — keep all code authoring and engineering work on the primary coding model.

## Commands

```bash
npm run check          # TypeScript type-check (tsc --noEmit)
npm test               # Build + full deterministic test suite (no AI calls)
npm run build          # Compile TypeScript to dist/
npm run demo           # Synthetic CPU PyTorch demo (output in work/demos/)
```

- **MLflow integration tests** run automatically when `.venv/bin/python` exists (or `MLSTACK_TEST_MLFLOW_PYTHON` is set); otherwise they report explicit skips.
- **Provider access** requires an explicit request for live evaluations. Use mock ACP for offline Workbench tests. Never substitute another provider or a paid model.

## Repository Layout

| Path | Responsibility |
| --- | --- |
| `packages/contracts/` (`@mlstack/contracts`) | Shared experiment, protocol, metrics, evidence, diagnostic, and status records + structural validators (zero runtime deps, zero `node:*`) |
| `packages/engine/` (`@mlstack/engine`) | Authorized execution, detached supervisor/worker (`worker-phase`, `worker-monitor`, `worker-finalize`), Linux sandbox, git worktrees, watchdogs/telemetry, SQLite WAL `ledger.db`, immutable evidence, retention, and pluggable sink dispatch (`@mlstack/contracts` + `node:*` only) |
| `packages/evaluate/` (`@mlstack/evaluate`) | Pure scientific comparability, matched-seed bootstrap/permutation statistics, diagnostics math, error-slice ranking, promotion eligibility, and report data (`@mlstack/contracts` only, `"types": []`) |
| `packages/autonomy/` (`@mlstack/autonomy`) | Context-resetting autonomous study loop, state packet assembly (`buildStudyStatePacket`), pluggable `SearchStrategy` (`defaultSearchStrategy`, `nullSearchStrategy`), minimal `AgentAdapter` interface, and Engine+Evaluate analysis helpers |
| `packages/cli/` (`@mlstack/cli`) | Single canonical operational CLI (`mlctl --json`, including `mlctl study auto`), shared operational actions (`operations.ts`), offline HTML report rendering (`report.ts`), and pluggable integration hooks (`extensions.ts`; zero Pi/TypeBox deps) |
| `packages/daemon/` (`@mlstack/daemon`, binary `mlstackd`) | Headless control-plane daemon: modular REST/SSE routes (`routes/{projects,studies,runs,approvals,auto-mode,chat,context,events,mcp,providers,remote}.ts`), versioned scope-based auth (`desktop-admin`, loopback-only `browser-local`, `remote-monitor`, `coordinator`), private-network socket filter (`net.ts`), TOCTOU approval bindings (`approvals.ts`), durable `AutoModeController`, `mlstack-mcp` (`mcp/`, read/propose ML tools + read-only cross-provider subagent delegation), Tailscale Serve & single-use QR pairing (`remote/`), and `mlctl study auto` daemon client (`client.ts`) |
| `workflows/`, `skills/`, `profiles/` | Standalone portable Markdown ML methodology (`skills/ml-research/`), reusable workflow definitions/profile discovery (`workflows/`), and declarative profiles (`researcher`, `perf-optimizer`, `data-curator`) with zero workspace/external deps |
| `integrations/` | Optional external hosts & adapters: `agents/{acp,antigravity,codex,claude,registry.ts}` (generic stdio ACP for Antigravity/Mistral Vibe/Gemini CLI/custom specs, Codex `app-server`, Claude Agent SDK/CLI, zero silent substitution), `mlflow/`, `trackio/`, `dataset-inspect/`, `memory/`, and `helper-python.ts` (zero Pi/TypeBox) |
| `apps/workbench/` (`@mlstack/workbench`) | React 19 + Vite 6 Workbench frontend (sole UI: `@pierre/diffs`, `@base-ui/react`, `lucide-react`, Study-first workspace, provider/model/effort pickers, Desktop `PairPhoneModal`) and thin compatibility launcher (`apps/workbench/server/index.ts`) |
| `apps/desktop/` (`@mlstack/desktop`) | Lean Linux Electron desktop shell: spawns independent Node 22.19+ `mlstackd` with stdin-only `desktop-admin` secret and `--no-browser-local --require-auth-for-reads` (cancellable startup prevents orphan daemons), `contextIsolation`/`sandbox: true` preload + `isTrustedSender` IPC, native folder picker & OS notifications, `--version`-verified Linux "Open in IDE" launcher, mode-`0o600` window-state persistence, and `AppImage`/`.deb` packaging (NO Snap/Flatpak) |
| `cli.ts`, `mlctl.ts`, `mlstackd.ts`, `src/` | Root compiled entry points (`dist/mlctl.js`, `dist/mlstackd.js`, thin `dist/cli.js` wrapper delegating to `mlctl`, `dist/src/worker.js`, `dist/src/telemetry-sink.js`) and thin `src/*` compatibility re-exports preserving public imports and relative resource paths |
| `python/` | Isolated Python helpers (`mlstack_log.py`, `dataset_inspect.py`, `mlflow_helper.py`, `trackio_helper.py`, pinned `requirements.txt`) |
| `benchmarks/`, `test/` | Benchmark entry points and `node:test` unit, boundary/cycle, regression, and integration tests |
| `docs/` | Operating guides (`mlctl.md`, `metrics.md`, `workflows.md`, `artifacts.md`, `memory.md`, `configuration.md`, `validation-v2.md`), Sprint 0 architecture audit (`docs/architecture/`), and historical records |

## Core Architecture & Safety Invariants

Do not weaken or bypass any of these invariants:

1. **Host-controlled workflow modes (`discuss` / `plan` / `act`):**
   - Modes are enforced in application tool code on every call and re-checked after approval waits. Skills and prompt text can never widen permissions.
   - `discuss`: read-only (zero DB mutations, zero file writes, zero approval prompts).
   - `plan`: read + exact named planning Markdown files + `research/**/*.md` + `experiment_run(action="plan")`.
   - `act`: code edits + approval-gated `project_bash` (timeout 1–60s) and `experiment_run(action="start"|"stop")`.
   - Selecting `act` mode never approves a job or command; each execution still requires explicit approval.
2. **Approval binding, human-only CLI & TOCTOU protection:**
   - Approvals bind to the exact command array, run specification, and source file digest. Any source/config change—including while approval is pending or during interpreter probing—invalidates approval.
   - Require explicit `--dialog` with system Zenity for CLI approvals. Never accept a TTY response, `--yes` or `MLSTACK_ALLOW_NON_INTERACTIVE_APPROVAL`. Only `desktop-admin` may approve, decide unlocks or apply changes via the daemon. Return HTTP 403 for `browser-local`, `remote-monitor` and `coordinator` sessions on those routes.
   - Declined launches leave a proposed run with no job; refused requests are not re-prompted in the same user turn.
   - Never infer batch approval or auto-launch sweeps (until explicitly governed by a future Autonomous Study Mode).
3. **Managed execution & independent failure reporting:**
   - Commands are argument arrays, never shell strings.
   - Managed runs use one detached supervisor per job (`worker.ts`) that survives chat exit; duplicate launch requests return the existing job.
   - Process exit status, metric ingestion, artifact capture, and MLflow publication are tracked and reported separately so one failure never fabricates or hides another.
4. **Path, UI, and model boundaries:**
   - Canonicalize paths and reject symlinks, escapes outside the project root, direct writes to `.mlstack/`, and ambiguous Unicode paths.
   - Never silently substitute an unavailable model or fall back to a paid model.
   - Never automatically install packages, upload sessions/data, or submit cloud training. Do not use OpenCode.
5. **Dependencies:**
   - Maintain zero `@earendil-works/` or `typebox` dependencies and zero retired `undici`/`zod` overrides anywhere in the repository; isolate `electron` and `electron-builder` strictly to `apps/desktop/package.json` (enforced by `test/package-boundaries.test.ts`).

## Code Style & Testing Guidelines

- **TypeScript:** Strict mode with `noUncheckedIndexedAccess: true` and `NodeNext` ESM (use `.js` extensions in relative TS imports). Keep code concise and direct.
- **Tests:** Write focused behavioral and regression tests using `node:test` and `node:assert/strict`. Prioritize safety boundaries, refusal/retry behavior, source-change invalidation, persistence, and process-lifecycle invariants. Avoid duplicate fixtures, obsolete assertions for removed features, or brittle checks on non-contract prose.
- **Documentation:** Keep `README.md` focused on getting started, put detailed contracts in `docs/`, and update `plan.md` when milestones, scope, or validation results change. Remember: a passing software test does not validate an ML result or scientific claim.
