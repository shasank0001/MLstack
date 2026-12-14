# Integrations

Optional external hosts, tracking sinks, dataset inspection, and local context memory live behind explicit boundaries here. None of the core workspace packages (`@mlstack/contracts`, `@mlstack/engine`, `@mlstack/evaluate`) import from `integrations/` or require Pi, TypeBox, MLflow, or Trackio at runtime.

| Directory / File | Responsibility |
| --- | --- |
| [pi/](pi/) | Legacy Pi SDK host (`agent.ts`, `terminal-ui.ts`, `wakeups.ts`, `workflows.ts`) isolating `@earendil-works/pi-coding-agent` and `typebox` out of core packages |
| [mlflow/](mlflow/) | MLflow sync/import adapter and `MlflowTelemetrySink` registration into Engine's `registerBuiltinSinkFactory` |
| [trackio/](trackio/) | `TrackioTelemetrySink` adapter and registration into Engine's `registerBuiltinSinkFactory` |
| [dataset-inspect/](dataset-inspect/) | Fast-cached dataset inspection (`mlctl inspect`) backed by `python/dataset_inspect.py` |
| [memory/](memory/) | Scoped local SQLite context memory (`memory.ts`) and freeform `research/**/*.md` discovery (`research.ts`) |
| [helper-python.ts](helper-python.ts) | Shared Python interpreter selection for auxiliary helpers (`mlflow`, `trackio`, `inspect`) |

See [configuration](../docs/configuration.md) for interpreter selection. Keep the training command independent of adapter settings and preserve separate publication outcomes.
