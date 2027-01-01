import { needsWorkerReview } from './backend.js';
import {
  resolveEvidenceProvenance,
  resolveStudyWorkflowMode,
  type StudyExecutionAuthorityMode,
  type StudyMode,
  type StudyStatus,
  type StudyWorkflowMode,
} from '@mlstack/contracts';
import { resolveStudyExecutionAuthority } from './controller-lease.js';
import { finalPrimaryMetric } from './core.js';
import { verifyWorkerIsolation, type SandboxCapabilities, type WorkerIsolationCheckResult } from './sandbox.js';
import type { Store } from './store.js';
import {
  computeImmutableDigest,
  computeImmutableDigestFromRef,
  getCheckpointEvalRecovery,
  getStudyAuthorityStatus,
  hasPendingStudyUnlock,
  resolveStudyConcurrency,
  studyApprovalDigest,
  studyBudgetUsage,
  type StudyAuthoritySummary,
} from './study.js';
import { verifyStudyGrantAuthority } from './study-grants.js';
import { gitRefExists } from './worktree.js';
import type { Run } from './types.js';

export type ReadinessCheckStatus = 'pass' | 'warn' | 'fail';
export type StudyReadinessStatus = 'ready' | 'partially_ready' | 'blocked';

export interface StudyReadinessCheck {
  id: string;
  label: string;
  status: ReadinessCheckStatus;
  message: string;
  remediation?: string;
  details?: Record<string, unknown>;
}

export interface StudyReadinessReport {
  study_id: string;
  title: string;
  mode: StudyMode;
  workflow_mode: StudyWorkflowMode;
  authority_mode: StudyExecutionAuthorityMode;
  study_status: StudyStatus;
  readiness: StudyReadinessStatus;
  ready_for_auto_mode: boolean;
  approved: boolean;
  can_start_auto_mode: boolean;
  summary: { pass: number; warn: number; fail: number };
  configured_max_concurrent_runs: number;
  effective_max_concurrent_runs: number;
  concurrency_note?: string;
  isolation?: WorkerIsolationCheckResult;
  authority?: StudyAuthoritySummary | null;
  checks: StudyReadinessCheck[];
  next_steps: string[];
}

function pathsOverlap(a: string, b: string): boolean {
  const cleanA = a.endsWith('/') ? a.slice(0, -1) : a;
  const cleanB = b.endsWith('/') ? b.slice(0, -1) : b;
  return (
    cleanA === cleanB ||
    cleanA.startsWith(`${cleanB}/`) ||
    cleanB.startsWith(`${cleanA}/`)
  );
}

function isRegexOnlyIngest(store: Store, runId: string): boolean {
  const events = store.events({ aggregate_id: runId, type: 'metrics.ingested', limit: 10 });
  const latest = events.at(-1);
  if (!latest || !latest.payload || typeof latest.payload !== 'object') return false;
  const source = (latest.payload as Record<string, unknown>).source;
  return typeof source === 'string' && source.includes('metrics_regex');
}

/**
 * Deterministic Study Contract readiness evaluator (Interactive → Auto Mode gate).
 * Returns structured pass/warn/fail checks and actionable remediation steps.
 */
