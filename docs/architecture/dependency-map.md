# Sprint 0 · Dependency map

The graph covers the 35 non-test TypeScript files at `v1.2.0`. An edge is one importer → local module pair, even when several symbols are imported. Test imports are excluded from the counts. See the [test inventory](module-ownership.md) for coverage.

## Findings that affect extraction

- **Runtime is acyclic.** The emitted JavaScript has 124 local edges. The TypeScript files have 161, including 37 relationships erased by compilation. The only source cycle is [store](../../src/store.ts) → [research](../../src/research.ts) → store. Storage calls the legacy research exporter during migration. Research imports the Store type. Extract that record exporter before moving research out of storage.
- **Two files concentrate changes.** [core](../../src/core.ts) has 17 direct runtime consumers. [store](../../src/store.ts) has 15 at runtime and 27 at source level. Moving both in one patch would touch jobs, evidence, analysis and clients together. Preserve their import paths during extraction. Even a type-only Store parameter ties a calculation to the database API.
- **The canonical CLI already runs independently of Pi.** Its 20 transitive local dependencies reach no external npm imports. Pi and TypeBox are still installed by the root package. Direct runtime Pi imports occur in `cli.ts`, `src/agent.ts` and `scripts/skill-eval.ts`. Only `src/agent.ts` imports TypeBox. Pi types also appear in `src/terminal-ui.ts`. Keep the existing CLI import test when splitting installation dependencies.
- **Analysis crosses the proposed boundary.** Study imports comparison, comparison reads core and worktree, and worktree imports core for run paths. Diagnostics combines reads, calculations and writes. Report loads the study driver for its state packet. Extract inputs and calculations first, then move callers. A public Evaluate API should accept evidence values without needing a Store or a working Git checkout.

## Direct local dependencies

Column entries use basenames under `src/`. The last column covers relationships present in the TypeScript source and absent from emitted JS, including regular imports used only as types. The table does not imply those types are unused.

