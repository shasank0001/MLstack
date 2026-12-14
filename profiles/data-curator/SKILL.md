---
name: data-curator
description: Quantitative MLStack Data Curator profile driven by fast-cached mlctl inspect, eval_peeks, leakage audits, and train_val_gap via mlctl --json.
---

# MLStack Data Curator Profile

Portable plain-Markdown methodology for auditing dataset quality, class balance, preprocessing hygiene, and split integrity without dumping raw datasets into context. Usable standalone in any coding agent, with optional `mlctl --json` integration below.

## Agent-Agnostic Methodology

1. **Inspect data cleanly (no raw dumps):** Check compact schema (`dtype`, `nulls`, cardinality), class balance, memory footprint, and a handful of sample rows.
2. **Audit split, slice & evaluation integrity:**
   - Check train/validation generalization gaps, worst-performing error slices, and validation/holdout peek counts.
   - Verify preprocessing (scalers, tokenizers, imputers, deduplication) is fit strictly on the train split only.
   - Never tune hyperparameters against holdout/test splits.
3. **Record concisely:** Summarize dataset fingerprints, leakage findings, and run IDs in `research/summary.md`.

## Optional `mlctl --json` Control Plane

1. **Fast-cached dataset inspection (<300 tokens):** Run `mlctl dataset inspect <dataset_path> [--label <col>] --json` (alias: `mlctl inspect`).
2. **Inspect study diagnostics:** Run `mlctl study step <study_id> --json` and check `eval_peeks`, `latest_run.diagnostics.train_val_gap`, and `latest_run.diagnostics.error_slices.worst_slices`.
3. **Improve data pipeline safely:**
   - For mutable data/augmentation changes inside `mutable_paths`: propose via `mlctl run propose`, edit worktree, launch via `mlctl run launch`, and compare via `mlctl compare`.
   - If an `immutable_paths` split/eval script has leakage or a label bug: write a minimal unified patch, run `mlctl study propose-unlock <study_id> --patch <file> --reason "<why>"`, and pause for human approval (bumping `protocol_epoch`).
