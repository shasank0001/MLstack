# Third-Party Notices

MLStack is licensed under the [Apache License, Version 2.0](LICENSE).

This project incorporates architectural patterns inspired by permissive open-source software and depends on third-party packages listed below. No upstream trademarks, logos, or branding are reused.

## Ported Patterns & Architectural References

| Upstream Project | License | Areas Informed / Ported in MLStack |
| --- | --- | --- |
| [`pingdotgg/t3code`](https://github.com/pingdotgg/t3code) | MIT License | **Desktop, Multi-Provider & Remote (Sprints 21–22):** Electron desktop shell patterns, `isTrustedSender` preload IPC guards, Linux IDE launcher (`--version` impostor checks), and AppImage/`.deb` packaging (`apps/desktop/`); generic stdio ACP presets, Codex `app-server` launch arguments, and subagent event parsing (`integrations/agents/`); Tailscale Serve management, private-network socket filter, single-use QR pairing, and scoped cookie sessions (`packages/daemon/src/remote/`, `packages/daemon/src/net.ts`). **UX Refinement & Reliability (Sprint 24 Waves 1–3):** SSE connection supervisor state machine with generation guard, equal-jitter backoff, 20s disconnect hold-down, and `ConnectionStatusDot` (`apps/workbench/src/connection.ts`, `apps/workbench/src/components/ui/ConnectionStatusDot.tsx`); `light-dark()` semantic token system, WCAG contrast verification, and coarse-pointer `::after` touch targets (`apps/workbench/src/styles.css`, `apps/workbench/src/workspace.css`, `apps/workbench/test/theme-contrast.test.ts`); composite `${provider}:${slug}` model keys, per-provider model/effort memory, `WeakMap` picker visibility counter, and send-block reason logic (`apps/workbench/src/provider-models.ts`); 3-stage provider readiness state machine, non-billable CLI auth checks, and shell-quoted login commands (`integrations/agents/readiness.ts`, `integrations/agents/{claude,codex,acp,registry.ts}`, `apps/workbench/src/components/ProviderSetupPanel.tsx`); 6-step guided first-run onboarding state machine (`apps/workbench/src/onboarding-logic.ts`, `apps/workbench/src/components/OnboardingChecklist.tsx`); composable `Empty`/`EmptyMedia`/`PageEmptyState`/`PageEmptyTile` primitives (`apps/workbench/src/components/ui/PanelState.tsx`); structured SQLite lock/recovery diagnostics and Desktop orphan-daemon recovery records (`packages/daemon/src/history.ts`, `apps/desktop/src/backend.ts`, `apps/workbench/src/components/RecoveryBanner.tsx`); `@base-ui/react` accessible Dialog, Sheet, Tabs, Menu, and Autocomplete wrappers (`ConfirmModal.tsx`, `VersionA.tsx`, `EvidenceAndDecision.tsx`, `OpenInIdeButton.tsx`, `CommandPalette.tsx`); singleton ref-counted Pierre `WorkerPoolManager` with 120s idle TTL, darkened light syntax contrast theme, and shadow-DOM `unsafeCSS` (`apps/workbench/src/components/DiffWorkerPoolProvider.tsx`, `DiffView.tsx`); rising-bar `EffortGlyph`, `useStopPhase` double-click stop guard, activity shimmer, and hover timestamps (`EffortGlyph.tsx`, `useStopPhase.ts`, `AgentChat.tsx`, `AutoModeBar.tsx`). Zero upstream branding or trademarks are reused. |

## Direct Third-Party npm Dependencies

Core workspaces (`@mlstack/contracts`, `@mlstack/engine`, `@mlstack/evaluate`, `@mlstack/autonomy`, `@mlstack/cli`, `@mlstack/daemon`) have **zero external runtime dependencies**.

The following direct dependencies are isolated to `apps/workbench/` and `apps/desktop/`:

| Package | Version | License | Workspace |
| --- | --- | --- | --- |
| `@pierre/diffs` | `1.7.3` | Apache-2.0 | `@mlstack/workbench` |
| `@base-ui/react` | `1.10.0` | MIT | `@mlstack/workbench` |
| `lucide-react` | `1.94.0` | ISC | `@mlstack/workbench` |
| `react` | `19.1.0` | MIT | `@mlstack/workbench` |
| `react-dom` | `19.1.0` | MIT | `@mlstack/workbench` |
| `@assistant-ui/react` | `0.15.40` | MIT | `@mlstack/workbench` |
| `highlight.js` | `11.13.0` | BSD-3-Clause | `@mlstack/workbench` |
| `react-markdown` | `10.1.0` | MIT | `@mlstack/workbench` |
| `remark-gfm` | `4.0.1` | MIT | `@mlstack/workbench` |
| `electron` | `45.8.2` | MIT | `@mlstack/desktop` (`devDependencies`) |
| `electron-builder` | `^26.18.0` | MIT | `@mlstack/desktop` (`devDependencies`) |

Transitive dependency licenses are recorded in their respective packages under `node_modules/` and `package-lock.json`.

## Optional Python Helpers

Optional Python helper environments (`python/requirements.txt`) install external libraries (such as MLflow Skinny and optional Hugging Face Trackio) separately into a user-managed virtual environment (`.venv`). Those packages are not vendored in this repository and remain subject to their respective licenses.
