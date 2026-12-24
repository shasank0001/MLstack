import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approve, createStudy, importExternalRun, launch, propose, runDirectory, Store } from '@mlstack/engine';
import { createWorkbenchServer, type WorkbenchServerHandle } from '../apps/workbench/server/index.js';
import { commitGitFixture, settled, spec } from './fixtures.js';

function makeApi(server: WorkbenchServerHandle) {
  return async (path: string, body?: object, expected = 200) => {
    const res = await fetch(server.url + '/api' + path, {
      headers: { 'X-MLStack-Token': server.token, 'X-MLStack-Client': 'tab-1' },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    });
    const data = await res.json();
    assert.equal(res.status, expected, `${path} -> ${res.status}: ${JSON.stringify(data)}`);
    return data;
  };
}

test('Sprint 15 server isolation: scoped runs, detail projections, mixed-study comparison refusal, and zero ledger writes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'workbench15-'));
  const prevXdg = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(dir, 'state');
  t.after(() => {
    if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevXdg;
    rmSync(dir, { recursive: true, force: true });
  });

  const rootA = join(dir, 'repo-a');
  mkdirSync(rootA);
  writeFileSync(join(rootA, '.gitignore'), '.mlstack/\n');
  writeFileSync(join(rootA, 'model.py'), '# model\n');
  commitGitFixture(rootA);

  const storeA = new Store(rootA);
  const study1 = createStudy(storeA, 'Study One', 'Test hypothesis 1');
  const study2 = createStudy(storeA, 'Study Two', 'Test hypothesis 2');

  const run1 = propose(storeA, study1.id, { ...spec(), name: 'baseline-run' });
  approve(storeA, run1.id);
  launch(storeA, run1.id);
  await settled(storeA, run1.id);

  // Add an imported candidate in study 1 (epoch 1) and an epoch-2 run in study 1, plus a run in study 2.
  const cand1 = importExternalRun(storeA, study1.id, {
    schema_version: 1,
    name: 'candidate-ep1',
    evidence_provenance: 'imported',
    metric: 'accuracy',
    direction: 'maximize',
    protocol: spec().protocol,
    metrics: [{ name: 'accuracy', step: 10, value: 0.9 }],
    seed: 1,
    protocol_epoch: 1,
  });

  const candEp2 = importExternalRun(storeA, study1.id, {
    schema_version: 1,
    name: 'candidate-ep2',
    evidence_provenance: 'imported',
    metric: 'accuracy',
    direction: 'maximize',
    protocol: { ...spec().protocol, split: 'test' },
    split_digest: 'testing-split',
    metrics: [{ name: 'accuracy', step: 10, value: 0.95 }],
    seed: 1,
    protocol_epoch: 2,
  });

  const otherStudyRun = importExternalRun(storeA, study2.id, {
    schema_version: 1,
    name: 'other-study-run',
    evidence_provenance: 'imported',
    metric: 'accuracy',
    direction: 'maximize',
    protocol: spec().protocol,
    metrics: [{ name: 'accuracy', step: 10, value: 0.99 }],
    seed: 1,
    protocol_epoch: 1,
  });
  storeA.close();

  // Duplicate repo A into repo B with identical study/run IDs, then differentiate stdout log.
  const rootB = join(dir, 'repo-b');
  cpSync(rootA, rootB, { recursive: true });
  writeFileSync(join(runDirectory(new Store(rootA, { readOnly: true }), run1.id), 'stdout.log'), 'project-A-log\n');
  writeFileSync(join(runDirectory(new Store(rootB, { readOnly: true }), run1.id), 'stdout.log'), 'project-B-log\n');

  const ledgerABefore = readFileSync(join(rootA, '.mlstack/ledger.db'));

  const server = await createWorkbenchServer({ projectRoot: rootA, port: 0, mockAcp: true });
  t.after(async () => { await server.close(); });
  const api = makeApi(server);

  const { launch: projA } = await api('/projects');
  const { id: projB } = await api('/projects', { confirmed: true, root: rootB }, 201);

  // 1. Scoped run list returns only study1 runs with additive provenance/direction fields.
  const listed = await api(`/projects/${projA}/runs?study=${encodeURIComponent(study1.id)}`);
  assert.equal(listed.total, 3);
  assert.ok(listed.runs.every((r: { study_id: string }) => r.study_id === study1.id));
  assert.ok(listed.runs.some((r: { id: string; evidence_provenance: string }) => r.id === run1.id && r.evidence_provenance === 'managed'));
  const listedCandidate = listed.runs.find((r: { id: string }) => r.id === candEp2.id);
  assert.deepEqual(listedCandidate.protocol, { ...spec().protocol, split: 'test' });
  assert.equal(listedCandidate.split_digest, 'testing-split');

  // 2. Scoped run detail returns opShowRun + captured_files hashes + watchdog_events array, and rejects wrong study.
  const detail = await api(`/projects/${projA}/runs/${encodeURIComponent(run1.id)}?study=${encodeURIComponent(study1.id)}`);
  assert.equal(detail.run.id, run1.id);
  assert.equal(detail.live, false);
  assert.ok(Array.isArray(detail.metrics));
  assert.ok(Array.isArray(detail.captured_files));
  assert.ok(Array.isArray(detail.watchdog_events));
  assert.ok(detail.captured_files.every((f: Record<string, unknown>) => !('captured_path' in f) && typeof f.sha256 === 'string'));

  await api(`/projects/${projA}/runs/${encodeURIComponent(run1.id)}?study=${encodeURIComponent(study2.id)}`, undefined, 409);

  // 3. Explicit scoped comparison validates every run ID against requested study (409 on mixed studies).
  await api(
    `/projects/${projA}/compare?study=${encodeURIComponent(study1.id)}&baseline=${encodeURIComponent(run1.id)}&candidate=${encodeURIComponent(otherStudyRun.id)}`,
    undefined,
    409,
  );

  // 4. Valid same-study comparison returns canonical Evaluate output with ci_omitted_reason for n < 5.
  const cmp = await api(
    `/projects/${projA}/compare?study=${encodeURIComponent(study1.id)}&baseline=${encodeURIComponent(run1.id)}&candidate=${encodeURIComponent(cand1.id)}&aggregation=final`,
  );
  assert.equal(cmp.metric, 'accuracy');
  assert.equal(cmp.bootstrap_ci, null);
  assert.ok(typeof cmp.ci_omitted_reason === 'string' && cmp.ci_omitted_reason.length > 0);

  // 5. Cross-epoch comparison is explicitly refused by canonical Evaluate rules.
  const crossEpoch = await api(
    `/projects/${projA}/compare?study=${encodeURIComponent(study1.id)}&baseline=${encodeURIComponent(run1.id)}&candidate=${encodeURIComponent(candEp2.id)}`,
    undefined,
    400,
  );
  assert.match(String(crossEpoch.error), /cross-epoch/i);

  // 6. Project isolation with identical run IDs: logs stay strictly bound to their project.
  const logsA = await api(`/projects/${projA}/runs/${encodeURIComponent(run1.id)}/logs?study=${encodeURIComponent(study1.id)}`);
  const logsB = await api(`/projects/${projB}/runs/${encodeURIComponent(run1.id)}/logs?study=${encodeURIComponent(study1.id)}`);
  assert.match(logsA.stdout.text, /project-A-log/);
  assert.match(logsB.stdout.text, /project-B-log/);

  // 7. Legacy launch-root routes remain functional.
  const legacyRuns = await api(`/runs?study=${encodeURIComponent(study1.id)}`);
  assert.equal(legacyRuns.total, 3);
  const legacyDetail = await api(`/runs/${encodeURIComponent(run1.id)}`);
  assert.equal(legacyDetail.run.id, run1.id);
  const legacyCmp = await api(`/compare?baseline=${encodeURIComponent(run1.id)}&candidate=${encodeURIComponent(cand1.id)}`);
  assert.equal(legacyCmp.metric, 'accuracy');

  // 8. Read-only GET endpoints never mutated ledger.db.
  assert.deepEqual(readFileSync(join(rootA, '.mlstack/ledger.db')), ledgerABefore);

  // 9. Browser-safe projections redact secrets, host paths, query signatures, JSON passwords, and URL userinfo;
  //    report-data projects jobs safely; step_provenance reflects actual ingestion source and named step capture.
  const secretStore = new Store(rootA);
  const fullRun = secretStore.run(run1.id);
  fullRun.spec.command = [process.execPath, 'model.py', '--key', 'sk-cmd-secret-123456789012'];
  fullRun.spec.metrics_regex = { accuracy: 'acc=([0-9.]+)' };
  fullRun.ingestion_error = 'failed reading /home/example/internal/train/metrics.json with token=ing-secret-tok-999';
  fullRun.mlflow = { uri: 'file:///tmp/work/mlruns?token=TEST_QUERY', run_id: 'mlf-run-1' };
  fullRun.mlflow_error = 'push failed api_key=sk-mlflow-secret-123456789012';
  fullRun.import_source = {
    uri: 'https://alice:url-pass-secret@tracker.example.com/exp?X-Amz-Signature=TEST_SIG&token=url-tok-secret',
    run_id: 'ext-1',
    captured_at: '2026-12-16T00:00:00Z',
  };
  fullRun.sink_status = {
    trackio: { status: 'error', updated_at: '2026-12-16T00:00:00Z', error: 'password=sink-secret-pass' },
  };
  secretStore.put('runs', fullRun);
  const runDirA = runDirectory(secretStore, run1.id);
  writeFileSync(
    join(runDirA, 'stdout.log'),
    'Authorization: Bearer log-secret-token-xyz\n{"password":"TEST_VALUE"}\nhttps://sample:TEST_PASS@host.example/path\n',
  );
  writeFileSync(join(runDirA, 'diff.patch'), '+SECRET = "sk-diff-secret-123456789012"\n');

  // Create two regex-only runs (no structured metrics files): one with (?<step>...) and one without.
  const regexNamedStep = propose(secretStore, study1.id, {
    ...spec(),
    name: 'regex-named-step',
    metrics_regex: { accuracy: 'step=(?<step>\\d+)\\s+acc=(?<value>[0-9.]+)' },
  });
  const regexAutoIndex = propose(secretStore, study1.id, {
    ...spec(),
    name: 'regex-auto-index',
    metrics_regex: { accuracy: 'acc=([0-9.]+)' },
  });
  secretStore.close();

  const safeListJson = JSON.stringify(await api(`/projects/${projA}/runs?study=${encodeURIComponent(study1.id)}`));
  const safeDetailObj = await api(`/projects/${projA}/runs/${encodeURIComponent(run1.id)}?study=${encodeURIComponent(study1.id)}`);
  const safeDetailJson = JSON.stringify(safeDetailObj);
  const safeLogsJson = JSON.stringify(await api(`/projects/${projA}/runs/${encodeURIComponent(run1.id)}/logs?study=${encodeURIComponent(study1.id)}`));
  const safeDiffJson = JSON.stringify(await api(`/projects/${projA}/runs/${encodeURIComponent(run1.id)}/diff?study=${encodeURIComponent(study1.id)}`));
  const safeReportObj = await api(`/projects/${projA}/studies/${encodeURIComponent(study1.id)}/report-data`);
  const namedStepDetail = await api(`/projects/${projA}/runs/${encodeURIComponent(regexNamedStep.id)}?study=${encodeURIComponent(study1.id)}`);
  const autoIndexDetail = await api(`/projects/${projA}/runs/${encodeURIComponent(regexAutoIndex.id)}?study=${encodeURIComponent(study1.id)}`);

  assert.equal(safeDetailObj.run.spec.job_kind, 'train');
  // run1 has structured metrics.json on disk, so step_provenance remains training_step even with regex configured.
  assert.equal(safeDetailObj.step_provenance, 'training_step');
  assert.equal(namedStepDetail.step_provenance, 'training_step');
  assert.equal(autoIndexDetail.step_provenance, 'observation_order');
  assert.equal('command' in safeDetailObj.run.spec, false);
  assert.equal('worktree_path' in safeDetailObj.run, false);
  assert.ok(safeReportObj.jobs.every((j: Record<string, unknown>) => !('worker' in j) && !('child' in j)));

  const combined = safeListJson + safeDetailJson + safeLogsJson + safeDiffJson + JSON.stringify(safeReportObj);
  for (const forbidden of [
    'sk-cmd-secret-123456789012',
    'ing-secret-tok-999',
    '/home/example/internal/train/metrics.json',
    'TEST_QUERY',
    'TEST_SIG',
    'TEST_VALUE',
    'TEST_PASS',
    'sk-mlflow-secret-123456789012',
    'url-pass-secret',
    'url-tok-secret',
    'sink-secret-pass',
    'log-secret-token-xyz',
    'sk-diff-secret-123456789012',
  ]) {
    assert.equal(combined.includes(forbidden), false, `Serialized response leaked secret/path: ${forbidden}`);
  }
});
