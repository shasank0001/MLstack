# `mlctl` Control Plane & Autonomous Study Reference

`mlctl` (`node dist/mlctl.js`) is MLStack's canonical, agent-agnostic CLI with zero LLM dependencies. All read-only commands read `.mlstack/ledger.db` directly in SQLite WAL mode.

## Command Summary

| Group | Commands |
| --- | --- |
| **Workbench** | `mlctl ui [--project <dir>] [--host <loopback>] [--port <n>] [--mock-acp]` |
| **Project** | `mlctl init`, `mlctl status [--study <id>]`, `mlctl reconcile`, `mlctl events [--since <seq>] [--limit <n>] [--aggregate <id>] [--type <type>]` |
| **Preflight** | [Inspect inputs and calibrate](#inspect-inputs-and-calibrate) with `mlctl preflight [--study <id>] [--dataset <path>] [--evaluation <path>] [--json]` |
| **Studies** | `mlctl study create --title <t> --hypothesis <h> [--mode interactive\|autonomous] [--config <json>] [--root-run <id>]`, `study list`, `study show <id>`, `study approve <id> --dialog`, `study adopt-baseline <id> --run <run_id>`, `study stop\|complete\|resume <id> [--reason <text>]` |
| **Autonomous Loop** | `mlctl study auto <id> [--recover-attempt <id>] [--max-turns <n>] [--detach\|--show-status\|--stop] [--daemon-url <url>] [--host <addr>] [--port <n>] [--model <m>] [--effort <e>] [--wait-on-pause] [--mock-acp]`, `mlctl study step <id> [--prompt]`, `study candidates <id>`, `study promote <id> --runs <ids> [--baseline <ids>] [--dry-run]`, `study prune <id> [--keep-top-k <k>] [--dry-run]`, `study report <id> [--out <file.html>]` |
| **Unlock Escape Hatch** | `mlctl study propose-unlock <id> --patch <file> --reason <text> [--by <author>]`, `study approve-unlock <id> --dialog`, `study reject-unlock <id> --dialog [--reason <text>]` |
| **Runs & Evidence** | `mlctl run propose --study <id> (--spec <file> \| --spec-json <json> \| --name <n> [--parent <id>] [--seed <int>] [--timeout <sec>] [--artifacts <a,b>])`, `run approve <id> --dialog`, `run launch <id>`, `run wait <id> [--timeout <sec>]`, `run show <id>`, `runs [--study <id>] [--status <s>]`, `runs tree [--study <id>]`, `diff <id>`, `logs <id> [--tail <bytes>]`, `cancel <id> [--orphan --dialog]` |
| **Checkpoints** | `mlctl checkpoint save <run_id> --step <int> --file <path>` (records immutable `0o400` SHA-256 `CheckpointRef` and emits `checkpoint_saved` for standalone `job_kind: "eval"` runs), `mlctl checkpoint capture <run_id>` |
| **Comparison** | `mlctl compare <base> <cand> [--aggregation final\|best\|mean] [--seed <int>]`, `mlctl compare --baseline <ids> --candidate <ids>` |
| **Data & Profiles** | `mlctl dataset inspect <path> [--label <col>] [--no-cache]` (alias: `mlctl inspect`), `mlctl profile list`, `mlctl profile show [name]` |
| **Telemetry Sinks** | `mlctl sink list`, `mlctl sink status [<run_id>]`, `mlctl sink retry <run_id> [--sink <name>]` |

### Recover a missing sink acknowledgement

Use `mlctl sink status "$run" --json` to inspect publication separately from process exit and metric ingestion. Each new dispatch records an attempt ID, available evidence digests and a five-minute deadline shared by its sinks. A retry supersedes the earlier attempt for the selected sink. Late replies cannot settle a newer attempt.

If the publisher disappears, run `mlctl reconcile` after the deadline. It marks expired pending attempts as errors and leaves older records without a deadline untouched. It never retries an expired publication automatically. Check the external destination before using `mlctl sink retry "$run" --sink <name>`. A missing reply can mean that the external write succeeded.

### Inspect inputs and calibrate

Run these commands from the project directory or pass `--project <dir>` to each one. Start with read-only inspection. You can omit the study before initializing a project.

```bash
mlctl preflight --study "$study" --dataset data/val.jsonl --evaluation eval.py --json
```

Check `status`, `checks` and `next_steps` in the report. The detector reads source text without running it. Review the suggested command, device allocation, available budget and validation inputs. Explicit paths are project-relative. They describe the protocol and do not change the training program’s arguments. File access does not prove which data the program consumed.

On an interactive study, save a proposal only when the draft matches your intended short run. The timeout bounds the process. It does not reduce epochs or change the training loop. The program needs to finish in time, emit a startup report to `MLSTACK_STARTUP_REPORT_PATH` when `MLSTACK_STARTUP_CHECK=1`, record the primary metric and save a checkpoint.

```bash
mlctl preflight --study "$study" --dataset data/val.jsonl --evaluation eval.py --timeout 60 --propose-calibration --json
```

Set `run` to the returned `proposed_calibration.run.id`. The proposal changes the ledger without approving or starting work. Review the exact run and use the separate human dialog to authorize execution.

```bash
mlctl run show "$run" --json
mlctl run approve "$run" --dialog --launch
mlctl run wait "$run" --timeout 120 --json
```

After successful finalization, register the actual checkpoint with its training step if needed. The example assumes step 10 and a file named `outputs/model.pt`. Only use files produced by that run. Registration records the bytes available at registration time.

```bash
mlctl checkpoint save "$run" --step 10 --file outputs/model.pt
mlctl checkpoint capture "$run"
mlctl preflight --study "$study" --calibration-run "$run" --json
```

Capture verifies the previous manifest and appends missing checkpoint references without refreshing logs or outputs. Repeating it with identical evidence leaves the manifest unchanged. Preflight requires a verified checkpoint in the manifest before it uses measured calibration data. Failed verification leaves `calibration_evaluation.calibrated_estimate` null and `resource_estimate` heuristic. Check the estimate’s assumptions and uncertainty. A startup VRAM estimate is separate from measured peak GPU use. A successful fixture does not validate a model or authorize another launch.

### Hand off an existing study

Use the same study ID throughout. Start with a completed interactive baseline and a clean Git repository. The proposal file contains an experiment proposal. The contract file uses the same fields as an autonomous study configuration.

```bash
mlctl study assist "$study" --file proposal.json
mlctl study contract preview "$study" --config contract.json --root-run "$baseline"
mlctl study contract attach "$study" --config contract.json --root-run "$baseline"
mlctl study approve "$study" --dialog
mlctl study show "$study" --json
```

Assisted selection saves a proposed run without launching it. Preview leaves the ledger and Git untouched. Attachment replaces the contract with an unapproved draft. Review the exact command arrays, baseline, file permissions, isolation, devices and budget before approval. Approval enters autonomous mode. Start Auto Mode separately when ready.

To take back control while Auto Mode is running, pause first. Pausing keeps detached jobs intact.

```bash
mlctl study pause "$study" --reason "Review results"
mlctl study steer "$study" --note "Inspect the latest candidate before continuing"
mlctl study handoff "$study" --to interactive
mlctl study show "$study" --json
```

The study stays paused until you resume it. Use `--to assisted` for candidate review or `--to autonomous` to reuse an active approved grant. A workflow change cannot issue or renew a grant. If another client changes the workflow during review, refresh and review again.

In Desktop, open Study Readiness to preview and save a candidate or contract and to change workflows. The study detail endpoint and `mlstack_study_show` expose `handoff` with the current workflow, authority, controller, recent transitions and allowed targets. An SSE `study.transition` event carries the change and reason code. MCP can preview a contract with `mlstack_study_contract_preview`. Desktop mutations use the last transition ID to reject stale requests.

### Human approval

For contract reviews, unlock decisions and applying a candidate branch, use MLStack Desktop or pass `--dialog` to the CLI. Run approval and orphan cancellation also require `--dialog`. For example, `mlctl study apply <study_id> --run <run_id> --dialog` opens a review of the candidate patch before creating a new branch.

The CLI uses the system `/usr/bin/zenity` and a local display. It refuses a review it cannot present in full. A terminal prompt, piped input, `--yes` and environment overrides cannot confirm an action. Only `desktop-admin` has the daemon's `approve`, `unlock` and `apply` scopes. The browser session token, coordinator and remote monitor receive HTTP 403 on those routes.

A pending unlock stays blocked until a human decides on the reviewed proposal. Pause, resume and stop cannot clear that decision. These controls govern MLStack actions. An unsandboxed process running under your Linux account can still change your files or control your desktop session.

### Choosing a coordinator

`mlctl study auto <study_id>` first tries to attach to a running daemon. Discovery uses the owner-only `daemon-runtime.json` in `$XDG_STATE_HOME/mlstack/` (default `~/.local/state/mlstack/`). Its coordinator token authenticates health checks and grants project registration, reads, pause, steer, resume, stop and Auto Mode start. The client refuses redirects. An explicit `--daemon-url` must match the registered daemon to use its credential.

- For offline runs, pass `--mock-acp`. The client refuses to start a turn on an attached daemon unless it advertises mock mode.
- With no daemon running, the CLI hosts the coordinator until completion or an interrupt. Add `--detach` to launch it in the background. If startup fails, the CLI cleans up the daemon it launched.
- An attached coordinator keeps its original lifetime. Quitting Desktop ends its coordinator loop. Already launched training jobs continue independently.
- Use `--show-status` or `--stop` to manage an existing loop. Neither option starts a daemon.

### Recovering an interrupted study

Run the coordinator under a process supervisor with an explicit project and study. For example, use this command as the service entry point with a restart-on-failure policy. Keep the same Linux account, private state directory and provider configuration across restarts. Configure the supervisor to preserve detached workers when the daemon exits.

```bash
mlstackd --project "$PWD" --recover-study "$study"
```

This option recovers an interrupted attempt only. It leaves a stopped or never-started study alone. Start the first attempt through the usual approved workflow. A disconnected CLI client can inspect the existing loop with `mlctl study auto "$study" --show-status`.

For manual recovery, inspect `mlctl study show "$study" --json`. Copy the interrupted `recovery.attempt.attempt_id` into `attempt`, then run the following command once.

```bash
mlctl study auto "$study" --detach --recover-attempt "$attempt"
```

The daemon checks the original provider, model and effort against its private records and verifies the study grant, workflow transition and protocol epoch. Recovery preserves the turn limit and retry count. A prepared allocation can finish queueing after source verification. If launch preflight fails, correct the reported problem and retry the same attempt ID. The allocation stays charged and the model turn is not repeated. An existing job keeps its ID and budget charge. The controller observes verified workers and never repeats an interrupted model call with an unknown outcome.

If recovery is blocked, inspect the Auto Mode status, study readiness and `mlctl logs "$run"`. A stale heartbeat on a verified worker keeps its slot reserved. Inspect the verified supervisor and resume it if suspended. Confirm that its heartbeat returns. A cancellation request stays pending until the supervisor can process it. If it remains unresponsive, keep the slot reserved and investigate the supervisor logs. For an unverifiable worker, preserve the logs and inspect the recorded process identities. Use `mlctl cancel "$run" --orphan --dialog` only for a verified live orphan. Leave unknown outcomes unresolved until you can establish what happened.

The `recovery.jobs` entries separate process exit, ingestion, artifact capture, isolation and publication. A new training run with a verified checkpoint input receives `MLSTACK_CHECKPOINT_PATH` and its provenance. The training program must restore its own state. Fresh training and standalone checkpoint evaluation are labeled separately.

A scheduler poll timeout does not end healthy work within its approved lifetime. The worker enforces hard run and study limits independently. Only explicitly transient failures qualify for bounded retries with fresh scratch files and remaining turn budget. Cancellation, refusal, policy failures and unclassified timeouts stop the turn. Undelivered steering remains pending.

The study sink list takes precedence over project settings, followed by defaults. An explicit `sinks: []` disables publication in both in-process and detached execution.

## Local workbench boundaries

See [Local projects and private conversations](workbench-history.md) for registration, thread controls, scoped routes and recovery.

The server listens on `127.0.0.1` by default. It maps `localhost` to that address and also accepts `::1` or `[::1]` for IPv6. Wildcard and external addresses are rejected before launch. Every request needs one valid loopback Host header. Mutations also require the current session token.

Use `--mock-acp` for offline testing. For real agents, configure any supported subscription provider (Antigravity, Mistral Vibe, Codex, Claude Code, Gemini CLI, or custom ACP entries); see [provider configuration](configuration.md). The `mlstackd` daemon additionally supports `--admin-token-stdin` / `--admin-token-fd <fd>`, `--no-browser-local`, `--require-auth-for-reads`, `--allow-private-network`, `--allowed-host <host>`, `--no-project`, and `--json` readiness output. For LAN or Tailscale Serve mobile supervision, paired `remote-monitor` cookies hold only `read`, `pause`, `steer`, `resume`, and `stop` scopes — `approve`, `unlock`, `apply`, `auto-mode/start`, and pairing management return HTTP `403`.

Study approval binds the Engine to the study contract. ACP command requests are denied even in Act mode. A managed agent can propose runs, and the Engine validates and dispatches eligible proposals. A refused or incomplete ACP turn retains its steering notes and cannot launch its proposed runs.

Use one complete `mlstack-proposal` block per response. Auto Mode accepts an array in that block and reports proposals beyond the available slots. Multiple blocks, unfinished blocks and conflicting proposal fields fail the turn. When both a list and a single structured proposal are present, the single entry must match the first list item.

Apply prepares the candidate in a private checkout and publishes a new review branch only if the target ref is absent. If another writer claimed the name, choose a new name and repeat the review. If Git produces a patch that cannot be displayed losslessly as UTF-8, Apply stops before issuing approval. Git binary patches can still be applied when the resulting tree matches the reviewed candidate exactly.

## Autonomous Study Config (`--config study.json`)

```json
{
  "command_template": ["/path/to/python", "train.py"],
  "eval_command_template": ["/path/to/python", "eval.py"],
  "metric": "val_loss",
  "direction": "minimize",
  "protocol": { "dataset": "tinyshakespeare-v1", "split": "val", "evaluation": "bpb-v1" },
  "immutable_paths": ["eval.py"],
  "mutable_paths": ["train.py"],
  "symlink_caches": { "datasets": "datasets" },
  "max_runs": 25,
  "max_wall_time_sec": 180,
  "max_total_wall_time_sec": 3600,
  "promote_after_seeds": 2,
  "promote_require_ci": false,
  "auto_promote": true,
  "keep_top_k": 3,
  "auto_prune": true,
  "warn_eval_peeks": 30,
  "sandbox": { "mode": "auto", "allow_network": false, "memory_max": "16G", "tasks_max": 512 },
  "sinks": ["mlflow"],
  "watchdogs": {
    "startup_grace_sec": 60,
    "idle_window_sec": 180,
    "enable_baseline_pruning": false,
    "baseline_prune_align": "wall_time",
    "asha_rungs": []
  }
}
```

### Pinning a validation split

For a new validation study, compute the SHA-256 digest of the exact split manifest or public split file used by the evaluator. Set both `split_role` to `validation` and `split_digest` to the 64 lowercase hex digits in the contract. A `sha256:` prefix is also accepted. Keep the same spelling throughout the comparison.

```bash
digest=$(sha256sum datasets/split.json | cut -d' ' -f1)
mlctl study contract preview "$study" --config contract.json --split-role validation --split-digest "$digest"
```

Review the dataset, evaluation protocol, role and digest before attaching or approving the contract. The same options apply to `study contract attach` and autonomous `study create`. A supplied flag must agree with the JSON. New runs inherit the bound values and conflicting proposals fail. Existing records stay unchanged. This binds a declaration. The immutable evaluator must independently check the bytes it reads and reject a missing or different split digest. A test or holdout split cannot be relabeled for autonomous search.

Baseline and ASHA pruning use completed, ingested, managed validation runs with readable metric evidence and any required startup verification. The protocol epoch, dataset, split, split digest, evaluation, metric, direction, job kind and timeout must agree. Unknown dataset, split or evaluation labels disable this comparison. Imported and protected results cannot supply a parent or peer curve.

## Research findings and protected evaluation

Use `mlctl study step "$study" --json` after a restart or provider change. The study hypothesis, contract objective and path and budget constraints persist across turns. Steering is delivered once. The `research` section reconstructs up to eight recent observations and six unresolved attempts in the current protocol epoch, each linked to a run ID. A failed setup leaves the question open. An `execution_only` result verifies the measured run. To verify a particular change such as a mixup coefficient, declare a startup check that reads the effective training configuration.

Use `mlctl study show "$study" --json` to inspect `evidence`. The same record appears in MCP study details, structured reports and decision reports. It distinguishes the original baseline, the current winner and the exact groups in the latest promotion decision. A rejected promotion records its reasons and leaves the winner unchanged. A dry run makes no record. An incomplete comparison lists exclusions and omits the estimate. Earlier decisions remain in `study.comparison_decided` events.

### Confirming one configuration

Multi-seed confirmation checks the effective training configuration, including source digest, commands, parameters, checkpoint input and evaluation protocol. For example, six different learning rates from the same source file cannot establish six replications of one learning rate. A declared run seed can vary. Changing a command argument also changes the configuration unless the caller explicitly identifies its replicate seed binding and the value matches the run seed. Duplicate completed seeds block automatic selection by default.

When a configuration has explicit confirmation runs, discovery evaluates those runs separately. Exploration cannot fill missing confirmation seeds. New comparison events include a versioned treatment ID when the group can be resolved. Existing decisions remain historical records.

### Declaring an objective

Add one objective to the study contract before approval. Declare the quality metric and direction in both cases.

- `"objective": {"kind":"quality_at_fixed_time","seconds":420}` compares final quality at a target 420-second runtime. Set `max_wall_time_sec` to at least 420 (for example, adding headroom for startup and validation eval so the hard watchdog timeout does not cancel a completed run). Measured `wall_time_sec` must fall within `seconds ± tolerance_sec`, where `tolerance_sec` defaults to `min(5, 5% of seconds)` and can be explicitly declared in `[0, 25% of seconds]` (set `tolerance_sec: 0` for exact equality). Runs outside the tolerance window do not qualify. Unattended promotion still requires matched `timeout_seconds` caps across baseline and candidates.
- `"objective": {"kind":"compute_at_quality","threshold":0.9}` minimizes measured wall seconds for completed runs satisfying the final quality threshold. For maximization the score must be at least 0.9. For minimization it must be at most 0.9. A missed target or missing time blocks the comparison. No first-crossing time is inferred from step numbers.

Wall time includes unsuccessful attempts when timing is available. GPU hours count allocated devices times measured elapsed time. The cost records separate search seeds, confirmations, evaluations and external evidence. Inspect uncertainty, matching, split use and budget warnings before drawing conclusions. Imported scores cannot establish an Engine-verified winner, even if the source describes them as reproduced.

### Freezing finalists for an external test

Keep final labels and evaluator credentials on a separate host or account inaccessible to training and research agents. MLStack blocks managed launches against declared test and holdout splits. A split name that identifies a final test remains protected even with an explicit validation role. The software cannot detect undeclared test labels embedded in training data.

After reviewing validation evidence, finish the study and freeze the exact run IDs once. This closes the study to further training and reselection.

```bash
mlctl study complete "$study"
mlctl study freeze-finalists "$study" --runs "$run_a,$run_b" --json
```

Supply the frozen run IDs, source digests, parameters, seeds and checkpoint references to the authorized external evaluator. Verify the artifacts there before running the test. Import only aggregate metrics using `mlctl run import --study "$study" --file result.json`. Set `parent_run_id` to the frozen run ID and declare `split_role` as `test` or `holdout`. Include the matching `source_digest`, dataset and seed. If a checkpoint was recorded, the freeze selects the highest step and requires its `checkpoint_sha256` on import. These checks bind the submission to the manifest. They cannot attest to execution on the external host. Each import records split use. Historical holdout imports before a freeze also count as prior use. They provide no evidence of a fresh blind test. Keep raw labels, examples and per-example predictions outside the project.

## Key v1.1–v1.2 Capabilities

- **Linux Sandbox (`sandbox.mode: "auto" | "required" | "off"`):** Uses unprivileged `bubblewrap` (`--ro-bind / /`, `--unshare-net`, read-only `immutable_paths` & `symlink_caches`, read-only worktree during Phase 2 `eval`, NVIDIA/DRI GPU passthrough) plus optional `systemd-run --user --scope` cgroups v2 (`MemoryMax`, `CPUQuota`, `TasksMax`).
- **Context-Resetting `study step` Packet:** Bounds `runs_tree` for 100+ run studies, caches summary metrics in `ledger.db` (schema v3 with indexed JSON expressions), includes `latest_run.error_excerpt` on failures, and computes zero-token `search_guidance` (`stagnation_count`, `pareto_frontier`, `dead_branches`, `recent_sibling_attempts`, `eval_peeks_warning`, `duplicate_digest_warning`).
- **Statistical Comparison:** Reports deterministic paired/unpaired bootstrap 95% CIs (`n >= 5`), `rliable` `probability_of_improvement`, exact/MC `paired_permutation_p_value`, and mutable-only `tie_breaker_diff` (preserved across multi-seed groups with identical `source_digest`).
- **Offline HTML Report:** `mlctl study report <study_id> --out report.html` generates a zero-dependency dark-mode HTML5 dashboard with inline SVG trajectory and Pareto plots, lineage table, promotions, and `eval_peeks`.
