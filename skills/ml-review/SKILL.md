---
name: ml-review
description: Conduct pre-promotion and morning-after ML study reviews—audit diffs, simplicity, holdout peeks, statistical evidence, and produce concise decision reports.
---

# ML Study Review & Decision Report

Turn raw experiment history into a crisp, evidence-backed engineering decision before promoting a candidate or applying changes to the main branch.

## Standalone ML methodology

### 1. Audit the candidate before recommending promotion

1. **Lineage & diff inspection:** Review the exact code diff between the baseline and candidate. Verify only intended mutable files changed and no evaluation/split logic was altered.
2. **Simplicity criterion:** Weigh code complexity, runtime/memory overhead, and maintenance burden against the measured gain. Prefer simpler code on ties; discard fragile complexity for marginal gains.
3. **Comparability & statistical gate:** Confirm `strict_matched` protocol, `protocol_epoch`, `split_digest`, and seed replication (`n ≥ 5` when CI gating is required). Never promote unverified `reported` claims.
4. **Holdout & peek audit:** Check how many times the validation split was peeked (`eval_peeks`) and confirm the held-out test set was not tuned against.
5. **Failure & diagnostic check:** Review diagnostic flags (NaN/Inf, OOM, instability, worst error slices) and confirm no silent regressions on key slices or resource limits.

### 2. Decision report structure

Keep the final review concise, objective, and separated into:
- **Decision:** `promote` / `replicate_more_seeds` / `discard` / `investigate_leakage`.
- **Measured evidence:** Exact baseline and candidate run IDs, primary metric values, delta, seed count `n`, CI/p-value (if `n ≥ 5`), wall-time delta, and evidence provenance.
- **Code diff summary:** Concrete summary of what changed and why it works.
- **Single biggest limitation:** The one remaining uncertainty that could overturn the decision (e.g., single-seed variance, untested holdout split, domain shift, increased latency).
- **Explicit next action:** Never silently overwrite the main branch—present a reviewable diff and require an explicit human apply/promote action.

---

## Optional MLStack / `mlctl` operational integration

When `mlctl --json` is available:

- **Inspect study tree, diffs, and candidates:**
  - `mlctl runs tree --study <study_id> --json`
  - `mlctl diff <candidate_run_id> --json`
  - `mlctl study candidates <study_id> --json`
  - `mlctl status --study <study_id> --json` (check `eval_peeks` and `budget_usage`)
- **Generate offline HTML study report (epoch-separated trajectory & Pareto charts):**
  - `mlctl study report <study_id> --out study-report.html --json`
- **Evaluate and execute promotion:**
  - Dry-run first: `mlctl study promote <study_id> --runs <id1,...> --dry-run --json`
  - Promote after human review: `mlctl study promote <study_id> --runs <id1,...> --json`
- **Check Study Contract readiness (Interactive → Auto Mode handoff):**
  - `mlctl study readiness <study_id> --json`