export function evaluateStudyReadiness(
  store: Store,
  studyId: string,
  options: { nowMs?: number; grantStoreDir?: string; sandboxCapabilities?: SandboxCapabilities } = {},
): StudyReadinessReport {
  const study = store.study(studyId);
  const config = study.config ?? null;
  const concurrency = resolveStudyConcurrency(config);
  const studyRuns = store.list<Run>('runs').filter(r => r.study_id === studyId);
  const checks: StudyReadinessCheck[] = [];

  const unresolved = studyRuns.filter(r => needsWorkerReview(store.jobFor(r.id)));
  if (unresolved.length) {
    checks.push({
      id: 'worker_recovery', label: 'Worker recovery', status: 'fail',
      message: 'Stalled or unverified managed jobs require inspection before scheduling.',
      remediation: 'Inspect study show and run logs. Do not relaunch an unknown job.',
      details: { run_ids: unresolved.map(r => r.id) },
    });
  }
  // 1. Study status
  if (hasPendingStudyUnlock(study)) {
    checks.push({
      id: 'study_status',
      label: 'Study status',
      status: 'fail',
      message:
        study.status === 'paused_awaiting_approval'
          ? 'Study is paused awaiting an immutable-path unlock decision.'
          : `Study has a pending immutable-path unlock decision (status: ${study.status}).`,
      remediation: `Resolve the pending unlock with: mlctl study approve-unlock ${studyId} --dialog (or mlctl study reject-unlock ${studyId} --dialog)`,
    });
  } else if (study.status === 'active') {
    checks.push({
      id: 'study_status',
      label: 'Study status',
      status: 'pass',
      message: 'Study is active.',
    });
  } else {
    checks.push({
      id: 'study_status',
      label: 'Study status',
      status: 'fail',
      message: `Study is not active (status: ${study.status}).`,
      remediation: `Resume the study with: mlctl study resume ${studyId}`,
    });
  }

  // 2. Study contract attached
  const workflowMode = resolveStudyWorkflowMode(study);
  if (config) {
    checks.push({
      id: 'study_contract',
      label: 'Study contract',
      status: 'pass',
      message:
        workflowMode === 'autonomous' && study.mode === 'autonomous'
          ? 'Autonomous Study Contract is attached.'
          : `Autonomous Study Contract is attached (workflow currently in ${workflowMode} mode).`,
      details: { mode: study.mode ?? 'interactive', workflow_mode: workflowMode, protocol_epoch: study.protocol_epoch ?? 1 },
    });
  } else {
    checks.push({
      id: 'study_contract',
      label: 'Study contract',
      status: 'fail',
      message: 'Study is in interactive mode without an autonomous Study Contract.',
      remediation: `Attach an autonomous contract to this study via: mlctl study contract attach ${studyId} --config <contract.json> (or create a new autonomous study via mlctl study create --mode autonomous --config <contract.json>)`,
    });
  }

  // 3. Baseline run present, completed, verified provenance, matching protocol_epoch, and primary metric ingested
  const studyEpoch = study.protocol_epoch ?? 1;
  let baseRun: Run | null = null;
  if (study.root_run_id) {
    try {
      baseRun = store.run(study.root_run_id);
    } catch {
      baseRun = null;
    }
  }
  if (!baseRun) {
    const verifiedCandidate = studyRuns
      .filter(r => {
        const prov = resolveEvidenceProvenance(r);
        return (
          r.status === 'completed' &&
          r.ingestion === 'complete' &&
          (r.protocol_epoch ?? 1) === studyEpoch &&
          prov !== 'reported' &&
          prov !== 'imported' &&
          finalPrimaryMetric(store, r) !== null
        );
      })
      .at(-1);
    const hasUnverifiedOnly =
      !verifiedCandidate &&
      studyRuns.some(r => {
        const prov = resolveEvidenceProvenance(r);
        return prov === 'reported' || prov === 'imported';
      });
    checks.push({
      id: 'baseline_run',
      label: 'Verified baseline run',
      status: 'fail',
      message: verifiedCandidate
        ? `No baseline run adopted yet (verified completed run ${verifiedCandidate.id} is available).`
        : hasUnverifiedOnly
          ? 'Only unverified reported/imported history exists; no Engine-verified baseline run is adopted.'
          : 'No completed baseline run is adopted for this study.',
      remediation: verifiedCandidate
        ? `Adopt the verified baseline via: mlctl study adopt-baseline ${studyId} --run ${verifiedCandidate.id}`
        : `Run a managed baseline experiment with structured metrics and adopt it via: mlctl study adopt-baseline ${studyId} --run <run_id>`,
    });
  } else {
    const prov = baseRun.kind === 'imported' ? 'imported' : resolveEvidenceProvenance(baseRun);
    const primaryVal = finalPrimaryMetric(store, baseRun);
    if ((baseRun.protocol_epoch ?? 1) !== studyEpoch) {
      checks.push({
        id: 'baseline_run',
        label: 'Verified baseline run',
        status: 'fail',
        message: `Adopted baseline ${baseRun.id} protocol_epoch (${baseRun.protocol_epoch ?? 1}) does not match current study epoch (${studyEpoch}).`,
        remediation: `Run a fresh baseline in protocol_epoch ${studyEpoch} and adopt it via: mlctl study adopt-baseline ${studyId} --run <run_id>`,
        details: { run_id: baseRun.id, run_epoch: baseRun.protocol_epoch ?? 1, study_epoch: studyEpoch },
      });
    } else if (prov === 'reported' || prov === 'imported') {
      checks.push({
        id: 'baseline_run',
        label: 'Verified baseline run',
        status: 'fail',
        message: `Adopted baseline ${baseRun.id} has unverified provenance "${prov}".`,
        remediation: `Run a fresh managed baseline to reproduce the result and adopt it via: mlctl study adopt-baseline ${studyId} --run <run_id>`,
        details: { run_id: baseRun.id, provenance: prov },
      });
    } else if (baseRun.status !== 'completed') {
      checks.push({
        id: 'baseline_run',
        label: 'Verified baseline run',
        status: 'fail',
        message: `Adopted baseline ${baseRun.id} is not completed (status: ${baseRun.status}).`,
        remediation: `Wait for or re-run a completed baseline and adopt it via: mlctl study adopt-baseline ${studyId} --run <run_id>`,
        details: { run_id: baseRun.id, status: baseRun.status },
      });
    } else if (baseRun.ingestion !== 'complete' || primaryVal === null) {
      checks.push({
        id: 'baseline_run',
        label: 'Verified baseline run',
        status: 'fail',
        message: `Adopted baseline ${baseRun.id} is missing an ingested primary metric (${baseRun.spec.metric}, ingestion: ${baseRun.ingestion}).`,
        remediation: `Ensure the baseline writes structured metrics for "${baseRun.spec.metric}" to MLSTACK_METRICS_PATH and re-adopt it.`,
        details: { run_id: baseRun.id, ingestion: baseRun.ingestion, metric: baseRun.spec.metric },
      });
    } else {
      checks.push({
        id: 'baseline_run',
        label: 'Verified baseline run',
        status: 'pass',
        message: `Baseline ${baseRun.id} completed (${prov}) with ${baseRun.spec.metric}=${primaryVal}.`,
        details: { run_id: baseRun.id, provenance: prov, metric: baseRun.spec.metric, value: primaryVal },
      });
    }
  }

  // 4. Train command (and optional eval command) declared
  const hasTrainCmd = Array.isArray(config?.command_template) && config.command_template.length > 0;
  const hasEvalCmd = Array.isArray(config?.eval_command_template) && config.eval_command_template.length > 0;
  if (!hasTrainCmd) {
    checks.push({
      id: 'commands',
      label: 'Train & eval commands',
      status: 'fail',
      message: 'No command_template declared in the Study Contract.',
      remediation: 'Declare command_template (argument array) and optional eval_command_template in the Study Contract config.',
    });
  } else {
    checks.push({
      id: 'commands',
      label: 'Train & eval commands',
      status: 'pass',
      message: hasEvalCmd
        ? 'Train command_template and eval_command_template are declared.'
        : 'Train command_template is declared (single-phase execution).',
      details: {
        command_template: config!.command_template,
        eval_command_template: config!.eval_command_template ?? null,
      },
    });
  }

  // 5. Immutable & mutable paths non-overlapping and verified
  if (!config || !Array.isArray(config.immutable_paths) || config.immutable_paths.length === 0 ||
      !Array.isArray(config.mutable_paths) || config.mutable_paths.length === 0) {
    checks.push({
      id: 'path_boundaries',
      label: 'Immutable & mutable paths',
      status: 'fail',
      message: 'Both immutable_paths and mutable_paths must be declared and non-empty.',
      remediation: 'Specify non-overlapping immutable_paths (eval/split files) and mutable_paths (model/train files) in the Study Contract.',
    });
  } else {
    const overlaps: string[] = [];
    for (const imm of config.immutable_paths) {
      for (const mut of config.mutable_paths) {
        if (pathsOverlap(imm, mut)) overlaps.push(`${imm} <-> ${mut}`);
      }
    }
    if (overlaps.length > 0) {
      checks.push({
        id: 'path_boundaries',
        label: 'Immutable & mutable paths',
        status: 'fail',
        message: `immutable_paths and mutable_paths overlap: ${overlaps.join(', ')}.`,
        remediation: 'Separate evaluation/split files (immutable_paths) from editable model/training files (mutable_paths) with zero overlap.',
        details: { overlaps },
      });
    } else {
      try {
        // When study.base_ref exists, hash immutable_paths from study.base_ref (where approve-unlock applies patches).
        let currentDigest: string;
        if (study.base_ref) {
          if (!gitRefExists(store.root, study.base_ref)) {
            throw new Error(`Study base ref is missing: ${study.base_ref}`);
          }
          currentDigest = computeImmutableDigestFromRef(store.root, study.base_ref, config.immutable_paths);
        } else {
          currentDigest = computeImmutableDigest(store.root, config.immutable_paths);
        }
        if (config.immutable_digest && currentDigest !== config.immutable_digest) {
          checks.push({
            id: 'path_boundaries',
            label: 'Immutable & mutable paths',
            status: 'fail',
            message: 'Current immutable_paths digest differs from the Study Contract digest.',
            remediation: `Restore immutable files or request an explicit unlock via: mlctl study propose-unlock ${studyId} --patch <file> --reason "<reason>"`,
            details: { expected_digest: config.immutable_digest, actual_digest: currentDigest },
          });
        } else {
          checks.push({
            id: 'path_boundaries',
            label: 'Immutable & mutable paths',
            status: 'pass',
            message: `${config.immutable_paths.length} immutable path(s) and ${config.mutable_paths.length} mutable path(s) verified with zero overlap.`,
            details: {
              immutable_paths: config.immutable_paths,
              mutable_paths: config.mutable_paths,
              immutable_digest: currentDigest,
            },
          });
        }
      } catch (err) {
        checks.push({
          id: 'path_boundaries',
          label: 'Immutable & mutable paths',
          status: 'fail',
          message: `Immutable path verification failed: ${err instanceof Error ? err.message : String(err)}.`,
          remediation: 'Ensure every path in immutable_paths is an existing regular file (<= 4 MiB, no symlinks) inside the repo.',
        });
      }
    }
  }

  // 6. Budgets valid and remaining
  const usage = studyBudgetUsage(store, studyId);
  const pendingDispatch = studyRuns.some(r => r.status === 'active' ||
    (r.status === 'approved' && r.attempt_id && !store.jobFor(r.id)));
  const recoveringCheckpointEval = config && usage.runs_used === config.max_runs &&
    usage.total_wall_time_sec < config.max_total_wall_time_sec &&
    getCheckpointEvalRecovery(store, study, studyRuns, store.getAutoModeCheckpointState(studyId)?.dispatched_keys)
      .preparedEvalRunsByKey.size > 0;
  if (!config) {
    checks.push({
      id: 'budgets',
      label: 'Compute budgets',
      status: 'fail',
      message: 'No budget caps (max_runs, max_wall_time_sec, max_total_wall_time_sec) configured.',
      remediation: 'Set max_runs >= 1, max_wall_time_sec >= 1, and max_total_wall_time_sec >= max_wall_time_sec in the Study Contract.',
    });
  } else if (
    !Number.isInteger(config.max_runs) || config.max_runs < 1 ||
    !Number.isInteger(config.max_wall_time_sec) || config.max_wall_time_sec < 1 ||
    !Number.isInteger(config.max_total_wall_time_sec) || config.max_total_wall_time_sec < config.max_wall_time_sec
  ) {
    checks.push({
      id: 'budgets',
      label: 'Compute budgets',
      status: 'fail',
      message: 'Invalid budget configuration (require max_runs >= 1 and max_total_wall_time_sec >= max_wall_time_sec >= 1).',
      remediation: 'Fix max_runs, max_wall_time_sec, and max_total_wall_time_sec in the Study Contract.',
      details: {
        max_runs: config.max_runs,
        max_wall_time_sec: config.max_wall_time_sec,
        max_total_wall_time_sec: config.max_total_wall_time_sec,
      },
    });
  } else if ((usage.runs_used >= config.max_runs && !recoveringCheckpointEval && !pendingDispatch) ||
             usage.total_wall_time_sec >= config.max_total_wall_time_sec) {
    checks.push({
      id: 'budgets',
      label: 'Compute budgets',
      status: 'fail',
      message: `Study budget exhausted (runs: ${usage.runs_used}/${config.max_runs}, wall_time: ${usage.total_wall_time_sec}s/${config.max_total_wall_time_sec}s).`,
      remediation: 'Create a new study or increase budgets in a new Study Contract before launching additional autonomous runs.',
      details: {
        runs_used: usage.runs_used,
        max_runs: config.max_runs,
        total_wall_time_sec: usage.total_wall_time_sec,
        max_total_wall_time_sec: config.max_total_wall_time_sec,
      },
    });
  } else {
    checks.push({
      id: 'budgets',
      label: 'Compute budgets',
      status: 'pass',
      message: recoveringCheckpointEval
        ? 'All run allocations are used. Auto Mode can launch an already approved checkpoint evaluation.'
        : `Budgets valid (${usage.runs_used}/${config.max_runs} runs used, ${usage.total_wall_time_sec}s/${config.max_total_wall_time_sec}s wall time, ${config.max_wall_time_sec}s/run cap).`,
      details: {
        runs_used: usage.runs_used,
        max_runs: config.max_runs,
        max_wall_time_sec: config.max_wall_time_sec,
        total_wall_time_sec: usage.total_wall_time_sec,
        max_total_wall_time_sec: config.max_total_wall_time_sec,
      },
    });
  }

  // 7. Structured metrics & split identity configured
  const metricName = config?.metric ?? baseRun?.spec.metric ?? null;
  const direction = config?.direction ?? baseRun?.spec.direction ?? null;
  const protocol = config?.protocol ?? baseRun?.spec.protocol ?? null;
  const hasFullProtocol = Boolean(protocol?.dataset && protocol?.split && protocol?.evaluation);
  const regexOnlyBaseline = baseRun ? isRegexOnlyIngest(store, baseRun.id) : false;

  if (!metricName || !direction || !hasFullProtocol) {
    checks.push({
      id: 'metrics_and_protocol',
      label: 'Structured metrics & protocol',
      status: 'fail',
      message: 'Primary metric, optimization direction, or protocol identity (dataset/split/evaluation) is incomplete.',
      remediation: 'Declare metric, direction, and non-null protocol { dataset, split, evaluation } in the Study Contract.',
      details: { metric: metricName, direction, protocol },
    });
  } else if (baseRun && (baseRun.ingestion !== 'complete' || regexOnlyBaseline)) {
    checks.push({
      id: 'metrics_and_protocol',
      label: 'Structured metrics & protocol',
      status: 'fail',
      message: regexOnlyBaseline
        ? `Baseline ${baseRun.id} used zero-edit metrics_regex extraction; Auto Mode requires structured metrics (MLSTACK_METRICS_PATH / metrics.jsonl).`
        : `Baseline ${baseRun.id} did not produce structured metrics (ingestion: ${baseRun.ingestion}).`,
      remediation: 'Emit strict finite JSON/JSONL metrics to os.environ["MLSTACK_METRICS_PATH"] (or use mlstack_log.py), run a fresh baseline, and adopt it.',
      details: { baseline_run_id: baseRun.id, ingestion: baseRun.ingestion, regex_only: regexOnlyBaseline },
    });
  } else if (baseRun && !baseRun.spec.split_digest) {
    checks.push({
      id: 'metrics_and_protocol',
      label: 'Structured metrics & protocol',
      status: 'warn',
      message: `Structured metrics and protocol (${protocol!.dataset}/${protocol!.split}/${protocol!.evaluation}) are configured, but baseline ${baseRun.id} omits split_digest.`,
      remediation: 'Include split_digest on runs to guarantee strict_matched comparability across experiments.',
      details: {
        metric: metricName,
        direction,
        protocol,
        split_digest: null,
        ...(config?.split_digest ? { study_split_digest: config.split_digest } : {}),
        ...(config?.split_role ? { study_split_role: config.split_role } : {}),
      },
    });
  } else if (baseRun && config?.split_digest && baseRun.spec.split_digest && baseRun.spec.split_digest !== config.split_digest) {
    checks.push({
      id: 'metrics_and_protocol',
      label: 'Structured metrics & protocol',
      status: 'warn',
      message: `Baseline ${baseRun.id} split_digest (${baseRun.spec.split_digest}) differs from Study Contract split_digest (${config.split_digest}).`,
      remediation: 'Re-run or adopt a baseline evaluated on the exact Study Contract split_digest before starting autonomous search.',
      details: {
        metric: metricName,
        direction,
        protocol,
        split_digest: baseRun.spec.split_digest,
        study_split_digest: config.split_digest,
        ...(config.split_role ? { study_split_role: config.split_role } : {}),
      },
    });
  } else {
    checks.push({
      id: 'metrics_and_protocol',
      label: 'Structured metrics & protocol',
      status: 'pass',
      message: `Structured metrics (${metricName}, ${direction}) and protocol (${protocol!.dataset}/${protocol!.split}/${protocol!.evaluation}) verified.`,
      details: {
        metric: metricName,
        direction,
        protocol,
        split_digest: config?.split_digest ?? baseRun?.spec.split_digest ?? null,
        ...(config?.split_role ?? baseRun?.spec.split_role
          ? { split_role: config?.split_role ?? baseRun?.spec.split_role }
          : {}),
      },
    });
  }

  // 8. GPU slots / concurrency config
  if (concurrency.effective_max_concurrent_runs <= 0) {
    checks.push({
      id: 'concurrency_and_gpus',
      label: 'GPU slots & concurrency',
      status: 'fail',
      message: concurrency.note ?? 'No matching execution devices available for this study.',
      remediation: 'Verify GPU availability on this host or update allowed_device_ids in a new Study Contract.',
      details: {
        mode: concurrency.mode,
        available_device_ids: concurrency.available_device_ids,
        configured_max_concurrent_runs: concurrency.configured_max_concurrent_runs,
        effective_max_concurrent_runs: concurrency.effective_max_concurrent_runs,
      },
    });
  } else if (concurrency.note) {
    checks.push({
      id: 'concurrency_and_gpus',
      label: 'GPU slots & concurrency',
      status: 'warn',
      message: concurrency.note,
      remediation: `Set max_concurrent_runs <= ${concurrency.effective_max_concurrent_runs} to match available ${concurrency.mode.toUpperCase()} capacity, or proceed with effective_max_concurrent_runs=${concurrency.effective_max_concurrent_runs}.`,
      details: {
        mode: concurrency.mode,
        available_device_ids: concurrency.available_device_ids,
        configured_max_concurrent_runs: concurrency.configured_max_concurrent_runs,
        effective_max_concurrent_runs: concurrency.effective_max_concurrent_runs,
      },
    });
  } else {
    checks.push({
      id: 'concurrency_and_gpus',
      label: 'GPU slots & concurrency',
      status: 'pass',
      message:
        concurrency.mode === 'gpu'
          ? `Multi-GPU slot pool ready (${concurrency.effective_max_concurrent_runs}/${concurrency.available_device_ids.length} GPU slot(s): [${concurrency.available_device_ids.join(', ')}]).`
          : `CPU slot pool ready (effective_max_concurrent_runs=${concurrency.effective_max_concurrent_runs}, mode=cpu).`,
      details: {
        mode: concurrency.mode,
        available_device_ids: concurrency.available_device_ids,
        configured_max_concurrent_runs: concurrency.configured_max_concurrent_runs,
        effective_max_concurrent_runs: concurrency.effective_max_concurrent_runs,
      },
    });
  }

  // 9. Worker isolation inside launch environment (blocks required mode; explicitly surfaces degraded legacy auto)
  const isolation = verifyWorkerIsolation(study, {
    capabilities: options.sandboxCapabilities,
    forceProbe: !options.sandboxCapabilities && study.config?.sandbox?.mode === 'required',
  });
  if (config) {
    if (!isolation.ok) {
      checks.push({
        id: 'worker_isolation',
        label: 'Worker isolation',
        status: 'fail',
        message: `Required worker isolation (sandbox.mode="required") cannot be enforced: ${isolation.fallback_reason ?? 'bwrap unavailable'}.`,
        remediation: isolation.remedy ?? 'Install and enable Linux bubblewrap (`bwrap`) with user namespaces before starting Auto Mode.',
        details: {
          requested_mode: isolation.requested_mode,
          effective_mode: isolation.effective_mode,
          network_isolated: isolation.network_isolated,
          degraded_auto_mode: false,
          fallback_reason: isolation.fallback_reason,
        },
      });
    } else if (isolation.degraded) {
      checks.push({
        id: 'worker_isolation',
        label: 'Worker isolation',
        status: 'warn',
        message: `Legacy sandbox.mode="auto" is DEGRADED to unisolated execution (effective_mode="none"): ${isolation.fallback_reason ?? 'bwrap unavailable'}.`,
        remediation:
          isolation.remedy ??
          'Enable Linux bwrap isolation or set sandbox.mode="required" to fail closed when isolation is missing.',
        details: {
          requested_mode: isolation.requested_mode,
          effective_mode: isolation.effective_mode,
          network_isolated: isolation.network_isolated,
          degraded_auto_mode: true,
          fallback_reason: isolation.fallback_reason,
        },
      });
    } else if (isolation.requested_mode === 'off') {
      checks.push({
        id: 'worker_isolation',
        label: 'Worker isolation',
        status: 'warn',
        message: 'Worker isolation is explicitly disabled (sandbox.mode="off").',
        remediation: isolation.remedy ?? undefined,
        details: {
          requested_mode: isolation.requested_mode,
          effective_mode: isolation.effective_mode,
          network_isolated: isolation.network_isolated,
          degraded_auto_mode: false,
        },
      });
    } else {
      checks.push({
        id: 'worker_isolation',
        label: 'Worker isolation',
        status: 'pass',
        message: `Worker isolation verified (${isolation.effective_mode}, network=${isolation.network_isolated ? 'isolated' : 'allowed'}).`,
        details: {
          requested_mode: isolation.requested_mode,
          effective_mode: isolation.effective_mode,
          network_isolated: isolation.network_isolated,
          cgroups_applied: isolation.cgroups_applied,
          degraded_auto_mode: false,
        },
      });
    }
  }

  // 10. Study contract approval & external host grant state
  const authority = config
    ? getStudyAuthorityStatus(store, studyId, {
        nowMs: options.nowMs,
        grantStoreDir: options.grantStoreDir,
        sandboxCapabilities: options.sandboxCapabilities,
      })
    : null;
  const resolvedAuthority = resolveStudyExecutionAuthority(store, study, {
    nowMs: options.nowMs,
    grantStoreDir: options.grantStoreDir,
  });

  if (config) {
    const grantCheck = verifyStudyGrantAuthority(store.root, study, {
      expectedApprovalDigest: studyApprovalDigest(study),
      nowMs: options.nowMs,
      overrideDir: options.grantStoreDir,
    });
    if (grantCheck.status === 'unapproved') {
      checks.push({
        id: 'study_approval',
        label: 'Study contract approval',
        status: 'warn',
        message: 'Autonomous Study Contract is not yet approved by a human.',
        remediation: `Approve the Study Contract to enter Auto Mode: mlctl study approve ${studyId} --dialog`,
        details: { grant_status: grantCheck.status },
      });
    } else if (!grantCheck.ok) {
      checks.push({
        id: 'study_approval',
        label: 'Study contract approval',
        status: 'fail',
        message: grantCheck.reason ?? `Autonomous Study grant is not active (${grantCheck.status}).`,
        remediation: `Re-approve the Study Contract to issue a fresh bounded grant: mlctl study approve ${studyId} --dialog`,
        details: {
          grant_status: grantCheck.status,
          grant_id: grantCheck.grant_id,
          expires_at: grantCheck.expires_at,
          revoked_at: grantCheck.revoked_at,
          revoked_reason: grantCheck.revoked_reason,
        },
      });
    } else {
      checks.push({
        id: 'study_approval',
        label: 'Study contract approval',
        status: 'pass',
        message: `Study Contract approved at ${config.approved_at}${grantCheck.expires_at ? ` (expires ${grantCheck.expires_at})` : ''}.`,
        details: {
          approved_at: config.approved_at,
          grant_id: grantCheck.grant_id,
          expires_at: grantCheck.expires_at,
          time_remaining_sec: grantCheck.time_remaining_sec,
          external_grant_verified: grantCheck.external_grant_verified,
          reserved_confirmations: config.reserved_confirmations ?? 0,
        },
      });
      if (workflowMode !== 'autonomous' || study.mode !== 'autonomous') {
        checks.push({
          id: 'workflow_handoff',
          label: 'Workflow handoff',
          status: 'fail',
          message: `Study returned to ${workflowMode} review; explicit handoff to autonomous mode is required before starting Auto Mode.`,
          remediation: `Hand off to autonomous mode: mlctl study handoff ${studyId} --to autonomous`,
          details: { workflow_mode: workflowMode, authority_mode: resolvedAuthority.authority_mode },
        });
      }
    }
  } else {
    checks.push({
      id: 'study_approval',
      label: 'Study contract approval',
      status: 'fail',
      message: 'No autonomous Study Contract exists to approve.',
      remediation: 'Create an autonomous Study Contract first, then approve it via mlctl study approve <study_id> --dialog.',
    });
  }

  const pass = checks.filter(c => c.status === 'pass').length;
  const warn = checks.filter(c => c.status === 'warn').length;
  const fail = checks.filter(c => c.status === 'fail').length;
  const readiness: StudyReadinessStatus = fail > 0 ? 'blocked' : warn > 0 ? 'partially_ready' : 'ready';
  const nextSteps = [
    ...new Set([
      ...checks.filter(c => c.status === 'fail' && c.remediation).map(c => c.remediation!),
      ...checks.filter(c => c.status === 'warn' && c.remediation).map(c => c.remediation!),
    ]),
  ];

  const approvalCheck = checks.find(c => c.id === 'study_approval');
  const isApproved = approvalCheck?.status === 'pass';

  return {
    study_id: study.id,
    title: study.title,
    mode: study.mode ?? 'interactive',
    workflow_mode: workflowMode,
    authority_mode: resolvedAuthority.authority_mode,
    study_status: study.status ?? 'active',
    readiness,
    ready_for_auto_mode: fail === 0,
    approved: isApproved,
    can_start_auto_mode: fail === 0 && isApproved,
    summary: { pass, warn, fail },
    configured_max_concurrent_runs: concurrency.configured_max_concurrent_runs,
    effective_max_concurrent_runs: concurrency.effective_max_concurrent_runs,
    ...(concurrency.note ? { concurrency_note: concurrency.note } : {}),
    isolation,
    authority,
    checks,
    next_steps: nextSteps,
  };
}
