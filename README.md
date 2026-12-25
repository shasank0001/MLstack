# MLStack

**A Linux-first, MCP-native ML experiment control plane for coding agents — built to plug directly into T3 Code, Antigravity (`agy`), Codex, and Claude Code.**

MLStack gives AI coding agents and ML engineers a strict, reproducible execution layer on Linux: a **27-tool stdio MCP server** (`mlctl mcp`) with **5 interactive offline MCP App widgets** (`ui://mlstack/*`), isolated git worktrees, immutable evaluation locks, two-phase `train → eval`, kernel-enforced Linux sandboxing (`bwrap` + `systemd-run`), multi-GPU slot scheduling, zero-token GPU/training watchdogs, cryptographic remote Ed25519 TOCTOU approvals (`mlctl approve-remote`), statistical comparisons, and offline HTML5 study reports — all backed by SQLite WAL (`ledger.db`) and a zero-LLM CLI (`mlctl --json`).

The standalone **Electron Desktop App** (`apps/desktop/`) and **browser Workbench** (`mlctl ui`) remain intact as **frozen local/offline companions** (P0/P1 bugfixes only) for standalone dashboards and mobile supervision.

**v2.0.0-rc.1 · Apache-2.0 · Linux · Node.js 22.19+ · MCP + MCP Apps (`ui://`) · SQLite WAL**

