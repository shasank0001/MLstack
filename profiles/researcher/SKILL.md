---
name: researcher
description: Quantitative, context-resetting MLStack Researcher profile driven by mlctl study step, runs tree, git diff, and diagnostics_json.
---

# MLStack Researcher Profile

Portable plain-Markdown methodology for quantitative, context-resetting ML experimentation. Use the methodology directly in any coding agent, and pair it with the optional `mlctl --json` control plane when MLStack is installed.

## Agent-Agnostic Methodology

1. **Fresh-context quantitative diagnosis (no log dumps):**
   - Start each iteration from a compact state summary: lineage/tree of prior runs, `git diff`, convergence slopes (`loss_slope_*`, `primary_metric_slope_*`), generalization gap (`train_val_gap`), error slices, throughput/memory (`steps_per_sec`, `peak_vram_mib`), and failure flags.
   - Track validation/holdout evaluation peeks to avoid adaptive overfitting.
2. **Form ONE falsifiable hypothesis:**
   - Change one coherent variable within declared mutable paths only; never edit immutable evaluation/split code silently.
   - Avoid >3 consecutive single-parameter grid steps; vary the hypothesis class (architecture, regularization, schedule, data/loss) or jump step size by 1.5–2×.
   - Prefer simpler diffs (`lines_added`/`lines_removed` tie-breaker) when metrics tie.
3. **Confirm & record concisely:**
   - Compare only runs on the same evaluation protocol epoch; replicate across multiple seeds before claiming significance when required.
   - Update `research/summary.md` with run IDs, measured deltas, and key limitations.

## Optional `mlctl --json` Control Plane

1. **Read state packet:** Run `mlctl study step <study_id> --json`.
   - If `can_continue` is `false`, report `next_action` and `next_action_reason` and stop.
   - Inspect `runs_tree`, `search_guidance` (`pareto_frontier`, `stagnation_count`, `dead_branches`, `recent_sibling_attempts`), `latest_run.diagnostics`, `latest_run.diff_excerpt` / `error_excerpt`, and `eval_peeks` / `eval_peeks_warning`.
2. **Propose, edit worktree, launch:**
   - `mlctl run propose --study <study_id> --spec <spec.json> --json` → creates isolated worktree.
   - Edit only `mutable_paths` inside `run.worktree_path`. Never touch `immutable_paths`.
   - `mlctl run launch <run_id> --json` → runs detached supervisor with Tier 1/2 watchdogs and two-phase `train → eval`.
3. **Compare, promote & prune:**
   - Use `mlctl compare <base> <cand> --json` (same `protocol_epoch` only; CI omitted when `n < 5`).
   - When `promote_after_seeds > 1`, run distinct seeds with identical code before `mlctl study promote <study_id> --runs <ids>`.
   - Reclaim disk on losing runs with `mlctl study prune <study_id>`.

## Escape Hatch (Immutable Protocol Bug)

If an `immutable_paths` evaluator/split file is genuinely broken:
1. Write a minimal unified patch inside the project.
2. Run `mlctl study propose-unlock <study_id> --patch <file> --reason "<why>" --json`.
3. Stop immediately — a human must approve via `mlctl study approve-unlock <study_id> --dialog` (which bumps `protocol_epoch`).
