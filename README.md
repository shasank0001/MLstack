# MLStack

**An agent-agnostic, local-first ML experiment control plane & autonomous study workbench.**

MLStack gives AI coding agents (Pi, Claude Code, Codex) and ML engineers a disciplined execution layer on Linux: isolated git worktrees, immutable evaluation locks, two-phase `train → eval`, kernel-enforced Linux sandboxing (`bwrap` + `systemd-run`), zero-token GPU/training watchdogs, statistical comparisons, and an offline HTML study report — all backed by SQLite WAL (`ledger.db`) and a zero-LLM CLI (`mlctl --json`).

**v1.2 · Linux · Node.js 22.19+ · SQLite WAL · Antigravity ACP**

[Quick start](#quick-start) · [Control plane (`mlctl`)](#control-plane-mlctl) · [Autonomous studies](#autonomous-studies) · [Interactive Pi UI](#interactive-pi-ui) · [Documentation](#documentation) · [Development](#development)

## What MLStack Does

- **Agent-agnostic control plane (`mlctl --json`):** Works identically from Pi, Claude Code, Codex, or shell scripts with zero LLM dependencies. Read-only queries read `.mlstack/ledger.db` directly in WAL mode.
- **Autonomous Study Mode:** Study-level human approval binds a fixed command template, hard run/wall-time caps, `immutable_paths` (SHA-256 + read-only sandbox locks), `mutable_paths`, isolated git worktrees, and symlinked read-only dataset/HF caches.
- **Anti-reward-hacking & Linux sandboxing:** Two-phase `train → eval` runs evaluation in a separate process with a read-only worktree; `eval_peeks` tracks validation vs. holdout reuse across `protocol_epoch` bumps; `sandbox: "auto"` wraps runs in `bubblewrap` (`--ro-bind / /`, `--unshare-net`, GPU passthrough) + optional `systemd-run --user --scope` cgroups v2.
- **Zero-token watchdogs & quantitative diagnostics:** Detached per-job supervisors survive chat exit, stream `metrics.jsonl` (`python/mlstack_log.py`), poll GPU utilization/VRAM (honoring `CUDA_VISIBLE_DEVICES` and full descendant process trees), enforce Tier 1/2 watchdogs (NaN/Inf, CUDA OOM, sustained GPU+CPU idle, wall-time, divergence, flatlining, opt-in wall-time baseline & ASHA-lite pruning), and write `diagnostics.json` (slopes, `train_val_gap`, `error_slices`, flags).
- **Branch-aware search steering & statistical rigor:** `mlctl study step` returns a bounded, context-resetting fresh-turn state packet with windowed `runs_tree`, Pareto frontier, stagnation/dead-branch alerts, recent sibling attempts, crash `stderr` excerpts, and `promotable_candidates`. `mlctl compare` computes deterministic paired/unpaired bootstrap CIs (`n >= 5`), `rliable` Probability of Improvement, paired permutation p-values, and mutable-only diff tie-breakers.
- **Fast dataset inspection, offline reports & async sinks:** `mlctl dataset inspect <path>` profiles CSV/TSV/JSONL/Parquet in <300 tokens with a 64 KB head+tail hash cache; `mlctl study report <study_id>` exports a self-contained offline HTML5 report with SVG trajectory & Pareto charts; pluggable async sinks ship local **MLflow** and **Hugging Face Trackio**.
- **Interactive Pi terminal UI (`mlstack chat`):** Embeds Pi 1.3.0 with host-enforced `discuss` / `plan` / `act` modes, 5 core `/ml` workflows, bundled `researcher`, `perf-optimizer`, and `data-curator` profiles, and wakeup notifications.

## Quick Start

Requires **Linux**, **Node.js 22.19+**, and **npm**. Your training project supplies its own ML Python environment; `.venv` is optional for MLflow / Trackio adapters.

```bash
git clone https://github.com/shasank0001/MLstack-V1.git
cd MLstack-V1
npm ci --ignore-scripts
npm run build
```

Initialize and inspect a project immediately — no provider key or Python adapter required:

```bash
node dist/mlctl.js --project ./examples/pytorch-project init --json
node dist/mlctl.js --project ./examples/pytorch-project status --json
```

### Open the Workbench

Run `node dist/mlctl.js ui --project ./examples/pytorch-project` and open the printed loopback URL to launch the default conversation-first **Version A** workbench (multi-project sidebar, private local history, Study Contract readiness, Experiment Inspector, Auto Mode supervision, Morning Summary, and branch-only Apply). Live chat uses [Antigravity ACP](docs/configuration.md). Add `--mock-acp` for offline testing. The previous Classic UI remains selectable at `?ui=classic` for one transition release. See [projects and private conversations](docs/workbench-history.md).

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
node dist/mlctl.js study approve <study_id>          # human TTY confirmation
node dist/mlctl.js study step <study_id> --json      # fresh-turn bounded state packet
node dist/mlctl.js run propose --study <study_id> --name "lr-1e3" --parent <base_id> --seed 1 --json
node dist/mlctl.js run launch <run_id> --json
node dist/mlctl.js run wait <run_id> --timeout 300 --json
node dist/mlctl.js compare <base_id> <cand_id> --json
node dist/mlctl.js study candidates <study_id> --json
node dist/mlctl.js study promote <study_id> --runs <id1,id2> --json
node dist/mlctl.js study report <study_id> --out report.html --json
```

See [mlctl & Autonomous Studies](docs/mlctl.md) for the full command reference, study config schema, sandbox options, and unlock escape hatch.

## Autonomous Studies

1. Lock small evaluation/split scripts in `immutable_paths`; allow edits only in `mutable_paths`.
2. Each run gets an isolated git worktree under `.mlstack/worktrees/<run_id>` with read-only `symlink_caches` for large datasets/caches.
3. Under `sandbox: "auto"` (default for autonomous studies), `worker.ts` wraps execution in `bwrap` (`--ro-bind / /`, `--unshare-net`, NVIDIA GPU passthrough) + optional `systemd-run --user --scope` cgroups v2, falling back cleanly with an audit event if `bwrap` is blocked. Set `sandbox.mode: "required"` to fail closed.
4. If an immutable evaluation script itself has a bug, an agent proposes a patch via `mlctl study propose-unlock`, pausing the study until a human approves via `mlctl study approve-unlock` — applying the patch, bumping `protocol_epoch`, and marking cross-epoch runs `not_directly_comparable`.

## Interactive Pi UI

Open the optional Pi terminal for human-in-the-loop sessions:

```bash
npm start -- --project ./examples/pytorch-project chat
```

Chat opens in read-only **discuss** mode. Use `/ml` for the 5 core routes (`define`, `onboard`, `experiment`, `review`, `resume`), `/ml --plan` or `/ml --act` to change host-enforced tool permissions, `/study-step`, `/study-approve`, `/study-unlock`, `/runs-tree`, and `/skill:researcher` / `/skill:perf-optimizer` / `/skill:data-curator`. See [Terminal interface](docs/terminal-ui.md) and [Provider configuration](docs/configuration.md).

## Documentation

| Guide | Contents |
| --- | --- |
| [mlctl & Autonomous Studies](docs/mlctl.md) | Canonical `mlctl --json` CLI, autonomous study config, sandbox, watchdogs, search steering, reports, sinks |
| [Metrics & Error Slices](docs/metrics.md) | `metrics.jsonl` streaming, `mlstack_log.py`, `metrics.json`, `eval_slices.json`, statistical comparison |
| [Artifacts & Telemetry](docs/artifacts.md) | Immutable capture manifests, GPU/CUDA/lockfile env probing, MLflow & Trackio sinks |
| [Terminal Interface](docs/terminal-ui.md) | Pi InteractiveMode commands, slash commands, wakeup notifications |
| [Workflows & Skills](docs/workflows.md) | `discuss`/`plan`/`act` modes, 5 `/ml` routes, bundled skills & profiles |
| [Memory & Research](docs/memory.md) | Scoped local SQLite preferences (`user`/`project`) and freeform `research/**/*.md` |
| [Provider Configuration](docs/configuration.md) | Credentials, model selection, and startup troubleshooting |
| [Validation](docs/validation.md) | Deterministic suites, RTX 5060 GPU benchmark evidence, and known limitations |
| [Documentation index](docs/README.md) | Current guides, architecture records and historical design notes |
| [Project plan](plan.md) | Modularization checkpoints and release history |

## Development

MLStack is organized into five private npm workspaces (`@mlstack/contracts`, `@mlstack/engine`, `@mlstack/evaluate`, `@mlstack/autonomy`, `@mlstack/cli`), standalone portable methodology (`skills/`, `workflows/`, `profiles/`), and isolated optional adapters (`integrations/`). See [packages/README.md](packages/README.md) for package boundaries.

```bash
npm run check          # TypeScript strict type-check across all workspaces and root
npm test               # Build + full deterministic test suite across all workspaces and root (no AI calls)
npm run build          # Compile all workspaces and root TypeScript to dist/
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for repository layout, MLflow test setup, and offline ACP checks. This repository currently has no project license, as chosen by the maintainer.
