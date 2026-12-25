---
name: mlstack-workflows
description: Use inside MLStack Workbench or Desktop chat for interactive study setup, Discuss/Plan/Act work, Version C `mlstack-proposal` blocks, Desktop approval, monitoring, evidence review, and Auto Mode.
---

# MLStack Workflows (Workbench & Desktop Chat)

Use this skill **inside MLStack Workbench or Desktop chat**. For external hosts (T3 Code, Antigravity / `agy`, or CLI via `mlctl mcp`), use [mlstack-external](../mlstack-external/SKILL.md) instead. Keep methodology in [ml-onboard](../ml-onboard/SKILL.md), [ml-design](../ml-design/SKILL.md), [ml-visualization](../ml-visualization/SKILL.md), and the other focused ML skills. Host-enforced modes and daemon scopes always take precedence over these instructions.

## Set up an interactive study

1. Open the project, check its existing state and initialize only a new project. Select **Use adaptive layout** in a live session to open Version C.
2. Verify the selected provider. If it is unavailable, explain the problem and keep the chosen provider and model.
3. Select an active interactive study and its conversation. For CLI setup, use `mlctl init --json` followed by `mlctl study create --title "<title>" --hypothesis "<hypothesis>" --mode interactive --json` from the project root.

## Choose a mode

- **Discuss** reads evidence and explains the next decision. Do not write files or run commands.
- **Plan** defines a controlled experiment. State the hypothesis, baseline, metric direction, fixed split, seed, timeout and stopping rule. Save requested notes only in host-permitted planning Markdown.
- **Act** allows scoped edits and a draft run. Keep evaluation and split files locked. Never install packages, upload datasets or start cloud jobs automatically.

## Draft one run

For a requested experiment in Act, inspect the project and verify the entrypoint, arguments and metric output. Resolve missing settings with the user. Return one fenced `mlstack-proposal` block containing a single JSON object. Adapt this example to the actual project.

```mlstack-proposal
{
  "name": "CPU baseline",
  "command": ["python3", "train.py", "--epochs", "12", "--seed", "7"],
  "metric": "val_accuracy",
  "direction": "maximize",
  "protocol": {"dataset": "synthetic-v1", "split": "256-train-64-val", "evaluation": "final-accuracy"},
  "timeout_seconds": 60,
  "source_files": ["train.py"],
  "seed": 7
}
```

Include every relevant script and configuration in `source_files`. Use an argument array and keep secrets out of the spec. A draft creates no job.

1. The user selects **Propose run** to save the draft in the ledger. Monitor opens the selected run.
2. In Desktop, the user selects **Review & launch**, checks the exact command, source digest, project and run specification, then chooses **Approve & launch**. Browser-local sessions can propose. Paired phones can supervise only.
3. Stop if the user declines. A changed source or configuration requires a fresh review. Never infer approval from chat or retry through a different channel. The CLI alternative requires a human decision via `mlctl run approve <id> --dialog` before `mlctl run launch <id>`.

## Monitor and review

Check process exit, metric ingestion, artifact capture and sink publication separately. In Review, cite run IDs and artifacts. Check provenance, protocol comparability, split identities and seed coverage before claiming an improvement. Treat missing metrics as unavailable. Applying a candidate branch requires separate human approval.

Auto Mode uses an autonomous study with its own contract, readiness checks, budgets, approval and explicit start. Use Pause, Steer, Resume or Stop for supervision. An interactive approval authorizes just one run.

## Visualizations & Research Reports (Isolated Desktop Host)

Follow [ml-visualization](../ml-visualization/SKILL.md) when presenting comparisons, training dynamics, or research summaries in Workbench or Desktop chat:

- Fetch verified deterministic evidence from MLStack (`mlstack_report_data`, `mlstack_compare`, `mlstack_run_metrics`, or `GET /api/studies/:id/report-evidence`) rather than estimating statistics in prose.
- To render a tailored, self-contained HTML visualization inline inside chat, emit a fenced `mlstack-html` block (zero external URLs/CDNs, T3-compatible `:root` CSS variables, fully escaped untrusted inputs). Workbench renders it inside a zero-network, opaque-origin sandboxed iframe with zero Electron or approval privileges.
- For shareable offline reports, use the **Standalone HTML Research Report** panel under Review (or `mlctl study report <study_id>`).
