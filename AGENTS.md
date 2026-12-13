# AGENTS.md — MLStack Development Guide

MLStack is a Linux-only local ML experiment workbench built with Node.js 22.19+, TypeScript (`NodeNext` ESM), built-in `node:sqlite`, the Pi SDK (`@earendil-works/pi-coding-agent` 1.3.0), and an isolated Python MLflow adapter.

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
- **Opt-in live evaluations** (`npm run test:workflows`, `npm run test:skills`) consume provider quota and require an explicit `MLSTACK_LIVE_MODEL`. Never run them unless explicitly requested.

## Repository Layout

| Path | Responsibility |
| --- | --- |
| `cli.ts`, `mlctl.ts` | Pi terminal runtime (`createTerminalRuntime`), `--plain` fallback, and agent-agnostic `mlctl --json` CLI |
| `src/agent.ts` | 9 model tools, system prompt, host mode enforcement, skill read allowlist, model resolution |
| `src/workflows.ts` | 5 core `/ml` routes (`define`, `onboard`, `experiment`, `review`, `resume`), mode parsing, skill manifest |
| `src/terminal-ui.ts`, `src/wakeups.ts` | Pi extension hooks, slash commands, approval dialogs, `.mlstack/wakeups.jsonl` notifications, bang-shell and session-import guards |
| `src/core.ts`, `src/store.ts` | SQLite `ledger.db` (WAL), studies, run proposals/approvals, metrics validation/JSONL, `eval_peeks`, comparisons |
| `src/study.ts`, `src/study-driver.ts`, `src/worktree.ts`, `src/compare.ts` | Autonomous study mode, context-resetting `study step` state packet, git worktree isolation, file-tier locks, unlock escape hatch, deterministic statistical `compare` |
| `profiles/`, `src/profile.ts` | Declarative profiles (`researcher`, `perf-optimizer`, `data-curator`) with `profile.yaml`, `SKILL.md`, and `AGENTS.md` shim for Pi, Claude Code, and Codex |
| `src/dataset-inspect.ts`, `python/dataset_inspect.py` | Fast-cached `mlctl inspect` (<300 tokens; `realpath + size_bytes + mtime_ns + head/tail 64 KB` hash cache) |
| `src/provenance.ts`, `src/evidence.ts`, `src/artifacts.ts` | Source digests, immutable evidence artifacts, capture manifests, GPU/lockfile env probing |
| `src/inspection.ts` | Bounded run inspection, log tails, compatibility facts, read-only queries |
| `src/memory.ts`, `src/research.ts` | Scoped local SQLite context memory (`user`/`project`) and freeform `research/**/*.md` discovery |
| `src/supervisor.ts`, `src/worker.ts`, `src/process.ts`, `src/watchdogs.ts` | Detached per-job supervisor, 2–5s heartbeats, `nvidia-smi` GPU telemetry, Tier 1/2 watchdogs, two-phase `train → eval`, `/proc` PID-reuse-safe cleanup |
| `src/diagnostics.ts`, `src/retention.ts`, `src/telemetry-sink.ts`, `src/mlflow.ts`, `python/` | Post-run `diagnostics.json`, worktree/checkpoint retention, pluggable async telemetry sink (MLflow), `mlstack_log.py`, pinned Python requirements |
| `skills/ml-research/` | Bundled `SKILL.md` + 6 references (`define`, `onboard`, `experiment`, `review`, `resume`, `debugging`) |
| `packages/` | Private npm workspaces reserved for modular extraction (`@mlstack/contracts`, `@mlstack/engine`, `@mlstack/evaluate`, `@mlstack/autonomy`, `@mlstack/cli`) |
| `workflows/`, `integrations/`, `benchmarks/` | Migration destinations for portable workflows, optional external hosts/adapters, and benchmark entry points |
| `test/` | `node:test` unit, regression, and integration tests |
| `docs/` | Operating guides (`mlctl.md`, `metrics.md`, `workflows.md`, `artifacts.md`, `memory.md`, `configuration.md`), Sprint 0 architecture audit (`docs/architecture/`), and historical records |

## Core Architecture & Safety Invariants

Do not weaken or bypass any of these invariants:

1. **Host-controlled workflow modes (`discuss` / `plan` / `act`):**
   - Modes are enforced in application tool code on every call and re-checked after approval waits. Skills and prompt text can never widen permissions.
   - `discuss`: read-only (zero DB mutations, zero file writes, zero approval prompts).
   - `plan`: read + exact named planning Markdown files + `research/**/*.md` + `experiment_run(action="plan")`.
   - `act`: code edits + approval-gated `project_bash` (timeout 1–60s) and `experiment_run(action="start"|"stop")`.
   - Selecting `act` mode never approves a job or command; each execution still requires explicit approval.
2. **Approval binding & TOCTOU protection:**
   - Approvals bind to the exact command array, run specification, and source file digest. Any source/config change—including while approval is pending or during interpreter probing—invalidates approval.
   - Declined launches leave a proposed run with no job; refused requests are not re-prompted in the same user turn.
   - Never infer batch approval or auto-launch sweeps (until explicitly governed by a future Autonomous Study Mode).
3. **Managed execution & independent failure reporting:**
   - Commands are argument arrays, never shell strings.
   - Managed runs use one detached supervisor per job (`worker.ts`) that survives chat exit; duplicate launch requests return the existing job.
   - Process exit status, metric ingestion, artifact capture, and MLflow publication are tracked and reported separately so one failure never fabricates or hides another.
4. **Path, UI, and model boundaries:**
   - Canonicalize paths and reject symlinks, escapes outside the project root, direct writes to `.mlstack/`, and ambiguous Unicode paths.
   - Keep native Pi `!` / `!!` shell shortcuts and session resume/fork/tree imports disabled.
   - Never silently substitute an unavailable model or fall back to a paid model.
   - Never automatically install packages, upload sessions/data, or submit cloud training. Do not use OpenCode.
5. **Dependencies:**
   - Keep `@earendil-works/pi-coding-agent` pinned to `1.3.0` and preserve the `undici` and `zod` overrides in `package.json` (and lockfile) unless deliberately upgrading and re-verifying SDK tests.

## Code Style & Testing Guidelines

- **TypeScript:** Strict mode with `noUncheckedIndexedAccess: true` and `NodeNext` ESM (use `.js` extensions in relative TS imports). Keep code concise and direct.
- **Tests:** Write focused behavioral and regression tests using `node:test` and `node:assert/strict`. Prioritize safety boundaries, refusal/retry behavior, source-change invalidation, persistence, and process-lifecycle invariants. Avoid duplicate fixtures, obsolete assertions for removed features, or brittle checks on non-contract prose.
- **Documentation:** Keep `README.md` focused on getting started, put detailed contracts in `docs/`, and update `plan.md` when milestones, scope, or validation results change. Remember: a passing software test does not validate an ML result or scientific claim.
