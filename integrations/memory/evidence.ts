import { createHash } from 'node:crypto';
import type { Run, Study, Store } from '@mlstack/engine';
import { evaluationRole, resolveEvidenceProvenance, resolveJobKind, type EvidenceCandidate } from '@mlstack/contracts';
import { verifiedSearchRun, metricPoints } from '@mlstack/engine';

const MAX_TEXT_CHARS = 2000;
const MAX_CONDITIONS_CHARS = 500;
const MAX_TITLE_CHARS = 200;
const MAX_HYPOTHESIS_CHARS = 1000;
const MAX_STALE_REASONS = 8;
const MAX_CANDIDATES = 200;
const MAX_RUNS_PER_STUDY = 500;

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

function bounded(text: string, max: number): string {
  const clean = text.replace(/[\p{Cc}\p{Cf}\\]/gu, ' ').replace(/\s+/g, ' ').trim();
  return clean.length <= max ? clean : clean.slice(0, max - 1) + '…';
}

interface Fingerprints {
  dataset: string | null;
  protocol: string | null;
  environment: string | null;
}

function computeFingerprints(run: Run): Fingerprints {
  const { spec } = run;
  const { protocol } = spec;
  const dataset = protocol.dataset ? sha256(JSON.stringify([protocol.dataset, spec.split_digest ?? null])) : null;
  const protocolFp = protocol.split && protocol.evaluation
    ? sha256(JSON.stringify([protocol.split, protocol.evaluation, spec.metric, spec.direction])) : null;
  const environment = run.provenance?.platform ? sha256(run.provenance.platform) : null;
  return { dataset, protocol: protocolFp, environment };
}

function describeConditions(run: Run): string {
  const { spec } = run;
  const { protocol } = spec;
  const parts: string[] = [];
  if (protocol.dataset) parts.push(`dataset=${bounded(protocol.dataset, 80)}`);
  if (protocol.split) parts.push(`split=${bounded(protocol.split, 80)}`);
  if (protocol.evaluation) parts.push(`eval=${bounded(protocol.evaluation, 80)}`);
  parts.push(`metric=${bounded(spec.metric, 80)}`);
  parts.push(`direction=${spec.direction}`);
  if (spec.seed !== undefined) parts.push(`seed=${spec.seed}`);
  if (spec.split_digest) parts.push(`split_digest=${spec.split_digest.slice(0, 12)}…`);
  if (run.provenance?.source_digest) parts.push(`source=${run.provenance.source_digest.slice(0, 12)}…`);
  if (run.provenance?.platform) parts.push(`platform=${bounded(run.provenance.platform, 40)}`);
  return bounded(parts.join(' '), MAX_CONDITIONS_CHARS);
}

function isEligible(run: Run): boolean {
  if (run.kind !== 'managed') return false;
  const provenance = resolveEvidenceProvenance(run);
  if (provenance === 'reported' || provenance === 'imported') return false;
  if (evaluationRole(run.spec) !== 'validation') return false;
  if (resolveJobKind(run.spec) === 'eval') return false;
  return true;
}

function verifiedPrimaryMetric(store: Store, run: Run, study: Study): number | null {
  if (!verifiedSearchRun(run, study.config?.startup_check?.enabled)) return null;
  if (!run.metrics_evidence) return null;
  try {
    const points = metricPoints(store, run)
      .filter(p => p.name === run.spec.metric)
      .sort((a, b) => a.step - b.step);
    const final = points.at(-1)?.value;
    return typeof final === 'number' && Number.isFinite(final) ? final : null;
  } catch {
    return null;
  }
}

function context(store: Store, study: Study) {
  let latest = store.runsForStudy(study.id).reverse().find(run =>
    isEligible(run) && (run.protocol_epoch ?? 1) === (study.protocol_epoch ?? 1) &&
    (run.status === 'completed' || run.status === 'failed'));
  // Newly created autonomous studies can inherit a baseline before their first turn.
  if (!latest && study.root_run_id) {
    try {
      const baseline = store.run(study.root_run_id);
      if (isEligible(baseline) && verifiedSearchRun(baseline) &&
          (baseline.protocol_epoch ?? 1) === (study.protocol_epoch ?? 1)) latest = baseline;
    } catch { /* Missing baseline leaves the comparison unknown. */ }
  }
  return { study, current: latest && computeFingerprints(latest) };
}

