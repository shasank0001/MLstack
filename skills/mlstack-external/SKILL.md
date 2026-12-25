---
name: mlstack-external
description: Use MLStack from external coding-agent hosts (T3 Code, Antigravity / agy, or CLI) via the `mlstack` stdio MCP server (`mlctl mcp`) and `mlctl --json` for study setup, run proposals, Zenity human approval, monitoring, statistical comparison, and offline HTML5 reports.
---

# MLStack External Host Workflow (MCP + CLI)

Use this skill when driving MLStack from **T3 Code**, **Antigravity (`agy`)**, or a terminal coding agent — not inside MLStack Desktop/Workbench chat (for Desktop chat, use [mlstack-workflows](../mlstack-workflows/SKILL.md)). Keep ML methodology in [ml-onboard](../ml-onboard/SKILL.md), [ml-design](../ml-design/SKILL.md), [ml-debug](../ml-debug/SKILL.md), [ml-evaluate](../ml-evaluate/SKILL.md), [ml-review](../ml-review/SKILL.md), and [ml-visualization](../ml-visualization/SKILL.md).

## Core rules

- Always pass the canonical absolute `project_root` of the active repository on every `mlstack_*` MCP tool call.
- Never launch training or evaluation scripts directly via shell commands. Propose runs with `mlstack_run_propose` so MLStack captures provenance, enforces approval binding, and isolates execution.
- Never edit `.mlstack/` directly and never include `.env`, private keys, or credentials in `source_files`, `artifacts`, or `metrics_file`.
- Never fabricate metrics or bypass approval. Only Engine-verified runs qualify for promotion.

## 1. Check environment, project, and study state

1. Call `mlstack_doctor({ project_root })` (especially on remote GPU environments) to confirm hostname, git commit, GPU availability, sandbox, and trust-store status, and `mlstack_status({ project_root })` for study/run overview.
2. If `initialized` is `false`:
   - **Normal repository:** run `mlctl init --json` in `project_root`.
   - **Git worktree (`git_worktree_of` is set):** MLStack never redirects a worktree to the main checkout ledger because approval digests bind to files in the active checkout. Ask the user whether to run `mlctl init --json` in the worktree (warn that the ledger is lost if the worktree is deleted) or switch to the main checkout.
3. Create an interactive study with `mlstack_study_create({ project_root, title, hypothesis })`, or draft an unapproved autonomous Study Contract with `mode: "autonomous"` and `config` (human must approve via `mlctl study approve <id> --dialog` before `mlctl study auto <id> --detach`).

## 2. Propose and obtain human approval (local or remote)

See [references/approval-loop.md](references/approval-loop.md) for full details.

1. Inspect the training entrypoint, arguments, metric output, and dataset (`mlstack_dataset_inspect` if helpful).
2. Call `mlstack_run_propose` with an argument array `command`, `metric`, `direction`, fixed `protocol` (`dataset`, `split`, `evaluation`), `timeout_seconds`, `seed`, and `source_files`.
3. `mlstack_run_propose` creates a `proposed` run with **zero jobs launched** and returns `human_approval.argv` (`... run approve <run_id> --project <project_root> --dialog --launch`) — plus `human_approval.remote_approval` when the host has trusted Ed25519 approver keys configured.
4. **Local desktop host:** Run `human_approval.argv` via your shell tool to open local `/usr/bin/zenity` for human confirmation and launch.
   **Remote / headless GPU host:** Hand the user `mlctl approve-remote --ssh <user@host> --challenge <challenge_id> --remote-project <project_root> --dialog` (or the `mlch1.` token) to confirm in Zenity on their local laptop, sign with their local Ed25519 private key, and submit back via `mlctl challenge verify-and-run`.
   - If the user declines, **stop** — do not re-prompt for the same spec in the same turn (a cooldown rejects identical retries without opening a dialog). Revise first if requested.
   - Any source or config edit after approval invalidates the approval digest; propose or re-approve fresh.

## 3. Monitor, steer, compare, and report

See [references/tools.md](references/tools.md) for the complete 27-tool MCP reference.

