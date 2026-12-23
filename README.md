# MLStack

**A Linux-first, agent-agnostic ML experiment control plane & Desktop Workbench backed by your existing coding-agent subscriptions.**

MLStack gives AI coding agents (**Antigravity**, **Mistral Vibe**, **Codex**, **Claude Code**, **Gemini CLI**, and custom ACP agents) and ML engineers a strict, reproducible execution layer on Linux: isolated git worktrees, immutable evaluation locks, two-phase `train → eval`, kernel-enforced Linux sandboxing (`bwrap` + `systemd-run`), multi-GPU slot scheduling, zero-token GPU/training watchdogs, statistical comparisons, and offline HTML5 study reports — all backed by SQLite WAL (`ledger.db`), a headless daemon (`mlstackd`), and a zero-LLM CLI (`mlctl --json`).

**v2.0.0-rc.1 · Apache-2.0 · Linux · Node.js 22.19+ · Electron Desktop (`AppImage`/`.deb`) · SQLite WAL**

[Quick start](#quick-start) · [Desktop App & Workbench](#desktop-app--workbench) · [Control plane (`mlctl`)](#control-plane-mlctl) · [MCP (`T3 Code` / `agy`)](docs/mcp.md) · [Multi-provider & Mobile](#multi-provider-subscriptions--mobile-supervision) · [Documentation](#documentation) · [Development](#development)

## What MLStack v2.0 Does

- **Two-plane architecture (`mlstackd` + Interactive Workbench):** Relaxed subscription-backed coding UX with syntax-highlighted diffs (`@pierre/diffs`), collapsible tool disclosures (`@base-ui/react`), image/text attachments, `Cmd+K` palette, and "Open in IDE" launcher — strictly separated from the governed ML plane (`ledger.db`, TOCTOU approvals, `immutable_paths` locks, and branch-only Apply).
- **Multi-provider subscriptions & `mlstack-mcp`:** Drive Antigravity (`agy acp`), Mistral Vibe (`vibe-acp`), Codex (`codex app-server`, ChatGPT subscription), Claude Code (`claude`), Gemini CLI, or custom ACP Registry agents (`MLSTACK_ACP_PROVIDERS_JSON`) with zero silent substitution or paid API fallback. Use MLStack as an external **stdio MCP server** (`mlctl mcp`) inside **T3 Code** and **Antigravity (`agy`)** via `mlctl integrate` ([MCP & External Hosts](docs/mcp.md)), or over authenticated daemon HTTP (`POST /api/mcp`), strictly blocking approvals, unlocks, applies, and launches.
- **Autonomous Study Mode & Anti-reward-hacking:** Study-level human approval binds a fixed command template, hard run/wall-time caps, `immutable_paths` (SHA-256 + `bwrap` read-only overlays), `mutable_paths`, isolated git worktrees, and symlinked read-only dataset/HF caches (`symlink_caches`). Two-phase `train → eval` evaluates in a read-only worktree; mid-training `checkpoint_saved` events queue standalone `job_kind: "eval"` runs; `eval_peeks` tracks split reuse across `protocol_epoch` bumps.
- **Zero-token watchdogs & statistical rigor:** Detached per-job supervisors survive Desktop quit or browser disconnect, stream `metrics.jsonl` (`python/mlstack_log.py`), poll GPU utilization/VRAM (honoring `CUDA_VISIBLE_DEVICES`), enforce Tier 1/2 watchdogs (NaN/Inf, CUDA OOM, sustained GPU+CPU idle, wall-time, divergence, flatlining), and compute deterministic paired/unpaired bootstrap CIs (`n >= 5`), `rliable` Probability of Improvement, exact/MC paired permutation p-values, and comparability tiers (`strict_matched`, `label_matched_budget_differs`, `unmatched`).
- **Tailscale / Local LAN mobile supervision:** Single-use 5-minute QR pairing issues a port-scoped `HttpOnly; SameSite=Lax` `remote-monitor` cookie allowing `read`, `pause`, `steer`, `resume`, and `stop` over Tailscale Serve HTTPS or `--allow-private-network` LAN — returning HTTP **403** on `approve`, `unlock`, `apply`, and `auto-mode/start`.
- **Lean Linux Electron Desktop App (`apps/desktop/`):** Spawns `mlstackd` as an independent Node 22.19+ process with a stdin-only `desktop-admin` secret and `--no-browser-local --require-auth-for-reads`, packaged as `AppImage`/`.deb` only (**no Snap/Flatpak**) so `bwrap` and `/dev/nvidia*` stay unbroken.

## Quick Start

Requires **Linux**, **Node.js 22.19+**, and **npm**. Your training project supplies its own ML Python environment; `.venv` is optional for MLflow / Trackio adapters.

```bash
git clone https://github.com/shasank0001/MLstack.git
cd MLstack
npm ci --ignore-scripts
npm run build
```

Initialize and inspect a project immediately — no provider key or Python adapter required:

```bash
node dist/mlctl.js --project ./examples/pytorch-project init --json
node dist/mlctl.js --project ./examples/pytorch-project status --json
```

### Desktop App & Workbench

Launch the **Linux Desktop App** (holds `desktop-admin` for study approvals, unlocks, and branch-only Apply):

```bash
env -u ELECTRON_RUN_AS_NODE npm -w @mlstack/desktop start
# Package Linux installers (AppImage / .deb only):
npm -w @mlstack/desktop run dist:appimage
```

[Version C](docs/adaptive-workbench.md#using-version-c) opens by default in offline mock sessions. For live sessions, choose **Use adaptive layout** in the sidebar or command palette. **Use classic layout** returns to Version A.

Launch the loopback browser **Workbench** (`node dist/mlctl.js ui --project ./examples/pytorch-project`; add `--mock-acp` for offline testing). Browser sessions retain monitoring, steering, and workspace operations; human approval/unlock/apply decisions stay **Desktop-only** or CLI `--dialog` with system Zenity. See [Desktop app](apps/desktop/README.md) and [projects and private conversations](docs/workbench-history.md).

### Enable Local MLflow (and Optional Trackio)

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -r python/requirements.txt
# Optional second sink:
# .venv/bin/python -m pip install trackio
```

Configure project sinks via `.mlstack/sinks.json` (defaults to `["mlflow"]`):

```json
{ "sinks": ["mlflow", "trackio"], "trackio": { "project": "my-ml-project" } }
```

### Try the Synthetic CPU Demo

```bash
npm run demo
```

Runs two controlled PyTorch CPU experiments, compares captured metrics, saves research notes, and verifies persistent scoped memory (output goes to ignored `work/demos/`). Set `MLSTACK_TRAIN_PYTHON` if `python3` lacks PyTorch.

## Control Plane (`mlctl`)

`mlctl` is the canonical CLI for both humans and coding agents:

```bash
# Dataset inspection (<300 tokens, cached)
node dist/mlctl.js dataset inspect data/train.parquet --label target --json

# Autonomous study lifecycle
node dist/mlctl.js study create --title "LR & Arch" --hypothesis "Lower val_loss" --config study.json --json
node dist/mlctl.js study approve <study_id> --dialog # review in Zenity (or approve in Desktop)
node dist/mlctl.js study auto <study_id> --detach     # headless coordinator surviving UI exit
node dist/mlctl.js study step <study_id> --json      # fresh-turn bounded state packet
node dist/mlctl.js run propose --study <study_id> --name "lr-1e3" --parent <base_id> --seed 1 --json
node dist/mlctl.js run launch <run_id> --json
node dist/mlctl.js run wait <run_id> --timeout 300 --json
node dist/mlctl.js checkpoint save <run_id> --step 25 --file checkpoints/ckpt_25.pt --json
node dist/mlctl.js compare <base_id> <cand_id> --json
node dist/mlctl.js study promote <study_id> --runs <id1,id2> --json
node dist/mlctl.js study apply <study_id> --run <run_id> --dialog
node dist/mlctl.js study report <study_id> --out report.html --json

# External hosts (T3 Code & Antigravity stdio MCP + plugin)
node dist/mlctl.js mcp [--project /abs/path/to/repo]
node dist/mlctl.js integrate antigravity --scope global
node dist/mlctl.js integrate t3code --print
```

See [mlctl & Autonomous Studies](docs/mlctl.md) for the full command reference, study config schema, sandbox options, and unlock escape hatch.

## Multi-Provider Subscriptions & Mobile Supervision

- **Providers:** Configure Antigravity, Mistral Vibe, Codex, Claude Code, Gemini CLI, or custom ACP agents via [configuration](docs/configuration.md). Select provider, model, and effort per thread or per study directly in the UI with zero silent fallback.
- **Mobile supervision:** Start Tailscale Serve from Desktop (or bind `mlstackd` with `--host <lan-ip> --allow-private-network --no-browser-local --require-auth-for-reads --admin-token-stdin`) and scan the single-use QR code in Desktop's **Pair Phone** modal. Paired `remote-monitor` cookies can monitor and steer overnight runs (`Pause → Steer → Resume`), while approvals, unlocks, and applies always fail closed with HTTP `403`.

## Documentation

| Guide | Contents |
| --- | --- |
| [v2.0 Live RTX GPU Validation](docs/validation-v2.md) | 3 live RTX 5060 + Mistral Vibe studies (multi-seed CI, watchdog + LAN steer, checkpoint eval, tamper block, unlock `1 → 2`) and offline HTML5 reports |
| [Desktop App (`@mlstack/desktop`)](apps/desktop/README.md) | Electron architecture, IPC isolation, IDE launcher, AppImage/`.deb` packaging |
| [mlctl & Autonomous Studies](docs/mlctl.md) | Canonical `mlctl --json` CLI, `mlstackd` flags, sandbox, watchdogs, reports, sinks |
| [Provider & Environment Configuration](docs/configuration.md) | Multi-provider subscription setup, custom ACP specs, Python helper interpreters |
| [Metrics & Error Slices](docs/metrics.md) | `metrics.jsonl` streaming, `mlstack_log.py`, `eval_slices.json`, statistical comparison |
| [Artifacts & Telemetry](docs/artifacts.md) | Immutable capture manifests, GPU/CUDA/lockfile env probing, MLflow & Trackio sinks |
| [Workflows & Skills](docs/workflows.md) | `discuss`/`plan`/`act` modes, `/ml` routes, bundled skills & profiles |
| [MCP & External Hosts](docs/mcp.md) | Stdio MCP (`mlctl mcp`), T3 Code & Antigravity (`agy`) setup via `mlctl integrate`, approval loop |
| [Memory & Research](docs/memory.md) | Scoped local SQLite preferences (`user`/`project`) and freeform `research/**/*.md` |
| [Documentation Index](docs/README.md) | Current guides, architecture records, and historical notes |
| [Project Plan](plan.md) | Full milestone tracker (Sprints 0–23) |

## Development

MLStack is organized into **8 private npm workspaces** — 6 core/control-plane packages (`@mlstack/contracts`, `@mlstack/engine`, `@mlstack/evaluate`, `@mlstack/autonomy`, `@mlstack/cli`, `@mlstack/daemon`) and 2 apps (`@mlstack/workbench`, `@mlstack/desktop`) — plus standalone portable methodology (`skills/`, `workflows/`, `profiles/`) and optional adapters (`integrations/`). See [packages/README.md](packages/README.md).

```bash
npm run check          # TypeScript strict type-check across all 8 workspaces and root
npm test               # Build + full deterministic test suite (no AI calls)
npm run build          # Compile all workspaces and root TypeScript to dist/
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for contributor setup, MLflow test configuration, and boundary invariants.

## License

Licensed under the [Apache License, Version 2.0](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for attributions of ported MIT architectural patterns and third-party dependencies.
