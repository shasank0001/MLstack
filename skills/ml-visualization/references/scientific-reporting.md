# Scientific Reporting Structure

A full ML research report should read like a crisp, reproducible research article — not a wall of status badges or hash IDs.

## Progressive 7-Section Flow

1. **Verdict Headline & Context**
   - Eyebrow: study name, dataset/model, locked compute budget, comparability tier in plain English (`Fair comparison · same seeds & protocol`).
   - Headline (`<h1>`): state the primary finding with exact direction and magnitude (e.g., *"Autonomous search improved validation accuracy by +2.89 pp over baseline"*).
   - Subtitle: method, replicate count (`n = 6` fresh matched seeds), and scope.
2. **Holdout & Integrity Callout (when applicable)**
   - Place immediately below the header whenever validation peeks exist and final holdout evaluation is still pending. Never bury caveats at the bottom.
3. **Key Findings Strip (3–4 compact KPIs)**
   - Lead with the headline group mean (`± sample SD, ddof=1`), primary gain + 95% CI, secondary control comparison (if any), and total compute cost (`GPU-hours` + `s/run`).
   - Every KPI must come directly from the verified report payload — never hand-estimated or inconsistently rounded.
4. **Matched-Seed Comparison & Reliability**
   - Show the per-seed paired dumbbell plot and 95% paired bootstrap CI strip side-by-side or stacked cleanly.
   - Explicitly state seed win/tie/loss counts (e.g., `6/6 wins vs Baseline`, `5 wins, 1 tie vs Random`).
5. **Efficiency & Training Dynamics**
   - Show whether gains came from better optimization at equal compute or simply spending more wall time / VRAM.
   - Keep every table column scoped consistently across all rows (e.g., all rows report overall peak VRAM, or all rows report confirm-only peak VRAM — label the scope explicitly).
6. **Autonomous Research Journey (optional for single-comparison queries)**
   - Compact chronological timeline of hypotheses tried, including honest negative ablations, zero-diff turns, and clean halts/timeouts.
   - Clarify trial seed(s) vs fresh confirmation seeds.
7. **Limitations, Integrity & Collapsible Reproducibility**
   - State validation peek count, untouched holdout status, exact permutation `p`-value floor, representative branch run vs confirmation group mean, sandbox coverage (`k/N` exact fraction), and sink sync counts (`k/N`).
   - Put raw code diffs (marked `untrusted_output`), source digests (`source_digest`), immutable eval digests, apply commands, and full run tables inside collapsed `<details>` disclosures.
