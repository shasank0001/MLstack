# Visual Design, Theming & Safety Standards

## 1. Editorial Hierarchy (High Data-Ink Ratio)

- **Title = finding**, subtitle = method & `n`, eyebrow = study & protocol context.
- **Color semantics (strictly consistent):**
  - **Accent (`--chart-1`)**: the candidate / highlighted story ("look here").
  - **Secondary (`--chart-2`)**: secondary control arm (e.g., random search).
  - **Muted neutral (`--muted-foreground`)**: baseline / reference / gridlines.
  - **Green (`--success`) / Red (`--destructive`)**: improvement/health direction and failures only.
  - **Amber (`--warning`)**: genuine scientific caveats only (never for healthy flags like `strict_matched` or `loss_decreasing`).
- **Direct labels over legends** whenever lines do not converge at the endpoint. Run a simple greedy vertical spacing pass (`minGap = 14px`) on right-edge labels; if series still converge to the same point (e.g. LR decaying to 0 at final epoch), anchor callouts at each series' peak or rely on the inline legend + hover crosshair.
- **Zero decoration:** No drop-shadowed KPI walls, no decorative gradients, no redundant `Status` / `Metric` columns when every row shares the same healthy value.

## 2. Portable Host Theming (T3 Code + Desktop + Standalone)

Leave `html`, `body`, and the outer container transparent with zero outer card, border, or side padding, and never set `100vh` or `height: 100%` on `html`/`body`.

Define local aliases against host CSS variables with light-mode defaults **and** `@media (prefers-color-scheme: dark)` fallbacks for standalone browsers:

```css
:root {
  --ml-bg-fallback: #faf8f4;
  --ml-fg: var(--foreground, #1f1d1a);
  --ml-muted: var(--muted-foreground, #655f56);
  --ml-card: var(--card, rgba(128, 120, 108, 0.06));
  --ml-border: var(--border, rgba(128, 120, 108, 0.22));
  --ml-accent: var(--chart-1, #d96b27);
  --ml-secondary: var(--chart-2, #3b7ea1);
  --ml-ok: var(--success, #2f855a);
  --ml-warn: var(--warning, #b7791f);
  --ml-warn-bg: var(--warning-surface, rgba(183, 121, 31, 0.12));
  --ml-danger: var(--destructive, #c53030);
  --ml-code-bg: var(--code-background, rgba(128, 120, 108, 0.09));
  --ml-radius: var(--radius, 8px);
  --ml-sans: var(--font-sans, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  --ml-mono: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
}
@media (prefers-color-scheme: dark) {
  :root {
    --ml-fg: var(--foreground, #f2efe9);
    --ml-muted: var(--muted-foreground, #a39c92);
    --ml-card: var(--card, rgba(255, 255, 255, 0.04));
    --ml-border: var(--border, rgba(255, 255, 255, 0.14));
    --ml-code-bg: var(--code-background, rgba(255, 255, 255, 0.06));
  }
}
```

## 3. Responsive SVGs (Desktop 728px & Mobile 390px)

- **Never** force `min-width: 560px` on a fixed-height SVG inside `overflow-x: auto` — on a 390px phone, the winning dots and right-edge `+pp` labels vanish off-screen without scroll affordance.
- Instead, measure the chart container width (`Math.max(300, Math.floor(container.clientWidth || 680))`) on load and `ResizeObserver` / `resize`, and compute responsive SVG margins & `viewBox="0 0 W H"`:
  - Below `520px`, stack CI row labels **above** each horizontal interval bar (`left = 14`, full plot width) instead of reserving a 220px left label gutter.
  - Keep `<summary>` flex-aligned with `gap: 12px` and `summary::after { flex-shrink: 0; }`.
  - Wrap wide multi-column data tables in `<div class="table-wrap" style="overflow-x:auto">`.
  - Allow tooltips to wrap (`max-width: min(280px, calc(100vw - 24px)); white-space: normal;`) and clamp `left`/`top` inside the viewport.

## 4. Mandatory XSS & Injection Defenses

1. **Inline JSON escaping:** Always serialize embedded payloads with:
   ```js
   JSON.stringify(payload).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
   ```
2. **HTML/SVG text escaping:** Always pass dynamic strings (`run.name`, `study.title`, `caveat`, `label`, `note`, `diff`) through `escHtml()` before interpolating into HTML or SVG strings.
3. **Plain-text tooltips:** Always assign `tooltip.textContent = msg` — never `tooltip.innerHTML = msg`.
4. **Explicit SVG `<clipPath>`:** Clip line/band/scatter paths to the plot rectangle so dynamic zoom or edge values can never bleed onto axis ticks.
