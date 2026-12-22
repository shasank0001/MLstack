# MLStack Workbench (`@mlstack/workbench`)

React 19 + Vite 6 frontend for MLStack's Study-first local experiment workbench, served by `@mlstack/daemon` (`mlstackd`) via `mlctl ui`.

Offline mock sessions default to [Version C](../../docs/adaptive-workbench.md#using-version-c). Live sessions use Version A until you choose **Use adaptive layout**. Switch back with **Use classic layout**. The command palette and sidebar offer both actions according to the current layout. Paired phones always use the adaptive study monitor.

## Key capabilities

- **Study-first navigation (`Project → Studies` + `Repo Threads`):** Select any study under a project to open its live dashboard directly (Auto Mode & GPU slot pool, Readiness & Approval card, Trajectory/Pareto/Lineage charts, Run Inspector, Morning Summary & Apply) without needing an active chat thread first.
- **Native folder picker fallback (`Browse…`):** Uses `window.mlstackDesktop.pickFolder` when hosted inside the desktop shell (Sprint 21+), falling back to `POST /api/system/pick-folder` (`zenity --file-selection --directory` on Linux) and manual absolute path entry when headless.
- **Syntax-highlighted diffs (`@pierre/diffs`):** `src/components/DiffView.tsx` lazily loads `@pierre/diffs/react` with a shared worker pool that starts on demand and retires after two idle minutes for unified/split syntax-highlighted candidate patches, run diffs, and unlock patches, with a lossless light-DOM `Unified`/`Split`/`Raw` fallback for raw UTF-8 review and jsdom tests.
- **Accessible primitives (`@base-ui/react` + `lucide-react`):**
  - Collapsible tool-call and permission disclosures in `AgentChat.tsx` (`src/components/ui/Disclosure.tsx`).
  - `Cmd+K` / `Ctrl+K` Command Palette (`src/components/ui/CommandPalette.tsx`) for switching projects, studies, threads, runs, evidence tabs, and themes (read/navigation only — never bypasses confirmation modals for approvals).
  - Panel `ErrorBoundary` and `LoadingState` / `EmptyState` primitives under `src/components/ui/`.
- **Composer attachments:** Client- and daemon-validated image (`png`/`jpeg`/`webp`/`gif`) and text/code attachments (max 4 files, 256 KiB/file, 512 KiB total, strict MIME allowlist, magic-byte checks, zero writes into `.mlstack/`). The daemon sends validated images as native ACP image blocks only when the agent advertises image support. A text-only agent returns HTTP 422. Saved history retains attachment metadata and hashes, so reattach a file to send it in a later turn.
- **Persisted preferences & notifications:** Theme (`system`/`light`/`dark`), sidebar visibility, Experiments drawer width, and notification mute state persist in `localStorage` (`mlstack.workbench.prefs.v1`) with no-flash head bootstrap and safe recovery on corrupt JSON or `SecurityError`. Live SSE `auto_mode_event` and `mlstack` events trigger in-app toasts and optional browser notifications.

## Keyboard Shortcuts

- `Ctrl+K` / `Cmd+K` — Open/close Command Palette
- `Ctrl+B` / `Cmd+B` — Toggle workspace sidebar
- `Ctrl+Shift+F` / `Cmd+Shift+F` — Focus sidebar thread search
- `Escape` — Close open dialog, palette, or Experiments drawer

## Scripts

```bash
npm -w @mlstack/workbench run check   # TypeScript check
npm -w @mlstack/workbench run build   # Vite production build -> dist/web/
npm -w @mlstack/workbench test        # jsdom React component/state test suite
```
