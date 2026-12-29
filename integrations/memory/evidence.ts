import { createHash } from 'node:crypto';
import type { Store } from '@mlstack/engine';
import type { Run, Study } from '@mlstack/engine';
import { evaluationRole, resolveEvidenceProvenance, resolveJobKind } from '@mlstack/contracts';
import { evidenceState, metricPoints } from '@mlstack/engine';

export interface EvidenceCandidate {
  runId: string;
  studyId: string;
  title: string;
  text: string;
  outcome: 'observation' | 'failure';
  staleReasons: string[];
  conditions: string;
  digest: string;
}

const MAX_TEXT_CHARS = 2000;
const MAX_CONDITIONS_CHARS = 500;
const MAX_TITLE_CHARS = 200;
const MAX_HYPOTHESIS_CHARS = 1000;
const MAX_STALE_REASONS = 8;
const MAX_CANDIDATES = 200;
const MAX_RUNS_PER_STUDY = 500;

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

function bounded(text: string, max: number): string {
  const clean = text.replace(/[\0\\]/g, ' ').replace(/\s+/g, ' ').trim();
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
  const datasetParts = [protocol.dataset ?? '', spec.split_digest ?? ''].filter(Boolean);
  const dataset = datasetParts.length > 0 ? sha256(JSON.stringify(datasetParts)) : null;
  const protocolFp = sha256(JSON.stringify([
    protocol.dataset ?? '',
    protocol.split ?? '',
    protocol.evaluation ?? '',
    spec.metric,
    spec.direction,
    spec.split_role ?? '',
  ]));
  const envParts = [run.provenance?.source_digest ?? '', run.provenance?.platform ?? ''].filter(Boolean);
  const environment = envParts.length > 0 ? sha256(JSON.stringify(envParts)) : null;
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

function verifiedPrimaryMetric(store: Store, run: Run): number | null {
  if (run.status !== 'completed' || run.ingestion !== 'complete') return null;
  if (!run.metrics_evidence) return null;
  if (evidenceState(store, run.metrics_evidence) !== 'verified') return null;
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

function studyFingerprints(store: Store, studyId: string): Fingerprints {
  const runs = store.runsForStudy(studyId)
    .filter(isEligible)
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  for (const run of runs) {
    const fp = computeFingerprints(run);
    if (fp.dataset !== null || fp.environment !== null) return fp;
  }
  return { dataset: null, protocol: null, environment: null };
}

function driftReasons(origin: Fingerprints, current: Fingerprints, sameStudy: boolean): string[] {
  if (sameStudy) return [];
  const reasons: string[] = [];
  const compare = (label: string, a: string | null, b: string | null) => {
    if (a === null || b === null) return; // unknown: do not assume match or mismatch
    if (a !== b) reasons.push(`${label}_drift`);
  };
  compare('dataset', origin.dataset, current.dataset);
  compare('protocol', origin.protocol, current.protocol);
  compare('environment', origin.environment, current.environment);
  return reasons.slice(0, MAX_STALE_REASONS);
}

function extractCandidate(
  store: Store,
  run: Run,
  study: Study,
  currentFingerprints: Fingerprints,
  currentStudyId: string,
): EvidenceCandidate | null {
  if (!isEligible(run)) return null;

  const hypothesis = bounded(study.hypothesis ?? '', MAX_HYPOTHESIS_CHARS);
  const fingerprints = computeFingerprints(run);
  const conditions = describeConditions(run);
  const sameStudy = run.study_id === currentStudyId;
  const staleReasons = driftReasons(fingerprints, currentFingerprints, sameStudy);

  const metric = verifiedPrimaryMetric(store, run);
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
    outcome,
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

  const currentFingerprints = studyFingerprints(store, studyId);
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
      const candidate = extractCandidate(store, run, study, currentFingerprints, studyId);
      if (candidate) candidates.push(candidate);
    }
  }

  return candidates;
}
