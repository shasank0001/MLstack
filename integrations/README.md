# Integrations

Sprint 5 will isolate optional clients and adapters. Until then the [Pi host](../src/agent.ts), [terminal extension](../src/terminal-ui.ts), [telemetry registry](../src/telemetry-sink.ts) and [Python helpers](../python/) use their current build paths.

See [configuration](../docs/configuration.md) for interpreter selection. Keep the training command independent of adapter settings and preserve separate publication outcomes.
