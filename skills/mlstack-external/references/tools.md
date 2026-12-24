# MLStack Stdio MCP Tools (`mlctl mcp`)

Every stdio tool requires a canonical absolute `project_root`. All tools declare explicit `annotations.readOnlyHint` and `_meta.ui.visibility` (`["model"]`, `["model", "app"]`, or `["app"]`).

| Tool | Scope | Visibility | MCP App (`ui://`) | Purpose |
| --- | --- | --- | --- | --- |
| `mlstack_status` | read | `model, app` | `ui://mlstack/study-dashboard` | Project init check, studies, slot pool, 10 recent runs, `next_actions`. |
| `mlstack_doctor` | read | `model, app` | — | Machine hostname, git commit/branch/worktree, GPU devices, sandbox, Python, daemon health, and remote trust-store status. |
| `mlstack_study_readiness` | read | `model, app` | — | Deterministic Study Contract readiness checklist. |
| `mlstack_study_show` | read | `model, app` | `ui://mlstack/study-dashboard` | Full study details, contract config, budget, GPU slots, readiness, recent runs, and side-effect-free Auto Mode controller snapshot. |
| `mlstack_study_create` | write | `model` | — | Create an interactive study or draft an unapproved autonomous Study Contract (returns human approval command; never approves/starts). |
| `mlstack_study_control` | write | `model` | — | `pause`, `steer`, `resume` (approved paused studies only), `stop` (daemon-aware), or `adopt_baseline`. |
| `mlstack_study_protocol_change_propose` | write | `model` | — | Propose a protocol-epoch immutable-file patch and return `mlctl study approve-unlock --dialog` command (never approves). |
| `mlstack_run_propose` | write | `model` | — | Save a proposed managed run and return `human_approval.argv` (plus `remote_approval` challenge when trusted approver keys are configured). |
| `mlstack_run_show` | read | `model, app` | — | Run detail, separated outcomes (`process`, `ingestion`, `capture`, `publication`), bounded metrics; optional `wait_seconds` (0–50). |
| `mlstack_run_tree` | read | `model, app` | `ui://mlstack/lineage-tree` | Experiment hypothesis lineage tree with parent deltas, provenance, and diagnostic flags. |
| `mlstack_run_metrics` | read | `app` | — | Bounded downsampled metric series for interactive MCP App chart refreshes (zero model tokens). |
| `mlstack_run_import` | write | `model` | — | Import external/historical run strictly as `reported` or `imported` (rejects `managed` and `reproduced`). |
| `mlstack_checkpoint_eval` | write | `model` | — | `list` saved checkpoints/eval runs or `propose` a human-gated standalone checkpoint `eval` run (never launches). |
| `mlstack_run_cancel` | write | `model` | — | Cooperative cancellation of an active managed run (never cancels orphans). |
| `mlstack_compare` | read | `model, app` | `ui://mlstack/compare-view` | Matched-seed statistical comparison (delta, bootstrap CI, `P(improve)`, permutation p-value). |
| `mlstack_decision_preview` | read | `model, app` | `ui://mlstack/decision-report` | Strictly read-only morning-after decision preview (recommended winner, caveats, sanitized diff preview). |
| `mlstack_decision_report` | write | `model` | `ui://mlstack/decision-report` | Persist `decision-report.md` + reviewable patch and return human-only `mlctl study apply ... --dialog` command. |
| `mlstack_run_diff` | read | `model, app` | — | Immutable code diff & mutable-path stats (`untrusted_output: true`). |
| `mlstack_logs` | read | `model, app` | — | Sanitized bounded stdout/stderr/supervisor tails (`untrusted_output: true`). |
| `mlstack_events` | read | `model, app` | — | Bounded ledger event timeline and MLflow/Trackio sink status (`untrusted_output: true`). |
| `mlstack_memory` | write | `model` | — | Project-only research memory (`list`, `search`, `add` with validated `evidence_run_ids`). |
| `mlstack_study_report` | write | `model` | — | Write self-contained offline HTML5 report under `.mlstack/reports/<id>.html`. |
| `mlstack_dataset_inspect` | write | `model` | — | Read-only dataset size, format, columns/rows preview, prefix SHA-256 (blocks symlinks, FIFOs, secrets). |

**Permanently forbidden in MCP:** any tool matching `/(?:approve|unlock|apply|launch|exec|shell|bash|delete|rm)/i` (enforced at catalog build time and dispatch).
