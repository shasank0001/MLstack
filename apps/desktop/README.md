# `@mlstack/desktop` — MLStack Linux Desktop App

> **Status (Phase 8 · MCP-First):** `@mlstack/desktop` and `@mlstack/workbench` are **feature-frozen (P0/P1 bugfixes only)** while MLStack invests in `mlctl mcp` and interactive MCP Apps (`ui://mlstack/*`) for T3 Code and external coding agents. Desktop remains intact as a standalone offline Linux companion, local dashboard, and QR phone-pairing host.

Lean, security-hardened Electron shell wrapping `@mlstack/workbench` and managing headless `mlstackd` as an independent Node 22.19+ child process.

## Architecture

- **`src/backend.ts`** — Resolves `mlstackd.js` + `apps/workbench/dist/web` (for both monorepo dev and packaged `process.resourcesPath/mlstack`), prefers a verified system Node 22.19+ runtime with `node:sqlite` (falling back to `ELECTRON_RUN_AS_NODE=1` only when needed), generates a fresh per-launch 32-byte hex `desktop-admin` secret, delivers it strictly over `stdin` (`--admin-token-stdin --no-browser-local --require-auth-for-reads --json`), polls `/api/health`, and sends PID-only `SIGTERM` (with bounded `SIGKILL` fallback) on app quit so **detached ML training workers survive closing the app**.
- **`src/preload.ts` + `src/ipc.ts`** — Compiles `preload.ts` as a self-contained CommonJS bundle requiring only `electron` (safe under `sandbox: true`). Exposes only `window.mlstackDesktop` (`getBootstrap`, `pickFolder`, `probeEditors`, `openInEditor`, `notify`). Every `ipcMain.handle` channel runs `isTrustedSender` (top-level frame, exact loopback `http:` origin match) plus strict argument validation.
- **`src/editors.ts`** — Linux "Open in IDE" detector and detached launcher for VS Code (`code`), Cursor (`cursor`), Antigravity IDE (`antigravity-ide`, `agy-ide`, `agy`), and Zed (`zeditor`, `zed`), using argument-array `--version` impostor checks (zero shell strings; rejects ZFS Event Daemon `/usr/sbin/zed`).
- **`src/notifications.ts` + `src/window-state.ts`** — Native `Electron.Notification` support and atomic persistence of window bounds and separate live and mock layout choices in `XDG_STATE_HOME/mlstack/desktop-window.json` (mode `0o600`, offscreen clamping, corrupt JSON recovery).
- **`src/main.ts`** — Single-instance lock, `BrowserWindow` hardening (`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `webSecurity: true`, `webviewTag: false`, `allowRunningInsecureContent: false`), popup/navigation/permission lockdown, native folder dialog, and graceful `before-quit` teardown.

## Development & Launch

From the repository root:

```bash
npm run build
npm -w @mlstack/desktop start
```

Optional flags/environment variables:

- `--project <dir>` (or `MLSTACK_PROJECT=<dir>`) — Open a specific project. Without this setting, Desktop loads the project registry and lets you select or add a project. Starting from the desktop menu never registers your home directory as a project.
- `--mock-acp` (or `MLSTACK_MOCK_ACP=1`) — Run `mlstackd` in offline mock ACP mode.
- `MLSTACK_NODE_BIN=<path>` — Override the Node 22.19+ executable used for `mlstackd`.

> If launching from inside an Electron-based terminal (e.g. VS Code / T3 Code) that sets `ELECTRON_RUN_AS_NODE=1`, run with `env -u ELECTRON_RUN_AS_NODE npm -w @mlstack/desktop start`.

## Packaging (Linux Only — No Snap or Flatpak)

```bash
npm -w @mlstack/desktop run dist:appimage   # dist/release/MLStack-2.0.0-rc.1-x86_64.AppImage
npm -w @mlstack/desktop run dist:deb        # Debian/Ubuntu .deb package
npm -w @mlstack/desktop run dist:linux      # Both AppImage and .deb
```

`electron-builder.yml` explicitly targets **AppImage and `.deb` only** — **NO Snap or Flatpak** — so Linux `bwrap` user namespaces and `/dev/nvidia*` GPU passthrough remain unbroken. All daemon runtime artifacts (`dist/`, `@mlstack/*` packages, `web/`, `python/`, `skills/`, `profiles/`) ship via `extraResources` so `mlstackd.js` and detached `worker.js` execute natively outside ASAR.

## Security Model

- **Zero secret leaks:** The per-launch `desktop-admin` token is never passed on CLI `argv`, `process.env`, query strings, `localStorage`, DOM `<meta>`, or logs.
- **No `browser-local` injection:** Electron launches `mlstackd` with `--no-browser-local --require-auth-for-reads`, so served `index.html` contains zero session tokens and unauthenticated API reads return HTTP 403.
- **Renderer isolation:** `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `webSecurity: true`, external navigation and `window.open` denied, permission requests denied, and `isTrustedSender` enforced on every IPC handler.
- **Backend failure** — If the daemon exits unexpectedly, Desktop unregisters its IPC handlers, destroys the renderer and exits with status 1. Relaunch Desktop to start a new session.
- **Detached job survival:** Closing Electron terminates only the `mlstackd` PID via `SIGTERM`; detached Engine training workers (`worker.js`) keep running independently and appear completed when the desktop app relaunches.

## Tests

```bash
npm -w @mlstack/desktop test
```

Covers `isTrustedSender` and IPC argument validation, window-state persistence and corrupt-JSON recovery, sandbox-safe preload inspection, IDE `--version` impostor rejection, stdin secret isolation (absent from `/proc/<pid>/cmdline`, `/proc/<pid>/environ`, and HTML), and real detached training worker survival across `mlstackd` `SIGTERM` and relaunch.
