import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runWorker } from '@mlstack/engine/worker';
import './study.js';
import './telemetry-sink.js';

export { resolvePythonHelperDir, runWorker } from '@mlstack/engine/worker';

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
})();

if (isEntrypoint) {
  const [root, jobId] = process.argv.slice(2);
  if (!root || !jobId) {
    console.error(new Error('worker requires project and job ID'));
    process.exitCode = 1;
  } else {
    runWorker(root, jobId).catch(error => { console.error(error); process.exitCode = 1; });
  }
}
