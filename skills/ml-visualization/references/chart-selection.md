# Chart Selection Guide for ML Experiments

Every chart should answer **one clear research question**. Prefer the simplest encoding that makes the finding legible in 3 seconds.

| Research Question | Primary Visual | Secondary / Disclosure |
| --- | --- | --- |
| Did candidate beat baseline across matched seeds? | **Paired Seed Dumbbell** (1 row per seed, baseline → candidate, right-aligned `+pp` / `Δ`) + **0-referenced 95% CI strip** | Collapsible replicate table with exact run IDs & permutation `p` |
| How do 3+ arms compare on the same seeds? | **Multi-dot Paired Dumbbell** (gray baseline, slate control, accent candidate) + **stacked 95% CI strip** | Interactive toggle for delta focus (e.g., vs Baseline / vs Control) |
| Why did a model converge faster, overfit, or diverge? | **Direct-Labeled Training Curves** (mean line + shaded seed min/max band, rounded ticks, interactive metric tabs) | Crosshair tooltip + epoch telemetry table |
| Was the accuracy gain worth the compute / wall time? | **Metric vs Wall-Time (or VRAM) Scatter** (solid confirm points, hollow trials, dashed baseline reference, Pareto callout) | Per-role compute summary table (consistent VRAM scope) |
| What happened across autonomous search iterations? | **Clean Timeline / Trajectory Strip** (dashed baseline line, highlighted promoted turns, honest negative ablations) | Expandable winning diff & source digests |
| Is a study running right now? | **Compact Live Monitoring Widget** (or short chat status summary — do not build a full dashboard) | Active run logs / curve on demand |
| Prepare a complete shareable study write-up | **Editorial Research Report** (7-section progressive article — see `scientific-reporting.md`) | Collapsible reproducibility appendix |

## When NOT to Draw a Chart

- **Single scalar or `n = 1` exploratory smoke test:** State the result concisely in chat text; do not fabricate a CI plot or multi-bar chart for one number.
- **Unpaired seeds (`paired === false`):** Never connect baseline and candidate points with paired dumbbell lines or compute row-by-row deltas by array index. Show side-by-side dot strips or group means with an explicit unpaired warning.
- **Cross-protocol-epoch runs:** Never connect trajectory points across different `protocol_epoch` values. Separate epochs visually with explicit epoch headers or gaps.
- **Multi-order-of-magnitude schedules (e.g., SGD `lr = 0.2` vs AdamW `lr = 0.003`):** Either provide a log-scale toggle or call out peak values explicitly so the smaller series is not flattened invisibly onto zero.