- Inspect full study status, GPU slots, and Auto Mode controller state with `mlstack_study_show({ project_root, study_id })`, lineage with `mlstack_run_tree`, timeline/sinks with `mlstack_events`, and project memory with `mlstack_memory`.
- Use `mlstack_study_control` (`pause`, `steer`, `resume` for approved paused studies, daemon-aware `stop`, `adopt_baseline`) and `mlstack_study_protocol_change_propose` (returns `mlctl study approve-unlock --dialog`) for governed study management.
- Poll runs with `mlstack_run_show({ project_root, run_id, wait_seconds: 45 })`. Report **process exit**, **metric ingestion**, **artifact capture**, and **sink publication** separately (`outcomes`).
- Compare runs deterministically with `mlstack_compare`, preview morning decisions read-only with `mlstack_decision_preview`, fetch bounded training curves with `mlstack_run_metrics`, or fetch consolidated structured evidence (summary, comparisons, curves, compute/integrity, caveats, lineage, runs, reproducibility) in read-only sessions with `mlstack_report_data`.
- Export a standalone offline HTML5 study report with `mlstack_study_report` or Markdown + patch with `mlstack_decision_report` (branch apply requires an autonomous study and human `mlctl study apply ... --dialog`).
- **Presentation modes (`--ui minimal|full|none`):**
  - `--ui minimal` **(default, recommended for T3 Code):** automatically attaches compact `ui://mlstack/*` monitoring widgets only to live status and operational run cards (`mlstack_status`, `mlstack_study_show`, `mlstack_run_show`, `mlstack_run_propose`, `mlstack_study_protocol_change_propose`). For comparisons, training curves, decision memos, and research reports, fetch structured evidence via `mlstack_report_data` / `mlstack_compare` / `mlstack_run_metrics` and render tailored self-contained HTML inline via `html_preview` + `html_render` following [ml-visualization](../ml-visualization/SKILL.md).
  - `--ui full`: attaches all 5 interactive MCP App widgets (`study-dashboard`, `run-card`, `lineage-tree`, `compare-view`, `decision-report`).
  - `--ui none`: disables all automatic MCP App widgets and returns structured data only.
  - **In Antigravity (`agy`) or CLI:** share the offline `.html` file path returned by `mlstack_study_report` for the user to open.

## 4. Multi-provider T3 Code workflows (delegation & scheduled monitoring)

When running inside **T3 Code**, keep the **lead thread** as the single source of truth for `mlstack_run_propose` and human approvals, and use `delegate_task` on the **shared checkout** (never a separate worktree for read-only review, so delegates read the same `.mlstack/` ledger) with explicit roles:

- **Triage delegate (fast/cheap model, e.g., Mistral Flash):** read-only log/slice/event triage via `mlstack_logs`, `mlstack_run_diagnostics`, `mlstack_run_show`, and `mlstack_events` (add `mlstack_dataset_inspect` only under default write-scoped MCP, since filesystem inspection is intentionally excluded from `--access read`). Return structured findings (failure signature, worst slices, suspected root cause) — never write code or propose runs.
- **Audit delegate (second-opinion frontier model, e.g., Astra / Opus):** independent scientific review via `mlstack_run_diff`, `mlstack_compare`, and `mlstack_decision_preview` (following `ml-evaluate` / `ml-review`) to check evaluation leakage, confounding changes, and statistical sufficiency before promotion or branch apply.
- **Read-only MCP profile (`mlctl mcp --access read`):** for dedicated reviewer or scheduled monitor profiles, pass `--access read` so `tools/list` hides all write/proposal/control tools (including `mlstack_dataset_inspect`) and `tools/call` + `withWriteStore` reject writes with `-32003`.
- **Quiet scheduled supervisor over locked Auto Mode:** run `mlctl study auto <study_id> --detach` inside an already human-approved Study Contract, and attach a periodic T3 Code `schedule_task` (e.g., every 30 min) that calls `mlstack_study_delta` (with `since_seq`) and stays silent unless `alerts` or actionable triggers fire (active job stale heartbeat/crash, NaN/Inf divergence, plateau across ≥3 runs, budget ≥80%, or pending unlock/winner ready). Use `mlstack_study_next_packet` for a zero-side-effect structured context snapshot, and when intervention is warranted submit an advisory note via `mlstack_study_control(action="steer", expected_protocol_epoch=..., idempotency_key=...)` (which MLStack records with `agent_advisory` provenance, distinct from human operator steering) or pause the study for human review.
