# MLStack Stdio MCP Tools (`mlctl mcp`)

Every tool requires canonical absolute `project_root`.

| Tool | Purpose | Key inputs |
| --- | --- | --- |
| `mlstack_status` | Project init check, studies, slot pool, 10 recent runs, `next_actions` | `project_root`, optional `study_id` |
| `mlstack_study_readiness` | Deterministic Study Contract readiness checklist | `project_root`, `study_id` |
| `mlstack_study_create` | Create an **interactive** study in `.mlstack/ledger.db` | `project_root`, `title`, `hypothesis` |
| `mlstack_run_propose` | Save a proposed managed run and return `human_approval.argv` | `project_root`, `study_id`, `name`, `command`, `metric`, `direction`, `protocol`, optional `seed`, `timeout_seconds`, `source_files`, `artifacts`, `metrics_file`, `metrics_regex`, `parent_run_id` |
| `mlstack_run_show` | Run detail, separated outcomes (`process`, `ingestion`, `capture`, `publication`), bounded metrics; optional poll | `project_root`, `run_id`, optional `wait_seconds` (0–50) |
| `mlstack_run_cancel` | Cooperative cancellation of an active managed run (never cancels orphans) | `project_root`, `run_id` |
| `mlstack_compare` | Matched-seed statistical comparison (delta, bootstrap CI, `P(improve)`, permutation p-value) | `project_root`, `baseline_run_ids`, `candidate_run_ids`, optional `aggregation`, `study_id` |
| `mlstack_run_diff` | Immutable code diff & mutable-path stats (`untrusted_output: true`) | `project_root`, `run_id` |
| `mlstack_logs` | Sanitized bounded stdout/stderr/supervisor tails (`untrusted_output: true`) | `project_root`, `run_id`, optional `tail_bytes` (256–32768) |
| `mlstack_study_report` | Write offline self-contained HTML5 report under `.mlstack/reports/<id>.html` | `project_root`, `study_id` |
| `mlstack_dataset_inspect` | Read-only dataset size, format, columns/rows preview, prefix SHA-256 | `project_root`, `path`, optional `sample_rows` (1–20) |
