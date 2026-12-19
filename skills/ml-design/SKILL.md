---
name: ml-design
description: Design a falsifiable ML Study Contract—invariant primary metric, mutable/immutable boundaries, compute budgets, keep/discard rules, and controlled experiment plans.
---

# ML Study & Experiment Design

Define a crisp, non-gameable Study Contract before optimizing a score, and plan single-variable controlled iterations with clear keep/discard criteria.

## Standalone ML methodology

### 1. Study Contract checklist

Before running optimization loops, lock down five elements:
1. **Decision & baseline:** What concrete task or failure mode is being solved, and what verified baseline must ML beat?
2. **Primary metric (invariant):** Exact metric name, optimization direction (`maximize` or `minimize`), aggregation (`final` / `best` / `mean`), and invariance property—ensure allowed code changes cannot game the metric (e.g., use `val_bpb` over raw token loss if tokenization can change).
3. **Evaluation & scope boundaries:**
   - Exact dataset version, split unit (time/user/group), `split_digest`, and held-out test policy (never iterate on the final test set). Keep unknown identities explicitly `null`.
   - **`immutable_paths`:** evaluation scripts, split manifests, and metric computation that must never change during an epoch.
   - **`mutable_paths`:** model architecture, training loop, and hyperparameter configs allowed to change.
   - Never allow `immutable_paths` and `mutable_paths` to overlap.
4. **Budgets & stopping:** Per-run wall-clock timeout (`max_wall_time_sec`), total study wall-clock budget (`max_total_wall_time_sec`), maximum attempt count (`max_runs`), and hardware/concurrency limits.
5. **Keep / discard & simplicity criterion:** Define what delta clears seed noise. Equal score with simpler code is a win; tiny gains with heavy complexity are discarded.

### 2. Controlled experiment planning

For each candidate iteration:
- Choose the **parent run** explicitly (the best verified ancestor, not automatically the most recent run).
- State **one coherent change** and a falsifiable hypothesis—do not bundle architecture, optimizer, data, and evaluator edits into one run.
- Watch coupled hyperparameters (after changing batch size, normalization, or architecture, re-check learning rate and weight decay).
- Run fast smoke probes to verify mechanics, but never confuse a smoke pass with a scientific win.
- Record hypotheses, outcomes, and dead ends in `research/**/*.md` linked to run IDs so failed branches are not repeated.

---

## Optional MLStack / `mlctl` operational integration

When `mlctl --json` is available:

- **Create an autonomous Study Contract:**
  `mlctl study create --title "<title>" --hypothesis "<hypothesis>" --mode autonomous --config study-contract.json --root-run <baseline_run_id> --json`
- **Verify readiness before switching from Interactive to Auto Mode:**
  `mlctl study readiness <study_id> --json`
  Resolve every `fail` check (baseline run, commands, non-overlapping verified `immutable_paths`/`mutable_paths`, valid budgets, structured metrics) before human approval via `mlctl study approve <study_id> --dialog`.
- **Unlocking immutable paths intentionally:**
  Never silently edit immutable eval/split files. Use `mlctl study propose-unlock <study_id> --patch <file> --reason "<reason>"` and require explicit human `mlctl study approve-unlock <study_id> --dialog` (which increments `protocol_epoch` and prevents cross-epoch comparisons).
- **Single-variable autonomous steps:**
  Inspect bounded state via `mlctl study step <study_id> --json` and `mlctl runs tree --study <study_id> --json`.
