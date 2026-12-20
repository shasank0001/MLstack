# MLStack v2.0 — Desktop Architecture & Refactor Plan

**Status:** Sprints 18–23 complete · 20 December 2026 (`2.0.0-rc.1`)
**Target Window:** 1–3 months (final-year defense milestone first, continuing as an open-source product post-submission)
**Repository Decision (Locked Sprint 23):** Stay in this repository (renamed in-place from `MLstack-V1` to `MLstack`) — do **not** create or migrate to a new GitHub repository.

---

## 1. Locked Product Direction (v2.0)

MLStack v2.0 is a **Linux-first, subscription-friendly agentic Desktop Workbench for ML Research** backed by an independent headless experiment control plane (`mlstackd` + `mlctl --json`).

### Core decisions locked

1. **Primary interface:** Standalone **Electron Desktop App** (`apps/desktop/`, ~870 LOC) wrapping our React 19 + Vite 6 frontend (`apps/workbench/`) and spawning a headless Node 22.19+ control plane daemon (`mlstackd`).
   - **Why Reference & Port instead of forking `pingdotgg/t3code`:** Direct inspection of `pingdotgg/t3code` confirmed ~1.6M LOC (`apps/server` 428k, `apps/web` 421k, `apps/mobile` 323k, `packages/client-runtime` 123k, `apps/desktop` 55k), heavily coupled to Effect-TS, Node 26, pnpm 12, `vite-plus`, and Rust. Porting only the ~3,000 LOC of clean, MIT-licensed blueprints and drop-in libraries gives us every capability we want with **zero upstream rebase tax** and **all existing MLStack safety guarantees preserved**.
2. **Two-Plane Architecture (relaxed coding + strict science):**
   - **Interactive Plane (Relaxed):** T3 Code–style coding experience driving the user's existing subscription-backed coding agents (**Antigravity ACP**, **Codex `app-server`**, **Mistral Vibe ACP**, **Claude Code SDK**) with native subagents/multi-model delegation, collapsible tool-call viewer, image/file attachments, native OS folder picker, syntax-highlighted diffs, and an **"Open in IDE"** launcher. No in-app code editor, no full repo file tree, and no raw PTY terminal (leave heavy editing & terminal to VS Code / Cursor / Antigravity IDE).
   - **Governed ML Plane (`mlstackd`, Strict):** Exclusive owner of `.mlstack/ledger.db`, isolated Git worktrees (`mlstack/*`), `immutable_paths` / `mutable_paths` locks, Linux `bwrap` + cgroups sandboxing, multi-GPU slot scheduling, zero-token watchdogs, statistical comparisons, TOCTOU-bound approvals, Morning Decision Reports, and branch-only Apply (`mlstack/apply-<run_id>`, leaving `main` untouched).
