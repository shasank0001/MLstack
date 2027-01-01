# MLStack MCP & External Hosts (T3 Code, Antigravity / `agy`)

MLStack can run standalone as a **stdio MCP server** (`mlctl mcp`) so you can drive experiments directly from **T3 Code**, **Antigravity (`agy`)**, or terminal coding agents — without running MLStack Desktop or exposing a loopback HTTP daemon port.

## Quick setup

Build MLStack first (`npm run build`), then choose your host:

### Antigravity (`agy`)

Install the native Antigravity plugin (includes `plugin.json`, generated `mcp_config.json` with absolute Node/MLStack paths, a concise `rules/AGENTS.md`, `skills/mlstack-external/`, and the portable `skills/ml-*` methodology skills):

```bash
# Global install (recommended if you use git worktrees / T3 Code worktree threads):
node dist/mlctl.js integrate antigravity --scope global

# Project-scoped install (writes .agents/plugins/mlstack/ and appends to .git/info/exclude):
node dist/mlctl.js integrate antigravity --scope project --project /abs/path/to/repo

# Optional: enable the advisory PreToolUse training-guard hook (ships disabled by default):
node dist/mlctl.js integrate antigravity --scope global --enable-training-guard --force

# Preview without writing files:
node dist/mlctl.js integrate antigravity --scope global --dry-run
```

### Codex & Claude Code skills

Install MLStack's `mlstack-external` and portable `ml-*` skills directly into `.codex/skills` / `~/.codex/skills` or `.claude/skills` / `~/.claude/skills`:

```bash
node dist/mlctl.js integrate --skills codex --scope global
node dist/mlctl.js integrate --skills claude --scope global
```

Re-run with `--force` to update an existing installation cleanly. Use `--shared` with `--scope project` if you intentionally want to commit `.agents/plugins/mlstack/` instead of excluding it in `.git/info/exclude`.

> **Worktree note:** Files excluded in `.git/info/exclude` are not copied into newly created git worktrees. Use `--scope global` if you regularly work in T3 Code worktree threads.

### T3 Code

MLStack never edits T3 Code settings files directly. Print the exact stdio MCP configuration and ready-to-paste registration prompt:

```bash
# Environment-wide (serves all initialized MLStack projects):
node dist/mlctl.js integrate t3code --print

# Pinned to one repository + scaffold/merge t3.json actions (MLStack Dashboard, Status, Doctor):
node dist/mlctl.js integrate t3code --print --write-t3-json --project /abs/path/to/repo

# Print remote GPU laptop/server setup steps (Ed25519 keys + SSH approval + dashboard forwarding):
node dist/mlctl.js integrate t3code --print --remote
```

Paste the returned `register_prompt` into T3 Code so it registers the server via `t3_mcp_server_update`. T3 Code threads running Antigravity also load the global `agy` plugin; Codex and Claude threads automatically receive MLStack's operational rules via the MCP `initialize.instructions` handshake.

## Running `mlctl mcp` directly

```bash
# General mode (requires canonical project_root on every tool call; honors client roots/list):
node dist/mlctl.js mcp

# Pinned mode (exact canonical project allowlist; repeatable):
node dist/mlctl.js mcp --project /abs/path/to/repo

# Strict read-only profile (for reviewers, auditors, and scheduled monitors):
node dist/mlctl.js mcp --project /abs/path/to/repo --access read

# Presentation modes (--ui minimal is the default; full enables all 5 widgets; none returns data only):
node dist/mlctl.js mcp --project /abs/path/to/repo --ui minimal
node dist/mlctl.js mcp --project /abs/path/to/repo --ui full
node dist/mlctl.js mcp --project /abs/path/to/repo --ui none
```

With `--access read`, `tools/list` advertises strictly read-only tools (`requiredScope === "read"` and `readOnlyHint === true` — excluding `mlstack_dataset_inspect`, which requires write scope for local file reads), `tools/call` rejects any write/proposal/control/cancel tool with JSON-RPC `-32003`, and write-store access is disabled.

Stdio MCP speaks newline-delimited JSON-RPC 2.0 (negotiating protocol `2025-06-18` or `2025-03-26`), redirects all console logging to `stderr` so `stdout` carries pure JSON-RPC frames, opens a short-lived SQLite `Store` per call on `.mlstack/ledger.db` (WAL mode), and never touches `workbench.sqlite`.

## Tool surface (`mlstack_*`) & Interactive MCP Apps (`ui://`)

Every stdio tool requires an explicit canonical absolute `project_root`, is prefixed `mlstack_`, and declares explicit `annotations.readOnlyHint` and `_meta.ui.visibility` (`["model"]`, `["model", "app"]`, or `["app"]`). Daemon subagent delegation tools (`mlstack_agent_*`) are **not** exposed over stdio, preventing name collisions with T3 Code's built-in orchestration tools (`delegate_task`, `orchestrator_capabilities`).

