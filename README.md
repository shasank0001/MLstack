# MLStack

MLStack is a local Linux experiment runner and tracker for machine learning projects. It connects to coding agents such as T3 Code, Antigravity, Codex, and Claude Code over the Model Context Protocol, and it works from the `mlctl` command line without an AI agent. A local SQLite ledger tracks studies, runs and decisions. MLStack saves metrics, source snapshots and artifacts alongside the ledger.

MLStack 2.0.0-rc.1 runs on Linux with Node.js 22.19 or newer under the Apache-2.0 license.

## Features

- **MCP server and interactive views.** `mlctl mcp` runs as a local stdio MCP server with 32 `mlstack_*` tools and 5 offline HTML views for study dashboards, lineage trees, run comparisons, decision reports, and run cards. Pass `--access read` to restrict the server to read-only inspection for reviewers or scheduled monitors. Agents can inspect history and propose runs, while approving studies, launching jobs, unlocking files, and applying branches always require a human.
- **Human approvals with tamper checks.** Every run, autonomous study contract, file unlock, and branch apply requires confirmation in a local Zenity dialog or the desktop app. MLStack hashes the exact command and source files at approval time, and any edit before launch invalidates that approval. For headless or remote Linux GPU machines, `mlctl approve-remote` lets you review and sign single-use 5-minute approval challenges from your laptop with an Ed25519 key.
- **Isolated execution and sandboxing.** Runs execute as argument arrays inside isolated git worktrees with read-only links to dataset and model caches. Linux sandboxing with `bwrap` and `systemd-run` can restrict file writes, mount evaluation files read-only, and schedule jobs across multiple GPUs.
- **Separate training and evaluation.** Autonomous studies can split training and evaluation into two phases. The evaluation phase runs in a read-only worktree, so training code cannot edit evaluation scripts or overwrite the primary metric. Mid-training checkpoints can queue standalone evaluation runs, and MLStack counts how many times a study reuses an evaluation split.
- **Bounded autonomous study loop.** A study contract locks your commands, editable paths, read-only paths, and run or wall-time limits. Once you approve it, `mlctl study auto` runs an experiment loop that starts each agent turn with a fresh context packet. You can pause the loop, add steering notes, switch back to interactive mode, or recover an interrupted loop after a restart.
- **Detached job supervision and watchdogs.** Each run uses a detached supervisor process that keeps running after you close your editor, terminal, or desktop app. Training scripts can stream metrics and error slices with `python/mlstack_log.py` while MLStack polls GPU utilization and GPU memory. Watchdogs stop runs on NaN or Infinity metrics, CUDA out-of-memory errors, sustained GPU and CPU idle time, divergence, flatlining, or wall-time limits.
- **Separate failure tracking and frozen artifacts.** MLStack records process exit status, metric ingestion, artifact capture, and external sink sync separately so one failure never hides another. Finished runs freeze declared outputs, logs, source copies, and environment metadata by SHA-256 hash. You can publish finished runs to local MLflow or Hugging Face Trackio.
- **Statistical comparisons and offline reports.** Before comparing runs, MLStack checks that they share the same evaluation protocol. It computes paired and unpaired bootstrap confidence intervals, probability of improvement, permutation p-values, and worst error slices. You can export any study as a self-contained HTML report.
- **Dataset inspection and project notes.** `mlctl dataset inspect` summarizes local datasets in a compact cached format for coding agents. Project memory stores structured preferences in SQLite and plain Markdown notes under `research/`.
- **Optional desktop app, browser workbench, and mobile monitoring.** MLStack includes a Linux Electron desktop app, packaged as AppImage and `.deb`, and a local browser workbench backed by `mlstackd`. Both support multiple subscription-backed coding agents and QR-paired mobile monitoring over Tailscale or a private LAN. Paired phones can check status, pause, steer, resume, or stop runs, and receive HTTP 403 on approval actions. New work focuses on the MCP workflow, while the desktop app and browser workbench receive critical bug fixes only.

## Requirements

- Linux
- Node.js 22.19 or newer and npm
- A Python environment for your training scripts
- System `zenity` for local approval dialogs
- An optional Python virtual environment for MLflow and Trackio sinks

