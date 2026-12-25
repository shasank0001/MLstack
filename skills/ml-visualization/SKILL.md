---
name: ml-visualization
description: Design and render publication-quality, self-contained HTML visualizations and ML research reports from verified MLStack evidence (`mlstack_report_data`, `mlstack_compare`, `mlstack_run_metrics`, `mlstack_decision_preview`). Covers chart selection, statistical honesty, editorial typography, light/dark host theming, XSS safety, and mobile responsiveness across T3 Code (`html_preview`/`html_render`), MLStack Desktop, and standalone offline exports.
---

# ML Visualization & Scientific Reporting

Use this skill whenever the user asks to visualize, compare, explain, or report ML experiment results — from a single paired-seed comparison chart to a full shareable research article.

**Core division of responsibility:**
- **MLStack owns scientific correctness.** Always fetch verified metrics, seed-matched statistics, confidence intervals, comparability tiers, compute telemetry, and caveats from MLStack tools (`mlstack_report_data`, `mlstack_compare`, `mlstack_run_metrics`, `mlstack_decision_preview`, `mlstack_run_diagnostics`). Never recalculate or invent numbers from raw prose or memory.
- **The agent owns presentation.** Choose the simplest chart that answers the user's specific research question, write a finding-first headline, surface uncertainty and caveats prominently, and render clean self-contained HTML.

## Standalone ML methodology

- **One question per chart:** Pick the simplest visual encoding that makes the finding legible in 3 seconds (see [references/chart-selection.md](references/chart-selection.md)).
- **Statistical honesty first:** Format bounded `[0, 1]` scores as `%` and deltas as `pp`, report sample SD (`ddof=1`), display exact permutation `p`-value floors (`2 / 2^n`), separate `n`-seed group means from single representative runs, and surface validation-vs-holdout caveats prominently (see [references/statistical-communication.md](references/statistical-communication.md) and [references/scientific-reporting.md](references/scientific-reporting.md)).
- **Editorial, self-contained HTML:** Inline all CSS/SVG/JS with zero external network URLs, support transparent light/dark host theming, enforce responsive SVGs that never clip on 390px screens, derive dynamic axes with `<clipPath>` and de-collided labels, and strictly escape all untrusted text/JSON (see [references/visual-design.md](references/visual-design.md) and the worked templates in [examples/comparison.html](examples/comparison.html), [examples/training-curves.html](examples/training-curves.html), and [examples/research-report.html](examples/research-report.html)).

## Optional MLStack / `mlctl` operational integration

1. **Fetch verified evidence (read-only):**
   - Call `mlstack_report_data({ project_root, study_id, sections: [...] })` for consolidated study evidence (summary, matched comparisons, bounded training curves, compute/integrity, caveats, lineage, runs, reproducibility). Works in `--access read` sessions without writing files.
   - Use `mlstack_compare` for ad-hoc cross-study or multi-arm comparisons, and `mlstack_run_metrics` (`max_points: 120`, optional `all_metrics: true`) when comparing detailed step/epoch curves across up to 20 runs.
   - For standalone offline exports, run `mlctl study report <study_id>` (or `mlstack_study_report`).
2. **Verify before showing:**
   - In **T3 Code**, call `html_preview` at both **desktop (`728px`)** and **mobile (`390px`)** widths (and verify light + dark appearance plus every interactive tab when present) before calling `html_render`.
   - In **MLStack Desktop / Workbench**, render inside the isolated sandboxed HTML host or export the standalone HTML report.
   - Confirm **zero console errors**, **zero clipped/overlapping labels**, and **zero off-screen chart points on 390px viewports**.

## Non-Negotiable Rules

1. **Self-contained & zero network:** Inline all CSS, SVG, and vanilla JS. Never load external CDNs, fonts, scripts, images, or third-party SDKs.
2. **Untrusted data escaping (XSS defense):** Treat run names, hypotheses, notes, logs, and diffs as untrusted input:
   - Escape `<` inside inline `<script>` JSON payloads: `JSON.stringify(data).replace(/</g, '\\u003c')`.
   - Escape all dynamic text inserted into HTML/SVG markup with `escHtml()`.
   - Render tooltips with `el.textContent = ...` (never `el.innerHTML`).
3. **Transparent host-themed layout:** Leave `html`, `body`, and the outer wrapper with `background: transparent`, no outer border/card/side-padding, and no `100vh`/`height: 100%`. Use host `:root` CSS variables (`--foreground`, `--muted-foreground`, `--card`, `--border`, `--chart-1..6`, `--success`, `--warning`, `--destructive`, `--radius`, `--font-sans`, `--font-mono`) with `@media (prefers-color-scheme: dark)` fallbacks so the exact same HTML renders cleanly in T3 Code, MLStack Desktop, and standalone browsers.
4. **Responsive SVGs (never clip on 390px mobile):** Never set `min-width: 560px` on a fixed-height SVG to force clipping. Reflow SVG `viewBox` width to container width (or stack left-gutter labels above bars below `520px`) so every data point and delta stays visible on phones.
5. **Dynamic axes & de-collided labels:** Derive axis bounds from the actual data (`y0 <= min(data)` with `<clipPath>`), use clean rounded ticks, and run a vertical de-collision pass on direct right-edge labels (falling back to peak callouts or legend when series converge).
6. **Honest science first:** Always separate validation vs holdout splits, state the exact permutation `p`-value floor (`2 / 2^n` for paired two-sided tests), separate `n`-seed group mean (`± sample SD, ddof=1`) from any single representative branch run, and keep column scopes consistent (e.g., overall vs confirm-only VRAM).
