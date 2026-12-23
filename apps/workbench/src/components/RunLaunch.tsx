import { useState } from 'react';
import { getDesktopBridge } from '../notifications.js';
import type { PreparedLaunch, RunListItem } from '../types.js';
import { ConfirmModal } from './ConfirmModal.js';

interface RunLaunchProps {
  projectId: string;
  projectRoot: string | null;
  run: RunListItem;
  busy: boolean;
  prepare: () => Promise<PreparedLaunch | null>;
  discard: () => void;
  launch: (prepared: PreparedLaunch) => Promise<void>;
}

// Show invisible and bidirectional characters explicitly in the approval text.
function reviewText(value: unknown) {
  return JSON.stringify(value, null, 2).replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu, c =>
    c.split('').map(unit => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0')).join(''));
}

export function RunLaunch({ projectId, projectRoot, run, busy, prepare, discard, launch }: RunLaunchProps) {
  const [prepared, setPrepared] = useState<PreparedLaunch | null>(null);
  const [preparing, setPreparing] = useState(false);
  if (!getDesktopBridge()?.getBootstrap) {
    return <p className="muted">Open this project in MLStack Desktop to review and launch {run.name}.</p>;
  }
  async function review() {
    setPreparing(true);
    try { setPrepared(await prepare()); } finally { setPreparing(false); }
  }
  return <>
    <div className="run-action">
      <div><strong>{run.name}</strong><small>Proposed · Awaiting your approval</small></div>
      <button type="button" className="btn-primary" disabled={busy || preparing || !!prepared}
        onClick={() => void review()}>{preparing ? 'Preparing review…' : 'Review & launch'}</button>
    </div>
    {prepared && <ConfirmModal
      open title="Review one experiment run"
      description="Check the command, working directory and source digest. Approval starts this job immediately. Cancelling leaves it proposed."
      review={{ kind: 'launch_run', prepared, projectId, projectRoot, studyId: run.study_id, runId: run.id, epoch: run.protocol_epoch }}
      details={[
        reviewText(prepared.binding.project_root),
        reviewText(prepared.binding.study_title) + ' · ' + run.id,
        'Source digest ' + prepared.binding.source_digest,
      ]}
      codePreviewKind="plain" codePreview={reviewText(prepared.binding.spec)}
      busy={busy} confirmLabel="Approve & launch" variant="ok"
      onCancel={() => { setPrepared(null); discard(); }}
      onConfirm={() => { setPrepared(null); void launch(prepared); }}
    >
      <details>
        <summary>Files covered by the source digest ({prepared.binding.source_files.length})</summary>
        <pre className="diff-box">{reviewText(prepared.binding.source_files)}</pre>
      </details>
    </ConfirmModal>}
  </>;
}