## Quick start

### Install and build

```bash
git clone https://github.com/shasank0001/MLstack.git
cd MLstack
npm ci --ignore-scripts
npm run build
```

### Connect a coding agent

MLStack runs over stdio MCP without starting a background daemon or opening a local network port. Run the setup command for your editor or agent:

```bash
# T3 Code, print MCP config and scaffold t3.json actions
node dist/mlctl.js integrate t3code --print --write-t3-json --project /abs/path/to/repo

# T3 Code with a remote Linux GPU server over SSH
node dist/mlctl.js integrate t3code --print --remote

# Antigravity global plugin, recommended for git worktree threads
node dist/mlctl.js integrate antigravity --scope global

# Codex or Claude Code skills
node dist/mlctl.js integrate --skills codex --scope global
node dist/mlctl.js integrate --skills claude --scope global
```

Read [MCP and external hosts](docs/mcp.md) for the T3 Code registration prompt, read-only reviewer setup, interactive views, and remote SSH approval setup.

### Try the example project

You can initialize a repository and inspect its health without configuring an AI provider or MLflow:

```bash
node dist/mlctl.js --project ./examples/pytorch-project init --json
node dist/mlctl.js --project ./examples/pytorch-project status --json
node dist/mlctl.js --project ./examples/pytorch-project doctor --json
```

Run the CPU PyTorch demo to compare learning rates 0.01 and 0.05 on a single synthetic seed. The demo saves both runs under `work/demos/`. Set `MLSTACK_TRAIN_PYTHON` if `python3` does not have PyTorch installed:

```bash
npm run demo
```

### Enable MLflow or Trackio sinks

Install the optional Python adapter dependencies if you want MLStack to publish finished runs to local MLflow or Trackio:

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -r python/requirements.txt
# Optional Trackio sink
.venv/bin/python -m pip install trackio
```

Configure sinks in `.mlstack/sinks.json` inside your repository. MLStack defaults to `["mlflow"]`:

```json
{
  "sinks": ["mlflow", "trackio"],
  "trackio": { "project": "my-ml-project" }
}
```

## Common commands

`mlctl` is the command-line tool for both humans and scripts. Pass `--json` for structured output.

```bash
# Start the stdio MCP server
node dist/mlctl.js mcp --project /abs/path/to/repo
node dist/mlctl.js mcp --project /abs/path/to/repo --access read

# Summarize a dataset
node dist/mlctl.js dataset inspect data/train.parquet --label target --json

# Create, approve, and run a study
node dist/mlctl.js study create --title "LR and architecture" --hypothesis "Lower val_loss" --mode autonomous --config study.json --json
node dist/mlctl.js study approve <study_id> --dialog
node dist/mlctl.js study auto <study_id> --detach
node dist/mlctl.js study step <study_id> --json

# Propose, approve, and wait for a single run
node dist/mlctl.js run propose --study <study_id> --name "lr-1e3" --parent <base_id> --seed 1 --json
node dist/mlctl.js run approve <run_id> --dialog --launch
node dist/mlctl.js run wait <run_id> --timeout 300 --json
node dist/mlctl.js checkpoint save <run_id> --step 25 --file checkpoints/ckpt_25.pt --json

# Compare runs, promote winners, apply a branch, and export a report
node dist/mlctl.js compare <base_id> <cand_id> --json
node dist/mlctl.js study promote <study_id> --runs <id1,id2> --json
node dist/mlctl.js study apply <study_id> --run <run_id> --dialog
node dist/mlctl.js study report <study_id> --out report.html --json

