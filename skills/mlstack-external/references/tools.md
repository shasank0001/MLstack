# MLStack Stdio MCP Tools (`mlctl mcp`)

Every stdio tool requires a canonical absolute `project_root`. All tools declare explicit `annotations.readOnlyHint` and `_meta.ui.visibility` (`["model"]`, `["model", "app"]`, or `["app"]`).

Pass `--access read` to `mlctl mcp` to restrict `tools/list` and `tools/call` strictly to `scope = read` tools (rejecting all `write` tools with JSON-RPC `-32003`).

Pass `--ui minimal|full|none` (default: `minimal`, or env `MLSTACK_MCP_UI`) to control automatic MCP App widget attachment: `minimal` attaches compact live monitoring and run cards only (`study-dashboard`, `run-card`); `full` attaches all 5 widgets; `none` disables all widgets and returns structured data only.

| Tool | Scope | Visibility | MCP App (`ui://`) | Purpose |
| --- | --- | --- | --- | --- |
| `mlstack_status` | read | `model, app` | `ui://mlstack/study-dashboard` | Project init check, studies, slot pool, 10 recent runs, `next_actions`. |
| `mlstack_doctor` | read | `model, app` | — | Machine hostname, git commit/branch/worktree, GPU devices, sandbox, Python, daemon health, and remote trust-store status. |
| `mlstack_study_readiness` | read | `model, app` | — | Deterministic Study Contract readiness checklist. |
| `mlstack_study_show` | read | `model, app` | `ui://mlstack/study-dashboard` | Full study details, contract config, budget, GPU slots, readiness, recent runs, and side-effect-free Auto Mode controller snapshot. |
| `mlstack_study_create` | write | `model` | — | Create an interactive study or draft an unapproved autonomous Study Contract (returns human approval command; never approves/starts). |
| `mlstack_study_control` | write | `model` | — | `pause`, `steer` (server-assigned `agent_advisory` provenance with optional epoch/TTL/idempotency), `resume` (approved paused studies only), `stop` (daemon-aware), or `adopt_baseline`. |
| `mlstack_study_protocol_change_propose` | write | `model` | `ui://mlstack/run-card` | Propose a protocol-epoch immutable-file patch and return `mlctl study approve-unlock --dialog` command (never approves). |
| `mlstack_run_propose` | write | `model` | `ui://mlstack/run-card` | Save a proposed managed run and return `human_approval.argv` (plus `remote_approval` challenge or typed `remote_approval_status`). |
| `mlstack_run_show` | read | `model, app` | `ui://mlstack/run-card` | Run detail, separated outcomes (`process`, `ingestion`, `capture`, `publication`), bounded metrics; optional `wait_seconds` (0–50). |
| `mlstack_run_tree` | read | `model, app` | `ui://mlstack/lineage-tree` (`--ui full`) | Experiment hypothesis lineage tree with parent deltas, provenance, and diagnostic flags. |
| `mlstack_run_metrics` | read | `model, app` | — | Bounded downsampled metric series (`max_points`, optional `all_metrics: true`) for custom visualizations and live widgets. |
| `mlstack_report_data` | read | `model, app` | — | Consolidated, strictly read-only structured study report evidence (`summary`, `comparisons`, `training_curves`, `compute`, `caveats`, `lineage`, `runs`, `reproducibility`) without writing files. |
| `mlstack_run_import` | write | `model` | — | Import external/historical run strictly as `reported` or `imported` (rejects `managed` and `reproduced`). |
| `mlstack_checkpoint_eval` | write | `model` | — | `list` saved checkpoints/eval runs or `propose` a human-gated standalone checkpoint `eval` run (never launches). |
| `mlstack_run_cancel` | write | `model` | — | Cooperative cancellation of an active managed run (never cancels orphans). |
| `mlstack_compare` | read | `model, app` | `ui://mlstack/compare-view` (`--ui full`) | Matched-seed statistical comparison (delta, bootstrap CI, `P(improve)`, permutation p-value). |
| `mlstack_decision_preview` | read | `model, app` | `ui://mlstack/decision-report` (`--ui full`) | Strictly read-only morning-after decision preview (recommended winner, caveats, sanitized diff preview). |
| `mlstack_decision_report` | write | `model` | `ui://mlstack/decision-report` (`--ui full`) | Persist `decision-report.md` + reviewable patch and return human-only `mlctl study apply ... --dialog` command. |
| `mlstack_run_diff` | read | `model, app` | — | Immutable code diff & mutable-path stats (`untrusted_output: true`). |
| `mlstack_logs` | read | `model, app` | — | Sanitized bounded stdout/stderr/supervisor tails (`untrusted_output: true`). |
| `mlstack_events` | read | `model, app` | — | Bounded ledger event timeline and MLflow/Trackio sink status (`untrusted_output: true`). |
| `mlstack_challenge_status` | read | `model, app` | — | Lifecycle state (`pending`, `consumed`, `expired`, `superseded`, `not_found`) and countdown for a remote approval challenge (zero secrets/tokens). |
| `mlstack_run_diagnostics` | read | `model, app` | — | Structured diagnostics, ranked error slices (aggregate metadata by default; optional sanitized `include_worst_examples`), watchdog events, and 4-cell outcomes. |
| `mlstack_study_delta` | read | `model, app` | — | Study-wide incremental event delta (`since_seq`, `next_seq`, `high_water_seq`, `has_more`), explicit controller reachability, active job heartbeat freshness, budget usage, and alerts. |
| `mlstack_study_next_packet` | read | `model` | — | Zero-side-effect, sanitized, byte-bounded (`max_bytes`) projection of `buildStudyStatePacket` separating human steering from advisory notes. |
| `mlstack_memory` | write | `model` | — | Project-only research memory (`list`, `search`, `add` with validated `evidence_run_ids`). |
| `mlstack_study_report` | write | `model` | — | Write self-contained offline HTML5 report under `.mlstack/reports/<id>.html`. |
| `mlstack_dataset_inspect` | write | `model` | — | Read-only dataset size, format, columns/rows preview, prefix SHA-256 (blocks symlinks, FIFOs, secrets; excluded from `--access read`). |
| `mlstack_run_preview` | read | `model, app` | — | Check a proposed run for duplicates, invalid parameters and unavailable resources without launching it. |
| `mlstack_workspace_files` | read | `model, app` | — | List scoped project files while excluding secrets, symlinks and internal state. |
| `mlstack_workspace_diff` | read | `model, app` | — | Inspect a bounded, redacted Git diff for the selected scope. |
| `mlstack_study_contract_preview` | read | `model` | — | Check a proposed contract against an existing study without changing the ledger or Git. |

**Permanently forbidden in MCP:** any tool matching `/(?:approve|unlock|apply|launch|exec|shell|bash|delete|rm)/i` (enforced at catalog build time and dispatch).
