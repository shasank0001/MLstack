# MLStack Features & Architecture Guide

> **Who this guide is for:** Readers who understand basic machine learning workflows (training, validation, test splits, checkpoints, GPUs) and have a general idea of what an AI coding agent is, and want a clear, plain-English guide to **everything MLStack does, why it matters, and how its safety guarantees work**.

---

## MLStack in 60 Seconds

Using an AI coding agent to help run machine learning experiments is fast—until something goes wrong:

- The agent edits `eval.py` by mistake and accidentally makes a bad model look like a breakthrough.
- It launches an expensive GPU training job without asking, or runs the same broken script five times in a row.
- It picks a "winner" based on one lucky random seed instead of statistically sound evidence.
- You close your terminal or editor and your 4-hour training run dies—or finishes with no record of which code produced which checkpoint.

**MLStack** (`2.0.0-rc.1`, Apache-2.0, Linux) is a **local flight recorder, safety harness, and scientific lab notebook** for machine learning experiments. It connects to coding agents such as **T3 Code, Antigravity, Codex, and Claude Code** over the **Model Context Protocol (MCP)**—and also works directly from the `mlctl` command line with no AI at all.

The SQLite ledger (`.mlstack/ledger.db`) stores study and run records. Captured files live alongside it under `.mlstack/`. A configured provider receives prompts and selected context, and optional tracking services can receive run data.

```mermaid
flowchart LR
    H["Human Researcher"]
    A["Coding Agent (T3 Code, Antigravity, Codex, Claude)"]
    P["Proposal Saved in Ledger (No Code Run Yet)"]
    G["Human Approval Gate (Zenity Dialog / Desktop / SSH Key)"]
    E["Isolated Run (Git Worktree + Linux Sandbox + Detached Worker)"]
    W["Live Telemetry & Watchdogs (GPU, NaN/Inf, OOM, Idle)"]
    S["Statistical Evaluation & Offline HTML Report"]
    B["Human Applies Winning Patch to Git Branch"]

    H <--> A
    A -- "Proposes run or study" --> P
    P --> G
    H -- "Reviews exact command & files" --> G
    G -- "Approved + Tamper Check" --> E
    E --> W
    W --> S
    S --> H
    H -- "Explicitly approves apply" --> B
```

### Core Philosophy: Four Simple Rules

1. **AI proposes; humans approve.** Coding agents can inspect results, edit training code, and draft experiment proposals, but they can **never** approve or launch a job, unlock protected files, or merge a winning branch.
2. **Every experiment is isolated and tamper-checked.** Autonomous runs use Git worktrees. Select required sandboxing to refuse execution when isolation is unavailable. Any edit to the code or command between approval and launch automatically invalidates the approval.
3. **Never hide or fake a failure.** Process exit status, metric reading, artifact capture, and external logging (MLflow/Trackio) are tracked separately so one failure never masks another.
4. **Scientific rigor over single-run luck.** MLStack blocks unfair comparisons (like comparing runs evaluated on different splits or protocols) and uses multi-seed statistical tests before recommending a winner.

---

## Table of Contents