See [skills/mlstack-external/references/tools.md](../skills/mlstack-external/references/tools.md) for the complete **32-tool** reference covering:
- **Read-only inspection, visualization evidence & widgets:** `mlstack_status`, `mlstack_doctor`, `mlstack_study_readiness`, `mlstack_study_show`, `mlstack_run_show`, `mlstack_run_tree`, `mlstack_run_metrics` (model + app), `mlstack_report_data` (consolidated read-only report evidence), `mlstack_compare`, `mlstack_decision_preview`, `mlstack_run_diff`, `mlstack_logs`, `mlstack_events`, `mlstack_challenge_status`, `mlstack_run_diagnostics`, `mlstack_study_delta`, `mlstack_study_next_packet`, `mlstack_run_preview`, `mlstack_workspace_files`, `mlstack_workspace_diff`, `mlstack_study_contract_preview`.
- **Governed proposals & project state:** `mlstack_study_create` (interactive or unapproved autonomous Study Contract draft), `mlstack_study_control` (`pause`, `steer`, guarded `resume`, daemon-aware `stop`, `adopt_baseline`), `mlstack_study_protocol_change_propose`, `mlstack_run_propose`, `mlstack_run_import` (`reported`/`imported` only), `mlstack_checkpoint_eval`, `mlstack_run_cancel`, `mlstack_decision_report`, `mlstack_memory` (project-only), `mlstack_study_report`, `mlstack_dataset_inspect`.

**Permanently forbidden in MCP:** any tool matching `/(?:approve|unlock|apply|launch|exec|shell|bash|delete|rm)/i` (asserted at catalog construction time and dispatch).

### Interactive MCP App views (`ui://mlstack/*`)

`mlctl mcp` advertises `resources` + `io.modelcontextprotocol/ui` and serves 5 offline, CSP-strict (`csp: {}`, zero external URLs, Light/Dark warm-graphite synced, `⤢` fullscreen capable, with a shared zero-token Run Drawer) interactive HTML widgets (`text/html;profile=mcp-app`):
- `ui://mlstack/study-dashboard` (`mlstack_status`, `mlstack_study_show`) — study KPIs, Evidence Ticks, GPU/budget operations, recent runs (click any run to open the shared Run Drawer), and live oscilloscope SVG metric curves via `mlstack_run_metrics`.
- `ui://mlstack/lineage-tree` (`mlstack_run_tree`) — interactive SVG hypothesis family tree with clickable node details, diagnostic flags, and Run Drawer inspection.
- `ui://mlstack/compare-view` (`mlstack_compare`) — matched-seed comparison table with clickable replicate runs, Forest Plot 95% bootstrap CI strip, `P(improve)`, and permutation p-value.
- `ui://mlstack/decision-report` (`mlstack_decision_preview`, `mlstack_decision_report`) — winner recommendation, Evidence Ticks, inline CI strip, caveats, diff preview, and dashed copy-only human `mlctl study apply ... --dialog` gate.
- `ui://mlstack/run-card` (`mlstack_run_propose`, `mlstack_run_show`, `mlstack_study_protocol_change_propose`) — run & proposal lifecycle card with bound argv, 8-char source digest, dashed copy-only human approval gate, live challenge expiry countdown via `mlstack_challenge_status`, independent 4-cell outcomes, and live metric curve.

Widgets also support safe two-way host handoffs: `ui/update-model-context` publishes strictly ID-only selection state (`view`, `study_id`, `run_id`, `tab`, `metric` — never raw logs or diffs), and allowlisted `ui/message` prompt templates (`diagnose_run`, `replicate_candidate`, `explain_comparison`, `review_decision`) degrade cleanly to clipboard copy when a host does not implement `ui/message`. Human approval/apply gates remain strictly copy-only.

**Payload budgets & pagination:** `content[0].text` carries a concise UTF-8-bounded summary (never duplicating full `structuredContent` JSON), `mlstack_study_next_packet` enforces a hard UTF-8 byte cap (`max_bytes`) with minimal-envelope fallback, and `mlstack_study_show` (`runs_limit`/`runs_offset`) + `mlstack_run_tree` (`limit`/`offset`) paginate cleanly for 100–1,000+ run studies.

Hosts that do not render MCP Apps automatically receive the exact same JSON `structuredContent` + concise text summary and can render offline HTML5 reports via `mlstack_study_report` (`html_preview` → `html_render` in T3 Code).

## Remote Cryptographic TOCTOU Approvals (Second Laptop / Headless GPU Server)

