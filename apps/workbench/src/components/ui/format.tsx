import React from 'react';

const FLAG_LABELS: Record<string, string> = {
  has_error_slices: 'Error slices',
  nan_inf: 'NaN/Inf detected',
  loss_diverging: 'Loss diverging',
  loss_plateau: 'Loss plateau',
  plateau: 'Plateau',
  diverged: 'Diverged',
  oom: 'Out of memory',
  high_variance: 'High variance',
  underfitting: 'Underfitting',
  overfitting: 'Overfitting',
  eval_budget_mismatch: 'Budget differs',
  label_matched_budget_differs: 'Labels match, budgets differ',
  label_matched_unpaired: 'Labels match, seeds unpaired',
  strict_matched: 'Directly comparable',
  protocol_mismatch: 'Protocol mismatch',
};

const HEALTHY_DEFAULT_FLAGS = new Set(['loss_decreasing']);

/** Humanize an engine flag or enum token to calm sentence case. Returns null for healthy defaults that should stay quiet. */
export function humanizeFlag(raw: string): string | null {
  if (HEALTHY_DEFAULT_FLAGS.has(raw)) return null;
  if (FLAG_LABELS[raw]) return FLAG_LABELS[raw]!;
  const cleaned = raw.replaceAll('_', ' ').trim();
  if (!cleaned) return null;
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

/** Format a comparability tier cleanly for prose display. */
export function humanizeComparability(tier: string | null | undefined): string {
  if (!tier) return '';
  if (FLAG_LABELS[tier]) return FLAG_LABELS[tier]!;
  const cleaned = tier.replaceAll('_', ' ').trim();
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

/** Humanize a metric identifier for headings/prose while leaving raw keys intact where mono is appropriate. */
export function humanizeMetricLabel(metric: string): string {
  return metric.replaceAll('_', ' ');
}

/** Format a numeric metric with uniform tabular precision. */
export function formatMetricFixed(v: number | null | undefined, digits = 4): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const abs = Math.abs(v);
  if (abs === 0) return (0).toFixed(digits);
  if (abs >= 1000) return v.toFixed(1);
  if (abs >= 100) return v.toFixed(2);
  return v.toFixed(digits);
}

export type StatusTone = 'ok' | 'warn' | 'danger' | 'accent' | 'neutral';

export function statusToneFor(status: string | undefined): StatusTone {
  switch (status) {
    case 'completed':
    case 'complete':
    case 'synced':
    case 'comparable':
    case 'exited':
    case 'pass':
    case 'ready':
    case 'active_ok':
      return 'ok';
    case 'active':
    case 'running':
    case 'starting':
    case 'queued':
      return 'accent';
    case 'failed':
    case 'error':
    case 'fail':
    case 'blocked':
    case 'terminated':
    case 'not_directly_comparable':
      return 'danger';
    case 'cancelled':
    case 'paused':
    case 'warn':
    case 'partially_ready':
    case 'paused_awaiting_approval':
    case 'unreconciled':
      return 'warn';
    default:
      return 'neutral';
  }
}

export function statusGlyphFor(tone: StatusTone): string {
  switch (tone) {
    case 'ok':
    case 'accent':
      return '●';
    case 'warn':
      return '▲';
    case 'danger':
      return '■';
    default:
      return '○';
  }
}

export interface EvidenceChecks {
  sameEpoch: boolean;
  matchedSeeds: boolean;
  ciExcludesZero: boolean;
  significantP: boolean;
}

/**
 * MLStack signature detail: 4-segment evidence meter (`▮▮▮▯`) encoding how much statistical & protocol rigor backs a claim.
 * Segments: same protocol epoch · matched/replicated seeds · 95% CI excludes zero · permutation p < 0.05.
 */
export const EvidenceTicks: React.FC<{
  checks: EvidenceChecks;
  className?: string;
}> = ({ checks, className = '' }) => {
  const segments: Array<{ label: string; met: boolean }> = [
    { label: 'Same protocol epoch', met: checks.sameEpoch },
    { label: 'Paired replicates', met: checks.matchedSeeds },
    { label: '95% CI excludes zero', met: checks.ciExcludesZero },
    { label: 'Permutation p < 0.05', met: checks.significantP },
  ];
  const score = segments.filter(s => s.met).length;
  const tooltip = `Evidence rigor (${score}/4): ${segments.map(s => `${s.met ? '✓' : '·'} ${s.label}`).join(' · ')}`;
  return (
    <span
      className={`evidence-ticks mono${className ? ` ${className}` : ''}`}
      title={tooltip}
      aria-label={tooltip}
    >
      {segments.map((seg, i) => (
        <span
          key={i}
          className={`evidence-tick ${seg.met ? 'evidence-tick-met' : 'evidence-tick-unmet'}`}
          aria-hidden="true"
        />
      ))}
    </span>
  );
};