1. [A Real ML Walkthrough: Day in the Life with MLStack](#1-a-real-ml-walkthrough-day-in-the-life-with-mlstack)
2. [How Coding Agents Connect (MCP, Interactive Views & Workflow Modes)](#2-how-coding-agents-connect-mcp-interactive-views--workflow-modes)
3. [Human-in-the-Loop Safety & Tamper Protection](#3-human-in-the-loop-safety--tamper-protection)
4. [Study Contracts & Bounded Autonomous Study Mode](#4-study-contracts--bounded-autonomous-study-mode)
5. [Safe Execution, Linux Sandboxing, Watchdogs & Crash Recovery](#5-safe-execution-linux-sandboxing-watchdogs--crash-recovery)
6. [Protecting Scientific Integrity (No Cheating, No Hidden Failures)](#6-protecting-scientific-integrity-no-cheating-no-hidden-failures)
7. [Statistical Comparisons, Diagnostics & Offline Reports](#7-statistical-comparisons-diagnostics--offline-reports)
8. [Working with Your Existing ML Tools (Adapters, Data & Memory)](#8-working-with-your-existing-ml-tools-adapters-data--memory)
9. [Desktop App, Browser Workbench & Mobile Monitoring](#9-desktop-app-browser-workbench--mobile-monitoring)
10. [Internal Architecture in Plain English](#10-internal-architecture-in-plain-english)
11. [What Is Proven Today & What Comes Next (R6 & R7)](#11-what-is-proven-today--what-comes-next-r6--r7)

---

## 1. A Real ML Walkthrough: Day in the Life with MLStack

Imagine you are trying to lower validation loss (`val_loss`) on an image classifier in PyTorch, and you are working alongside an AI coding agent. Here is how a full study flows with MLStack:

1. **Inspect data and run preflight checks (no code executed yet).**
   Your agent runs `mlstack_dataset_inspect` to get a compact, under-300-token summary of your dataset (shape, column types, missing values, class balance) without leaking secrets. You can also run `mlctl preflight` to inspect your training script statically, check GPU availability, and optionally propose a short calibration run to verify metrics and checkpoints.
2. **Lock the rules in a Study Contract.**
   You define a study (`"LR and architecture sweep"`) with a clear hypothesis, primary metric (`val_loss`, minimize), which files the agent is allowed to edit (`train.py`), which files are strictly read-only (`eval.py`), and a hard budget (e.g., max 20 runs, max 10 minutes per run, 5 runs reserved for multi-seed confirmation).
3. **Approve once, then run interactively or autonomously.**
   A local **Zenity confirmation dialog** (or the Desktop app) pops up showing the exact commands and rules. Once you approve, you can either approve runs one-by-one or start **Autonomous Study Mode** (`mlctl study auto`), where the agent iteratively proposes experiments inside your approved boundaries.
4. **Watchdogs catch a bad run automatically.**
   Suppose attempt #4 explodes with `NaN` loss or runs out of GPU memory (`CUDA OOM`). MLStack's background watchdog kills the stuck job within seconds, records the exact reason, and feeds a compact error excerpt into the next fresh turn—without losing any prior runs. You can even pause the study from your desk or phone, leave a steering note (*"try gradient clipping and lower LR"*), and resume.
5. **Confirm the winner across multiple seeds.**
   Before declaring a winner, MLStack compares the candidate against your baseline across matched random seeds using bootstrap 95% confidence intervals, probability of improvement, and permutation p-values—while also flagging the 3 worst error slices.
6. **Freeze finalists and apply the winning code.**
   If you have a blind held-out test set, you close the study and freeze the exact finalist run IDs and checkpoint hashes for external evaluation. When you are ready to keep the winning code, MLStack generates a reviewable Git diff and—only after your explicit confirmation—applies it to a new Git branch.

---

## 2. How Coding Agents Connect (MCP, Interactive Views & Workflow Modes)

### Model Context Protocol (MCP): "USB-C for AI Tools"

Instead of forcing you into a custom chat app, MLStack exposes its capabilities over **stdio MCP** (`mlctl mcp`). Any MCP-compatible coding agent—such as **T3 Code**, **Antigravity**, **Codex**, or **Claude Code**—can plug straight into MLStack with zero background daemon and zero open network ports.

MLStack exposes **32 stdio MCP tools** for external coding agents. The daemon also provides **4 HTTP tools** for read-only cross-provider delegation.

#### Group A: Read-Only Inspection Tools (21 stdio tools)
*Safe for reviewers, auditors, and scheduled monitors. Never modify project state.*

| Tool | What it does in plain English |
| --- | --- |
| `mlstack_status` | Shows whether the repo is initialized, active studies, free/busy GPU slots, 10 recent runs, and suggested next steps. |
| `mlstack_doctor` | Health check: hostname, Git branch/commit, GPUs, Linux sandbox support, Python helper, daemon status, and remote approval keys. |
| `mlstack_study_readiness` | Deterministic checklist showing whether a Study Contract is ready to approve and run. |
| `mlstack_study_show` | Full study details: locked contract, budget remaining, GPU slots, paginated recent runs, and Auto Mode status. |
| `mlstack_run_show` | Details for one run, including its 4 separated outcomes (process, metrics, artifacts, external sinks) and bounded metric summary. |
| `mlstack_run_tree` | Hypothesis family tree showing which run branched from which, score deltas, and diagnostic flags. |
| `mlstack_run_metrics` | Downsampled metric curves (e.g., loss/accuracy over steps) sized to fit cleanly in an AI context window. |
| `mlstack_report_data` | Consolidated read-only evidence bundle (summary, comparisons, curves, compute cost, caveats, lineage) without writing files. |
| `mlstack_compare` | Matched-seed statistical comparison: mean delta, 95% bootstrap CI, probability of improvement, and permutation p-value. |
| `mlstack_decision_preview` | Read-only "morning-after" decision preview: recommended winner, caveats, and code diff preview. |
| `mlstack_run_diff` | Immutable code diff for a run plus stats on which files changed (explicitly tagged as untrusted output). |
| `mlstack_logs` | Sanitized, bounded tails of `stdout`, `stderr`, and supervisor logs (tagged as untrusted output). |
| `mlstack_events` | Chronological ledger timeline and MLflow/Trackio sync status (tagged as untrusted output). |
| `mlstack_challenge_status` | Lifecycle status (`pending`, `consumed`, `expired`, `superseded`) and countdown timer for a remote SSH approval challenge. |
| `mlstack_run_diagnostics` | Structured diagnostics: loss slopes, overfitting gap, throughput, watchdog triggers, and worst error slices. |
| `mlstack_study_delta` | Incremental feed of new events since the last check, plus heartbeat freshness, budget usage, and alerts. |
| `mlstack_study_next_packet` | Builds the sanitized, byte-bounded state packet for the next turn, keeping human steering separate from AI advisory notes. |
| `mlstack_run_preview` | Check a proposed run for duplicates, invalid parameters and unavailable resources without launching it. |
| `mlstack_workspace_files` | List scoped project files while excluding secrets, symlinks and internal state. |
| `mlstack_workspace_diff` | Inspect a bounded, redacted Git diff for the selected scope. |
| `mlstack_study_contract_preview` | Check a proposed contract against an existing study without changing the ledger or Git. |

#### Group B: Governed Proposal & State Tools (11 stdio tools)
*Propose actions or update non-executing records. **Never approve or launch jobs**—they return a human-only approval command.*

| Tool | What it does in plain English |
| --- | --- |
| `mlstack_study_create` | Drafts a new interactive study or an unapproved autonomous Study Contract (returns the human approval command). |
| `mlstack_study_control` | Pauses a study, adds an advisory steering note, resumes an already-approved paused study, stops Auto Mode, or adopts a baseline. |
| `mlstack_study_protocol_change_propose` | Proposes a patch to a locked read-only file (e.g., fixing a bug in `eval.py`); returns the human unlock-approval command. |
| `mlstack_run_propose` | Saves a proposed run to the ledger and returns the exact human approval command (plus a remote approval challenge if needed). |
| `mlstack_run_import` | Imports external or historical runs strictly labeled as `reported` or `imported` (can never spoof Engine-verified runs). |
| `mlstack_checkpoint_eval` | Lists saved checkpoints or proposes a standalone evaluation run on a checkpoint (never launches it directly). |
| `mlstack_run_cancel` | Cooperatively stops an active managed run (never kills unverified orphan processes). |
| `mlstack_decision_report` | Writes `decision-report.md` and a reviewable patch, returning the human-only `mlctl study apply --dialog` command. |
| `mlstack_memory` | Lists, searches, or adds project research memory notes linked to verified run IDs. |
| `mlstack_study_report` | Exports a self-contained offline HTML5 study report under `.mlstack/reports/<id>.html`. |
| `mlstack_dataset_inspect` | Inspects a local dataset file (size, format, columns, rows preview, prefix SHA-256) while blocking symlinks and secret files. |

#### Group C: Daemon-Only Delegation Tools (4 HTTP tools)
`mlstack_agent_capabilities`, `mlstack_agent_delegate`, `mlstack_agent_task_status`, and `mlstack_agent_task_cancel` are exposed **only** on the local daemon HTTP endpoint for read-only cross-provider subagent delegation—deliberately kept off stdio so they never collide with a host editor's own delegation tools.

#### Read-Only Reviewer Mode (`--access read`)
Running `mlctl mcp --project /abs/path --access read` locks the server down so only read-only inspection tools are listed; the server rejects writes, saved proposals, control actions and dataset inspection. Scoped file lists and diffs remain available. This is ideal for AI reviewers or scheduled monitoring jobs.

---

### 5 Offline Interactive HTML Views (`ui://mlstack/*`)

For hosts that support interactive MCP Apps, MLStack serves **5 offline, self-contained HTML views** (zero external URLs, strict Content Security Policy, Light/Dark theme sync, fullscreen toggle, and a shared Run Drawer):

| View | Bound Tools | What You See |
| --- | --- | --- |
| **Study Dashboard** (`ui://mlstack/study-dashboard`) | `mlstack_status`, `mlstack_study_show` | Study KPIs, evidence ticks, GPU/budget gauges, clickable run list, and live SVG metric curves. |
| **Lineage Tree** (`ui://mlstack/lineage-tree`) | `mlstack_run_tree` | Interactive SVG family tree of hypotheses, clickable nodes, diagnostic flags, and run details. |
| **Compare View** (`ui://mlstack/compare-view`) | `mlstack_compare` | Matched-seed comparison table, 95% bootstrap confidence interval forest plot, probability of improvement, and p-value. |
| **Decision Report** (`ui://mlstack/decision-report`) | `mlstack_decision_preview`, `mlstack_decision_report` | Recommended winner, inline CI strip, caveats, diff preview, and a copy-only human `mlctl study apply` gate. |
| **Run Card** (`ui://mlstack/run-card`) | `mlstack_run_propose`, `mlstack_run_show`, `mlstack_study_protocol_change_propose` | Run lifecycle card, exact command array, 8-char source digest, copy-only approval command, remote challenge countdown, 4-cell outcomes, and live curve. |

You control attachment with `--ui minimal|full|none` (`minimal` attaches Dashboard + Run Card; `full` attaches all 5; `none` returns structured JSON only). Hosts without MCP Apps still receive clean structured JSON and can export full offline HTML reports via `mlstack_study_report`.

---

### Host-Controlled Workflow Modes, `/ml` Routes, Skills & Profiles

When using MLStack's built-in workflow layer (in the Workbench/Desktop or via bundled skills), permissions are enforced in **application code on every tool call**—prompt text or skills can never widen what an agent is allowed to do:

| Mode | What the Agent Can Do | What the Agent Cannot Do |
| --- | --- | --- |
| **`discuss`** (default) | Read project files, inspect runs/metrics, search memory, and reason in chat. | Edit any file, write to the database, create proposals, or run commands. |
| **`plan`** | Everything in `discuss`, plus edit exact named planning Markdown files (`plan.md`, `docs/ml-project.md`, `docs/ml-report.md`, `.mlstack/project.md`, `.mlstack/research.md`, `research/**/*.md`) and save run/study proposals. | Edit training/source code, run commands, launch/stop jobs, or change preferences memory. |
| **`act`** | Edit code, create proposals/research notes, update memory, and *request* command/launch/stop approval. | Bypass human approval or directly edit protected `.mlstack/` state. |

- **Built-in `/ml` routes** guide structured ML work: `/ml define` (design a study contract), `/ml onboard` (inspect a repo & set up metrics), `/ml experiment` (design one controlled experiment), `/ml review` (audit leakage & statistics), `/ml resume` (pick up where you left off), and `/ml help`.
- **Portable ML methodology skills** (`ml-research`, `ml-onboard`, `ml-design`, `ml-debug`, `ml-evaluate`, `ml-review`) and **3 declarative agent profiles** (`researcher`, `perf-optimizer`, `data-curator`) can be installed into T3 Code, Antigravity, Codex, or Claude Code with `mlctl integrate`.

---

### Multi-Provider Support & Zero Silent Substitution

MLStack supports subscription-backed coding agents out of the box—**Antigravity**, **Mistral Vibe**, **Codex**, **Claude Code**, **Gemini CLI**, and up to 16 **Custom ACP** providers (`MLSTACK_ACP_PROVIDERS_JSON`)—plus an offline `--mock-acp` mode for deterministic testing without an AI model.

- **Zero silent substitution:** If a chosen provider or model is unavailable or hits a rate limit, MLStack **stops and tells you**. It never silently switches to another model, and for Codex/Claude it strips `OPENAI_API_KEY` and `ANTHROPIC_API_KEY` by default so it never accidentally falls back from your subscription to a paid API key.

---

## 3. Human-in-the-Loop Safety & Tamper Protection

### Why "AI Proposes, Human Approves" Is Enforced Everywhere

MLStack is designed around a strict boundary: **no AI agent, script, or remote browser can self-approve code execution.**

- **Banned MCP tool names:** At startup and dispatch, the MCP server permanently forbids registering or calling any tool whose name contains `approve`, `unlock`, `apply`, `launch`, `exec`, `shell`, `bash`, `delete`, or `rm`.
- **Human-only CLI dialogs:** Approving a run, authorizing a Study Contract, unlocking a read-only file, cancelling an orphan process, or applying a winning branch requires either the **MLStack Desktop app** or `--dialog` on the CLI, which opens a native Linux **Zenity** GUI dialog. Terminal prompts, piped input, `--yes` flags, and environment-variable overrides are **deliberately unsupported**.
- **Decline cooldown:** If you decline a proposed run, MLStack enforces a 5-minute cooldown tied to that exact spec and source digest so an agent cannot immediately nag you with the same request.

### Tamper Protection (TOCTOU Defense)

In security, **TOCTOU** (*Time-of-Check to Time-of-Use*) means someone shows you one safe thing to approve, then swaps it for something dangerous right before it runs.

MLStack closes this gap with cryptographic hashes (SHA-256):
1. When you review a run or Study Contract, MLStack computes a **SHA-256 digest** of the exact command array, every declared source file, and the study configuration, and stores the approval grant in a mode-`0600` file outside project-controlled paths.
2. Right before the worker starts the process, MLStack **re-hashes the files on disk** and compares them against the approved grant.
3. If even one character changed—including while the dialog was open or during environment probing—MLStack **refuses to launch**.

```mermaid
sequenceDiagram
    participant Agent as Coding Agent
    participant Ledger as MLStack Ledger (SQLite)
    participant Human as Human (Zenity / Laptop Key)
    participant Worker as Detached Worker

    Agent->>Ledger: Propose run (exact argv + source files)
    Ledger-->>Agent: Proposal ID + human approval command
    Human->>Ledger: Review exact command, spec & SHA-256 digest
    Human->>Ledger: Confirm approval (local Zenity or Ed25519 signature)
    Ledger->>Worker: Dispatch approved run
    Worker->>Worker: Re-hash source files & command on disk
    alt Digest matches approved grant
        Worker->>Worker: Launch inside Git worktree + Linux sandbox
    else Any file or config changed
        Worker-->>Ledger: Refuse launch (TOCTOU tamper detected)
    end
```

### Remote GPU Approvals over SSH (Ed25519)

Many ML researchers train on a headless Linux GPU server over SSH where no local Zenity GUI exists. MLStack solves this without weakening human approval:

1. On your laptop, you generate a passphrase-protected **Ed25519** cryptographic key (`mlctl auth keygen --passphrase-dialog`) and register the public key on the GPU server (`mlctl auth trust`).
2. When an agent proposes a run on the GPU server, MLStack mints a **single-use approval challenge** bound to the exact machine ID, project path, action, protocol epoch, and source SHA-256 digest, with a **5-minute expiration** (default 300 s).
3. On your laptop, you run `mlctl approve-remote --ssh user@gpu-box ... --dialog`. Your laptop fetches the challenge, displays the exact canonical fields in a local Zenity dialog, signs it with your Ed25519 key, and sends the signature back.
4. The GPU server verifies the signature, checks that the challenge is unexpired and unused, **re-verifies the live files on disk**, and launches the run. Replayed, expired, or tampered challenges are rejected.

### Path Safety & Command Hygiene

- **Argument arrays, never shell strings:** Every command (`["python3", "train.py", "--lr", "0.001"]`) is stored and executed as an explicit array, preventing shell injection. The approval dialog highlights inline code flags (`-c`, `--eval`) and unusually long arguments (>200 chars).
- **Strict path canonicalization:** Every path is checked against directory traversal (`..`), symlinks, ambiguous Unicode characters, and protected directories (`.mlstack`, `.git`, `.ssh`, `.aws`). Secret files (`.env*`, `.npmrc`, `.netrc`, `.pypirc`, SSH keys, `*.pem`, `*.key`) are automatically blocked from source lists, artifacts, metrics, and dataset inspection.

---

## 4. Study Contracts & Bounded Autonomous Study Mode

### What a Study Contract Locks

When you want an AI agent to run multiple experiments in a loop without asking for permission on every single run, you approve a **Study Contract** (`study.json`). Think of it as a signed lab protocol that sets hard walls around what the loop is allowed to do:

| Contract Rule | Plain-English Meaning |
| --- | --- |
| **Fixed commands** | `command_template` (training) and `eval_command_template` (evaluation) are locked arrays; the agent cannot invent arbitrary shell commands. |
| **Mutable vs. immutable paths** | The agent may edit only `mutable_paths` (e.g., `train.py`). `immutable_paths` (e.g., `eval.py`, data splitters) are mounted read-only in the sandbox. |
| **Hard budgets** | Caps on `max_runs`, `max_wall_time_sec` (per run), `max_total_wall_time_sec` (whole study), and `max_concurrent_runs`. |
| **Confirmation reserve** | `reserved_confirmations` carves out slots exclusively for multi-seed confirmation runs so exploration cannot burn the entire budget. |
| **Stopping & pruning rules** | Watchdog timeouts, optional baseline/ASHA early pruning, `promote_after_seeds`, and `warn_eval_peeks` threshold. |
| **Objectives** | Supports `quality_at_fixed_time` (best score within a target runtime) or `compute_at_quality` (fastest time to reach a target score). |

### The Unlock Escape Hatch & Protocol Epochs

What if you discover a genuine bug in a locked file like `eval.py` halfway through a study?
- The agent proposes a patch via `propose-unlock`.
- You review and approve (or reject) the patch in a human dialog (`approve-unlock --dialog`).
- Approving an unlock **increments the `protocol_epoch`** (e.g., Epoch 1 → Epoch 2). MLStack refuses to directly compare Epoch 1 and Epoch 2 runs or connect them on the same chart line, keeping your scientific history honest.

### How the Bounded Autonomous Loop Works (`mlctl study auto`)

Once a Study Contract is approved, `mlctl study auto` runs an event-driven coordinator (holding an exclusive 30-second heartbeat lease so two coordinators never collide):

1. **Fresh Context Packets (No "Context Rot"):** Instead of letting a chat transcript grow to hundreds of thousands of tokens until the AI gets confused, every iteration starts a **brand-new context turn** from a compact, byte-bounded `StudyStatePacket`. It includes a windowed family tree (≤24 key runs: root, best, Pareto frontier, and recent runs), compact error/diff excerpts for failed runs, a bounded `research/summary.md`, and remaining exploration vs. confirmation budgets.
2. **Zero-Token Search Guidance:** A pluggable `SearchStrategy` (default: branch-aware quality-diversity, or `nullSearchStrategy` to disable heuristics) automatically computes:
   - **Stagnation count** (alerts after ≥3 runs without beating the best score)
   - **Pareto frontier** (top 5 runs balancing quality, speed, and simplicity)
   - **Dead branches** (parents with ≥2 regressions and zero improved children)
   - **Duplicate-work warnings** (same source digest + seed already run)
   - **Eval-peek warnings** (crossing `warn_eval_peeks`, default 30)
3. **Strict Execution Separation:** The AI adapter runs with `allow_execution: false` enforced in code. It edits `mutable_paths` inside a temporary Git worktree and outputs a structured `mlstack-proposal` JSON block. MLStack's Engine independently validates the proposal, checks path/sandbox rules, and dispatches it into a free GPU/CPU slot.
4. **Durable Pause → Steer → Resume:** You can pause Auto Mode at any time without killing active training jobs, attach a steering note (delivered exactly once on the next turn, clearly separated from untrusted AI advisory notes), and resume—or hand the study back to `interactive` or `assisted` mode (`mlctl study handoff`).
5. **Crash-Safe Recovery:** Every autonomous attempt records its exact phase (`waiting`, `model`, `dispatch`, `backoff`, `stopped`), turn count, and retry count. After a crash or reboot, `--recover-attempt <id>` resumes safely only if the provider, model, grant, and protocol epoch still match—and never double-launches a job that was already queued or replays an interrupted AI turn with an unknown outcome.

---

## 5. Safe Execution, Linux Sandboxing, Watchdogs & Crash Recovery

### Isolated Git Worktrees & Read-Only Data Links

Every managed run executes inside its own clean **Git worktree** at `.mlstack/worktrees/<RUN_ID>` (branched from an immutable study base commit). That means:
- Two parallel runs on two GPUs can never overwrite each other's code or temporary files.
- Your main working directory stays clean.
- Large datasets and model caches declared in `symlink_caches` are linked in **read-only** without copying gigabytes of data.
- At the end of a run, MLStack archives the exact parent-to-child code patch (`diff.patch`).

### Linux Sandboxing (`bwrap` & `systemd-run`)

On Linux, MLStack wraps training and evaluation processes in **bubblewrap (`bwrap`)**—the same lightweight kernel namespace isolation used by modern Linux containers—with three modes (`required` fails closed if unavailable, `auto` surfaces degradation, `off` explicitly disables):

- **Read-only root filesystem (`--ro-bind / /`):** The script cannot modify your system or home directory.
- **No network access (`--unshare-net`):** Disabled by default so training scripts cannot silently download unpinned packages or exfiltrate data.
- **Selective writable mounts:** Only the run directory, outputs/checkpoints directory, and (during training) the run's Git worktree are writable. `immutable_paths` and `symlink_caches` are overlaid read-only. During evaluation, the **entire worktree is read-only**.
- **GPU passthrough:** Passes `/dev/nvidia*` and `/dev/dri` devices honoring `CUDA_VISIBLE_DEVICES`.
- **Resource limits (`systemd-run`):** Optionally wraps runs in a `systemd-run --user --scope` cgroup v2 scope to enforce `MemoryMax`, `CPUQuota`, and `TasksMax`.

### Multi-GPU Scheduling & Device Quarantine

MLStack detects available GPUs (`MLSTACK_GPU_IDS` → `CUDA_VISIBLE_DEVICES` → `nvidia-smi` → CPU fallback) and atomically leases GPU slots inside a SQLite transaction (`BEGIN IMMEDIATE`) with heartbeat-renewed leases. If a crashed job leaves an unresolved orphan child process holding a GPU, MLStack **quarantines that GPU** until ownership is verified released, preventing out-of-memory collisions.

### Detached Job Supervisors & Duplicate-Launch Protection

When a run launches, MLStack spawns a **detached supervisor worker** (`detached: true`, `child.unref()`, optionally inside its own systemd scope) that writes to `supervisor.log`.
- **Survives disconnects:** Closing your editor, terminal, SSH session, or Desktop app never kills your training job.
- **Zero duplicate launches:** Exclusive `.launch.lock` files + transactional job claims guarantee that double-clicking or retrying a launch returns the existing job instead of starting a second one.
- **PID-reuse safety:** MLStack tracks `{pid, process_start_time, kernel_boot_id}` from `/proc` before sending `SIGTERM`/`SIGKILL`, so it can never accidentally kill an unrelated process that reused an old PID.

### Live Metrics & Automated Watchdogs

Training scripts stream metrics line-by-line to `metrics.jsonl` using the zero-dependency helper `python/mlstack_log.py` (which immediately raises `ValueError` on `NaN`/`Infinity` or negative steps), while the supervisor polls `nvidia-smi` every 2–5 seconds for GPU utilization and VRAM usage.

MLStack runs **two tiers of automated watchdogs** to stop broken or wasteful runs early:

| Tier | Watchdog Trigger | What It Catches |
| --- | --- | --- |
| **Tier 1 (Per-Run)** | `wall_time` | Run hits its approved `timeout_seconds` limit. |
| **Tier 1 (Per-Run)** | `cuda_oom` | Detects `CUDA out of memory` / `torch.OutOfMemoryError` / `HIP out of memory` (smart enough to let the run continue if your code catches OOM and logs a newer metric step). |
| **Tier 1 (Per-Run)** | `nan_inf` | Detects `NaN`, `Infinity`, or null loss values in `metrics.jsonl` or training logs. |
| **Tier 1 (Per-Run)** | `gpu_cpu_idle` | Detects deadlocks/stalls: CPU ticks frozen, output logs stalled, and GPU utilization ≤2% for `idle_window_sec` (default 180 s, after a 60 s startup grace period). |
| **Tier 2 (Study)** | `study_wall_time` | Cumulative wall time across the entire study reaches `max_total_wall_time_sec`. |
| **Tier 2 (Study)** | `divergence` | Last 3 loss points all exceed `max(initial × 5, min_loss × 10)` on the same metric series. |
| **Tier 2 (Study)** | `flatline` | Last N consecutive steps (default 12) show essentially zero movement (`range < 1e-9`). |
| **Tier 2 (Study)** | `baseline_pruned` (opt-in) | Primary metric is >25% worse than the baseline at 25% progress. |
| **Tier 2 (Study)** | `asha_rungs` (opt-in) | At configured wall-time rungs, candidate trails the median of ≥3 peer runs in the same epoch. |

---

## 6. Protecting Scientific Integrity (No Cheating, No Hidden Failures)

### Separate Training & Evaluation Phases

Autonomous studies can split each experiment into **Phase 1 (Train)** and **Phase 2 (Eval)**:
- During Phase 2, the entire worktree is mounted **read-only**. Even if training code tried to cheat by modifying `eval.py`, it cannot.
- Runs are explicitly labeled by `job_kind`: fresh training, `checkpoint_input` (resuming from a verified checkpoint), or standalone `checkpoint_evaluation` (`eval`).

### Mid-Training Checkpoint Evaluations

Using `mlctl checkpoint save <run_id> --step <N> --file <path>`, MLStack streams an immutable, owner-read-only (`0o400`) SHA-256 checkpoint copy into `.mlstack/runs/<RUN_ID>/checkpoints/`. In Autonomous Mode, saving a checkpoint emits a `checkpoint_saved` event that can automatically queue a standalone evaluation run on a free GPU **without interrupting live training**.

### Split-Use Counting & Freezing Finalists for Blind Tests

Repeatedly tuning against a validation or test split causes silent overfitting. MLStack defends against this in three ways:
1. **Eval-peek counting:** Every evaluation increments `eval_peeks` per dataset version and split role. Crossing `warn_eval_peeks` (default 30) triggers an `EVAL PEEK WARNING` in state packets and reports.
2. **Protected split blocking:** MLStack blocks managed runs from targeting declared `test` or `holdout` splits.
3. **Finalist freezing for external evaluation:** Once validation work is done, you close the study (`mlctl study complete`) and freeze the exact winning run IDs (`mlctl study freeze-finalists --runs <ids>`). Those exact run IDs, source digests, seeds, and checkpoint SHA-256 hashes go to an external evaluator on a separate host/account; only aggregate test scores are imported back (`mlctl run import`) with hash verification.

### Four-Way Independent Failure Reporting

In many ML trackers, if a script crashes or an upload fails, the whole run either disappears or looks like a training bug. MLStack tracks **four outcomes independently** and commits process exit *before* any telemetry write:

1. **Process Exit** (`exited` / `failed` / `terminated`, exit code, signal, watchdog reason)
2. **Metric Ingestion** (`pending` / `complete` / `error` / `not_available` — missing metrics are never silently treated as `0`)
3. **Artifact Capture** (`complete` / `error` — missing or oversized outputs are flagged without faking a training crash)
4. **External Sink Sync** (`pending` / `synced` / `error` — MLflow or Trackio outages never hide a successful local run)

Post-exit finalization runs in **6 independently recoverable phases** (ingest → diagnostics → auto-promote → auto-prune → wakeup → sink dispatch). If the machine loses power after training finishes, MLStack recovers the unfinished phases once without re-running training or duplicating external uploads.

### Frozen Artifacts, Environment Probing & Safe Retention

- **Frozen SHA-256 manifests:** Finished runs freeze `spec.json`, logs, approved source copies, `environment.json`, `metrics.snapshot.json`, selected outputs (up to 32 files, 64 MiB each, 256 MiB total), and checkpoint refs by SHA-256 hash using `O_NOFOLLOW` and file-descriptor pinning to prevent symlink races.
- **Automatic environment probing:** Before training starts, MLStack hashes lockfiles (`uv.lock`, `pyproject.toml`, `requirements.txt`, `conda-lock.yml`, etc.), records GPU/driver/CUDA info, and captures the Python version and installed ML package versions (PyTorch, Transformers, etc.).
- **Pin-protected checkpoint retention:** When pruning old runs (`study prune`), MLStack automatically pins and protects baselines, frozen finalists, cross-study references, confirmation cohorts, top-K runs, active jobs, and transitive checkpoint dependencies—re-checking all pins inside a SQLite transaction before deleting a single byte.

---

## 7. Statistical Comparisons, Diagnostics & Offline Reports

### Scientific Comparability Gates

Before comparing two runs, MLStack checks whether a comparison is even scientifically valid:
- **Hard blocks (comparison refused):** Different `protocol_epoch`, different dataset/split/evaluation protocol, different primary metric or direction (maximize vs. minimize), or incomplete/unverified runs.
- **Comparability tiers (transparently reported):**
  - `strict_matched`: Same protocol, same compute budget, paired random seeds.
  - `label_matched_unpaired`: Same protocol and budget, but different or missing seeds.
  - `label_matched_budget_differs`: Same protocol, but different step/time budget (e.g., 180 vs. 600 steps).
  - `unmatched`: Hard mismatch or insufficient metadata.
- **Provenance checks:** Externally imported or self-reported runs are clearly tagged and can never impersonate Engine-verified runs during automatic promotion.

### Plain-English Guide to the Statistical Engine (`@mlstack/evaluate`)

All math uses a deterministic seeded PRNG (Mulberry32) so statistical results are 100% reproducible:

| Metric / Test | Plain-English Meaning |
| --- | --- |
| **95% Bootstrap Confidence Interval** | Resamples your runs 2,000 times (paired when baseline and candidate share identical seed sets, unpaired otherwise) to estimate the likely range of true improvement. Omitted if `n < 5` seeds so small samples aren't over-interpreted. |
| **Probability of Improvement** | RLiable-style pairwise win rate across all baseline-vs-candidate pairs (`1.0` = candidate beat baseline in every pair, `0.5` = coin flip). |
| **Permutation p-value** | Two-sided sign-flip test on paired seed differences—computed **exactly** for `n ≤ 12` seeds (all `2^n` combinations) and via 2,000 Monte Carlo resamples for `n > 12`. Explicitly warns when `n = 5` (minimum possible exact p-value is `0.0625`, so `n ≥ 6` is needed for exact `p < 0.05`). |
| **Promotion Eligibility** | Checks that all seeds share the same effective training config, belong to the current protocol epoch, are Engine-verified, and (when `promote_require_ci=true`) have `n ≥ 5` paired seeds whose 95% CI strictly excludes 0. |
| **Error Slices & Diagnostics** | Parses `eval_slices.json` (up to 64 slices) to surface the **3 worst-performing data slices** (with up to 5 worst examples each), alongside early/late loss slopes, train/val overfitting gap, peak VRAM, and steps/sec. |

### Self-Contained Offline HTML5 Reports & Decision Reports

- `mlctl study report <id> --out report.html` exports a **single self-contained HTML5 file** you can email to a professor, teammate, or reviewer—it opens offline in any browser with interactive charts, Pareto frontiers (strictly separated by `protocol_epoch`), per-run diffs, VRAM stats, diagnostic flags, and eval-peek warnings.
- `mlctl study decision` (and `mlstack_decision_report`) produces a concise **Morning-After Decision Report** (`decision-report.md`) summarizing baseline vs. recommended candidate means, seed counts, total wall time, caveats, and the exact patch to review before applying.

---

## 8. Working with Your Existing ML Tools (Adapters, Data & Memory)

### Preflight & Calibration
`mlctl preflight` reads your training script *without running it* to detect entry points, declared inputs, GPU availability, and budget assumptions. Adding `--propose-calibration` drafts a short, human-gated calibration run so you can verify parameters, metric logging, and checkpoint capture before committing to a full study.

### Framework Callbacks, Importers & External Sinks

| Integration | Direction | Plain-English Summary |
| --- | --- | --- |
| **PyTorch Lightning** (`MLStackLightningCallback`) | Live logging | Streams `trainer.callback_metrics` on epoch/batch end (rank 0 only, skips sanity checks, fails loudly on non-finite scalars). |
| **Hugging Face Trainer** (`MLStackHFCallback`) | Live logging | Streams `on_log` and `on_evaluate` metrics (world process 0 only). Zero mandatory dependencies—lazily attaches when installed. |
| **TensorBoard** (`integrations/tensorboard/`) | Import | Pure-stdlib TFRecord + Event protobuf reader with CRC32C validation, symlink rejection, SHA-256 logdir fingerprinting, and idempotent re-imports. |
| **MLflow** (`integrations/mlflow/`) | Sink & Import | Project-local SQLite + artifact store (`.mlstack/mlflow.sqlite`). Verifies every blob SHA-256 before and after upload, tracks revision digests, prevents duplicate metrics on retry, and supports idempotent imports. |
| **Hugging Face Trackio** (`integrations/trackio/`) | Sink | Lightweight local SQLite/Parquet logger (zero server needed), configurable via `.mlstack/sinks.json`. |

**Publication Reconciliation:** Every external sink upload gets a unique `attempt_id` and a 5-minute deadline. If an upload times out or crashes mid-flight, an old late response can never overwrite a newer retry, and `mlctl reconcile` surfaces expired attempts cleanly instead of silently retrying an unknown write.

### Compact Dataset Inspection
`mlctl dataset inspect <path>` (and `mlstack_dataset_inspect`) inspects CSV, TSV, JSON, JSONL, TXT, NPY, NPZ (plus Parquet/Feather when pandas/pyarrow is installed) and returns a **compact JSON summary under 300 tokens**—column types, null counts, cardinality, class balance, and sample rows—bounded to 50,000 scanned rows and blocking symlinks or secret files.

### Project Memory
MLStack stores preferences, notes, and experiment evidence separately. The [research library](memory.md) adds reviewed observations and optional recall for chat and new Auto Mode attempts.
1. **Structured Preferences** (`~/.config/mlstack/memory/context.sqlite`): Short, lasting user and project preferences (key/value pairs, case-insensitive text search, project overrides user).
2. **Research Notes** (`research/**/*.md`): Ordinary Markdown files you and your agent can organize freely; indexed safely (no symlinks) and refreshed as a compact index before prompts.
3. **Experiment Evidence** (`.mlstack/ledger.db`): Immutable measurements, hashes, and run records—so prose notes can never masquerade as measured results.

---

## 9. Desktop App, Browser Workbench & Mobile Monitoring

> **Product focus note:** New feature development focuses on the **MCP-first workflow** (`mlctl mcp` + T3 Code / Antigravity / Codex / Claude Code). The Linux Desktop app and local Browser Workbench are in **maintenance mode** (critical bug fixes only) and remain available as standalone local companions.

### Headless Control-Plane Daemon (`mlstackd`) & Role-Based Permissions

When using the Desktop app, Browser Workbench, or Mobile Monitoring, the headless `mlstackd` daemon enforces strict **scope-based authentication**:

| Session Role | How It Connects | Can View & Monitor? | Can Pause / Steer / Stop? | Can Propose Runs? | Can Approve / Unlock / Apply? |
| --- | --- | :---: | :---: | :---: | :---: |
| **`desktop-admin`** | Linux Desktop app (per-launch 32-byte secret over `stdin` only) | Yes | Yes | Yes | **Yes** |
| **`browser-local`** | Local Browser Workbench on loopback (`127.0.0.1`) | Yes | Yes | Yes | **No (HTTP 403 — use CLI `--dialog`)** |
| **`remote-monitor`** | QR-paired phone over Tailscale Serve or private LAN | Yes | Yes | No | **No (HTTP 403)** |
| **`coordinator`** | Autonomous Study Mode loop | Yes | Guarded | Yes | **No (HTTP 403)** |

### Linux Electron Desktop App (`@mlstack/desktop`)

- **Hardened security:** Spawns `mlstackd` with `--admin-token-stdin --no-browser-local --require-auth-for-reads` so secrets never appear in `/proc/<pid>/cmdline`, environment variables, HTML, or logs. Runs the UI with `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, and strict `isTrustedSender` IPC checks.
- **Workers survive app close:** Closing the Desktop app stops `mlstackd` cleanly while leaving detached ML training workers running; relaunching shows their completed results.
- **Native Linux conveniences:** Native folder picker, OS notifications, private mode-`0o600` window-state saving, and `--version`-verified **"Open in IDE"** launching (VS Code, Cursor, Antigravity IDE, Zed—rejecting impostors like `/usr/sbin/zed`).
- **Packaged as AppImage and `.deb` only (No Snap/Flatpak):** MLStack intentionally avoids Snap and Flatpak so Linux `bwrap` user namespaces and `/dev/nvidia*` GPU passthrough work reliably without double-sandboxing conflicts.

### Local Browser Workbench & QR-Paired Mobile Monitoring

- **Browser Workbench (`mlctl ui`):** Opens a study-first local web interface on loopback with live trajectories, Pareto frontiers, lineage trees, syntax-highlighted diffs, provider/model/effort pickers, and `--mock-acp` offline testing.
- **Mobile Monitoring:** From the Desktop app, start Tailscale Serve (or run `mlstackd` on a private LAN with `--allow-private-network`) and scan the **single-use QR code** in the Pair Phone dialog. From your phone, you can check live curves, review evidence, pause, steer, resume, or stop a study—while approvals, file unlocks, and branch applies remain strictly blocked with HTTP 403.

---

## 10. Internal Architecture in Plain English

MLStack is organized into **6 focused core packages** and **2 companion apps**, with strict **one-way dependency rules** and zero import cycles (enforced automatically by `test/package-boundaries.test.ts` in CI):

```mermaid
flowchart TD
    C["@mlstack/contracts (Data shapes & validators — zero deps)"]
    E["@mlstack/engine (Sandbox, worktrees, SQLite ledger, watchdogs, artifacts)"]
    V["@mlstack/evaluate (Pure statistics, comparability, reports — zero Node/DB deps)"]
    A["@mlstack/autonomy (Fresh-context loop, search guidance, crash recovery)"]
    L["@mlstack/cli (mlctl CLI, stdio MCP server, HTML report renderer)"]
    D["@mlstack/daemon (mlstackd REST/SSE API, scoped auth, QR pairing)"]
    W["@mlstack/workbench (React 19 + Vite 6 browser UI)"]
    K["@mlstack/desktop (Electron Linux shell — AppImage / .deb)"]
    P["python/ helpers (mlstack_log, callbacks, dataset_inspect, MLflow/Trackio/TB)"]

    E --> C
    V --> C
    A --> C
    A --> E
    A --> V
    L --> C
    L --> E
    L --> V
    L --> A
    D --> L
    W --> D
    K --> D
    E -. "spawns / invokes" .-> P
```

Why this clean layering matters:
- **`@mlstack/contracts`** has **zero runtime dependencies and zero `node:*` imports**, so data schemas are portable everywhere.
- **`@mlstack/evaluate`** is **100% pure math** (no database, no Git, no filesystem), meaning statistical decisions can be replayed deterministically and audited independently.
- **`@mlstack/engine`** owns every safety-critical invariant (SQLite WAL ledger, TOCTOU grants, Git worktrees, `bwrap` sandbox, detached workers, SHA-256 artifacts).
- **Electron is strictly isolated** to `apps/desktop/package.json`—the core CLI, MCP server, and engine never pull in GUI dependencies.

---

## 11. What Is Proven Today & What Comes Next (R6 & R7)

MLStack separates **software verification** (deterministic offline tests and operational rehearsals) from **scientific claims about ML models**.

### Proven & Verified Today

- The [offline validation records](../plan.md) cover safety boundaries, TOCTOU tamper detection, refusal/cooldowns, crash recovery, and package boundaries.
- **Fault injection & recovery rehearsals:** Verified SQLite schema-upgrade survival across `SIGKILL` crashes before/after commit, delayed worker acknowledgements, corrupt checkpoints, full-disk (`ENOSPC`) handling, and sink publication timeout reconciliation.
- **Framework adapter verification:** Tested live against installed **PyTorch Lightning**, **Hugging Face Trainer**, **TensorBoard**, and **MLflow** on CPU fixtures.
- **3 Live GPU Studies (RTX 5060):** Demonstrated multi-seed statistical promotion (`val_loss` 3.086 → 0.463 across 5 paired seeds), watchdog `nan_inf` kill + steering recovery + mobile supervision permission blocking, and 3-layer immutable-path tamper defense + protocol-epoch bump.
- **Live 2-Machine SSH Remote Approval:** 5/5 scenarios passed across two physical Linux machines with passphrase-encrypted Ed25519 keys (including replay rejection and live source-drift rejection).
- **Clean Linux CLI & Desktop Packaging Rehearsals:** Verified cross-version CLI upgrades on Debian 13 (Node 22.19 and 22.23) and AppImage/`.deb` Desktop startup, sandbox enforcement, authenticated-read enforcement, and startup cancellation.

### Open Qualification Work (R6) & Future Roadmap (R7+)

The [December trial report](r6-trial-report.md) explains why the completed jobs cannot support a three-way comparison.

| Stage | Focus |
| --- | --- |
| **R6 (In Progress)** | Final-artifact CLI and Desktop release qualification; matched live benchmark trials (comparing earlier loop, repaired single-agent loop, and conventional parameter search on CIFAR-100 and California Housing under pinned budgets and fresh protected splits). |
| **R7 (Offline Prep)** | Controlled ablations of branch exploration and optional peer-reviewer agents (strictly pinned, no silent provider substitution); revisiting remote Linux execution only after all local isolation/recovery gates pass. |
| **Planned Next Features** | Compute budgeting by hypothesis (verified quality gain per GPU-hour), measuring the impact of [research memory](memory.md), explainable recommendations, portable offline reproduction bundles, and automated ablation proposals. |

---

## Further Reading

- [Getting Started & Quick Start](../README.md)
- [MCP & External Hosts (`docs/mcp.md`)](mcp.md)
- [CLI & Autonomous Studies (`docs/mlctl.md`)](mlctl.md)
- [Metrics & Error Slices (`docs/metrics.md`)](metrics.md)
- [Artifacts & Telemetry Sinks (`docs/artifacts.md`)](artifacts.md)
- [Validation & Release Evidence (`docs/validation-v2.md`)](validation-v2.md)
- [Active Development Plan (`plan.md`)](../plan.md)