For training on a linked SSH GPU box or second laptop where local Zenity cannot display on your desk:
1. **Local laptop (once):** `mlctl auth keygen --passphrase-dialog` generates a passphrase-encrypted Ed25519 keypair (`~/.config/mlstack/approver.key`, mode `0600`) and prints the public key line (`mlctl auth pubkey`).
2. **Remote GPU host (once):** install **only the public key** via `mlctl auth trust "<pubkey>"` (prefer root-owned `/etc/mlstack/trusted-approvers.pub` on shared or shell-capable hosts; `mlctl doctor` warns if the trust store is user-writable).
3. **Approve from your laptop:** when `mlstack_run_propose`, `mlstack_study_create(mode:"autonomous")`, `mlstack_study_protocol_change_propose`, or `mlstack_decision_report` mints a single-use 5-minute TOCTOU challenge, confirm and sign locally via:
   ```bash
   # One-step SSH fetch + local Zenity + Ed25519 sign + remote verify-and-run:
   mlctl approve-remote --ssh user@gpu-box --challenge chlg-... --remote-project /abs/repo --dialog --passphrase-dialog

   # Or air-gapped / copy-paste with the compact challenge token:
   mlctl approve-remote mlch1.... --dialog --passphrase-dialog
   ```
   The remote host verifies the Ed25519 signature, single-use nonce, 5-minute TTL, machine/project binding, and live on-disk TOCTOU source digest before launching atomically.

> **Remote Dashboard Note:** Locally on Desktop, the `MLStack Dashboard` `t3.json` action opens `mlctl ui` directly in T3 Code's preview tab. On remote SSH hosts, `mlstackd` intentionally rejects proxied `X-Forwarded-*` `browser-local` sessions (`packages/daemon/src/auth.ts`). Use inline MCP App widgets (`ui://mlstack/*`) or direct SSH port forwarding (`ssh -L 4173:127.0.0.1:4173 user@gpu-box`) without weakening authentication.

## Human approval loop (without Desktop)

1. The agent calls `mlstack_run_propose(project_root, spec)` and receives `run_id`, `human_approval.argv` (`--dialog --launch`), `approve_only_argv`, and `launch_argv`.
2. The agent runs `human_approval.argv` (`node /abs/dist/mlctl.js run approve <id> --project <root> --dialog --launch`) via its shell tool. That opens `/usr/bin/zenity` displaying the project root, full argument array (with warnings for inline `-c`/`-e` execution or >200-char arguments), full JSON spec, and `source_digest`.
3. Only the human can confirm in Zenity. If declined, a **5-minute decline cooldown** tied to the exact spec+source execution digest rejects repeat attempts without reopening Zenity until the spec or source is revised. Headless sessions (no `DISPLAY`/`WAYLAND_DISPLAY`) fail closed.
4. Immediately after confirmation, the engine re-verifies the approval digest and spawns one detached managed worker. Set `MLSTACK_WORKER_SYSTEMD_SCOPE=1` to wrap worker launches in `systemd-run --user --scope` on Linux hosts whose terminal sandboxes tear down child cgroups. Monitor with `mlstack_run_show(run_id, wait_seconds=45)` or stop cooperatively with `mlstack_run_cancel`.

## Project-root, worktree, and secret-path safety

- **Canonical roots:** `project_root` must be an absolute NFC path owned by the current user, with no symlinks or symlinked ancestors, and never `/`, `$HOME`, or anything under `.mlstack/`.
- **Allowlist precedence:** `--project` pins (exact match) → MCP client `roots/list` (when advertised) → initialized project checks.
- **Git worktrees:** An uninitialized git linked worktree returns `{ initialized: false, git_worktree_of: "<main>" }` and is **never** redirected to the main checkout's `.mlstack/ledger.db` (redirecting would hash and bind approval to files in the wrong checkout).
- **Unified secret-path filtering:** `.mlstack`, `.git`, `.ssh`, `.aws`, `.env*`, `.npmrc`, `.netrc`, `.pypirc`, SSH keys (`id_rsa`, `id_ed25519`, ...), keystores (`*.pem`, `*.key`, ...), and credential/secret filenames are rejected across `source_files`, `artifacts`, `metrics_file`, and `mlstack_dataset_inspect`.

## Shell-bypass boundary

MLStack cannot sandbox an external host's own shell tool. To keep experiments trustworthy:
- Unmanaged runs never qualify for promotion eligibility or managed comparison claims.
- Always-on rules (`rules/AGENTS.md`), MCP `initialize.instructions`, and [skills/mlstack-external/SKILL.md](../skills/mlstack-external/SKILL.md) instruct agents to use `mlstack_run_propose` rather than shell training.
- An optional advisory Antigravity `PreToolUse` hook (`hooks.json`, shipped with `"enabled": false` by default; enable with `--enable-training-guard`) returns `{"decision":"ask"}` on commands matching training heuristics (`torchrun`, `accelerate launch`, `deepspeed`, `python* train*.py`, `nohup python`) while allowing `mlctl`, `pytest`, `--help`, and read commands.
- For ML repositories, keep your host's terminal command-approval setting enabled so unexpected shell launches require your confirmation.

## HTTP MCP (`mlstackd`)

When running `mlstackd`, `POST /api/mcp` shares the same core ML tools (scoped to the daemon's project route, without requiring `project_root`) plus daemon-only read-only cross-provider delegation tools: `mlstack_agent_capabilities`, `mlstack_agent_delegate`, `mlstack_agent_task_status`, and `mlstack_agent_task_cancel` (with temporary HTTP-only aliases for legacy unprefixed names). Never point an external host config at the daemon's HTTP endpoint with a `desktop-admin` token.
