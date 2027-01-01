// Prepare fresh source and proposed contracts only. Never run Python or create a study.
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkPublicData, planArm, publicDigests } from './r6-matched.mjs';

const shared = {
  '.gitignore': '90b24e2e366a0893aeff1759eaef1cf13f1c165cbca8d3452f6633aefbe3094b',
  'mlstack_log.py': '830f71d2a2d35cb2617ded66e26d366e4c15e0cdfbdd30957728934e34cd7f86',
};
const sources = new Map([
  ['cal-housing', {
    ...shared,
    'data_split.py': 'cf54502160f4c2e373b2926dedc382b3fab00edb62c7ad2841e10f7d08936b6c',
    'eval.py': 'bdb8e7de042a399f8d9cc9cfb13c088fcc8ec5eddd10e634cd3a677151ffea87',
    'model.py': 'c8f726b65559824ad2acaff1af981249e50c1290379ec8126860857b49af374f',
    'train.py': 'adbe2726dc122657570b95c0c8db31ccca77e08e4ee6a555948cfa1b1a031397',
  }],
  ['cifar100', {
    ...shared,
    'data_split.py': '1f4d17efa7bc6103fdb8e34d12d23fc4762c85ab68b198049512b28940c41552',
    'eval.py': '8f4402aec823e82aaff2458b3f99a6b5cefac38d9ebc2f0939361f324bf4d8a0',
    'model.py': '37cbd74eb7468b49f5e9fbe9ddeeb69b9b2f621ff654ce8dae2c3d5f35e1ae59',
    'train.py': 'fb5219fd9081e77e0e7982baa74cd4cc02a8db102c772ecaf35eb930395df52c',
  }],
]);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

function replaceOnce(source, original, replacement) {
  const parts = source.split(original);
  if (parts.length !== 2) throw new Error('Unexpected R6 evaluator or loader');
  return parts.join(replacement);
}

export function prepareSources(dataset, snapshot) {
  const pins = sources.get(dataset);
  if (!pins) throw new Error('Unknown R6 dataset');
  const root = resolve(snapshot);
  if (realpathSync(root) !== root) throw new Error('Snapshot directory contains a symlink');
  const files = {};
  for (const [name, digest] of Object.entries(pins)) {
    const path = join(root, name);
    if (!lstatSync(path).isFile()) throw new Error('Expected a regular file for ' + name);
    const bytes = readFileSync(path);
    if (sha(bytes) !== digest) throw new Error('Snapshot digest mismatch for ' + name);
    files[name] = bytes.toString('utf8');
  }
  const digest = planArm(dataset, 'baseline', '/unused').config.split_digest;
  const check = '    if split_digest != "' + digest + '":\n        raise RuntimeError("Unexpected public split digest")\n';
  // Hash and parse the same bytes. Never reopen a Housing file after checking its digest.
  if (dataset === 'cal-housing') {
    files['data_split.py'] = replaceOnce(files['data_split.py'],
      '        split_digest = hashlib.sha256(fh.read()).hexdigest()\n    data = np.load(path, allow_pickle=False)',
      '        raw = fh.read()\n    import io\n    split_digest = hashlib.sha256(raw).hexdigest()\n' +
      check + '    data = np.load(io.BytesIO(raw), allow_pickle=False)');
  } else {
    files['data_split.py'] = replaceOnce(files['data_split.py'], '    split = json.loads(', check + '    split = json.loads(');
    for (const [variable, name] of [['batch', 'train'], ['meta', 'meta']]) {
      const expected = publicDigests(dataset)['cifar-100-python/' + name];
      files['data_split.py'] = replaceOnce(files['data_split.py'],
        '        ' + variable + ' = pickle.load(fh, encoding="bytes")',
        '        payload = fh.read()\n    if hashlib.sha256(payload).hexdigest() != "' + expected + '":\n' +
        '        raise RuntimeError("Unexpected CIFAR-100 ' + name + ' digest")\n' +
        '    ' + variable + ' = pickle.loads(payload, encoding="bytes")');
    }
  }
  const evaluator = replaceOnce(files['eval.py'], 'weights_only=False', 'weights_only=True');
  files['eval.py'] = replaceOnce(evaluator, '    if ckpt.get("split_digest") and ckpt["split_digest"] != split_digest:',
    '    if ckpt.get("seed") != int(os.environ["MLSTACK_SEED"]):\n' +
    '        raise RuntimeError("Checkpoint seed does not match run seed")\n' +
    '    if ckpt.get("split_digest") != split_digest:');
  return files;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [dataset, trialRoot, outputParent, python] = process.argv.slice(2);
    if (process.argv.length !== 6) throw new Error('Usage: node benchmarks/r6-stage.mjs <dataset> <trial-root> <output-parent> <absolute-python>');
    const input = resolve(trialRoot);
    const parent = realpathSync(outputParent);
    if (parent !== resolve(outputParent) || realpathSync(input) !== input) throw new Error('Unexpected symlink in staging paths');
    if (parent === input || parent.startsWith(input + '/')) {
      throw new Error('Keep staging outside the historical trial root');
    }
    const files = prepareSources(dataset, join(input, 'snapshots', dataset));
    const arms = ['baseline', 'conventional', 'repaired', 'earlier'].map(arm => planArm(dataset, arm, python));
    await checkPublicData(dataset, join(input, 'protected-data', dataset, 'public'));
    const dir = mkdtempSync(join(parent, 'r6-' + dataset + '-'));
    mkdirSync(join(dir, 'source'));
    const manifest = {};
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(dir, 'source', name), content, { flag: 'wx' });
      manifest[name] = sha(content);
    }
    for (const { arm, config } of arms) {
      config.protocol.evaluation = config.protocol.evaluation.replace(/-v1$/, '-v2');
      writeFileSync(join(dir, arm + '.json'), JSON.stringify(config, null, 2) + '\n', { flag: 'wx' });
    }
    writeFileSync(join(dir, 'source-sha256.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
    console.log(dir);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
