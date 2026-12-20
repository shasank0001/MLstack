# Third-Party Notices

MLStack is licensed under the [Apache License, Version 2.0](LICENSE).

This project incorporates architectural patterns inspired by permissive open-source software and depends on third-party packages listed below. No upstream trademarks, logos, or branding are reused.

## Ported Patterns & Architectural References

| Upstream Project | License | Areas Informed / Ported in MLStack |
| --- | --- | --- |
| [`pingdotgg/t3code`](https://github.com/pingdotgg/t3code) | MIT License | Electron desktop shell patterns, `isTrustedSender` preload IPC guards, Linux IDE launcher (`--version` impostor checks), and AppImage/`.deb` packaging (`apps/desktop/`); generic stdio ACP presets, Codex `app-server` launch arguments, and subagent event parsing (`integrations/agents/`); Tailscale Serve management, private-network socket filter, single-use QR pairing, and scoped cookie sessions (`packages/daemon/src/remote/`, `packages/daemon/src/net.ts`). Zero upstream branding or trademarks are reused. |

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