# Set up and run remote Ed25519 approval for a headless GPU box
node dist/mlctl.js auth keygen --passphrase-dialog
node dist/mlctl.js approve-remote --ssh user@gpu-box --challenge chlg-... --remote-project /abs/repo --dialog --passphrase-dialog
```

Read [mlctl and autonomous studies](docs/mlctl.md) for the complete command reference, study contract fields, sandbox options, and recovery commands.

## Desktop app and browser workbench

The Electron desktop app in `apps/desktop/` and the browser workbench in `apps/workbench/` are in maintenance mode and receive critical bug fixes only. Use T3 Code or another coding agent with `mlctl mcp` for new setups. Use the desktop app or browser workbench when you want a standalone local dashboard, built-in multi-provider chat, or QR-paired mobile monitoring.

Start the Linux desktop app or build a Linux package:

```bash
env -u ELECTRON_RUN_AS_NODE npm -w @mlstack/desktop start
npm -w @mlstack/desktop run dist:appimage
```

The desktop app packages as AppImage and `.deb` only. MLStack avoids Snap and Flatpak so Linux `bwrap` namespaces and NVIDIA GPU devices remain accessible.

Start the local browser workbench on loopback:

```bash
node dist/mlctl.js ui --project ./examples/pytorch-project
```

Add `--mock-acp` for offline testing without a live model provider. Browser sessions can monitor runs, steer studies, and inspect workspace files, while approvals stay restricted to the desktop app or `mlctl` with `--dialog`.

- **Multiple providers.** Configure Antigravity, Mistral Vibe, Codex, Claude Code, Gemini CLI, or custom ACP agents in [provider configuration](docs/configuration.md). MLStack never switches to another provider or a paid model on its own.
- **Mobile monitoring.** Start Tailscale Serve from the desktop app, or run `mlstackd` on a private LAN with `--allow-private-network`, and scan the single-use QR code in the Pair Phone dialog. Paired phones can read status, pause, steer, resume, and stop studies, and receive HTTP 403 on approval, unlock, and apply routes.

Read the [desktop app guide](apps/desktop/README.md), [adaptive workbench guide](docs/adaptive-workbench.md), and [local projects and conversations guide](docs/workbench-history.md) for details.

## Documentation

| Guide | What it covers |
| --- | --- |
| [Features & architecture guide](docs/features-guide.md) | Plain-English walkthrough, Mermaid diagrams, and complete catalog of every feature, safeguard, and architectural layer |
| [MCP and external hosts](docs/mcp.md) | Stdio MCP setup, 32 tools, 5 interactive views, T3 Code and Antigravity setup, and remote SSH approvals |
| [mlctl and autonomous studies](docs/mlctl.md) | CLI commands, `mlstackd` flags, study contracts, sandboxing, watchdogs, recovery, and reports |
| [Metrics and error slices](docs/metrics.md) | Live `metrics.jsonl` streaming, `mlstack_log.py`, error slices, and statistical comparison |
| [Artifacts and telemetry](docs/artifacts.md) | Frozen run manifests, environment probing, and MLflow or Trackio sinks |
| [Validation and release evidence](docs/validation-v2.md) | Live GPU study records, release checks, and offline strategy replay |
| [Workflows and skills](docs/workflows.md) | `discuss`, `plan`, and `act` modes, `/ml` routes, bundled skills, and agent profiles |
| [Provider and environment configuration](docs/configuration.md) | Subscription agent setup, custom ACP specs, and Python helper interpreters |
| [Memory and research](docs/memory.md) | Scoped SQLite preferences and Markdown notes under `research/` |
| [Desktop app](apps/desktop/README.md) | Electron architecture, IPC isolation, IDE launcher, and Linux packaging |
| [Documentation index](docs/README.md) | Full list of current guides, architecture docs, and historical records |
| [Project plan](plan.md) | Active roadmap, release checks, and [milestone history](plan-history.md) |

## Development

This repository contains 8 private npm workspaces, with 6 core packages under `packages/` and 2 apps under `apps/`. Standalone skills, workflows, profiles, and optional adapters live in `skills/`, `workflows/`, `profiles/`, and `integrations/`. Read [packages/README.md](packages/README.md) for package boundaries.

```bash
npm run check
npm test
npm run build
```

`npm test` runs the offline deterministic test suite with no AI API calls. Read [CONTRIBUTING.md](CONTRIBUTING.md) for contributor setup and MLflow test configuration.

## License

MLStack is licensed under the [Apache License, Version 2.0](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for third-party notices and attributions.
