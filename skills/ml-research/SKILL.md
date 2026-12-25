---
name: ml-research
description: Local ML experimentation workflows for defining studies, onboarding PyTorch repos, running controlled experiments, reviewing evaluation integrity, resuming state, and debugging failures. Load only when an ML workflow decision requires it.
---

# ML Research Playbook (Router & Compatibility Index)

This playbook is **portable plain Markdown**: any coding agent can apply its ML methodology directly with zero installation. When MLStack (`mlctl --json` or host tools) is available, use the optional operational integration below for durable runs, captured evidence, approvals, and scoped context memory.

For operational setup, run proposals, and human approval requirements, see [mlstack-workflows](../mlstack-workflows/SKILL.md) (inside MLStack Workbench/Desktop) or [mlstack-external](../mlstack-external/SKILL.md) (from external MCP/CLI hosts such as T3 Code or Antigravity).

## Standalone portable skills

For focused tasks, load the single relevant standalone skill directly:

| Skill | Purpose | Path |
| --- | --- | --- |
| `ml-onboard` | Onboard new, organized existing, or messy existing repos; zero-edit first run → structured lock-in | [../ml-onboard/SKILL.md](../ml-onboard/SKILL.md) |
| `ml-design` | Study Contract, invariant metric, mutable/immutable boundaries, budgets, controlled experiment plans | [../ml-design/SKILL.md](../ml-design/SKILL.md) |
| `ml-debug` | Evidence-driven debugging for crashes, NaN/Inf, OOM, stalls, and metric ingestion | [../ml-debug/SKILL.md](../ml-debug/SKILL.md) |
| `ml-evaluate` | Leakage audit, comparability tiers, provenance, multi-seed stats, error slices | [../ml-evaluate/SKILL.md](../ml-evaluate/SKILL.md) |
| `ml-review` | Pre-promotion & morning-after study review, diff audit, simplicity, decision reports | [../ml-review/SKILL.md](../ml-review/SKILL.md) |
| `ml-visualization` | Publication-quality self-contained HTML charts & research reports from verified MLStack evidence | [../ml-visualization/SKILL.md](../ml-visualization/SKILL.md) |

## Load only the reference needed (compatibility index)

Read only the reference relevant to the current decision (in MLStack Pi sessions, use `project_read` with the installed skill directory path rather than the user repo). Never load all references by default.

| Situation | Reference |
| --- | --- |
| Define study goal, invariant metric, budget, mutable/immutable paths | [define.md](references/define.md) |
| Unfamiliar repo, baseline command, metrics capture, sanity checks | [onboard.md](references/onboard.md) |
| Propose/run controlled experiments, ablations, keep/discard loop | [experiment.md](references/experiment.md) |
| Check leakage, comparison fairness, statistical validity, reports | [review.md](references/review.md) |
| Recover project state, active runs, and open hypotheses | [resume.md](references/resume.md) |
| Crash, NaN/Inf, OOM, missing metrics, or dataloader stall | [debugging.md](references/debugging.md) |

## Standalone ML methodology invariants

- **Evidence over prose:** Cite exact run IDs, observed metric values, scope, and captured artifacts. Missing metrics are unavailable, never zero; never infer statistical significance from a single run per config.
- **Controlled iteration:** Change one coherent variable at a time against a fixed evaluation protocol; prefer simpler code when scores tie.
- **Context hygiene:** Never dump full training logs or raw datasets into context. Inspect metric summaries and bounded log tails.
- **Research vs. preferences:** Keep research reasoning and hypothesis trails in `research/**/*.md` linked to run evidence. Keep lasting user preferences and project constraints separate from numeric results.
- **Safety boundaries:** Never automatically install packages, launch unapproved sweeps, upload data, or modify immutable evaluation/split code silently.
- **Concise output:** Lead with the observed result, run/file IDs, and the single limitation that could change the decision.

## Optional MLStack / `mlctl` operational integration

When operating inside MLStack or with `mlctl --json` installed:

- **Progressive onboarding & readiness:** Start zero-edit (`metrics_regex` or log-only capture), step up to structured `MLSTACK_METRICS_PATH` / `metrics.jsonl`, and verify `mlctl study readiness <study_id> --json` before switching to Auto Mode.
- **Declarative Researcher loop:** For autonomous studies, drive fresh-context iterations from `mlctl study step <study_id> --json`, `runs tree`, `git diff`, and `diagnostics_json` (see bundled `profiles/researcher/profile.yaml`).
- **Host guardrails & modes:** A skill or plan cannot widen host mode (`discuss` / `plan` / `act`) or grant batch approval; never switch to paid models or submit cloud training.
- **Execution contract:** A declined launch can leave a proposed run without a job; never retry a refused action via another path. `experiment_read(wait=true)` waits at most 30s—report unfinished status instead of polling. Process exit, local metric ingestion, and MLflow sync are independent states.
- **Scoped memory:** Use `memory` only for lasting user preferences and project constraints (never numeric results).
