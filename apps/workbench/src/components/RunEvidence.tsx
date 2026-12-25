import React from 'react';
import { Tabs } from '@base-ui/react/tabs';
import type { ResolvedRunEvidenceView } from '../state.js';
import { DiffView } from './DiffView.js';
import { EmptyState } from './ui/PanelState.js';

export type RunEvidenceTab = 'metrics' | 'logs' | 'diff';

export interface RunEvidenceProps {
  header?: React.ReactNode;
  runName?: string;
  parentName?: string;
  runId: string;
  tab: RunEvidenceTab;
  evidence: ResolvedRunEvidenceView;
  metrics: React.ReactNode;
  theme?: 'dark' | 'light';
  diffAgainst?: 'parent' | 'base';
  onDiffAgainstChange?: (against: 'parent' | 'base') => void;
  onTabChange: (tab: RunEvidenceTab) => void;
  onRefresh: () => void;
  onLoadFullDiff?: () => void;
  fullDiffRequested?: boolean;
}

export function RunEvidence({
  header,
  runName,
  parentName,
  runId,
  tab,
  evidence,
  metrics,
  theme,
  diffAgainst = 'parent',
  onDiffAgainstChange,
  onTabChange,
  onRefresh,
  onLoadFullDiff,
  fullDiffRequested = false,
}: RunEvidenceProps) {
  const diff = evidence.diff?.run_id === runId ? evidence.diff : null;
  const logs = evidence.logs?.run_id === runId ? evidence.logs : null;
  const activeAgainst = diff?.against ?? diffAgainst;
  const canToggleBase = Boolean(onDiffAgainstChange && (diff?.can_diff_base || activeAgainst === 'base'));

  function unavailable(kind: 'diff' | 'logs', error: string | null) {
    const description = kind === 'diff'
      ? 'This run may be external, baseline-only, or still initializing its worktree diff.'
      : 'Logs appear once the detached worker starts writing output.';
    return (
      <EmptyState
        title={error ? `Failed to load ${kind} for ${runId}: ${error}` :
          `No ${kind === 'diff' ? 'diff evidence' : kind} available for ${runId}`}
        description={error ? 'Check the daemon connection and retry.' : description}
        action={<button type="button" className="btn-compact" onClick={onRefresh}>{error ? 'Retry' : 'Refresh'} {kind}</button>}
      />
    );
  }

  return (
    <Tabs.Root value={tab} onValueChange={next => {
      if (next === 'metrics' || next === 'logs' || next === 'diff') onTabChange(next);
    }}>
      <div className="run-heading">
        {header}
        <Tabs.List className="tabs" aria-label="Selected run evidence">
          <Tabs.Tab value="metrics" className={`tab-btn ${tab === 'metrics' ? 'active' : ''}`}>Metrics</Tabs.Tab>
          <Tabs.Tab value="logs" className={`tab-btn ${tab === 'logs' ? 'active' : ''}`}>Logs</Tabs.Tab>
          <Tabs.Tab value="diff" className={`tab-btn ${tab === 'diff' ? 'active' : ''}`}>Diff</Tabs.Tab>
        </Tabs.List>
      </div>
      <Tabs.Panel value="metrics" keepMounted>{metrics}</Tabs.Panel>
      {tab === 'logs' && <Tabs.Panel value="logs">
        {evidence.loading ? <p className="muted" role="status">Loading logs for {runId}…</p> :
          evidence.logsError || !logs ? unavailable('logs', evidence.logsError) : (
            <>
              <button type="button" className="btn-compact" onClick={onRefresh}>Refresh logs</button>
              {(['stdout', 'stderr', 'supervisor'] as const).map(stream => {
                const log = logs[stream];
                if (!log || (stream === 'supervisor' && !log.text && !log.error)) return null;
                const bytes = log.bytes ?? log.size_bytes;
                return (
                  <div key={stream}>
                    <div className="muted" style={{ marginBlock: 4 }}>
                      {stream} (tail) · {runId}
                      {log.truncated ? ' · truncated' : ''}
                      {bytes !== undefined ? ` · ${bytes} B` : ''}
                    </div>
                    <pre className="diff-box">{log.error ? `Log unavailable: ${log.error}` : log.text || '(empty)'}</pre>
                  </div>
                );
              })}
            </>
          )}
      </Tabs.Panel>}
      {tab === 'diff' && <Tabs.Panel value="diff">
        {evidence.loading && !diff ? <p className="muted" role="status">Loading evidence diff for {runId}…</p> :
          !diff ? unavailable('diff', evidence.diffError) : (
            <>
              <div className="row" style={{ marginBottom: 10, justifyContent: 'space-between', flexWrap: 'wrap' }}>
                <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                  <strong>
                    {runName ?? runId}
                    {activeAgainst === 'base'
                      ? ' compared with study base'
                      : diff.parent_run_id && ` compared with ${parentName ?? diff.parent_run_id}`}
                  </strong>
                  <span className="mono muted">run: {runId}</span>
                  {activeAgainst === 'base' && diff.base_ref && <span className="mono muted">base: {diff.base_ref}</span>}
                  {activeAgainst !== 'base' && diff.parent_run_id && <span className="mono muted">parent: {diff.parent_run_id}</span>}
                  {diff.worktree_branch && <span className="mono muted">{diff.worktree_branch}</span>}
                  {(diff.mutable_diff || diff.diff_stats) && (() => {
                    const stats = diff.mutable_diff ?? diff.diff_stats!;
                    return (
                      <span className="muted mono">
                        {stats.files_changed} {stats.files_changed === 1 ? 'file' : 'files'} (+{stats.lines_added}/-{stats.lines_removed})
                        {diff.mutable_diff?.mutable_paths_only ? ' · mutable paths' : ''}
                      </span>
                    );
                  })()}
                </div>
                <div className="row" style={{ gap: 6 }}>
                  {canToggleBase && (
                    <span className="chart-ctrl-group" role="group" aria-label="Diff base selector">
                      <button
                        type="button"
                        className={`seg-btn${activeAgainst !== 'base' ? ' active' : ''}`}
                        aria-pressed={activeAgainst !== 'base'}
                        disabled={evidence.loading}
                        onClick={() => onDiffAgainstChange?.('parent')}
                      >
                        vs parent
                      </button>
                      <button
                        type="button"
                        className={`seg-btn${activeAgainst === 'base' ? ' active' : ''}`}
                        aria-pressed={activeAgainst === 'base'}
                        disabled={evidence.loading}
                        onClick={() => onDiffAgainstChange?.('base')}
                      >
                        vs study base
                      </button>
                    </span>
                  )}
                  <button type="button" className="btn-compact" onClick={onRefresh} disabled={evidence.loading}>Refresh diff</button>
                </div>
              </div>
              {evidence.diffError && (
                <div className="check-item" role="alert" style={{ marginBottom: 8 }}>
                  <span className="badge badge-danger">full diff failed</span>
                  <span className="muted">{evidence.diffError} (showing cached preview)</span>
                  {onLoadFullDiff && (
                    <button type="button" className="btn-ghost btn-compact" onClick={onLoadFullDiff} disabled={evidence.loading}>
                      Retry full patch
                    </button>
                  )}
                </div>
              )}
              {diff.patch_truncated && (
                <div className="check-item" style={{ marginBottom: 8 }}>
                  <span className="badge badge-warn">patch truncated</span>
                  <span className="muted">
                    {diff.patch_bytes && diff.patch_returned_bytes
                      ? `Showing ${diff.patch_returned_bytes.toLocaleString()} of ${diff.patch_bytes.toLocaleString()} bytes.`
                      : 'Large diff preview was truncated.'}
                    {fullDiffRequested
                      ? ` Exceeds Workbench cap — run \`mlctl diff ${runId} --full\` locally for the complete patch.`
                      : ''}
                  </span>
                  {onLoadFullDiff && !fullDiffRequested && (
                    <button type="button" className="btn-ghost btn-compact" onClick={onLoadFullDiff} disabled={evidence.loading}>
                      {evidence.loading ? 'Loading full patch…' : 'Load full patch'}
                    </button>
                  )}
                </div>
              )}
              {diff.patch ? <DiffView patch={diff.patch} theme={theme} label={`Diff for ${runId}`} /> : (
                <div className="empty-diff-note">
                  <pre className="diff-box">
                    {diff.diff_error
                      ? `(${diff.diff_error})`
                      : (diff.mutable_diff?.files_changed ?? diff.diff_stats?.files_changed ?? 0) > 0
                        ? '(Patch text unavailable for this run)'
                        : activeAgainst === 'base'
                          ? '(No code changes recorded against study base)'
                          : '(No code changes recorded for this run)'}
                  </pre>
                  {canToggleBase && activeAgainst !== 'base' && (
                    <div className="row" style={{ marginTop: 8 }}>
                      <span className="muted">Replicate runs often inherit code from their parent.</span>
                      <button
                        type="button"
                        className="btn-compact"
                        disabled={evidence.loading}
                        onClick={() => onDiffAgainstChange?.('base')}
                      >
                        View diff vs study base
                      </button>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
      </Tabs.Panel>}
    </Tabs.Root>
  );
}
