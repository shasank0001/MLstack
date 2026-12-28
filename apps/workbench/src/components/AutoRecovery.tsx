import { useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import type { LiveAutoModeStatus, RecoverySummary } from '../types.js';
import { Copy } from './ui/Copy.js';
import { ConfirmModal } from './ConfirmModal.js';

const issueLabels = {
  unresolved: 'Worker identity unknown. Inspect logs before running anything again.',
  stalled: 'Supervisor heartbeat is overdue. The slot stays reserved.',
  prepared: 'Approved allocation with no job.',
  finalization: 'Process exited before recording finished.',
};

const headings = {
  interrupted: 'Attempt interrupted',
  unverified: 'Could not verify saved progress',
  invalid: 'Unreadable attempt record',
  external: 'Another coordinator is attached',
  superseded: 'Study changed since interruption',
  attached: 'Check managed jobs', none: 'Check managed jobs', stopped: 'Check managed jobs',
};

export function AutoRecovery({ summary, status, project, ready, busy, onReconcile, onRecover, onInspect }: {
  summary: RecoverySummary;
  status: LiveAutoModeStatus;
  project: string;
  ready: boolean;
  busy: boolean;
  onReconcile?: (ids: string[]) => Promise<void>;
  onRecover?: (attemptId: string, revision: string) => Promise<void>;
  onInspect?: (id: string, logs: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const { state, attempt_id, review, issues, issue_count, updated_at } = summary;
  const unfinished = issues.filter(issue => issue.kind === 'finalization').map(issue => issue.run_id);
  const progress = status.progress;
  if (!issue_count && ['attached', 'none', 'stopped'].includes(state)) return null;
  const interrupted = state === 'interrupted' && !status.loop_active;
  const model = progress?.phase === 'model';
  const remaining = progress ? progress.turn_limit - progress.turns_started : 0;
  const showReview = interrupted && attempt_id && progress && review && onRecover;
  return <section className="auto-recovery" aria-label="Auto Mode recovery">
    <div className="row">
      <AlertTriangle size={16} aria-hidden="true" />
      <strong>{headings[state]}</strong>
      {updated_at && !status.loop_active && <time dateTime={updated_at}>{new Date(updated_at).toLocaleString()}</time>}
    </div>
    {state === 'external' && <p>Follow the study in the session that controls it. This window can inspect jobs.</p>}
    {state === 'invalid' && <p>Inspect the study ledger before scheduling more work.</p>}
    {state === 'superseded' && <p>The earlier approval or workflow changed. The old attempt cannot be recovered.</p>}
    {state === 'unverified' && <p>Check the original private registry and study ledger. Recovery is unavailable here.</p>}
    {interrupted && <p>{model ? 'The last agent call has no verified outcome. Recovery will not repeat it.'
      : 'Recovery uses the original agent and remaining limits. Starting fresh replaces this attempt.'}</p>}
    {!!issues.length && <ul>{issues.map(issue => <li key={issue.run_id}>
      {onInspect ? <button className="btn-ghost btn-compact mono" type="button"
        onClick={() => onInspect(issue.run_id, issue.kind !== 'prepared')}>{issue.run_id}</button> : <code>{issue.run_id}</code>}
      <span>{issueLabels[issue.kind]}</span>
    </li>)}</ul>}
    {issue_count > issues.length && <small>Showing {issues.length} of {issue_count} issues. Inspect Runs for the complete history.</small>}
    {!!unfinished.length && <ProjectReconciliation key={JSON.stringify([project, unfinished])}
      project={project} ids={unfinished} busy={busy} onReconcile={onReconcile}/>}
    {showReview ? <>
      <button type="button" className="btn-primary" disabled={busy || !ready}
        onClick={() => setOpen(true)}>Review recovery</button>
      {!ready && <small>Resolve study readiness checks before recovery.</small>}
      <ConfirmModal open={open} title="Recover this attempt?"
        description={model
          ? 'The coordinator will observe existing work and close the attempt. It will not repeat the interrupted call or start new jobs.'
          : 'The coordinator can launch approved work and use remaining turns under the original contract. Existing jobs continue independently.'}
        details={[
          project, `Study ${status.study_id} · ${attempt_id}`,
          [review.provider, review.model ?? 'Provider default model', review.effort ?? 'Default effort'].join(' · '),
          `${progress.turns_started} of ${progress.turn_limit} turns started${model ? '' : ' · ' + remaining + (remaining === 1 ? ' turn' : ' turns') + ' remaining'}`,
          `${progress.retry_count} of ${progress.retry_limit} retries used · ${review.turn_timeout_sec} seconds per turn`,
          [
            review.wait_on_pause ? 'Wait on pause' : 'Stop on pause',
            review.search_strategy === 'none' ? 'Search guidance disabled' : 'Branch-aware search guidance',
            typeof review.max_stagnation === 'number' ? `Stop after ${review.max_stagnation} stagnant runs` : null,
          ].filter(Boolean).join(' · '),
        ]}
        busy={busy} confirmDisabled={!ready} confirmLabel="Recover attempt"
        onCancel={() => setOpen(false)} onConfirm={() => { setOpen(false); void onRecover(attempt_id, review.revision); }}>
        {review.pending_count > 0 && <div className="recovery-prepared">
          <strong>Prepared training jobs that may launch immediately ({review.pending_count})</strong>
          <ul>{review.pending_run_ids.map(id => <li key={id}><code>{id}</code></li>)}</ul>
          {review.pending_run_ids.length < review.pending_count && <p>Showing the first {review.pending_run_ids.length}.</p>}
        </div>}
      </ConfirmModal>
    </> : interrupted && <small>Check readiness and use Desktop with the original private registry to review recovery.</small>}
  </section>;
}

function ProjectReconciliation({ project, ids, busy, onReconcile }: {
  project: string;
  ids: string[];
  busy: boolean;
  onReconcile?: (ids: string[]) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  return <>
    <p>Reconciliation checks all studies in this project. It can finish recording exited runs,
      apply configured promotion and pruning rules, and send pending telemetry. Expired publications
      are marked as errors. Training is never restarted.</p>
    <div className="row">
      {onReconcile && <button type="button" disabled={busy} onClick={() => setOpen(true)}>Review reconciliation</button>}
      <span>From the project folder</span>
      <code>mlctl reconcile</code>
      <Copy text="mlctl reconcile" label="Copy reconciliation command" className="btn-compact" />
    </div>
    {onReconcile && <ConfirmModal open={open} title="Reconcile all studies in this project?"
      description="This checks every managed job, including jobs outside this list. It can capture artifacts, promote candidates, prune retained data and publish telemetry according to project settings. Expired publications are marked as errors without retrying. Training will not restart."
      details={[project, 'Unfinished runs shown here', ...ids]} variant="warn" busy={busy}
      confirmLabel="Reconcile project" onCancel={() => setOpen(false)}
      onConfirm={() => { setOpen(false); void onReconcile(ids); }} />}
  </>;
}
