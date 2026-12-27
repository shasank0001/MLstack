import { useRef, useState } from 'react';
import { getDesktopBridge } from '../notifications.js';
import type { PreparedLaunch, RunListItem } from '../types.js';
import { ConfirmModal } from './ConfirmModal.js';

interface RunLaunchProps {
  projectId: string;
  projectRoot: string | null;
  run: RunListItem;
  inline?: boolean;
  busy: boolean;
  prepare: () => Promise<PreparedLaunch | null>;
  dismiss: (prepared: PreparedLaunch, outcome: 'cancelled' | 'refused') => Promise<void>;
  launch: (prepared: PreparedLaunch) => Promise<void>;
}

// Show invisible and bidirectional characters explicitly in the approval text.
function reviewText(value: unknown) {
  return JSON.stringify(value, null, 2).replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu, c =>
    c.split('').map(unit => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0')).join(''));
}

export function LaunchDetails({ binding }: Pick<PreparedLaunch, 'binding'>) {
  const { command, name, timeout_seconds, ...other } = binding.spec;
  return <div className="launch-details">
    <dl>
      <dt>Run</dt><dd>{reviewText(name)} · {reviewText(binding.run_id)}</dd>
      <dt>Study</dt><dd>{reviewText(binding.study_title)} · epoch {binding.protocol_epoch}</dd>
      <dt>Project</dt><dd>{reviewText(binding.project_root)}</dd>
      <dt>Timeout</dt><dd>{timeout_seconds} seconds</dd>
    </dl>
    <strong>Executable and arguments</strong>
    <ol start={0} className="launch-argv">
      {command.map((arg, i) => <li key={i}><code>{reviewText(arg)}</code></li>)}
    </ol>
    <details>
      <summary>Source files ({binding.source_files.length})</summary>
      <pre>{reviewText(binding.source_files)}</pre>
    </details>
    <dl><dt>Source digest</dt><dd>{binding.source_digest}</dd></dl>
    <strong>Other run settings</strong>
    <pre>{reviewText(other)}</pre>
  </div>;
}

export function RunLaunch({ projectId, projectRoot, run, inline, busy, prepare, dismiss, launch }: RunLaunchProps) {
  const [prepared, setPrepared] = useState<PreparedLaunch | null>(null);
  const [preparing, setPreparing] = useState(false);
  const decided = useRef(false);
  if (!getDesktopBridge()?.getBootstrap) {
    return <p className="muted">Open this project in MLStack Desktop to review and launch {run.name}.</p>;
  }
  async function review() {
    setPreparing(true);
    try {
      const result = await prepare();
      decided.current = false;
      setPrepared(result);
    } finally { setPreparing(false); }
  }
  function decide(outcome: 'cancelled' | 'refused' | 'approved') {
    if (!prepared || decided.current || busy) return;
    decided.current = true;
    setPrepared(null);
    if (outcome === 'approved') void launch(prepared);
    else void dismiss(prepared, outcome);
  }
  const button = <button type="button" className="btn-primary" disabled={busy || preparing || !!prepared}
    onClick={() => void review()}>{preparing ? 'Preparing review…' : 'Review & launch'}</button>;
  return <>
    {inline ? button : <div className="run-action">
      <div><strong>{run.name}</strong><small>Proposed · Awaiting your approval</small></div>
      {button}
    </div>}
    {prepared && <ConfirmModal
      open title="Review one experiment run"
      description="Approval starts this job immediately. Close to review later, or decline to block this exact request for five minutes."
      review={{ kind: 'launch_run', prepared, projectId, projectRoot, studyId: run.study_id, runId: run.id, epoch: run.protocol_epoch }}
      busy={busy} confirmLabel="Approve & launch" variant="ok" cancelLabel="Close"
      secondaryAction={{ label: 'Decline', variant: 'danger', onClick: () => decide('refused') }}
      onCancel={() => decide('cancelled')}
      onConfirm={() => decide('approved')}
    >
      <LaunchDetails binding={prepared.binding} />
    </ConfirmModal>}
  </>;
}
