# Human Approval Loop (External Hosts)

MLStack MCP never exposes approval, launch, unlock, or branch-apply tools. All execution authorization stays human-gated via `/usr/bin/zenity` (`--dialog`) or MLStack Desktop.

## Sequence

1. **Propose:** `mlstack_run_propose` validates the specification, checks `source_files`, `artifacts`, and `metrics_file` against secret/symlink/escape rules, hashes source provenance, and stores a `proposed` run with zero jobs.
2. **Review, Approve & Launch (one step):** Run `human_approval.argv` verbatim:
   ```text
   <node> <dist/mlctl.js> run approve <run_id> --project <project_root> --dialog --launch
   ```
   Zenity displays the project root, full argument array (flagging inline `-c`/`-e` execution or >200-char arguments), full JSON spec, and `source_digest`. Immediately after confirmation, the engine re-verifies the approval digest and spawns one detached worker (duplicate launches return the existing job). If you need to separate approval and launch, use `human_approval.approve_only_argv` followed by `human_approval.launch_argv`.

## Refusal & Headless Rules

- Never pass `--yes` or set `MLSTACK_ALLOW_NON_INTERACTIVE_APPROVAL` — both are permanently rejected.
- Never re-run `approve --dialog` in the same user turn after a human declines. A built-in decline cooldown rejects identical spec+source retries for 5 minutes without reopening Zenity; edit the spec or source first if revised.
- On headless/SSH sessions without `DISPLAY` or `WAYLAND_DISPLAY`, Zenity fails closed; give the user the exact command to confirm locally or open MLStack Desktop.
- Never fall back to running `python train.py` directly via shell when approval is declined or unavailable.