3. **UX hierarchy:** `Project → Studies` (each Study exposes Readiness, Live Experiments/GPU telemetry, Lineage/Charts, Auto Mode controls, Morning Summary, and linked Threads directly—without forcing a chat thread first) plus general Repo Threads.
4. **Multi-provider Auto Mode:** Select any configured subscription-backed provider per study (Antigravity, Codex, Mistral Vibe, Claude Code); add role-based multi-model routing (e.g., frontier planner + cheap log summarizer + adviser review) once single-provider Auto Mode is proven live on real GPUs.
5. **Remote / mobile overnight supervision (zero React Native):** Port T3 Code's ~300-LOC Tailscale Serve + private-network socket filter + 5-min QR pairing flow onto our mobile-responsive web view. Phone sessions receive `["read", "pause", "steer", "resume", "stop"]` scopes only; `["approve", "unlock", "apply"]` stay **desktop-only** (or behind explicit PIN step-up).
6. **Legacy retirement:** Retire **both** Classic Web UI (`?ui=classic`, `ProjectPicker.tsx`, `ChatPanel.tsx`) **and** `integrations/pi/` (dropping `@earendil-works/pi-coding-agent` 1.3.0, `typebox`, and the `undici`/`zod` overrides). Keep `mlctl --json` and offline zero-JS HTML5 reports (`mlctl study report`) canonical.
7. **Compute priority:** Prove real live overnight Auto Mode runs on **local Linux RTX GPU first**, then build Phase 3 `SSHBackend` (referencing `t3code`'s `packages/ssh` ControlMaster & env-probe patterns).

---

## 2. Target Architecture

```mermaid
flowchart LR
  subgraph Desktop["apps/desktop (~870 LOC Electron, AppImage/.deb)"]
    Main["Main Process: spawns mlstackd, holds admin secret, pickFolder, Open-in-IDE, Notifications"]
    UI["apps/workbench (React 19 + @pierre/diffs + @base-ui/react)"]
    Main -- "contextBridge + isTrustedSender IPC" --> UI
  end

  subgraph Phone["Phone Browser (Tailscale Serve HTTPS / LAN)"]
    Mob["Responsive Web View (QR paired, scoped cookie)"]
  end

  subgraph Daemon["packages/daemon (mlstackd, Node 22.19+ headless)"]
    API["Versioned HTTP/SSE API + Scope Auth + Private-Net Filter"]
    MCP["mlstack-mcp (ML read/propose tools + cross-provider subagents)"]
    AP["approvals.ts (TOCTOU digest/epoch/SHA binding, human-only)"]
    AM["AutoModeController (durable queue + checkpoint evals)"]
    Core["@mlstack/engine + @mlstack/evaluate + @mlstack/autonomy"]
    API --> AP --> Core
    API --> AM --> Core
    MCP --> Core
  end

  subgraph Providers["integrations/agents/ (Subscription Backends)"]
    ACP["GenericAcpAdapter (Antigravity, Mistral Vibe, Gemini CLI, ACP Registry)"]
    CDX["CodexAppServerAdapter (codex app-server, ChatGPT sub)"]
    CLD["ClaudeAgentAdapter (claude-agent-sdk, Claude sub)"]
  end

  UI -- "desktop-admin secret" --> API
  Mob -- "monitor/steer scopes only" --> API
  AM --> Providers
  Providers -- "MCP read/propose + delegate_task" --> MCP
```

---

## 3. Target Repository Layout (After Refactor)

| Path | Responsibility | Status vs. Current |
| --- | --- | --- |
| `packages/contracts/` | Shared pure-data experiment/protocol/metrics/evidence/diagnostic contracts (`0` deps, `0` `node:*`) | Keep intact |
| `packages/engine/` | Execution, detached `worker.js`, `bwrap`/cgroups sandbox, git worktrees, watchdogs, GPU slot scheduler, SQLite WAL `ledger.db`, immutable evidence, async sinks | Keep + fix representative-run selection & harden approval checks |
| `packages/evaluate/` | Pure comparability, matched-seed bootstrap/permutation stats, diagnostics, promotion eligibility, report data | Keep intact |
| `packages/autonomy/` | Event-driven `runAutoModeStudy`, state packet assembly, `AgentAdapter`, Pause/Steer/Resume, group-level Decision Reports | Keep + wire durable checkpoint evals & group-level decision delta |
| `packages/daemon/` (`@mlstack/daemon`) | **NEW** — Headless `mlstackd` server extracted from `apps/workbench/server/`: ML REST/SSE API, scoped auth, private-network socket filter, `approvals.ts`, durable `AutoModeController`, `sanitize.ts`, `mlstack-mcp`, Tailscale Serve & QR pairing | Extract from `apps/workbench/server/` |
| `packages/cli/` (`@mlstack/cli`) | Canonical `mlctl --json` CLI (`mlctl daemon`, `mlctl study auto`, `mlctl ui`, `mlctl study report`, etc.) | Done (`mlctl study auto` added; `MLSTACK_ALLOW_NON_INTERACTIVE_APPROVAL` exploit removed in Sprint 19) |
| `integrations/agents/` | Subscription-backed providers: `acp/` (generic ACP stdio client: Antigravity, Mistral Vibe, Gemini CLI, ACP registry), `codex/` (`codex app-server`), `claude/` (`claude-agent-sdk`), `registry.ts` (delegation/subagents) | Generalize `antigravity/` + add `codex/`, `claude/`, `registry.ts` |
| `integrations/` | `mlflow/`, `trackio/`, `dataset-inspect/`, `memory/`, `helper-python.ts` (**remove `integrations/pi/`**) | Delete `pi/` |
| `apps/workbench/` | React 19 + Vite 6 frontend (`@pierre/diffs`, `@base-ui/react`, `lucide-react`, 5 ML panels, Study-first workspace, attachments, persisted theme) — **remove Classic UI** | Refactor & upgrade |
| `apps/desktop/` | **NEW** — Lean ~870-LOC Electron desktop shell (AppImage/`.deb`, native folder picker, "Open in IDE", OS notifications, per-launch `desktop-admin` secret) | Build fresh porting T3 Code patterns |
| `skills/`, `workflows/`, `profiles/` | Standalone portable Markdown ML methodology & profiles | Keep intact; move `resolveBundledSkillRead` out of deleted `pi/` |
| `python/`, `examples/`, `docs/`, `test/` | Isolated Python helpers, example projects, operating guides, deterministic + live-validation suites | Clean up Pi/Classic tests; add daemon/desktop/provider suites |

### Retired / Removed Files
- `integrations/pi/*` (5 files, 632 LOC)
- Root `cli.ts` Pi interactive runner (replace `mlstack` bin with thin launcher to desktop/UI or `mlctl`, or consolidate cleanly onto `mlctl`)
- `src/agent.ts`, `src/terminal-ui.ts`, `src/wakeups.ts` (Pi-only re-exports) and `workflowCompletions` Pi re-export in `src/workflows.ts`
- `apps/workbench/src/ProjectPicker.tsx`, `apps/workbench/src/components/ChatPanel.tsx`, and `?ui=classic` branching in `apps/workbench/src/App.tsx` + `VersionA.tsx`
- Root `package.json` dependencies: `@earendil-works/pi-coding-agent`, `typebox`, and `overrides` (`undici`, `zod`)

---

## 4. Reference & Port Attribution Plan

All ported patterns derive from MIT-licensed `pingdotgg/t3code` or permissive npm packages (zero upstream trademarks/branding reused; add `THIRD_PARTY_NOTICES.md` before publishing):

| Feature | Reference / Package | License | Target in MLStack | Est. LOC |
| --- | --- | --- | --- | :---: |
| Syntax-highlighted unified/split diffs & code blocks | `@pierre/diffs` | MIT / OSS | `apps/workbench/src/components/DiffView.tsx` | ~80 + pkg |
| Accessible collapsible tool calls, dialogs, Cmd+K | `@base-ui/react`, `lucide-react` | MIT / ISC | `apps/workbench/src/components/ui/` | ~300 + pkg |
| Electron shell, preload IPC guard, folder picker, Linux IDE launcher, AppImage/`.deb` | `pingdotgg/t3code` (`apps/desktop`, `packages/shared/src/editor.ts`) | MIT | `apps/desktop/` | ~870 |
| Generic ACP + Codex `app-server` launch + subagent event parsing | `pingdotgg/t3code` (`provider-acp-registry`, `codexLaunchArgs`, `subagentSessions.ts`) | MIT | `integrations/agents/` | ~1,400 |
| Tailscale Serve + private-net socket filter + QR pairing + scoped cookies | `pingdotgg/t3code` (`packages/tailscale`, `startupAccess.ts`, `PairingGrantStore.ts`, `auth/http.ts`) | MIT | `packages/daemon/src/remote/` | ~300 |
| Phase 3 SSH ControlMaster + remote env probes | `pingdotgg/t3code` (`packages/ssh`) | MIT | `packages/engine/src/ssh-backend.ts` *(Phase 3)* | ~600 |

---

## 5. Sprint-by-Sprint Execution Roadmap

### Sprint 18 · Legacy Retirement & Clean Baseline (~2–3 days)
**Goal:** Delete Pi and Classic UI cleanly so every subsequent sprint builds on a lean, zero-legacy codebase.

- [x] Move `resolveBundledSkillRead` (if still needed by `skills-workflows-standalone.test.ts`) out of `integrations/pi/agent.ts` into `workflows/index.ts`.
- [x] Audit `test/agent.test.ts` and `test/v04-integration.test.ts` and migrate any non-Pi core/memory/workflow assertions into core test suites so zero non-Pi regression coverage is lost.
- [x] Remove `integrations/pi/`, `src/agent.ts`, `src/terminal-ui.ts`, `src/wakeups.ts`, Pi-only tests (`test/agent.test.ts`, `test/terminal-runtime.test.ts`, `test/terminal-ui.test.ts`, `test/v04-integration.test.ts`), and Pi chat code in `cli.ts` (make `mlstack` bin a clean wrapper around `mlctl` / desktop launcher).
- [x] Remove `@earendil-works/pi-coding-agent`, `typebox`, and `undici`/`zod` overrides from root `package.json` and regenerate `package-lock.json`.
- [x] Remove Classic Web UI: delete `apps/workbench/src/ProjectPicker.tsx`, `apps/workbench/src/components/ChatPanel.tsx`, `?ui=classic` fallback paths in `App.tsx` / `VersionA.tsx`, and Classic-only rollback assertions in `apps/workbench/test/cutover.test.tsx` & `test/sprint17-cutover.test.ts` (moving `ChatPanelProps` / `Conversation` / `Registry` / `Thread` types into `apps/workbench/src/types.ts`).
- [x] Update `test/package-boundaries.test.ts`, `AGENTS.md`, and `README.md` to reflect zero Pi/TypeBox dependencies and Version A as the sole frontend.
- [x] **Gate:** `npm run check`, `npm test`, `npm run demo`, and `git diff --check` pass with 0 failures, 0 skips, 0 cycles.

---

### Sprint 19 · Headless `mlstackd` Extraction & Core P0/P1 Fixes (~4–6 days)
**Goal:** Separate the governed ML backend from the browser SPA and close all P0/P1 safety & scientific correctness bugs found during the deep audit.

- [x] Create private workspace `packages/daemon/` (`@mlstack/daemon`, binary `mlstackd`) depending on `@mlstack/contracts`, `@mlstack/engine`, `@mlstack/evaluate`, `@mlstack/autonomy`, `@mlstack/cli`. (`fb3cc7d`)
- [x] Move `approvals.ts`, `auto-mode-controller.ts`, `sanitize.ts`, `history.ts`, `mock-acp.ts`, and the ML + chat + SSE HTTP routes out of `apps/workbench/server/` into `packages/daemon/src/`, splitting monolithic `http.ts` (1,892 LOC) into clean route modules (`routes/projects.ts`, `routes/studies.ts`, `routes/runs.ts`, `routes/approvals.ts`, `routes/auto-mode.ts`, `routes/chat.ts`, `routes/events.ts`, `server.ts`). (`fb3cc7d`, `7dc0774`)
- [x] Replace `index.html`-only token auth with a **versioned, scope-based auth layer**: (`fb3cc7d`)
  - `desktop-admin` token (supplied via Electron IPC / stdin pipe, never written to repo or agent env): full scopes including `approve`, `unlock`, `apply`.
  - `browser-local` session token (for standalone `mlctl ui` web mode): loopback-only + Origin/`Sec-Fetch-Site` check + CSRF header. The token delivered in browser HTML excludes `approve`, `unlock` and `apply`. Human decisions require Desktop or the CLI review dialog.
  - `remote-monitor` scope set (`read`, `pause`, `steer`, `resume`, `stop` only — `approve`/`unlock`/`apply` fail closed with HTTP 403 unless explicit desktop/PIN step-up).
  - Add socket-level `acceptsPrivateNetworkConnection` filter (~30 LOC) to close DNS-rebinding & direct-LAN exposure.
- [x] **P0 Security Fix (Approval Forgery):** Remove the exploitable `MLSTACK_ALLOW_NON_INTERACTIVE_APPROVAL=1` / PTY `--yes` self-approval bypass in `packages/cli/src/mlctl.ts` (`requireHumanApproval`). Route approvals through `mlstackd` with human-intent tokens (or daemon-spawned `zenity` confirmation dialog for CLI-only workflows, plus an explicit test-only hook isolated from production binaries). Document honest trust boundaries for unsandboxed interactive agents. (`cccb26e`)
- [x] **P1 Fix (Durable Checkpoint Evals):** Wire `onCheckpointSaved` in `packages/daemon`'s `AutoModeController` and persist pending checkpoint eval queue / wakeup cursor in SQLite WAL so coordinator restarts never drop queued mid-training evaluations. (`57229f4`)
- [x] **P1 Fix (Group-Level Decision Report):** Fix `packages/autonomy/src/decision-report.ts` and `packages/engine/src/study.ts` so multi-seed promoted candidate groups report **group-level** mean, delta, bootstrap CI, `P(improve)`, and permutation p-value rather than a single strongest-seed representative. (`57229f4`)
- [x] Add `mlctl study auto <study_id>` (attaches to/starts `mlstackd` coordinator headlessly) so unattended Auto Mode runs survive closing every UI window. (`a101d16`)
- [x] **Gate:** Migrate and pass all Sprint 11–17 server/hardening/remediation tests against `@mlstack/daemon`, plus new regression tests for P0 approval-forgery rejection, checkpoint-eval restart recovery, group-level decision report parity, and `mlctl study auto`. Clean rebuild passed: `229/229` tests (`9` contracts + `10` engine + `7` evaluate + `6` autonomy + `6` cli + `3` daemon + `16` workbench + `172` root), `0` failures, `0` skips, `0` cycles, `npm run demo` green.

---

### Sprint 20 · Study-First Workspace & High-Impact UI Ports (~4–5 days)
**Goal:** Turn `apps/workbench/` into a sharp, Study-first ML interface with real syntax-highlighted diffs, collapsible tool calls, attachments, and persisted preferences.

- [x] **Study-first navigation (`Project → Studies` + Repo Threads):** Decoupled the Experiments control plane in `VersionA.tsx` / `App.tsx` from requiring an active chat thread (`WorkspaceStage` serves both live Study Dashboard and Thread view). Selecting any Study opens its live dashboard directly (Readiness, Auto Mode + GPU slots, Trajectory/Pareto/Lineage charts, Run Inspector, Morning Summary & Apply) alongside linked Study Threads and general Repo Threads while preserving per-study/per-tab SSE isolation, `AsyncEpochGuard`, idempotent run selection, and `POST /api/navigation` approval invalidation. (`f9bd9ad`)
- [x] **Native browser fallback folder picker:** Added `POST /api/system/pick-folder` in `@mlstack/daemon` (`routes/projects.ts`) using async `execFile` (`zenity --file-selection --directory`, injectable `folderPicker` runner, scoped `projects`/`write` auth with 403 for unauthenticated/`remote-monitor`, 503 headless fallback, dispatched before `ctx.verify()` for offline relink) and wired `Browse…` into Add Project / Relink with `window.mlstackDesktop.pickFolder` precedence. (`4f85135`, `f9bd9ad`)
- [x] **Drop-in `@pierre/diffs`:** Installed `@pierre/diffs@^1.7.3` in `apps/workbench/package.json` only (zero external deps in `packages/*`); added `DiffView.tsx` (lazy `@pierre/diffs/react` `PatchDiff` with `disableWorkerPool` + lossless unified/split/raw light-DOM fallback) across `EvidenceAndDecision.tsx`, `ReadinessCard.tsx`, and `ConfirmModal.tsx`, and fixed `comparison.bootstrap_ci` object/tuple rendering plus Sprint 19 `replicate_count`/`run_ids`/`representative_value` badges. (`a5866aa`)
- [x] **Drop-in `@base-ui/react` + `lucide-react`:** Installed `@base-ui/react@^1.10.0` and `lucide-react@^1.94.0` in `apps/workbench/package.json` only; upgraded tool-call/permission activity rows to accessible collapsible disclosures (`Disclosure.tsx`), added `Cmd+K`/`Ctrl+K` `CommandPalette.tsx` (read/navigation/theme only, never bypassing approvals), and added panel `ErrorBoundary` + `LoadingState`/`EmptyState` primitives. (`a5866aa`, `f9bd9ad`, `e533f9e`)
- [x] **Composer upgrades & persistence:** Added validated image/text attachment strip in `AgentChat.tsx` and `POST /api/chat/turn` (bounded count/size, strict MIME + magic-byte checks, secret redaction, zero `.mlstack/` disk writes); persisted `theme`/`sidebarHidden`/`experimentsWidth`/`notificationsEnabled` in `localStorage` with no-flash bootstrap; added live SSE in-app toast & optional browser notifications (`notifications.ts`). (`4f85135`, `a5866aa`, `f9bd9ad`)
- [x] **Gate:** Clean rebuild verified: `npm ls --workspaces --depth=0` (7 workspaces), `npm run check`, `npm test` (**238/238**: `9` contracts + `10` engine + `7` evaluate + `6` autonomy + `6` cli + `5` daemon + `23` workbench + `172` root; `0` failures, `0` skips, `0` cycles), `npm run demo` (`val_accuracy` `0.484375` → `0.71875`, `delta=+0.234375`, `strict_matched`), headless Chromium 158 smoke check (`1440 × 900` desktop + `390 × 844` mobile, `@pierre/diffs` `<diffs-container>` rendered, `Ctrl+K` palette + theme persistence verified, `0` horizontal overflow, `0` console/page errors), and `git diff --check` clean.

---

### Sprint 21 · Lean Electron Desktop App (`apps/desktop/`, 1,253 LOC TS + 74-line `electron-builder.yml`) (~4–5 days)
**Goal:** Deliver the real Linux Desktop Application porting T3 Code's 5 proven Electron patterns with zero bloat.

- [x] Create `apps/desktop/` workspace (`@mlstack/desktop`) with plain TypeScript + Electron `45.8.2` + `electron-builder@^26.18.0` (isolated strictly to `apps/desktop/package.json` `devDependencies`; commits `3029a89`, `cf98201`, `8e6e93e`, `14092d7`):
  - `src/backend.ts` (429 LOC): spawn `mlstackd` as an independent Node 22.19+ process on a free loopback port (`--admin-token-stdin --no-browser-local --require-auth-for-reads --json`, immediate `onReady` output in `packages/daemon/src/bin.ts`), pass per-launch 32-byte hex `desktop-admin` secret via stdin only (never argv/env/HTML/disk), poll `/api/health`, prefer system Node 22.19+ with `node:sqlite` (fallback `ELECTRON_RUN_AS_NODE=1`), support cancellable startup (`signal` + `onSpawned`), and send PID-only `SIGTERM` (bounded `SIGKILL` fallback) on quit so **detached training jobs survive app close**.
  - `src/preload.ts` (23 LOC, CommonJS sandbox-safe bundle requiring only `electron`) + `src/ipc.ts` (212 LOC): `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `webSecurity: true`, navigation/popup/webview/permission lockdown, `isTrustedSender` top-level frame + exact loopback origin validation, and strict argument validation on every IPC channel (`getBootstrap`, `pickFolder`, `probeEditors`, `openInEditor`, `notify`).
  - `src/editors.ts` (198 LOC): Linux "Open in IDE" detector & detached launcher (`code`, `cursor`, `antigravity-ide`/`agy-ide`/`agy`, `zeditor`/`zed`) using argument-array `--version` impostor checks (zero shell strings; rejects ZFS Event Daemon `/usr/sbin/zed`).
  - `src/main.ts` (265 LOC) + `src/window-state.ts` (111 LOC) + `src/notifications.ts` (15 LOC): single-instance lock, cancellable startup cleanup on early `before-quit`, mode `0o600` window-bounds persistence in `XDG_STATE_HOME/mlstack/desktop-window.json`, native `dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] })`, native `Electron.Notification`.
  - `electron-builder.yml` (74 LOC): Linux `AppImage` + `.deb` targets ONLY (**explicitly NO Snap/Flatpak** so `bwrap` user namespaces and `/dev/nvidia*` passthrough stay unbroken), bundling `dist/`, `@mlstack/*`, `web/`, `python/`, `skills/`, and `profiles/` via `extraResources` outside ASAR.
- [x] Wire `apps/workbench/` to detect `window.mlstackDesktop` preload bridge seamlessly (`2800846`: in-memory cached `getBootstrap` token, desktop-only `OpenInIdeButton.tsx` + `Cmd+K` items, `pickFolder`, and notification permission shortcut; falls back cleanly to `zenity` + `<meta name="mlstack-session-token">` in `mlctl ui` web mode).
- [x] **Gate & Astra Review Remediation (`4928b5f`, `14092d7`):** Clean rebuild + post-review verification (`8168124`, `8e6e93e`, `4928b5f`, `14092d7`): `npm ls --workspaces --depth=0` (8 workspaces), `npm run check`, **253/253 tests** (`9` contracts + `10` engine + `7` evaluate + `8` autonomy + `6` cli + `6` daemon + `26` workbench + `9` desktop + `172` root; `0` failures, `0` skips, `0` cycles; `sprint10-hardening.test.js` hit one transient load flake during `task-328` and passed `4/4` standalone + `172/172` on root rerun), `npm run demo` (`val_accuracy` `0.484375` → `0.71875`, `delta=+0.234375`, `strict_matched`), real `mlstackd`-spawned detached-worker survival test across `SIGTERM` + relaunch, cancellable backend startup test, crash-safe unlaunched checkpoint eval recovery & paginated `checkpoint_saved` backlog recovery tests, real Linux Electron 45.8.2 launch smoke test under `Xvfb :98` (`--enable-sandbox`, `htmlStatus=200`, `hasMetaToken=false`, unauth `/api/health=403`, `SIGTERM` exit `0`, zero orphan daemon), `MLStack-0.1.0-x86_64.AppImage` (124M executable) + unpacked `mlstackd.js` verification outside the monorepo, and `git diff --check` clean.

---

### Sprint 22 · Multi-Provider Subscriptions, `mlstack-mcp` Subagents & Tailscale Mobile (~1.5–2 weeks)
**Goal:** Unlock all subscription-backed coding agents, cross-provider subagent delegation, and secure phone supervision of overnight GPU runs.

- [x] **Generic `AcpAgentAdapter` (`integrations/agents/acp/`):** Generalized `integrations/agents/antigravity/` so any stdio ACP CLI plugs in via `{ id, command, args, env }` — supporting **Antigravity (`agy acp`)**, **Mistral Vibe**, **Gemini CLI**, and ACP Registry agents (`npx`/`uvx`/binary), with per-model thinking/effort discovery, `mcpServers` forwarding, `extractAcpSubagentSessionEvent`, and fail-closed Auto Mode permissions. (`7f28115`)
- [x] **`CodexAppServerAdapter` (`integrations/agents/codex/`):** Reused stdio JSON-RPC framing to drive `codex app-server -c thread_unload_delay_secs=0` using the user's **ChatGPT Plus/Pro subscription** (`codex login`, stripping `OPENAI_API_KEY` by default), plus `account/read`, `model/list` reasoning effort discovery, and host permission gating on command/file approvals. (`7f28115`)
- [x] **`ClaudeAgentAdapter` (`integrations/agents/claude/`):** Added `@anthropic-ai/claude-agent-sdk` query driver support and zero-dep `claude --print --output-format stream-json` control protocol using the user's **Claude Pro/Max subscription** (`claude login`, stripping `ANTHROPIC_API_KEY` by default) with host `canUseTool` / `control_request` permission gating. (`7f28115`)
- [x] **Provider & Model Picker in UI:** Added `AgentProviderRegistry`, `/api/providers`, `/api/providers/:id/check`, `/api/studies/:id/agent-config`, idempotent `workbench.sqlite` v2→v3 persistence (per thread and per study), and Provider + Model + Effort pickers in `AgentChat.tsx` and `AutoModeBar.tsx` with honest auth status and zero silent model/provider substitution. (`ba4296e`, `302d536`)
- [x] **`mlstack-mcp` Server inside `mlstackd` (`packages/daemon/src/mcp/` + `routes/mcp.ts`):** Exposed two zero-dep JSON-RPC 2.0 tool groups over `POST /api/mcp`:
  - *ML Control Plane (read & propose only — NEVER approve/unlock/apply/launch):* `mlstack_status`, `mlstack_study_readiness`, `mlstack_run_propose`, `mlstack_compare`, `mlstack_dataset_inspect`, `mlstack_logs`.
  - *Cross-Provider Subagents (`DelegatedTaskManager`):* `orchestrator_capabilities`, `delegate_task` (strictly read-only `discuss` mode, explicit provider selection), `task_status`, `task_cancel`. (`bbeb5c3`)
- [x] **Tailscale Serve + QR Mobile Supervision (`packages/daemon/src/remote/` + `routes/remote.ts` + `PairPhoneModal.tsx`):**
  - Ported `manageTailscaleServe` (`tailscale serve --bg --https=443 http://127.0.0.1:PORT`, 30s health repair, route ownership check).
  - Added SQLite single-use 5-min `PairingGrantStore`, zero-dep SVG QR encoder, `GET /pair` redemption page, and Desktop-only `PairPhoneModal` → port-scoped `HttpOnly; SameSite=Lax` cookie session with **monitor/steer scopes only** (`read`, `pause`, `steer`, `resume`, `stop`), rejecting `approve`/`unlock`/`apply`/`chat`/`auto-mode/start`/`pairing` with HTTP 403. (`ddb9f40`)
- [x] **Gate & Astra Review Remediation (`8683aef`, `ebae80a`, `f9a0be1`, `7be285b`):** Offline mock-driver tests passed for Generic ACP, Codex `app-server`, Claude SDK/CLI, `mlstack-mcp` delegation, per-thread/per-study provider routing, schema v2→v3 migration, `PairPhoneModal`, Tailscale/QR scoped-auth 403 rejection, and all 15 Astra Sprint 22 review fixes (2 P0, 7 P1, 6 P2). Full verification: `npm run check`, **282/282 tests** (`9` contracts + `10` engine + `7` evaluate + `8` autonomy + `8` cli + `12` daemon + `28` workbench + `11` desktop + `189` root; `0` failures, `0` skips, `0` cycles), `npm run demo`, and `git diff --check` clean.

---

### Sprint 23 · Live RTX GPU Validation & v2.0 Pre-Release Hygiene (~1 week)
**Goal:** Prove MLStack v2.0 end-to-end on real hardware with Mistral Vibe, complete Apache-2.0 licensing and cleanliness hygiene, and prepare a pre-release (`2.0.0-beta.1` / `2.0.0-rc.1`) in this existing repository (no new GitHub repository migration).

- [x] **Live RTX GPU Validation (Defense Evidence):**
  - Executed **3 real live Auto Mode studies** on RTX 5060 Laptop GPU using **Mistral Vibe** (`@mistralai/mistral-vibe 3.2.4`, `mistral-5-0-flash`) on self-contained local benchmark repos under ignored `work/sprint23-validation/` (fixed `symlink_caches` linking/resolution in isolated Auto Mode turn worktrees in `c0b9f1c`).
  - Explicitly exercised and recorded in [`docs/validation-v2.md`](../validation-v2.md) + 3 offline HTML5 reports:
    1. Multi-seed statistically verified candidate improvement (`val_loss` `3.085589 → 0.463142`, `delta=-2.622448`, 95% bootstrap CI `[-2.638672, -2.608125]`, `P(improve)=1.0`, paired permutation `p=0.0625`, `label_matched_budget_differs` step warning `180 vs 600`) + Morning Decision Report + branch-only Apply (`mlstack/apply-run-2b33efb0-5b5`, `main` untouched).
    2. Live Tier 1 `nan_inf` watchdog termination recovery (`stress-nan-lr1e20` killed, recovered to `val_acc=1.0` vs baseline `0.15625`) + Pause → Steer → Resume over **local LAN** with paired `remote-monitor` cookie (all 8 admin endpoints returned HTTP `403`, Pause/Steer/Resume HTTP `200`, steering retained across turn timeout).
    3. Deliberate `immutable_paths` tamper block (Mistral Vibe refused edit, `bwrap` `EROFS`, Engine `verifyWorktreeLocks` failed closed) + human-confirmed Unlock bumping `protocol_epoch` (`1 → 2`, `0.147331 → 0.014733` baseline / `0.013447` Vibe, cross-epoch `mlctl compare` refused).
    4. Mid-training standalone checkpoint evaluation (`step 25` saved while training `active`, queued and auto-dispatched as `job_kind: "eval"` returning `0.167654` vs final `0.147331`, excluded from candidates).
- [x] **Repo Hygiene & Pre-Release (Staying in this repository):**
  - Added verbatim **Apache-2.0** `LICENSE` (`07895ba`, updated `"license": "Apache-2.0"` across all 9 manifests) and `THIRD_PARTY_NOTICES.md` (crediting MIT `pingdotgg/t3code` patterns, `@pierre/diffs`, `@base-ui/react`, `lucide-react`, and direct deps).
  - Bumped version to **`2.0.0-rc.1`** (`f7ed979`) and refreshed `README.md`, `CONTRIBUTING.md`, `AGENTS.md`, `apps/desktop/README.md`, and `docs/`.
  - Clean-checkout verification (`git archive` → `npm ci --ignore-scripts` → `npm run check` → `npm test` → `npm run demo` → `apps/desktop` AppImage build) and tracked-file secret/path scan run before asking user for push/tag approval.

---

### Phase 3 (Post-v2.0 / Next Milestone)
- [ ] **Remote Linux GPU Compute (`SSHBackend`):** Implement `ExecutionBackend` over SSH in `@mlstack/engine`, porting `t3code`'s `packages/ssh/` ControlMaster multiplexing, stdin-piped POSIX GPU/CUDA/Python probes, and lockfile launch/adopt lifecycle.
- [ ] **Role-Based Multi-Model Auto Mode:** Configurable planner / cheap log-summarizer / adviser routing per study.

---

## 6. Non-Negotiable Safety Invariants (v2.0 Updated)

1. **Governed Plane Isolation:** Interactive host agents (even in relaxed mode) never self-approve studies, unlocks, or applies, never mutate `.mlstack/ledger.db` directly, and never write into Engine-owned `mlstack/*` worktrees.
2. **TOCTOU Approval Binding:** Every `Approve Study`, `Approve Unlock`, `Reject Unlock`, and `Apply Change` binds cryptographically to exact commands, budgets, immutable SHA-256 digests, protocol epoch, and pinned Git commits, verified inside SQLite transactions.
3. **Detached Lifecycle Independence:** Closing Electron, disconnecting a phone, or cancelling an interactive chat turn never kills active detached training workers or corrupts study state.
4. **Independent Failure Reporting:** Process exit, metric ingestion, artifact capture, and MLflow/Trackio sink publication are always tracked and reported separately.
5. **No Silent Substitution:** Never silently substitute an unavailable provider/model or fall back from a subscription CLI to a paid API key.
6. **Hardware-Safe Linux Packaging:** Desktop builds ship as AppImage/`.deb` only—never Snap/Flatpak confinement that breaks `bwrap` sandboxing or `/dev/nvidia*` GPU access.
