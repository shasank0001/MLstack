import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const localPython = fileURLToPath(new URL('../../.venv/bin/python', import.meta.url));

type Helper = 'inspect' | 'mlflow' | { kind: 'trackio'; root: string; python?: string };

/** Training always uses the approved argv. Only auxiliary Python tools use these fallbacks. */
export function helperPython(helper: Helper, env = process.env, exists: (path: string) => boolean = existsSync): string {
  const trackio = typeof helper === 'object' ? helper : undefined;
  if (trackio) {
    const override = trackio.python || env.MLSTACK_TRACKIO_PYTHON;
    if (override) return override;
  }

  // Sinks must surface invalid overrides. Inspection tolerates an absent optional interpreter.
  const configured = env.MLSTACK_PYTHON;
  if (configured && (helper !== 'inspect' || exists(configured))) return configured;
  if (exists(localPython)) return localPython;
  if (trackio) {
    const projectPython = join(trackio.root, '.venv', 'bin', 'python');
    if (exists(projectPython)) return projectPython;
  }
  return 'python3';
}
