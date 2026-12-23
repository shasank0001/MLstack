---
name: mlstack-workflows
description: Use MLStack Workbench or Desktop for interactive study setup, Discuss/Plan/Act work, Version C run proposals, explicit human approval, monitoring, evidence review, and the separate Auto Mode workflow.
---

# MLStack Workflows

Use this skill for MLStack operations. Keep methodology in [ml-onboard](../ml-onboard/SKILL.md), [ml-design](../ml-design/SKILL.md), and the other focused ML skills. Host-enforced modes and daemon scopes always take precedence over these instructions.

## Set up an interactive study

1. Open or add the Linux project in Workbench or Desktop and complete **Setup guide**. For a fresh project, confirm **Set up project** separately; never overwrite existing `.mlstack` state.
2. Select an available provider, model, and effort explicitly. Use **Check connection** when needed; never substitute an unavailable provider or fall back to a paid API.
3. Create or select an **interactive** study and its conversation. Record the decision, hypothesis, primary metric and direction, dataset/split/evaluation identities, budgets, and mutable/immutable boundaries.
4. Establish or adopt a verified baseline only after checking its run ID, metric, provenance, and protocol epoch. Adoption is not readiness, approval, or a launch.

With `mlctl`, the starting points are `mlctl init --json` and `mlctl study create --title "<title>" --hypothesis "<hypothesis>" --mode interactive --json`.

## Choose a mode and plan safely

| Mode | Use it for | Do not use it for |
| --- | --- | --- |
| `discuss` | Read project files and evidence; reason and explain | Writes, proposals, commands, approvals, launches |
| `plan` | Read plus host-permitted planning Markdown; refine the contract and run design | Source edits, commands, launches |
| `act` | Host-permitted project edits, approval requests, and the Version C proposal contract below | Treating mode selection as approval or bypassing a refusal |

- Prefer the smallest controlled change against a verified baseline. Read prior runs and research notes; state the hypothesis and keep/discard criterion in permitted planning documents.
- Specify an argument array, known protocol identities, metric/direction, timeout, seed, relevant `source_files`, and selected `artifacts`. Keep unknowns explicit; never invent paths or use a shell string.
- Do not automatically install packages, upload data, submit cloud training, or edit immutable evaluation/split files. Source or config changes invalidate earlier approval and require a fresh review.

## Return a Version C Act proposal

When a user requests a proposal in Version C **Act** mode, return one—and only one—fenced block in the reply, labeled `mlstack-proposal`. Its entire contents must be one JSON run-spec object: no array and no `spec`, `run`, `run_spec`, or other wrapper. Use [the PyTorch baseline](../../examples/pytorch-project/baseline.json) as the shape reference, not as a source of values to copy blindly. The reply itself stores, approves, and launches nothing.

The user controls every later step:

1. Click **Propose run** on the reply to store the proposal.
2. In **Monitor**, select the proposed run and inspect its exact command, specification, and source scope.
3. On **Desktop only**, choose **Review & launch**, review the exact binding, then choose **Approve & launch** as a separate confirmation.

Browser-local sessions may propose but cannot approve or launch in this flow. A paired phone cannot propose; it retains only its permitted monitoring, review, and supervision controls. Never auto-launch, infer batch approval, or automatically approve through the CLI. Any separate CLI decision requires explicit `--dialog` with system Zenity—never TTY or piped input, `--yes`, or environment overrides. A declined launch leaves a proposed run with no job; do not retry it through another path.

## Monitor, review, and cite evidence

- After the explicit launch, use **Monitor** for the selected run's status, bounded logs, metrics, telemetry, and diagnostics. Track process exit, metric ingestion, artifact capture, and sink publication separately.
- In **Review**, cite exact run IDs and captured artifacts; check provenance, protocol comparability, the diff, hashes, and limitations. Missing metrics are unavailable, not zero, and one run does not establish statistical significance.
- Treat promotion, unlock, and apply as separate explicit human decisions. See [artifact capture](../../docs/artifacts.md) for evidence boundaries.

## Keep Auto Mode distinct

Interactive proposals never start Auto Mode. Auto Mode requires a separately configured autonomous study, resolved readiness blockers, explicit study approval, and an explicit **Start**. Use its own budgets and **Pause → Steer → Resume / Stop** controls. Act mode, a stored proposal, or study approval alone does not start the coordinator or authorize an interactive launch.

See [Using Version C](../../docs/adaptive-workbench.md#using-version-c), [workflows and modes](../../docs/workflows.md), and the [`mlctl` reference](../../docs/mlctl.md) for operating details.
