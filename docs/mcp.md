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

# Pinned to one repository:
node dist/mlctl.js integrate t3code --print --project /abs/path/to/repo
```

Paste the returned `register_prompt` into T3 Code so it registers the server via `t3_mcp_server_update`. T3 Code threads running Antigravity also load the global `agy` plugin; Codex and Claude threads automatically receive MLStack's operational rules via the MCP `initialize.instructions` handshake.

## Running `mlctl mcp` directly

```bash
# General mode (requires canonical project_root on every tool call; honors client roots/list):
node dist/mlctl.js mcp

# Pinned mode (exact canonical project allowlist; repeatable):
node dist/mlctl.js mcp --project /abs/path/to/repo
```

Stdio MCP speaks newline-delimited JSON-RPC 2.0 (negotiating protocol `2025-06-18` or `2025-03-26`), redirects all console logging to `stderr` so `stdout` carries pure JSON-RPC frames, opens a short-lived SQLite `Store` per call on `.mlstack/ledger.db` (WAL mode), and never touches `workbench.sqlite`.

## Tool surface (`mlstack_*`)

Every stdio tool requires an explicit canonical absolute `project_root` and is prefixed `mlstack_`. Daemon subagent delegation tools (`mlstack_agent_*`) are **not** exposed over stdio, preventing name collisions with T3 Code's built-in orchestration tools (`delegate_task`, `orchestrator_capabilities`).

| Tool | Scope | Behavior |
| --- | --- | --- |
| `mlstack_status` | read | Project initialization status, studies, slot pool, 10 recent runs, and `next_actions`. Reports uninitialized repos and git worktrees without creating `.mlstack/`. |
| `mlstack_study_readiness` | read | Deterministic Study Contract readiness checklist. |
| `mlstack_study_create` | write | Creates an **interactive** study (`mode: "interactive"` only). |
| `mlstack_run_propose` | write | Saves a `proposed` run (zero jobs launched) and returns exact absolute `human_approval.argv` and `launch_argv`. |
| `mlstack_run_show` | read | Run detail, bounded metrics, and separated `outcomes` (`process`, `ingestion`, `capture`, `publication`); optional `wait_seconds` (`0`–`50`). |
| `mlstack_run_cancel` | write | Request cooperative cancellation of an active managed run (never cancels orphaned process groups, which require `--dialog` confirmation). |
| `mlstack_compare` | read | Deterministic matched-seed statistical comparison (delta, bootstrap CI, `P(improve)`, permutation p-value). |
| `mlstack_run_diff` | read | Immutable code diff and mutable-path stats (`untrusted_output: true`). |
| `mlstack_logs` | read | Bounded, redacted stdout/stderr/supervisor tails (`tail_bytes` `256`–`32768`, `untrusted_output: true`). |
| `mlstack_study_report` | write | Writes a self-contained offline HTML5 report to `.mlstack/reports/<study_id>.html` and returns its path (render inline in T3 Code with `html_preview` → `html_render`). |
| `mlstack_dataset_inspect` | write | Strictly read-only dataset preview (size, format, columns/rows, prefix SHA-256), blocking symlinks, FIFOs, and secret files. |

**Permanently forbidden in MCP:** `approve`, `launch`, `unlock`, `apply`, shell execution, external run import (`opImportRun`), and Auto Mode controls (`study auto`/`step`/`steer`/`pause`/`resume`/`stop`).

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
