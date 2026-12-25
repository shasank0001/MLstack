# Statistical Communication Rules

MLStack calculates every statistic deterministically in `@mlstack/evaluate` and `@mlstack/autonomy`. Present those exact numbers accurately and without hype.

## 1. Units & Formatting

- Format bounded `[0, 1]` accuracy/F1/AUC metrics as percentages (`91.60%`) and their differences as **percentage points** (`+2.89 pp`, never `+2.89%` which is ambiguous between relative and absolute change).
- Format unbounded losses, perplexities, and latencies with consistent significant digits (`0.4631`, `76.8 s`, `669 MiB`).
- Use consistent precision across p-values in the same visualization (e.g., `0.03125` and `0.0625`, or clearly state `0.03125 (floor for n=6)`).

## 2. Standard Deviation, Confidence Intervals & Permutation `p`

- Always state whether dispersion is **sample SD (`ddof = 1`)** or **min–max range**, and compute it directly from the data payload (never round hastily).
- When `n < 5`, MLStack omits the 95% bootstrap CI (`ci_omitted_reason`). Display the omission reason honestly — never invent error bars.
- Always annotate the **exact paired permutation p-value floor** when `n` is small:
  - `n = 5`: minimum achievable two-sided exact `p = 2 / 2^5 = 0.0625` (cannot be `< 0.05` even with 5/5 wins).
  - `n = 6`: minimum achievable two-sided exact `p = 2 / 2^6 = 0.03125` (only achieved with 6/6 wins; 5 wins + 1 tie gives `p = 0.0625`).
- Never call a bootstrap CI or `P(improve) = 1.0` "statistical proof." Label it **Statistical Evidence** and pair it with sample size `n`, comparability tier, and validation-vs-holdout caveats.

## 3. Group Means vs Representative Branch Runs

- In multi-seed confirmation (`n > 1`), MLStack promotes a **confirmation group** sharing an identical `source_digest`, and selects one representative run (e.g., `arm3-vibe-confirm-s101`) as the Git branch target for `mlctl study apply`.
- Always distinguish:
  - **Confirmation group mean:** e.g., `91.60% ± 0.23 pp` across `n = 6` seeds (`101–106`).
  - **Representative branch run:** e.g., `arm3-vibe-confirm-s101` (`91.32%`, identical `source_digest`).

## 4. Comparability & Provenance Honesty

- Map `strict_matched` to plain English: *"Fair comparison · same seeds & protocol"* (neutral/ok tone, not a warning).
- Prominently flag `label_matched_unpaired`, `label_matched_budget_differs`, or `incompatible` comparisons and never draw paired connecting lines when `paired === false`.
- Always report `validation_peek_count` and whether a final untouched holdout split has been evaluated (`holdout_evaluated: false` → prominent top caveat).
- Report exact provenance fractions (`28/29 runs sandboxed in bwrap --unshare-net`, `29/29 MLflow synced`) from the structured `compute.integrity` payload — never inflate or blur scopes across arms.
