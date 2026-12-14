---
name: ml-evaluate
description: Audit ML evaluation integrity, leakage, comparability tiers, evidence provenance, multi-seed statistical significance, and error slices before trusting a score.
---

# ML Evaluation Integrity & Statistical Rigor

A higher number is only an observation. Verify split integrity, comparability, provenance, and statistical uncertainty before claiming an improvement.

## Standalone ML methodology

### 1. Leakage & protocol integrity audit

Matching protocol labels do not guarantee fairness—inspect the code and data pipeline:
- **Split contamination:** scalers, tokenizers, vocabularies, feature selection, or resampling fit before splitting; duplicate or time/group-overlapping examples across train and validation splits.
- **Selection & averaging bias:** tuning on the final test set, changing checkpoint selection rules (best-val vs final) between baseline and candidate, or unweighted batch-mean averaging over unequal batch sizes.
- **Null-label check (when leakage is suspected):** replacing labels with noise should yield near-chance performance; clearly above-chance scores indicate leakage (after checking class imbalance and finite-sample variance).
- **Adaptive overfitting guard:** repeated peeks on the same validation split inflate apparent gains (`~O(sqrt(k/n))`). Touch the final held-out test set **once** at promotion, never inside an optimization loop.

### 2. Comparability & provenance discipline

- **Comparability tiers:**
  - `strict_matched`: same `protocol_epoch`, `dataset`, `split`, `evaluation`, `split_digest`, metric, direction, and evaluation step/budget.
  - `label_matched_budget_differs`: labels match, but evaluation step/budget differs—report the budget discrepancy explicitly.
  - `unmatched`: different protocol epoch, dataset/split/eval, `split_digest` mismatch, or metric/direction mismatch—refuse numeric delta claims.
- **Evidence provenance:** Keep `reported` (unverified prose/legacy claims), `imported` (external logs), `managed` (Engine-executed), and `reproduced` runs strictly separate. Never promote or treat a `reported` claim as verified baseline evidence.

### 3. Tiered statistical comparison

Report exact run IDs, observed values, and absolute vs relative deltas (`0.50 → 0.55` is `+0.05` / `+5 pp`, not `+5%`):
- **Single-seed runs (`n = 1`):** Cannot estimate seed variance or statistical significance. Treat small gains as preliminary and apply simplicity/cost judgment until replicated.
- **Paired predictions (per-example outputs):** Use McNemar's test (classification) or paired bootstrap CI over test examples.
- **Multi-seed promotion (`n ≥ 5`):** Single seeds suffer seed luck. When statistical confidence intervals (`promote_require_ci`) are required, fail closed if `n < 5`; report `n`, mean ± std, matched-seed delta, bootstrap CI, probability of improvement, and paired permutation p-value.
- **Error-slice analysis:** Inspect worst-performing slices alongside aggregate metrics to catch regressions hidden by overall averages.

---

## Optional MLStack / `mlctl` operational integration

When `mlctl --json` is available:

- **Pairwise or multi-seed statistical comparison:**
  - `mlctl compare <baseline_id> <candidate_id> --json`
  - `mlctl compare --baseline <b1,b2,b3,b4,b5> --candidate <c1,c2,c3,c4,c5> --aggregation final --json`
  - Inspect `compatibility`, `comparability_tier`, `warnings`, `delta`, `bootstrap_ci`, `probability_of_improvement`, and `paired_permutation_p_value`.
- **Import external results with explicit provenance:**
  - `mlctl run import --study <study_id> --file <import.json> --json`
- **Dry-run promotion gate check:**
  - `mlctl study candidates <study_id> --json`
  - `mlctl study promote <study_id> --runs <c1,c2,...> --baseline <b1,b2,...> --dry-run --json`
