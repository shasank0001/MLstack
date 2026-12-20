import './workbench-state.js';
import { desktopSession } from './fixtures.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Store,
  approve,
  createAutonomousStudy,
  createStudy,
  launch,
  prepareAutonomousRun,
  propose,
} from '@mlstack/engine';
import { runMlctl } from '@mlstack/cli';
import { createWorkbenchServer, startWorkbenchUi } from '../apps/workbench/server/index.js';

function initGit(root: string): string {
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['config', 'user.name', 'Sprint11 Test'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['config', 'user.email', 'sprint11@local'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['add', '-A'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
}

async function waitRunSettled(store: Store, runId: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = store.run(runId);
    if (r.status !== 'active' && r.ingestion !== 'pending') return;
    await new Promise(res => setTimeout(res, 100));
  }
  throw new Error(`Timed out waiting for run ${runId} to settle`);
}

function setupSampleRepo(): { dir: string; mainHead: string } {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-sprint11-'));
  writeFileSync(
    join(dir, 'eval.py'),
    'SCORE_OFFSET = 0.0\n',
    'utf8',
  );
  writeFileSync(
    join(dir, 'train.py'),
    `import json, os, sys
from pathlib import Path
import eval as eval_mod

lr = float(sys.argv[1]) if len(sys.argv) > 1 else 0.01
val_loss = max(0.05, 0.85 - lr * 10.0 + eval_mod.SCORE_OFFSET)
metrics_path = Path(os.environ['MLSTACK_METRICS_PATH'])
metrics_path.parent.mkdir(parents=True, exist_ok=True)
with open(metrics_path, 'w') as f:
    if str(metrics_path).endswith('.jsonl'):
        f.write(json.dumps({'step': 1, 'name': 'val_loss', 'value': round(val_loss, 6)}) + '\\n')
    else:
        json.dump({'schema_version': 1, 'metrics': [{'step': 1, 'name': 'val_loss', 'value': round(val_loss, 6)}]}, f)
print(f'val_loss={val_loss:.6f}')
`,
    'utf8',
  );
  const mainHead = initGit(dir);
  return { dir, mainHead };
}

test('Sprint 11: workbench server enforces localhost Host header, CSRF session token, human confirmation, and serves built React bundle', async () => {
  const { dir } = setupSampleRepo();
  const store = new Store(dir);
  store.close();

  const handle = await createWorkbenchServer({
    projectRoot: dir,
    port: 0,
    mockAcp: true,
    ssePollIntervalMs: 80,
  });

  try {
    assert.equal(handle.host, '127.0.0.1');
    assert.equal(handle.acpMode, 'mock');
    assert.ok(handle.token.length >= 32);

    // 1. Serves built Vite index.html with injected per-launch CSRF token meta tag
    const indexRes = await fetch(`${handle.url}/`);
    assert.equal(indexRes.status, 200);
    const html = await indexRes.text();
    assert.ok(html.includes('MLStack Workbench'), 'index.html should contain Workbench title');
    assert.ok(
      html.includes(`<meta name="mlstack-session-token" content="${handle.token}" />`),
      'index.html should inject the per-launch session token meta tag',
    );

    // 2. /api/health returns metadata without leaking the CSRF token
    const healthRes = await fetch(`${handle.url}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthText = await healthRes.text();
    assert.ok(!healthText.includes(handle.token), '/api/health must never leak the session token');
    const health = JSON.parse(healthText) as { ok: boolean; acp_mode: string };
    assert.equal(health.ok, true);
    assert.equal(health.acp_mode, 'mock');

    // 3. Mutating POST without X-MLStack-Token fails closed (403)
    const unauthRes = await fetch(`${handle.url}/api/studies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Unauthorized', hypothesis: 'Should fail' }),
    });
    assert.equal(unauthRes.status, 403);

    // 4. Mutating POST with wrong token fails closed (403)
    const badTokRes = await fetch(`${handle.url}/api/studies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MLStack-Token': 'wrong-token' },
      body: JSON.stringify({ title: 'Unauthorized', hypothesis: 'Should fail' }),
    });
    assert.equal(badTokRes.status, 403);

    // 5. Non-loopback Host header (DNS rebinding attempt) is rejected (403)
    const dnsRebindStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: handle.port,
          path: '/api/health',
          method: 'GET',
          headers: { Host: 'evil.example.com:4173' },
        },
        res => {
          res.resume();
          resolveStatus(res.statusCode ?? 0);
        },
      );
      req.on('error', rejectStatus);
      req.end();
    });
    assert.equal(dnsRebindStatus, 403);
  } finally {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Sprint 11: full workbench lifecycle (readiness, Approve Study, Pause/Steer/Resume, charts/tree, diff, decision report, Apply Change)', async () => {
  const { dir, mainHead } = setupSampleRepo();
  const store = new Store(dir);

  // Create an initial interactive study and run a real managed baseline
  const initStudy = createStudy(store, 'Init', 'Establish baseline');
  const baseRun = propose(store, initStudy.id, {
    name: 'baseline',
    command: ['python3', 'train.py'],
    metric: 'val_loss',
    direction: 'minimize',
    protocol: { dataset: 'synthetic', split: 'val', evaluation: 'mse' },
    timeout_seconds: 60,
    source_files: ['train.py', 'eval.py'],
  });
  approve(store, baseRun.id);
  launch(store, baseRun.id);
  await waitRunSettled(store, baseRun.id);
  assert.equal(store.run(baseRun.id).status, 'completed');

  // Create an autonomous study referencing the verified baseline
  const study = createAutonomousStudy(store, {
    title: 'LR Tuning Study',
    hypothesis: 'Higher LR reduces val_loss',
    root_run_id: baseRun.id,
    command_template: ['python3', 'train.py'],
    metric: 'val_loss',
    direction: 'minimize',
    protocol: { dataset: 'synthetic', split: 'val', evaluation: 'mse' },
    immutable_paths: ['eval.py'],
    mutable_paths: ['train.py'],
    max_runs: 6,
    max_wall_time_sec: 60,
    max_total_wall_time_sec: 600,
    max_concurrent_runs: 1,
  });

  const handle = await createWorkbenchServer({
    ...desktopSession(),
    projectRoot: dir,
    port: 0,
    mockAcp: true,
    ssePollIntervalMs: 80,
  });

  const authedPost = (path: string, body: Record<string, unknown>) =>
    fetch(`${handle.url}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MLStack-Token': handle.token },
      body: JSON.stringify(body),
    });

  try {
    // 1. Readiness before approval: approved=false, can_start_auto_mode=false
    const r1 = (await (await fetch(`${handle.url}/api/studies/${study.id}/readiness`)).json()) as {
      approved: boolean;
      can_start_auto_mode: boolean;
    };
    assert.equal(r1.approved, false);
    assert.equal(r1.can_start_auto_mode, false);

    // 2. Starting Auto Mode before approval fails closed (400)
    const startBeforeRes = await authedPost(`/api/studies/${study.id}/auto-mode/start`, { max_turns: 1 });
    assert.equal(startBeforeRes.status, 400);

    // 3. Human-gated Approve Study without confirmed:true or without server-prepared approval_id fails closed (400)
    const unconfirmedApprove = await authedPost(`/api/studies/${study.id}/approve`, {});
    assert.equal(unconfirmedApprove.status, 400);
    const unpreparedApprove = await authedPost(`/api/studies/${study.id}/approve`, { confirmed: true });
    assert.equal(unpreparedApprove.status, 400);

    // 4. Prepare review then Approve Study with token + confirmed:true + approval_id succeeds
    const prepApproveRes = await authedPost(`/api/studies/${study.id}/approve/prepare`, {});
    assert.equal(prepApproveRes.status, 200);
    const prepApprove = (await prepApproveRes.json()) as {
      approval_id: string;
      binding: {
        project_id: string;
        study_id: string;
        base_ref: string;
        base_ref_sha: string;
        protocol_epoch: number;
        immutable_digest: string;
        approval_digest: string;
      };
    };
    const approveRes = await authedPost(`/api/studies/${study.id}/approve`, {
      confirmed: true,
      approval_id: prepApprove.approval_id,
      project_id: prepApprove.binding.project_id,
      study_id: prepApprove.binding.study_id,
      base_ref: prepApprove.binding.base_ref,
      base_ref_sha: prepApprove.binding.base_ref_sha,
      protocol_epoch: prepApprove.binding.protocol_epoch,
      immutable_digest: prepApprove.binding.immutable_digest,
      approval_digest: prepApprove.binding.approval_digest,
    });
    assert.equal(approveRes.status, 200);
    const r2 = (await (await fetch(`${handle.url}/api/studies/${study.id}/readiness`)).json()) as {
      approved: boolean;
      can_start_auto_mode: boolean;
      checks: unknown[];
    };
    assert.equal(r2.approved, true, JSON.stringify(r2));
    assert.equal(r2.can_start_auto_mode, true, JSON.stringify(r2));

    // 5. Pause -> Steer -> Resume
    assert.equal((await authedPost(`/api/studies/${study.id}/pause`, { reason: 'Reviewing' })).status, 200);
    assert.equal(store.study(study.id).status, 'paused');

    const steerRes = await authedPost(`/api/studies/${study.id}/steer`, { note: 'Focus on lr=0.05 next' });
    assert.equal(steerRes.status, 200);

    assert.equal((await authedPost(`/api/studies/${study.id}/resume`, { reason: 'Continue' })).status, 200);
    assert.equal(store.study(study.id).status, 'active');

    // 6. Run a real improving candidate in its isolated worktree (modifying mutable train.py)
    const cand = prepareAutonomousRun(store, study.id, {
      name: 'cand-lr-005',
      parent_run_id: baseRun.id,
      command: ['python3', 'train.py'],
      metric: 'val_loss',
      direction: 'minimize',
      protocol: { dataset: 'synthetic', split: 'val', evaluation: 'mse' },
      timeout_seconds: 60,
    });
    assert.ok(cand.worktree_path);
    const wtTrain = join(dir, cand.worktree_path, 'train.py');
    writeFileSync(
      wtTrain,
      `import json, os, sys
from pathlib import Path
import eval as eval_mod

# Candidate improvement: lower loss floor
lr = float(sys.argv[1]) if len(sys.argv) > 1 else 0.05
val_loss = max(0.05, 0.85 - lr * 10.0 + eval_mod.SCORE_OFFSET)
metrics_path = Path(os.environ['MLSTACK_METRICS_PATH'])
metrics_path.parent.mkdir(parents=True, exist_ok=True)
with open(metrics_path, 'w') as f:
    if str(metrics_path).endswith('.jsonl'):
        f.write(json.dumps({'step': 1, 'name': 'val_loss', 'value': round(val_loss, 6)}) + '\\n')
    else:
        json.dump({'schema_version': 1, 'metrics': [{'step': 1, 'name': 'val_loss', 'value': round(val_loss, 6)}]}, f)
print(f'val_loss={val_loss:.6f}')
`,
      'utf8',
    );
    launch(store, cand.id);
    await waitRunSettled(store, cand.id);
    assert.equal(store.run(cand.id).status, 'completed');

    // 7. Lineage tree, epoch-separated report data, and diff inspector
    const treeJson = (await (await fetch(`${handle.url}/api/studies/${study.id}/tree`)).json()) as {
      tree: Array<{ id: string; children: Array<{ id: string }> }>;
    };
    assert.ok(treeJson.tree.length >= 1);

    const reportJson = (await (await fetch(`${handle.url}/api/studies/${study.id}/report-data`)).json()) as {
      report: { epochs: Array<{ protocol_epoch: number; trajectory_points: unknown[] }> };
    };
    assert.equal(reportJson.report.epochs.length, 1);
    assert.ok(reportJson.report.epochs[0]!.trajectory_points.length >= 1);

    const diffJson = (await (await fetch(`${handle.url}/api/runs/${cand.id}/diff`)).json()) as {
      run_id: string;
      patch: string | null;
      mutable_diff: string | null;
    };
    assert.equal(diffJson.run_id, cand.id);
    assert.ok((diffJson.patch ?? diffJson.mutable_diff ?? '').includes('Candidate improvement'));

    // 8. Morning-after Decision Report + Apply Change (leaves main untouched)
    const decJson = (await (await fetch(`${handle.url}/api/studies/${study.id}/decision`)).json()) as {
      report: { recommended_run: { id: string } | null };
      patch: string | null;
    };
    assert.equal(decJson.report.recommended_run?.id, cand.id);
    assert.ok(decJson.patch && decJson.patch.includes('Candidate improvement'));

    // Unconfirmed or un-prepared apply fails closed (400)
    const unconfirmedApply = await authedPost(`/api/studies/${study.id}/apply`, { run_id: cand.id });
    assert.equal(unconfirmedApply.status, 400);
    const unpreparedApply = await authedPost(`/api/studies/${study.id}/apply`, { confirmed: true, run_id: cand.id });
    assert.equal(unpreparedApply.status, 400);

    // Prepare apply review then confirm with bound approval_id -> creates mlstack/apply-<run_id> and leaves main untouched
    const prepApplyRes = await authedPost(`/api/studies/${study.id}/apply/prepare`, { run_id: cand.id });
    assert.equal(prepApplyRes.status, 200);
    const prepApply = (await prepApplyRes.json()) as {
      approval_id: string;
      binding: {
        project_id: string;
        study_id: string;
        run_id: string;
        branch: string;
        base_ref: string;
        base_ref_sha: string;
        worktree_branch: string;
        run_branch_sha: string;
        patch_sha256: string;
        protocol_epoch: number;
      };
      patch: string;
    };
    assert.equal(prepApply.binding.run_id, cand.id);
    assert.ok(prepApply.patch.includes('Candidate improvement'));
    const applyRes = await authedPost(`/api/studies/${study.id}/apply`, {
      confirmed: true,
      approval_id: prepApply.approval_id,
      project_id: prepApply.binding.project_id,
      study_id: prepApply.binding.study_id,
      run_id: prepApply.binding.run_id,
      branch: prepApply.binding.branch,
      base_ref: prepApply.binding.base_ref,
      base_ref_sha: prepApply.binding.base_ref_sha,
      worktree_branch: prepApply.binding.worktree_branch,
      run_branch_sha: prepApply.binding.run_branch_sha,
      patch_sha256: prepApply.binding.patch_sha256,
      protocol_epoch: prepApply.binding.protocol_epoch,
    });
    assert.equal(applyRes.status, 200);
    const applyJson = (await applyRes.json()) as { applied: boolean; result: { branch: string } };
    assert.equal(applyJson.applied, true);
    assert.equal(applyJson.result.branch, `mlstack/apply-${cand.id}`);

    const currentMainHead = execFileSync('git', ['rev-parse', 'main'], { cwd: dir, encoding: 'utf8' }).trim();
    assert.equal(currentMainHead, mainHead, 'main branch must remain completely untouched after Apply Change');
  } finally {
    await handle.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Sprint 11: live SSE stream tails SQLite WAL events and interactive mock ACP enforces mode permissions', async () => {
  const { dir } = setupSampleRepo();
  const store = new Store(dir);
  const study = createStudy(store, 'SSE Study', 'Test live streaming');

  const handle = await createWorkbenchServer({
    projectRoot: dir,
    port: 0,
    mockAcp: true,
    ssePollIntervalMs: 60,
  });

  try {
    // Open SSE stream and collect frames until we observe connected + mlstack + chat_event
    const sseAbort = new AbortController();
    const ssePromise = (async () => {
      const res = await fetch(`${handle.url}/api/events/stream?since=0`, { signal: sseAbort.signal });
      assert.equal(res.status, 200);
      assert.ok((res.headers.get('content-type') ?? '').includes('text/event-stream'));
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          if (
            buffer.includes('event: connected') &&
            buffer.includes('event: mlstack') &&
            buffer.includes('study.steered') &&
            buffer.includes('event: chat_event')
          ) {
            sseAbort.abort();
            break;
          }
        }
      } catch {
        /* aborted cleanly */
      }
      return buffer;
    })();

    // Give SSE a brief moment to connect, then trigger a ledger event + interactive chat turn
    await new Promise(res => setTimeout(res, 120));

    const steerRes = await fetch(`${handle.url}/api/studies/${study.id}/steer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MLStack-Token': handle.token },
      body: JSON.stringify({ note: 'SSE test steering note' }),
    });
    assert.equal(steerRes.status, 200);

    // Interactive chat in discuss mode asking to edit -> host permission denial event emitted
    const chatRes = await fetch(`${handle.url}/api/chat/turn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MLStack-Token': handle.token },
      body: JSON.stringify({
        prompt: 'Please edit train.py and run it',
        mode: 'discuss',
        study_id: study.id,
      }),
    });
    assert.equal(chatRes.status, 200);
    const chatJson = (await chatRes.json()) as {
      acp_mode: string;
      mode: string;
      events: Array<{ type: string; allowed?: boolean }>;
    };
    assert.equal(chatJson.acp_mode, 'mock');
    assert.equal(chatJson.mode, 'discuss');
    assert.ok(
      chatJson.events.some(e => e.type === 'permission' && e.allowed === false),
      'discuss mode must emit a host-enforced permission denial event',
    );

    // Wait up to 4s for SSE buffer to receive all events
    const sseText = await Promise.race([
      ssePromise,
      new Promise<string>((_, rej) => setTimeout(() => { sseAbort.abort(); rej(new Error('SSE timeout')); }, 4000)),
    ]);
    assert.ok(sseText.includes('event: connected'));
    assert.ok(sseText.includes('study.steered'));
    assert.ok(sseText.includes('event: chat_event'));
  } finally {
    await handle.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Sprint 11: mlctl ui launches workbench via registered extension', async () => {
  const { dir } = setupSampleRepo();
  try {
    const res = await runMlctl(['ui', '--port', '0', '--mock-acp', '--project', dir], {
      extensions: {
        launchWorkbenchUi: opts => startWorkbenchUi({ ...opts, noWait: true }),
      },
    });
    assert.equal(res.code, 0);
    const out = res.output as { url: string; host: string; acp_mode: string };
    assert.equal(out.host, '127.0.0.1');
    assert.equal(out.acp_mode, 'mock');
    assert.ok(out.url.startsWith('http://127.0.0.1:'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