| Importer | Emitted dependencies | Source only |
| --- | --- | --- |
| [cli.ts](../../cli.ts) | agent, artifacts, compare, core, evidence, inspection, memory, mlflow, research, store, study, study-driver, supervisor, telemetry-sink, terminal-ui, workflows | types |
| [mlctl.ts](../../mlctl.ts) | compare, core, dataset-inspect, evidence, profile, report, retention, store, study, study-driver, supervisor, telemetry-sink | types |
| [demo.ts](../../demo.ts) | core, memory, process, research, store, supervisor | types |
| [scripts/agent-eval.ts](https://github.com/shasank0001/MLstack-V1/blob/v1.2.0/scripts/agent-eval.ts) | agent, artifacts, core, evidence, memory, process, research, store, workflows | types |
| [scripts/skill-eval.ts](https://github.com/shasank0001/MLstack-V1/blob/v1.2.0/scripts/skill-eval.ts) | agent, store | — |
| [src/agent.ts](../../src/agent.ts) | core, inspection, memory, provenance, research, study, supervisor, workflows | store, types |
| [src/artifacts.ts](../../src/artifacts.ts) | evidence, provenance, store, types | — |
| [src/backend.ts](../../src/backend.ts) | — | store, types |
| [src/compare.ts](../../src/compare.ts) | core, worktree | store, types |
| [src/core.ts](../../src/core.ts) | artifacts, evidence, provenance, store | types |
| [src/dataset-inspect.ts](../../src/dataset-inspect.ts) | — | — |
| [src/diagnostics.ts](../../src/diagnostics.ts) | core, store, watchdogs | types |
| [src/evidence.ts](../../src/evidence.ts) | provenance, store | types |
| [src/inspection.ts](../../src/inspection.ts) | artifacts, core, evidence, supervisor | store, types |
| [src/memory.ts](../../src/memory.ts) | — | store |
| [src/mlflow.ts](../../src/mlflow.ts) | artifacts, core, evidence, store | types |
| [src/process.ts](../../src/process.ts) | — | types |
| [src/profile.ts](../../src/profile.ts) | — | — |
| [src/provenance.ts](../../src/provenance.ts) | types | — |
| [src/report.ts](../../src/report.ts) | core, study, study-driver | store, types |
| [src/research.ts](../../src/research.ts) | provenance | store, types |
| [src/retention.ts](../../src/retention.ts) | core, worktree | store, types |
| [src/sandbox.ts](../../src/sandbox.ts) | — | types |
| [src/store.ts](../../src/store.ts) | process, research | types |
| [src/study-driver.ts](../../src/study-driver.ts) | compare, core, evidence, provenance, study | store, types |
| [src/study.ts](../../src/study.ts) | compare, core, provenance, store, worktree | types |
| [src/supervisor.ts](../../src/supervisor.ts) | backend, core, process, provenance, store, study, worktree | types |
| [src/telemetry-sink.ts](../../src/telemetry-sink.ts) | core, mlflow, store | — |
| [src/terminal-ui.ts](../../src/terminal-ui.ts) | study-driver, wakeups, workflows | agent, store |
| [src/types.ts](../../src/types.ts) | — | — |
| [src/wakeups.ts](../../src/wakeups.ts) | — | store |
| [src/watchdogs.ts](../../src/watchdogs.ts) | store | types |
| [src/worker.ts](../../src/worker.ts) | artifacts, core, diagnostics, evidence, process, provenance, retention, sandbox, store, study, supervisor, telemetry-sink, watchdogs, worktree | types |
| [src/workflows.ts](../../src/workflows.ts) | — | — |
| [src/worktree.ts](../../src/worktree.ts) | core | store, types |

## Dependencies beyond imports

| Boundary | Why it matters when moving a file |
| --- | --- |
| [Supervisor](../../src/supervisor.ts) → [worker](../../src/worker.ts) | Detached Node child resolves a sibling `worker.js` relative to the compiled module. The worker imports supervisor helpers back across that process boundary. Test the built artifact with the launching client gone. |
| Worker → training and evaluation | Argument arrays, environment variables, working directories, separate metrics paths, sandbox and verified process identity are part of the interface. The worker locates `../../python` relative to compiled JS. |
| [Telemetry](../../src/telemetry-sink.ts) → subprocess | Built-in sinks can spawn `telemetry-sink.js` itself. MLflow and Trackio locate Python helpers and a local virtual environment. Keep the executable entry guard and separate publication status. |
| [Dataset inspection](../../src/dataset-inspect.ts) → Python | Resolves the helper and interpreter relative to build output. Parquet support depends on the environment. Cache identity includes file metadata, sample bytes and inspection options. |
| [Profiles](../../src/profile.ts), [workflows](../../src/workflows.ts) and [agent](../../src/agent.ts) → resources | Relative URLs expect `profiles/` and `skills/` above `dist/src/`. Verify installed files and read allowlists together. |
| [Storage](../../src/store.ts) → durable state | SQLite WAL, JSON field names used in indexes, SQLite migrations, Git refs, evidence files and event cursors survive process exit. CLI, driver and worker must agree on their formats. |
| Linux host | Git CLI, `/proc`, process groups, optional `nvidia-smi`, `bwrap` and `systemd-run` do not appear in npm's graph. Preserve explicit capability and fallback reporting. |

## Reproduce the graph

Run after building the tagged sources as described in [current state](current-state.md). This read-only check uses the installed TypeScript parser on source and output. It counts static relative imports and re-exports at the tag. Spawned processes and file lookups need the separate checks above.

```bash
node --input-type=commonjs <<'JS'
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const names = ['cli', 'mlctl', 'demo', 'scripts/agent-eval', 'scripts/skill-eval',
  ...fs.readdirSync('src').filter(f => f.endsWith('.ts')).map(f => 'src/' + f.slice(0, -3))]
for (const emitted of [false, true]) {
  const graph = new Map()
  for (const name of names) {
    const file = emitted ? 'dist/' + name + '.js' : name + '.ts'
    const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest)
    const refs = source.statements.map(s => s.moduleSpecifier?.text)
      .filter(s => s?.startsWith('.')).map(s => path.join(path.dirname(name), s.slice(0, -3)))
    graph.set(name, new Set(refs))
  }
  function reachable(name, seen = new Set()) {
    for (const dep of graph.get(name)) {
      if (!seen.has(dep)) reachable(dep, seen.add(dep))
    }
    return seen
  }
  const edges = [...graph.values()].flatMap(ds => [...ds])
  const cycles = names.filter(n => reachable(n).has(n))
  console.log({emitted, files: graph.size, edges: edges.length, cycles})
  for (const [name, deps] of graph) console.log(name, '->', [...deps].sort().join(', '))
}
JS
```