function driftReasons(run: Run, study: Study, origin: Fingerprints, target: ReturnType<typeof context>): string[] {
  const reasons = new Set<string>();
  if ((run.protocol_epoch ?? 1) !== (study.protocol_epoch ?? 1)) reasons.add('Protocol epoch changed');
  const config = target.study.config;
  const protocol = config?.protocol;
  if (protocol?.dataset && protocol.dataset !== run.spec.protocol.dataset) reasons.add('dataset_drift');
  if ((protocol?.split && protocol.split !== run.spec.protocol.split) ||
      (protocol?.evaluation && protocol.evaluation !== run.spec.protocol.evaluation) ||
      (config?.metric && config.metric !== run.spec.metric) ||
      (config?.direction && config.direction !== run.spec.direction)) reasons.add('protocol_drift');
  for (const key of ['dataset', 'protocol', 'environment'] as const) {
    const current = target.current?.[key];
    if (!current || !origin[key]) reasons.add('Unknown ' + key);
    else if (origin[key] !== current) reasons.add(key + '_drift');
  }
  return [...reasons].slice(0, MAX_STALE_REASONS);
}

function extractCandidate(
  store: Store,
  run: Run,
  study: Study,
  target: ReturnType<typeof context>,
): EvidenceCandidate | null {
  if (!isEligible(run)) return null;

  const hypothesis = bounded(typeof run.annotations?.hypothesis === 'string' ? run.annotations.hypothesis : study.hypothesis, MAX_HYPOTHESIS_CHARS);
  const fingerprints = computeFingerprints(run);
  const conditions = describeConditions(run);
  const staleReasons = driftReasons(run, study, fingerprints, target);

  const metric = verifiedPrimaryMetric(store, run, study);
  const isObservation = metric !== null;
  const isFailure = !isObservation && run.status === 'failed';

  if (!isObservation && !isFailure) return null;

  const outcome: 'observation' | 'failure' = isObservation ? 'observation' : 'failure';
  const seed = run.spec.seed;

  let text: string;
  if (isObservation) {
    const seedPart = seed !== undefined ? ` Seed: ${seed}.` : ' Seed: not recorded.';
    text = bounded(
      `Hypothesis: ${hypothesis} Verified ${run.spec.metric}=${metric} (${run.spec.direction}).${seedPart}`,
      MAX_TEXT_CHARS,
    );
  } else {
    text = bounded(
      `Hypothesis: ${hypothesis} Execution/setup failure before a verified validation metric was produced. No metric or negative inference is recorded.`,
      MAX_TEXT_CHARS,
    );
  }

  const title = bounded(`${study.title} — ${run.spec.name}`, MAX_TITLE_CHARS);

  const digestPayload = JSON.stringify({
    runId: run.id,
    studyId: run.study_id,
    outcome, title, text, conditions, epoch: run.protocol_epoch ?? 1,
    source: run.provenance?.source_digest, evidence: run.metrics_evidence?.sha256,
    metric: isObservation ? run.spec.metric : null,
    value: isObservation ? metric : null,
    seed: seed ?? null,
    dataset: fingerprints.dataset,
    protocol: fingerprints.protocol,
    environment: fingerprints.environment,
  });

  return {
    runId: run.id,
    studyId: run.study_id,
    title,
    text,
    outcome,
    staleReasons,
    conditions,
    digest: sha256(digestPayload),
  };
}

/**
 * Pure bounded extractor for project-wide managed validation findings across studies.
 *
 * Reads only from the Store ledger. Returns eligible evidence candidates from all
 * studies, comparing each candidate's dataset/protocol/environment fingerprints
 * against the currently selected study and flagging drift explicitly. Unknown
 * fingerprints are never assumed to match. No protected (holdout/test) scores,
 * no imported/reported results, no sensitive paths, logs, or raw annotations.
 */
export function evidenceCandidates(store: Store, studyId: string): EvidenceCandidate[] {
  const studies = store.list<Study>('studies');
  const currentStudy = studies.find(s => s.id === studyId);
  if (!currentStudy) return [];

  const target = context(store, currentStudy);
  const candidates: EvidenceCandidate[] = [];

  const sortedStudies = [...studies].sort((a, b) => {
    if (a.id === studyId) return -1;
    if (b.id === studyId) return 1;
    return b.created_at.localeCompare(a.created_at);
  });

  for (const study of sortedStudies) {
    if (candidates.length >= MAX_CANDIDATES) break;
    const runs = store.runsForStudy(study.id)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, MAX_RUNS_PER_STUDY);
    for (const run of runs) {
      if (candidates.length >= MAX_CANDIDATES) break;
      const candidate = extractCandidate(store, run, study, target);
      if (candidate) candidates.push(candidate);
    }
  }

  return candidates;
}

// Saved references must remain verifiable even after they age out of suggestions.
export function resolveEvidence(store: Store, studyId: string, ids: Set<string>): EvidenceCandidate[] {
  if (!ids.size) return [];
  const target = context(store, store.study(studyId));
  const resolved: EvidenceCandidate[] = [];
  for (const id of ids) {
    try {
      const run = store.run(id);
      const candidate = extractCandidate(store, run, store.study(run.study_id), target);
      if (candidate) resolved.push(candidate);
    } catch { /* Missing or unreadable sources produce a stale card. */ }
  }
  return resolved;
}