[Quick start (MCP-First)](#quick-start-mcp-first) · [Control plane (`mlctl`)](#control-plane-mlctl) · [MCP & External Hosts](docs/mcp.md) · [Local Companion (Desktop & Workbench)](#desktop-app--workbench-frozen-local-companion) · [Documentation](#documentation) · [Development](#development)

## What MLStack v2.0 Does

- **MCP-first T3 Code & External Host Cockpit (`mlctl mcp`):** Expose **27 `mlstack_*` tools** (with `--access read` strict read-only mode for reviewers and scheduled monitors) and **5 offline, CSP-strict interactive MCP App widgets** (`study-dashboard`, `lineage-tree`, `compare-view`, `decision-report`, `run-card`) with a shared zero-token Run Drawer. Approvals, unlocks, applies, and launches are permanently blocked from MCP (`FORBIDDEN_APPROVAL_TOOL_RE`) and always require explicit human confirmation via local Zenity (`--dialog`) or Ed25519 remote signing.
- **Remote Cryptographic TOCTOU Approvals (`mlctl approve-remote`):** Drive experiments on a headless or remote Linux GPU machine over T3 Code linked SSH environments while reviewing and signing single-use 5-minute TOCTOU challenges on your laptop with a passphrase-protected Ed25519 keypair (`mlctl auth keygen` / `mlctl auth trust`).
- **Autonomous Study Mode & Anti-reward-hacking:** Study-level human approval binds a fixed command template, hard run/wall-time caps, `immutable_paths` (SHA-256 + `bwrap` read-only overlays), `mutable_paths`, isolated git worktrees, and symlinked read-only dataset/HF caches (`symlink_caches`). Two-phase `train → eval` evaluates in a read-only worktree; mid-training `checkpoint_saved` events queue standalone `job_kind: "eval"` runs; `eval_peeks` tracks split reuse across `protocol_epoch` bumps; agent steering notes are provenance-separated (`agent_advisory`) from human steering.
- **Zero-token watchdogs & statistical evidence:** Detached per-job supervisors survive host exit, stream `metrics.jsonl` (`python/mlstack_log.py`), poll GPU utilization/VRAM (honoring `CUDA_VISIBLE_DEVICES`), enforce Tier 1/2 watchdogs (NaN/Inf, CUDA OOM, sustained GPU+CPU idle, wall-time, divergence, flatlining), report process exit / metric ingestion / artifact capture / sink sync independently, and compute paired/unpaired bootstrap CIs (`n >= 5`), `rliable` Probability of Improvement, exact/MC paired permutation p-values, error-slice rankings, and comparability tiers.
- **Frozen Local Companion (Desktop App & Workbench):** Lean Linux Electron Desktop App (`apps/desktop/`, `AppImage`/`.deb` only — no Snap/Flatpak) and browser Workbench (`mlctl ui`) backed by headless `mlstackd`, supporting multi-provider subscriptions (Antigravity, Mistral Vibe, Codex, Claude Code, Gemini CLI, custom ACP) and Tailscale/LAN QR mobile supervision (`remote-monitor` cookie with HTTP `403` on admin actions).

## Quick Start (MCP-First)

Requires **Linux**, **Node.js 22.19+**, and **npm**. Your training project supplies its own ML Python environment; `.venv` is optional for MLflow / Trackio adapters.

```bash
git clone https://github.com/shasank0001/MLstack.git
cd MLstack
npm ci --ignore-scripts
npm run build
```

### 1. Connect Your Coding Agent Host

Choose your host — MLStack runs as a standalone stdio MCP server (`mlctl mcp`) without starting `mlstackd` or exposing a loopback port:

```bash
# T3 Code (primary workflow — prints MCP config + optionally scaffolds t3.json actions):
node dist/mlctl.js integrate t3code --print --write-t3-json --project /abs/path/to/repo

# T3 Code on a remote GPU server (prints Ed25519 + SSH approve-remote setup):
node dist/mlctl.js integrate t3code --print --remote

# Antigravity (agy) global plugin (recommended for git worktree threads):
node dist/mlctl.js integrate antigravity --scope global

# Codex or Claude Code portable ML skills:
node dist/mlctl.js integrate --skills codex --scope global
node dist/mlctl.js integrate --skills claude --scope global
```

See [MCP & External Hosts](docs/mcp.md) for the full T3 Code registration prompt, `--access read` reviewer profile, interactive `ui://mlstack/*` widgets, and two-machine `approve-remote` walkthrough.

### 2. Initialize a Project & Try the Synthetic CPU Demo

Initialize and inspect a project immediately — no provider key or Python adapter required:

```bash
node dist/mlctl.js --project ./examples/pytorch-project init --json
node dist/mlctl.js --project ./examples/pytorch-project status --json
node dist/mlctl.js --project ./examples/pytorch-project doctor --json
```

Run the synthetic CPU PyTorch demo (writes to ignored `work/demos/`; set `MLSTACK_TRAIN_PYTHON` if `python3` lacks PyTorch):

```bash
npm run demo
```

### 3. Enable Local MLflow (and Optional Trackio)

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

## Control Plane (`mlctl`)

`mlctl` is the canonical CLI for both humans and coding agents:

```bash
# External host MCP server & integrations
node dist/mlctl.js mcp [--project /abs/path/to/repo] [--access read]
node dist/mlctl.js integrate t3code --print --write-t3-json --project /abs/path/to/repo
node dist/mlctl.js integrate antigravity --scope global

# Dataset inspection (<300 tokens, cached)
node dist/mlctl.js dataset inspect data/train.parquet --label target --json

# Interactive & autonomous study lifecycle
node dist/mlctl.js study create --title "LR & Arch" --hypothesis "Lower val_loss" --config study.json --json
node dist/mlctl.js study approve <study_id> --dialog # review in Zenity (or approve-remote / Desktop)
node dist/mlctl.js study auto <study_id> --detach     # headless coordinator surviving UI exit
node dist/mlctl.js study step <study_id> --json      # fresh-turn bounded state packet
node dist/mlctl.js run propose --study <study_id> --name "lr-1e3" --parent <base_id> --seed 1 --json
node dist/mlctl.js run approve <run_id> --dialog --launch
node dist/mlctl.js run wait <run_id> --timeout 300 --json
node dist/mlctl.js checkpoint save <run_id> --step 25 --file checkpoints/ckpt_25.pt --json
node dist/mlctl.js compare <base_id> <cand_id> --json
node dist/mlctl.js study promote <study_id> --runs <id1,id2> --json
node dist/mlctl.js study apply <study_id> --run <run_id> --dialog
node dist/mlctl.js study report <study_id> --out report.html --json

# Remote Ed25519 TOCTOU approval (headless / second GPU box)
node dist/mlctl.js auth keygen --passphrase-dialog
node dist/mlctl.js approve-remote --ssh user@gpu-box --challenge chlg-... --remote-project /abs/repo --dialog --passphrase-dialog
```

See [mlctl & Autonomous Studies](docs/mlctl.md) for the full command reference, study config schema, sandbox options, and unlock escape hatch.

## Desktop App & Workbench (Frozen Local Companion)

> **Status:** Under Phase 8's MCP-first direction, `apps/desktop/` and `apps/workbench/` are **feature-frozen (P0/P1 bugfixes only)**. Use **T3 Code + `mlctl mcp`** as the primary workflow; keep Desktop and `mlctl ui` for standalone offline dashboards, local multi-provider chat, and mobile Tailscale/LAN supervision.

Launch the **Linux Desktop App** (holds `desktop-admin` for local approvals, unlocks, branch-only Apply, and QR phone pairing):

```bash
env -u ELECTRON_RUN_AS_NODE npm -w @mlstack/desktop start
# Package Linux installers (AppImage / .deb only):
npm -w @mlstack/desktop run dist:appimage
```

Or launch the loopback browser **Workbench** (`node dist/mlctl.js ui --project ./examples/pytorch-project`; add `--mock-acp` for offline testing). Browser sessions retain monitoring, steering, and workspace operations; human approvals stay **Desktop-only** or CLI `--dialog` with system Zenity. [Version C](docs/adaptive-workbench.md#using-version-c) opens by default in offline mock sessions and is selectable via **Use adaptive layout** in live sessions.

- **Multi-provider subscriptions:** Configure Antigravity, Mistral Vibe, Codex, Claude Code, Gemini CLI, or custom ACP agents via [configuration](docs/configuration.md) with zero silent fallback.
- **Mobile supervision:** Start Tailscale Serve from Desktop (or bind `mlstackd` with `--host <lan-ip> --allow-private-network --no-browser-local --require-auth-for-reads --admin-token-stdin`) and scan the single-use QR code in Desktop's **Pair Phone** modal (`remote-monitor` cookies allow `read`/`pause`/`steer`/`resume`/`stop` and return HTTP `403` on admin actions).

See [Desktop app](apps/desktop/README.md) and [projects and private conversations](docs/workbench-history.md).

## Documentation

| Guide | Contents |
| --- | --- |
| [MCP & External Hosts](docs/mcp.md) | **Primary guide:** Stdio MCP (`mlctl mcp`), 27 tools, 5 interactive MCP App widgets (`ui://mlstack/*`), T3 Code & Antigravity setup, remote Ed25519 TOCTOU approvals |
| [mlctl & Autonomous Studies](docs/mlctl.md) | Canonical `mlctl --json` CLI, `mlstackd` flags, sandbox, watchdogs, reports, sinks |
| [Metrics & Error Slices](docs/metrics.md) | `metrics.jsonl` streaming, `mlstack_log.py`, `eval_slices.json`, statistical comparison |
| [Artifacts & Telemetry](docs/artifacts.md) | Immutable capture manifests, GPU/CUDA/lockfile env probing, MLflow & Trackio sinks |
| [v2.0 Live RTX GPU Validation](docs/validation-v2.md) | 3 live RTX 5060 + Mistral Vibe studies (multi-seed CI, watchdog + LAN steer, checkpoint eval, tamper block, unlock `1 → 2`) and offline HTML5 reports |
| [Workflows & Skills](docs/workflows.md) | `discuss`/`plan`/`act` modes, `/ml` routes, bundled skills & profiles |
| [Provider & Environment Configuration](docs/configuration.md) | Multi-provider subscription setup, custom ACP specs, Python helper interpreters |
| [Memory & Research](docs/memory.md) | Scoped local SQLite preferences (`user`/`project`) and freeform `research/**/*.md` |
| [Desktop App (`@mlstack/desktop`)](apps/desktop/README.md) | Frozen local companion: Electron architecture, IPC isolation, IDE launcher, AppImage/`.deb` packaging |
| [Documentation Index](docs/README.md) | Current guides, architecture records, and historical notes |
| [Project Plan](plan.md) | Full milestone tracker (Sprints 0–24, Phase 7–8 MCP-First, and upcoming improvement roadmap) |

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
