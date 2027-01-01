# Provider and environment configuration

MLStack v2.0 drives your existing **subscription-backed coding agents** through a unified `AgentProviderRegistry` (`integrations/agents/registry.ts`). It never silently substitutes an unavailable provider/model and never falls back from a subscription CLI to a paid API key.

For offline testing, pass `--mock-acp` to `mlstackd`, `mlctl ui`, or `mlctl study auto`.

## Supported coding-agent providers

| Provider ID | Adapter | Discovery / override | Sign-in / auth notes |
| --- | --- | --- | --- |
| `antigravity` | Antigravity ACP (`integrations/agents/antigravity/`) | `agy acp` on `PATH`, or `MLSTACK_ANTIGRAVITY_ACP_BIN` | Run `agy login` in your terminal to sign in. The desktop IDE launcher cannot serve as the ACP stdio executable. |
| `mistral-vibe` | Generic stdio ACP (`integrations/agents/acp/`) | `vibe-acp`, `mistral-vibe-acp`, or `vibe --acp` on `PATH`, standard install locations, or `MLSTACK_MISTRAL_VIBE_ACP_BIN` / `MISTRAL_VIBE_ACP_BIN` | Run `vibe --setup` (or `vibe-acp --setup`) to authenticate your Mistral Vibe account. |
| `codex` | Codex `app-server` (`integrations/agents/codex/`) | `codex` on `PATH` | Uses your ChatGPT Plus/Pro subscription (`codex login`). Strips `OPENAI_API_KEY` by default. |
| `claude` | Claude Agent SDK / CLI (`integrations/agents/claude/`) | `claude` on `PATH` (or injected SDK query driver) | Uses your Claude Pro/Max subscription (`claude auth login`). Strips `ANTHROPIC_API_KEY` by default. |
| `gemini-cli` | Generic stdio ACP (`integrations/agents/acp/`) | `gemini --experimental-acp` on `PATH`, or `MLSTACK_GEMINI_ACP_BIN` / `GEMINI_ACP_BIN` | Run `gemini` to sign in with your Google account. |
| Custom ACP Registry | Generic stdio ACP (`integrations/agents/acp/`) | `MLSTACK_ACP_PROVIDERS_JSON` (JSON array of `{ id, label?, command, args?, env?, signInHint? }`) | Supports direct binaries, `npx`, or `uvx` without shell interpolation (up to 16 entries). |

Select providers, models, and reasoning/thinking effort levels per thread or per study directly in the Workbench UI (`POST /api/providers/:id/check`, `GET/POST /api/studies/:id/agent-config`). Selections persist in private `workbench.sqlite` (schema v3).

Use **Check connection** in the UI to verify session initialization and advertised models/efforts without sending a generation prompt.

### Unattended provider verification

A successful connection check confirms session setup. Auto Mode also needs evidence that the host mediates tool permissions for the active service account and provider version. Inspect `enforcement` in the provider listing. A missing version, lack of a host-approved read or observed bypass blocks unattended use. A denied request alone cannot establish that a read was mediated.

The daemon exposes `POST /api/providers/<provider-id>/verify-enforcement` for a desktop administrator. This is a separate, explicit provider turn in a temporary directory and can consume subscription quota. Use it only for an authorized check. The request accepts a JSON object with an optional integer `timeout_sec` between 5 and 60. Inspect the response's `ok`, `enforcement.callback_mediation`, `enforcement.callback_observed` and `enforcement.supports_unattended_enforcement`. HTTP 200 alone only confirms the check returned a result.

If the provider runs its own tools without asking the host, keep Auto Mode stopped. Configure the provider to request permission for local tools, including reads, and verify again under the same account and version. Use the same private state directory for verification and execution. Never copy a positive result between providers or accounts. The [R6 trial report](r6-trial-report.md) records an example of an observed bypass.

### Example custom ACP Registry entry

```bash
export MLSTACK_ACP_PROVIDERS_JSON='[
  {
    "id": "custom-acp",
    "label": "Custom ACP",
    "command": "npx",
    "args": ["-y", "example-acp-agent"],
    "signInHint": "Authenticate example-acp-agent in your terminal, then retry."
  }
]'
```

### Troubleshooting

| Symptom | Action |
| --- | --- |
| `Unknown provider ... MLStack will not silently substitute` | Pick an installed provider ID from `/api/providers` or the UI picker. |
| Authentication required | Run the provider's terminal sign-in command listed above, then re-run **Check connection**. |
| Rate limited or quota exhausted | Wait for reset or explicitly choose another configured provider/model. MLStack never silently switches to a paid API key. |
| `ENOENT` for `/path/to/...` | Replace the placeholder with a real project directory, or use `./examples/pytorch-project`. |
| `SQLite is an experimental feature` | Informational Node.js warning for built-in `node:sqlite`. It does not affect behavior. |
| `Auto Mode requires a private project registry` | Ensure `XDG_STATE_HOME` (default `~/.local/state`) is outside any Git repository and mode `0700` for `mlstack/`. |

## Python environments

Each Python helper selects its interpreter independently of training. The first applicable entry in each row wins.

| Helper | Interpreter selection order |
| --- | --- |
| MLflow | `MLSTACK_PYTHON`, MLStack's `.venv/bin/python`, `python3` |
| Dataset inspection | An existing `MLSTACK_PYTHON` path, MLStack's `.venv/bin/python`, `python3` |
| Trackio | `trackio.python` in the project sink configuration, `MLSTACK_TRACKIO_PYTHON`, `MLSTACK_PYTHON`, MLStack's `.venv/bin/python`, the training project's `.venv/bin/python`, `python3` |

A missing explicit sink interpreter surfaces a publication failure. Dataset inspection skips a missing override. Both skip missing virtual environments.

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -r python/requirements.txt
```

Training is separate: the approved run specification declares its interpreter and command. `MLSTACK_TRAIN_PYTHON` selects the CPU demonstration's training interpreter. `MLSTACK_TEST_MLFLOW_PYTHON` selects an adapter interpreter for MLflow integration tests. These variables take executable paths, not shell command strings.
