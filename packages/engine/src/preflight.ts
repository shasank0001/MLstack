import { execFileSync } from 'node:child_process';
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type {
  OptimizationDirection,
  RunSpec,
  StartupCheckReport,
} from '@mlstack/contracts';
import { verifyCapture } from './artifacts.js';
import { metricPoints, propose, runDirectory } from './core.js';
import { assertNoSymlinkStatePath, evidenceState, sha256RegularFileStream, verifyCheckpointRef } from './evidence.js';
import {
  AMBIGUOUS_PATH_RE,
  assertSafeProjectPath,
  isForbiddenSecretSegment,
  PROTECTED_PATH_SEGMENTS,
} from './path-safety.js';
import { digestSourceFiles, executionDigest, runWorkspaceRoot } from './provenance.js';
import { detectAvailableGpuIds, getSlotPoolStatus, resolveStudyConcurrency } from './scheduler.js';
import type { Store } from './store.js';
import { computeImmutableDigest, computeImmutableDigestFromRef, studyBudgetUsage } from './study.js';
import type { Job, Run, Study } from './types.js';
import { gitRefExists } from './worktree.js';

export type PreflightCheckStatus = 'pass' | 'warn' | 'fail';
export type PreflightOverallStatus = 'ready' | 'needs_attention' | 'blocked';
export type PreflightFramework =
  | 'pytorch_lightning'
  | 'huggingface_trainer'
  | 'pytorch'
  | 'sklearn'
  | 'jax'
  | 'node'
  | 'python';
export type PreflightConfidence = 'high' | 'medium' | 'low';
export type EstimateSource = 'pre_calibration_heuristic' | 'calibrated_run';
export type UncertaintyLevel = 'high' | 'medium' | 'low';

export interface PreflightCheck {
  id: string;
  label: string;
  status: PreflightCheckStatus;
  message: string;
  remediation?: string;
  details?: Record<string, unknown>;
}

export interface PreflightGpuInfo {
  id: string;
  name: string | null;
  total_vram_mib: number | null;
}

export interface PreflightOptions {
  studyId?: string;
  store?: Store;
  availableGpuIds?: string[];
  gpuInfo?: PreflightGpuInfo[];
  env?: NodeJS.ProcessEnv;
  datasetPaths?: string[];
  evaluatorPaths?: string[];
  calibrationRunId?: string;
  calibrationTimeoutSec?: number;
  expectedFullRunMultiplier?: number;
  maxDepth?: number;
  maxFiles?: number;
}

export interface EvaluateCalibrationOptions {
  studyId?: string;
  requireCheckpoint?: boolean;
  expectedFullRunMultiplier?: number;
}

export interface DetectedEntryPoint {
  path: string;
  language: 'python' | 'javascript' | 'typescript';
  framework: PreflightFramework;
  frameworks_detected: PreflightFramework[];
  confidence: PreflightConfidence;
  score: number;
  reasons: string[];
  suggested_command: string[];
  has_main_guard: boolean;
  has_mlstack_hooks: boolean;
  has_startup_check_hook: boolean;
  has_checkpoint_hook: boolean;
  cli_flags_detected: string[];
  static_hints: {
    uses_cuda: boolean;
    uses_amp: boolean;
    uses_pretrained_model: boolean;
    model_family_hints: string[];
    batch_size_hint: number | null;
    epochs_hint: number | null;
    max_steps_hint: number | null;
  };
}

export interface DetectedEvaluator {
  path: string;
  source: 'study_immutable' | 'study_eval_command' | 'explicit' | 'detected';
  exists: boolean;
  hashable: boolean;
  sha256: string | null;
  size_bytes: number | null;
  error?: string;
}

export interface EvaluatorIntegrityReport {
  status: PreflightCheckStatus;
  evaluators: DetectedEvaluator[];
  immutable_paths: string[];
  immutable_digest_verified: boolean | null;
  immutable_digest_expected: string | null;
  immutable_digest_actual: string | null;
  issues: string[];
}

export interface DataAccessItem {
  path: string;
  source: 'explicit' | 'study_protocol' | 'detected_dir' | 'static_hint';
  kind: 'file' | 'directory' | 'missing' | 'rejected';
  accessible: boolean;
  size_bytes?: number | null;
  entry_count?: number | null;
  error?: string;
}

export interface DataAccessReport {
  status: PreflightCheckStatus;
  items: DataAccessItem[];
  accessible_count: number;
  issues: string[];
}

export interface PreflightDeviceReport {
  status: PreflightCheckStatus;
  mode: 'gpu' | 'cpu';
  available_device_ids: string[];
  gpus: PreflightGpuInfo[];
  total_vram_mib: number | null;
  allowed_device_ids: string[] | null;
  effective_max_concurrent_runs: number | null;
  free_device_ids: string[] | null;
  leased_device_ids: string[] | null;
  quarantined_device_ids: string[] | null;
  note: string | null;
}

export interface PreflightBudgetReport {
  status: PreflightCheckStatus;
  study_id: string;
  study_mode: NonNullable<Study['mode']>;
  study_status: NonNullable<Study['status']>;
  runs_used: number;
  max_runs: number | null;
  runs_remaining: number | null;
  confirmations_used: number;
  reserved_confirmations: number;
  exploration_runs_used: number;
  exploration_runs_remaining: number | null;
  total_wall_time_sec: number;
  max_wall_time_sec: number | null;
  max_total_wall_time_sec: number | null;
  wall_time_remaining_sec: number | null;
  exhausted: boolean;
  note: string | null;
}

export interface ResourceEstimate {
  source: EstimateSource;
  calibrated: boolean;
  calibration_run_id: string | null;
  estimated_wall_time_sec: number | null;
  wall_time_range_sec: { min: number; max: number } | null;
  estimated_peak_vram_mib: number | null;
  vram_range_mib: { min: number; max: number } | null;
  uncertainty_level: UncertaintyLevel;
  assumptions: string[];
  caveats: string[];
}

export interface CalibrationRunDraft {
  available: boolean;
  reason?: string;
  spec: RunSpec | null;
  annotations: {
    preflight_calibration: true;
    detected_entry_point: string | null;
    detected_framework: PreflightFramework | null;
  };
  approval_required: true;
  auto_approved: false;
  auto_launched: false;
  propose_command: string;
  approval_command: string;
  verification_goals: string[];
}

export interface CalibrationEvaluationReport {
  schema_version: 1;
  run_id: string;
  study_id: string;
  evaluated_at: string;
  status: 'verified' | 'verified_with_warnings' | 'failed';
  ready_for_baseline: boolean;
  summary: { pass: number; warn: number; fail: number };
  separately_approved: boolean;
  device: {
    recorded: boolean;
    mode: 'gpu' | 'cpu' | 'unknown';
    device_ids: string[] | null;
    gpu_names: string[];
  };
  inputs_and_provenance: {
    provenance_present: boolean;
    source_digest: string | null;
    source_file_count: number;
    protocol: Run['spec']['protocol'];
    split_digest: string | null;
    capture_verified: boolean | null;
  };
  observed_parameters: {
    startup_check_present: boolean;
    startup_check_status: StartupCheckReport['status'] | null;
    observed: StartupCheckReport['observed'] | null;
    mismatches: StartupCheckReport['mismatches'];
    unverified_fields: string[];
    declared_parameters: Run['spec']['parameters'] | null;
  };
  metrics: {
    ingestion: Run['ingestion'];
    primary_metric: string;
    primary_final: number | null;
    primary_best: number | null;
    point_count: number;
    metric_names: string[];
    evidence_state: 'verified' | 'missing' | 'changed' | 'absent';
  };
  checkpoint_capture: {
    checkpoints_present: boolean;
    total: number;
    verified: number;
    failed: number;
    in_capture_manifest: boolean | null;
    unregistered_files: string[];
    items: Array<{ step: number; path: string; sha256: string; state: 'verified' | 'missing' | 'changed' }>;
  };
  calibrated_estimate: ResourceEstimate | null;
  checks: PreflightCheck[];
  next_steps: string[];
}

export interface ExperimentPreflightReport {
  schema_version: 1;
  project_root: string;
  checked_at: string;
  read_only: true;
  status: PreflightOverallStatus;
  summary: { pass: number; warn: number; fail: number };
  entry_points: DetectedEntryPoint[];
  recommended_entry_point: DetectedEntryPoint | null;
  evaluators: DetectedEvaluator[];
  evaluator_integrity: EvaluatorIntegrityReport;
  data_access: DataAccessReport;
  device: PreflightDeviceReport;
  budget: PreflightBudgetReport | null;
  safety: {
    rejected_symlinks: Array<{ path: string; reason: string }>;
    skipped_symlinks: string[];
    secret_paths_skipped: number;
    code_executed: false;
    ledger_mutated: false;
  };
  resource_estimate: ResourceEstimate;
  calibration_draft: CalibrationRunDraft;
  calibration_evaluation: CalibrationEvaluationReport | null;
  checks: PreflightCheck[];
  next_steps: string[];
}

export interface ProposedCalibrationResult {
  preflight: ExperimentPreflightReport;
  run: Run;
  status: 'proposed';
  approved: false;
  launched: false;
  approval_required: true;
  approval_command: string;
}

const IGNORED_DIRS = new Set([
  '.mlstack',
  '.git',
  'node_modules',
  '.venv',
  'venv',
  'env',
  '__pycache__',
  'dist',
  'build',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  '.eggs',
  'checkpoints',
  'outputs',
  'results',
  'work',
  '.ssh',
  '.aws',
]);

const TEST_DIR_NAMES = new Set(['test', 'tests', '__tests__', 'spec', 'specs']);
const DATA_DIR_NAMES = new Set(['data', 'datasets', 'dataset', 'inputs', 'corpus']);
const SCRIPT_EXTENSIONS = new Set(['.py', '.mjs', '.js', '.cjs', '.ts', '.mts']);
const MAX_STATIC_READ_BYTES = 64 * 1024;

const TRAIN_EXACT_NAMES = new Set([
  'train.py',
  'train.mjs',
  'train.js',
  'train.cjs',
  'train.ts',
  'train.mts',
  'run_train.py',
  'finetune.py',
  'fit.py',
]);

const GENERIC_ENTRY_NAMES = new Set([
  'main.py',
  'run.py',
  'main.mjs',
  'main.js',
  'run.mjs',
  'run.js',
]);

const EVAL_EXACT_NAMES = new Set([
  'eval.py',
  'evaluate.py',
  'evaluation.py',
  'eval.mjs',
  'evaluate.mjs',
  'eval.js',
  'evaluate.js',
  'eval.ts',
  'evaluate.ts',
  'score.py',
]);

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function isTestFileName(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return (
    lower.startsWith('test_') ||
    lower.endsWith('_test.py') ||
    lower.includes('.test.') ||
    lower.includes('.spec.') ||
    lower === 'conftest.py' ||
    lower === 'setup.py' ||
    lower === '__init__.py'
  );
}

function isInsideRoot(realRoot: string, target: string): boolean {
  const rel = relative(realRoot, target);
  return Boolean(rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function readBoundedRegularFileHead(absPath: string, maxBytes = MAX_STATIC_READ_BYTES): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(absPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const len = Math.min(st.size, maxBytes);
    if (len <= 0) return '';
    const buf = Buffer.allocUnsafe(len);
    let offset = 0;
    while (offset < len) {
      const n = readSync(fd, buf, offset, len - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return buf.subarray(0, offset).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function extractCommandScripts(realRoot: string, command: string[] | undefined): string[] {
  if (!command || command.length === 0) return [];
  const scripts: string[] = [];
  for (const arg of command) {
    if (!arg || arg.startsWith('-')) continue;
    const ext = extname(arg).toLowerCase();
    if (!SCRIPT_EXTENSIONS.has(ext)) continue;
    try {
      const safe = assertSafeProjectPath(realRoot, arg, { label: 'Command script', requireExisting: true });
      scripts.push(safe.rel);
    } catch {
      /* ignore non-local or invalid tokens */
    }
  }
  return [...new Set(scripts)];
}

function detectFrameworks(ext: string, text: string): { primary: PreflightFramework; all: PreflightFramework[] } {
  const lowerExt = ext.toLowerCase();
  if (lowerExt !== '.py') {
    return { primary: 'node', all: ['node'] };
  }
  const detected: PreflightFramework[] = [];
  const hasLightning =
    /\b(?:import|from)\s+(?:pytorch_lightning|lightning\.pytorch|lightning)\b/.test(text) ||
    /\bLightningModule\b/.test(text) ||
    /\b(?:pl|L)\.Trainer\s*\(/.test(text);
  const hasHfTrainer =
    /\bfrom\s+transformers\b[\s\S]{0,400}\b(?:Trainer|Seq2SeqTrainer|TrainingArguments)\b/.test(text) ||
    /\btransformers\.(?:Trainer|Seq2SeqTrainer|TrainingArguments)\b/.test(text) ||
    /\bfrom\s+trl\b[\s\S]{0,400}\b(?:SFTTrainer|DPOTrainer|PPOTrainer)\b/.test(text) ||
    /\b(?:TrainingArguments|SFTTrainer|Seq2SeqTrainer)\s*\(/.test(text);
  const hasPyTorch =
    /\b(?:import|from)\s+torch\b/.test(text) ||
    /\bnn\.Module\b/.test(text) ||
    /\btorch\.optim\b/.test(text);
  const hasJax = /\b(?:import|from)\s+(?:jax|flax|optax)\b/.test(text);
  const hasSklearn = /\b(?:import|from)\s+sklearn\b/.test(text);

  if (hasLightning) detected.push('pytorch_lightning');
  if (hasHfTrainer) detected.push('huggingface_trainer');
  if (hasPyTorch) detected.push('pytorch');
  if (hasJax) detected.push('jax');
  if (hasSklearn) detected.push('sklearn');
  if (detected.length === 0) detected.push('python');

  return { primary: detected[0]!, all: detected };
}

function extractFirstPositiveInt(text: string, patterns: RegExp[]): number | null {
  for (const re of patterns) {
    const m = re.exec(text);
    if (m?.[1]) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n > 0 && n <= 10_000_000) return n;
    }
  }
  return null;
}

function analyzeEntryPoint(
  relPath: string,
  absPath: string,
  studyCommandScripts: ReadonlySet<string>,
): { entryPoint: DetectedEntryPoint | null; isEvaluatorName: boolean; dataHints: string[] } {
  const fileName = basename(relPath).toLowerCase();
  const ext = extname(fileName);
  const normRel = relPath.replace(/\\/g, '/');
  const depth = normRel.split('/').length - 1;
  const isStudyCmd = studyCommandScripts.has(normRel);
  const isEvalName =
    EVAL_EXACT_NAMES.has(fileName) ||
    /(?:^|[_-])(eval|evaluate|evaluator|score|benchmark)(?:[_-]|$)/i.test(fileName.slice(0, -ext.length));

  const text = readBoundedRegularFileHead(absPath);
  if (text === null) {
    return { entryPoint: null, isEvaluatorName: isEvalName, dataHints: [] };
  }

  // Extract static relative data path hints (e.g. "data/train.csv", "datasets/cifar10")
  const dataHints: string[] = [];
  const dataPathRe = /['"]((?:data|datasets|dataset|inputs|corpus)\/[a-zA-Z0-9._/-]{1,120})['"]/g;
  let dm: RegExpExecArray | null;
  while ((dm = dataPathRe.exec(text)) !== null) {
    if (dm[1]) dataHints.push(dm[1]);
    if (dataHints.length >= 16) break;
  }

  if (isEvalName && !isStudyCmd) {
    return { entryPoint: null, isEvaluatorName: true, dataHints };
  }

  const language: DetectedEntryPoint['language'] =
    ext === '.py' ? 'python' : ext === '.ts' || ext === '.mts' ? 'typescript' : 'javascript';
  const { primary: framework, all: frameworksDetected } = detectFrameworks(ext, text);

  const reasons: string[] = [];
  let score = 0;

  if (isStudyCmd) {
    score += 100;
    reasons.push('Referenced by study command_template');
  }
  if (TRAIN_EXACT_NAMES.has(fileName)) {
    score += 55;
    reasons.push(`Standard training filename (${fileName})`);
  } else if (/(?:^|[_-])(train|finetune|pretrain|trainer)(?:[_-]|$)/i.test(fileName.slice(0, -ext.length))) {
    score += 42;
    reasons.push(`Training-related filename (${fileName})`);
  } else if (GENERIC_ENTRY_NAMES.has(fileName)) {
    score += 22;
    reasons.push(`Entry-point filename (${fileName})`);
  }

  if (depth === 0) {
    score += 8;
  } else if (depth === 1 && /^(?:src|scripts|training|ml)\//.test(normRel)) {
    score += 6;
  }

  const hasMainGuard =
    language === 'python'
      ? /if\s+__name__\s*==\s*['"]__main__['"]\s*:/.test(text)
      : false;
  if (hasMainGuard) {
    score += 10;
    reasons.push('Contains Python __main__ entry guard');
  }

  const hasTrainLoopSignal =
    /\.backward\s*\(/.test(text) ||
    /optimizer\.step\s*\(/.test(text) ||
    /trainer\.fit\s*\(/.test(text) ||
    /trainer\.train\s*\(/.test(text) ||
    /\bTrainer\s*\(/.test(text) ||
    /\.fit\s*\(/.test(text);
  if (hasTrainLoopSignal) {
    score += 20;
    reasons.push('Contains training loop or trainer invocation');
  }

  if (framework === 'pytorch_lightning' || framework === 'huggingface_trainer' || framework === 'pytorch' || framework === 'jax' || framework === 'sklearn') {
    score += 15;
    reasons.push(`Static framework signal: ${framework}`);
  }

  const hasMlstackHooks =
    /MLSTACK_METRICS_PATH|MLSTACK_METRICS_JSONL_PATH|mlstack_log/.test(text);
  const hasStartupCheckHook =
    /MLSTACK_STARTUP_CHECK|MLSTACK_STARTUP_REPORT_PATH/.test(text);
  const hasCheckpointHook =
    /MLSTACK_CHECKPOINT_DIR|save_checkpoint|torch\.save|save_model|ModelCheckpoint/.test(text);

  if (hasMlstackHooks) {
    score += 12;
    reasons.push('Emits structured MLStack metrics');
  }

  // Require either a naming signal, study reference, or strong training-loop signal.
  if (score < 22) {
    return { entryPoint: null, isEvaluatorName: isEvalName, dataHints };
  }

  const cliFlags: string[] = [];
  const flagRe = /['"](--[a-zA-Z0-9][a-zA-Z0-9_-]{1,32})['"]/g;
  let fm: RegExpExecArray | null;
  while ((fm = flagRe.exec(text)) !== null) {
    if (fm[1] && !cliFlags.includes(fm[1])) cliFlags.push(fm[1]);
    if (cliFlags.length >= 24) break;
  }

  const modelFamilyHints: string[] = [];
  const familyChecks: Array<[string, RegExp]> = [
    ['transformer_llm', /\b(?:AutoModelForCausalLM|Llama|Mistral|Qwen|GPT2|SFTTrainer)\b/i],
    ['transformer_encoder', /\b(?:AutoModelForSequenceClassification|Bert|Roberta|Deberta|DistilBert)\b/i],
    ['vision_transformer', /\b(?:ViT|Swin|DeiT|ConvNeXt)\b/i],
    ['cnn_resnet', /\b(?:ResNet|resnet\d+|Conv2d|EfficientNet|MobileNet|VGG)\b/i],
    ['mlp_tabular', /\b(?:MLP|Linear|XGBoost|LightGBM|RandomForest|GradientBoosting)\b/i],
  ];
  for (const [label, re] of familyChecks) {
    if (re.test(text)) modelFamilyHints.push(label);
  }

  const usesCuda = /\btorch\.cuda\b|\bdevice\s*=\s*['"]cuda|\.to\s*\(\s*['"]cuda|accelerator\s*=\s*['"]gpu['"]/.test(text);
  const usesAmp = /\bautocast\b|\bGradScaler\b|\bbf16\s*=\s*True|\bfp16\s*=\s*True|\bprecision\s*=\s*['"](?:16|bf16)/.test(text);
  const usesPretrained = /\.from_pretrained\s*\(|\btimm\.create_model\s*\(/.test(text);

  const batchSizeHint = extractFirstPositiveInt(text, [
    /(?:per_device_train_batch_size|batch_size)\s*[:=]\s*(\d+)/,
    /--batch[-_]size['"][^\n]{0,80}default\s*=\s*(\d+)/,
  ]);
  const epochsHint = extractFirstPositiveInt(text, [
    /(?:num_train_epochs|max_epochs|epochs)\s*[:=]\s*(\d+)/,
    /--epochs['"][^\n]{0,80}default\s*=\s*(\d+)/,
  ]);
  const maxStepsHint = extractFirstPositiveInt(text, [
    /(?:max_steps|total_steps|num_steps)\s*[:=]\s*(\d+)/,
    /--(?:max[-_])?steps['"][^\n]{0,80}default\s*=\s*(\d+)/,
  ]);

  const confidence: PreflightConfidence = score >= 65 ? 'high' : score >= 35 ? 'medium' : 'low';
  const suggestedCommand =
    language === 'python' ? ['python3', normRel] : ['node', normRel];

  return {
    entryPoint: {
      path: normRel,
      language,
      framework,
      frameworks_detected: frameworksDetected,
      confidence,
      score,
      reasons,
      suggested_command: suggestedCommand,
      has_main_guard: hasMainGuard,
      has_mlstack_hooks: hasMlstackHooks,
      has_startup_check_hook: hasStartupCheckHook,
      has_checkpoint_hook: hasCheckpointHook,
      cli_flags_detected: cliFlags,
      static_hints: {
        uses_cuda: usesCuda,
        uses_amp: usesAmp,
        uses_pretrained_model: usesPretrained,
        model_family_hints: modelFamilyHints,
        batch_size_hint: batchSizeHint,
        epochs_hint: epochsHint,
        max_steps_hint: maxStepsHint,
      },
    },
    isEvaluatorName: false,
    dataHints,
  };
}

function probeGpuDetails(
  availableGpuIds: string[],
  options: Pick<PreflightOptions, 'availableGpuIds' | 'gpuInfo' | 'env'>,
): PreflightGpuInfo[] {
  if (options.gpuInfo) {
    return options.gpuInfo.map(g => ({
      id: g.id,
      name: g.name ?? null,
      total_vram_mib: g.total_vram_mib ?? null,
    }));
  }
  if (availableGpuIds.length === 0) return [];
  // Never shell out to nvidia-smi when tests/callers injected deterministic GPU IDs.
  if (options.availableGpuIds !== undefined || options.env?.MLSTACK_GPU_IDS !== undefined) {
    return availableGpuIds.map(id => ({ id, name: null, total_vram_mib: null }));
  }
  try {
    const out = execFileSync(
      'nvidia-smi',
      ['--query-gpu=index,name,memory.total', '--format=csv,noheader,nounits'],
      { encoding: 'utf8', timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    const byId = new Map<string, PreflightGpuInfo>();
    for (const line of out.split(/\r?\n/)) {
      const clean = line.trim();
      if (!clean) continue;
      const [idPart = '', namePart = '', memPart = ''] = clean.split(',').map(s => s.trim());
      if (!idPart) continue;
      const mem = Number(memPart);
      byId.set(idPart, {
        id: idPart,
        name: namePart || null,
        total_vram_mib: Number.isFinite(mem) && mem > 0 ? Math.round(mem) : null,
      });
    }
    return availableGpuIds.map(id => byId.get(id) ?? { id, name: null, total_vram_mib: null });
  } catch {
    return availableGpuIds.map(id => ({ id, name: null, total_vram_mib: null }));
  }
}

function checkEvaluatorFile(
  realRoot: string,
  rawPath: string,
  source: DetectedEvaluator['source'],
): DetectedEvaluator {
  try {
    const safe = assertSafeProjectPath(realRoot, rawPath, { label: 'Evaluator', requireExisting: true });
    const st = lstatSync(safe.abs);
    if (st.isSymbolicLink() || !st.isFile()) {
      return {
        path: safe.rel,
        source,
        exists: true,
        hashable: false,
        sha256: null,
        size_bytes: null,
        error: 'Evaluator path must be a regular file without symlinks',
      };
    }
    if (st.size > 32 * 1024 * 1024) {
      return {
        path: safe.rel,
        source,
        exists: true,
        hashable: false,
        sha256: null,
        size_bytes: st.size,
        error: 'Evaluator file exceeds 32 MiB hashing limit',
      };
    }
    const { sha256, sizeBytes } = sha256RegularFileStream(safe.abs);
    return {
      path: safe.rel,
      source,
      exists: true,
      hashable: true,
      sha256,
      size_bytes: sizeBytes,
    };
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    const missing = err?.code === 'ENOENT';
    return {
      path: rawPath,
      source,
      exists: !missing && existsSync(resolve(realRoot, rawPath)),
      hashable: false,
      sha256: null,
      size_bytes: null,
      error: missing ? `Evaluator file not found: ${rawPath}` : err?.message ?? String(error),
    };
  }
}

function checkDataAccessPath(
  realRoot: string,
  rawPath: string,
  source: DataAccessItem['source'],
): DataAccessItem {
  if (!rawPath || typeof rawPath !== 'string' || rawPath.includes('\0') || AMBIGUOUS_PATH_RE.test(rawPath)) {
    return {
      path: String(rawPath),
      source,
      kind: 'rejected',
      accessible: false,
      error: 'Dataset path contains invalid or ambiguous characters',
    };
  }
  const trimmed = rawPath.trim().replace(/\\/g, '/');
  const segments = trimmed.split('/').filter(Boolean);
  if (segments.some(seg => isForbiddenSecretSegment(seg))) {
    return {
      path: trimmed,
      source,
      kind: 'rejected',
      accessible: false,
      error: 'Dataset path references a protected or secret file/directory',
    };
  }
  if (isAbsolute(trimmed) || segments.includes('..')) {
    return {
      path: trimmed,
      source,
      kind: 'rejected',
      accessible: false,
      error: 'Dataset path must remain inside the project root',
    };
  }

  // Walk segments with lstatSync to reject symlinks escaping project root.
  let cur = realRoot;
  for (const seg of segments) {
    cur = join(cur, seg);
    let st;
    try {
      st = lstatSync(cur);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return {
          path: trimmed,
          source,
          kind: 'missing',
          accessible: false,
          error: `Dataset path not found: ${trimmed}`,
        };
      }
      return {
        path: trimmed,
        source,
        kind: 'rejected',
        accessible: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (st.isSymbolicLink()) {
      let target: string;
      try {
        target = realpathSync(cur);
      } catch {
        return {
          path: trimmed,
          source,
          kind: 'rejected',
          accessible: false,
          error: `Dataset symlink is unresolvable: ${trimmed}`,
        };
      }
      if (!isInsideRoot(realRoot, target)) {
        return {
          path: trimmed,
          source,
          kind: 'rejected',
          accessible: false,
          error: `Dataset symlink escapes project root: ${trimmed}`,
        };
      }
      return {
        path: trimmed,
        source,
        kind: 'rejected',
        accessible: false,
        error: `Dataset path traverses a symlink: ${trimmed}`,
      };
    }
  }

  try {
    accessSync(cur, constants.R_OK);
  } catch {
    return {
      path: trimmed,
      source,
      kind: 'rejected',
      accessible: false,
      error: `Dataset path is not readable: ${trimmed}`,
    };
  }

  const st = statSync(cur);
  if (st.isDirectory()) {
    let entryCount = 0;
    try {
      for (const entry of readdirSync(cur, { withFileTypes: true })) {
        if (isForbiddenSecretSegment(entry.name) || entry.isSymbolicLink()) continue;
        entryCount += 1;
      }
    } catch {
      /* unreadable dir entries handled above */
    }
    return {
      path: trimmed,
      source,
      kind: 'directory',
      accessible: true,
      entry_count: entryCount,
    };
  }
  return {
    path: trimmed,
    source,
    kind: 'file',
    accessible: true,
    size_bytes: st.size,
  };
}

function buildHeuristicResourceEstimate(
  recommended: DetectedEntryPoint | null,
  device: PreflightDeviceReport,
  study: Study | null,
): ResourceEstimate {
  const framework = recommended?.framework ?? 'python';
  const hints = recommended?.static_hints ?? null;
  const assumptions: string[] = [
    'Pre-calibration heuristic only: no project code was executed during preflight.',
    `Detected framework via static inspection: ${framework}.`,
    device.mode === 'gpu'
      ? `Target device mode: GPU (${device.available_device_ids.length} detected device(s): [${device.available_device_ids.join(', ')}]${device.total_vram_mib !== null ? `, ${device.total_vram_mib} MiB VRAM` : ''}).`
      : 'Target device mode: CPU-only (no GPU devices detected).',
    'Assumes single-device execution without distributed multi-node scaling unless configured.',
  ];
  const caveats: string[] = [
    'Pre-calibration estimates carry high uncertainty until a separately approved calibration run measures real throughput and peak VRAM.',
    'Actual runtime and VRAM depend on dataset size, data loader throughput, model architecture, batch size, and precision.',
  ];

  // Estimate VRAM heuristically.
  let estimatedPeakVram: number | null;
  let vramRange: { min: number; max: number } | null;

  if (device.mode === 'cpu') {
    estimatedPeakVram = 0;
    vramRange = { min: 0, max: 0 };
    assumptions.push('CPU-only environment detected; estimated peak GPU VRAM is 0 MiB.');
  } else if (framework === 'node' || framework === 'sklearn') {
    estimatedPeakVram = 0;
    vramRange = { min: 0, max: 256 };
    assumptions.push(`Framework "${framework}" typically runs on CPU; GPU VRAM assumed minimal unless native CUDA bindings are invoked.`);
  } else if (hints?.model_family_hints.includes('transformer_llm')) {
    estimatedPeakVram = hints.uses_amp ? 8192 : 14336;
    vramRange = { min: Math.round(estimatedPeakVram * 0.5), max: Math.round(estimatedPeakVram * 2.0) };
    assumptions.push(
      hints.uses_amp
        ? 'Static code hints reference a causal LLM/transformer with mixed precision (fp16/bf16).'
        : 'Static code hints reference a causal LLM/transformer without detected mixed-precision flags.',
    );
  } else if (
    framework === 'huggingface_trainer' ||
    hints?.uses_pretrained_model ||
    hints?.model_family_hints.includes('transformer_encoder') ||
    hints?.model_family_hints.includes('vision_transformer')
  ) {
    estimatedPeakVram = hints?.uses_amp ? 3072 : 4608;
    vramRange = { min: Math.round(estimatedPeakVram * 0.4), max: Math.round(estimatedPeakVram * 2.2) };
    assumptions.push('Static code hints reference a pretrained transformer/Hugging Face Trainer model.');
  } else if (hints?.model_family_hints.includes('cnn_resnet')) {
    estimatedPeakVram = 1536;
    vramRange = { min: 512, max: 4096 };
    assumptions.push('Static code hints reference a CNN/ResNet-style vision model.');
  } else {
    estimatedPeakVram = 1024;
    vramRange = { min: 256, max: 4096 };
    assumptions.push('No specific large-model family detected statically; using generic small-to-medium GPU model heuristic.');
  }

  if (hints?.batch_size_hint) {
    assumptions.push(`Static batch_size hint observed: ${hints.batch_size_hint}.`);
  }
  if (device.total_vram_mib !== null && estimatedPeakVram !== null && estimatedPeakVram > device.total_vram_mib) {
    caveats.push(
      `Heuristic VRAM estimate (${estimatedPeakVram} MiB) exceeds detected GPU capacity (${device.total_vram_mib} MiB); verify batch size or mixed precision via calibration.`,
    );
  }

  // Estimate wall time heuristically.
  let estimatedWallSec: number;
  if (study?.config?.max_wall_time_sec) {
    estimatedWallSec = Math.max(10, Math.round(study.config.max_wall_time_sec * 0.5));
    assumptions.push(
      `Study per-run wall-time cap is ${study.config.max_wall_time_sec}s; pre-calibration midpoint heuristic assumes ~50% of cap.`,
    );
  } else if (framework === 'node' || framework === 'sklearn') {
    estimatedWallSec = 30;
    assumptions.push('No study wall-time cap configured; assuming short (~30s) lightweight script runtime.');
  } else if (framework === 'huggingface_trainer' || hints?.uses_pretrained_model) {
    estimatedWallSec = device.mode === 'gpu' ? 300 : 1200;
    assumptions.push('Pretrained transformer workload heuristic without study wall-time cap.');
  } else {
    estimatedWallSec = device.mode === 'gpu' ? 120 : 300;
    assumptions.push('Generic training workload heuristic without study wall-time cap.');
  }

  if (hints?.epochs_hint) {
    assumptions.push(`Static epochs hint observed: ${hints.epochs_hint}.`);
  }
  if (hints?.max_steps_hint) {
    assumptions.push(`Static max_steps hint observed: ${hints.max_steps_hint}.`);
  }

  const wallRange = {
    min: Math.max(1, Math.round(estimatedWallSec * 0.25)),
    max: Math.max(estimatedWallSec + 5, Math.round(estimatedWallSec * 3.0)),
  };

  return {
    source: 'pre_calibration_heuristic',
    calibrated: false,
    calibration_run_id: null,
    estimated_wall_time_sec: estimatedWallSec,
    wall_time_range_sec: wallRange,
    estimated_peak_vram_mib: estimatedPeakVram,
    vram_range_mib: vramRange,
    uncertainty_level: 'high',
    assumptions,
    caveats,
  };
}

// Only for copyable CLI hints. Execution always uses argument arrays.
function shellArgument(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function buildCalibrationDraft(
  realRoot: string,
  recommended: DetectedEntryPoint | null,
  evaluators: DetectedEvaluator[],
  dataAccess: DataAccessReport,
  study: Study | null,
  studyId: string | undefined,
  options: PreflightOptions,
): CalibrationRunDraft {
  const studyTarget = studyId ?? study?.id ?? '<study_id>';
  const proposeCommand = `mlctl preflight --project ${shellArgument(realRoot)} --study ${shellArgument(studyTarget)} --propose-calibration`;
  const approvalCommand = 'mlctl run approve <id> --dialog --launch';
  const verificationGoals = [
    'device',
    'inputs',
    'observed_parameters',
    'metrics',
    'checkpoint_capture',
    'calibrated_runtime_vram',
  ];

  const command =
    study?.config?.command_template?.length
      ? [...study.config.command_template]
      : recommended
        ? [...recommended.suggested_command]
        : null;

  if (!command || command.length === 0) {
    return {
      available: false,
      reason: 'No candidate training entry point or study command_template was detected.',
      spec: null,
      annotations: {
        preflight_calibration: true,
        detected_entry_point: null,
        detected_framework: null,
      },
      approval_required: true,
      auto_approved: false,
      auto_launched: false,
      propose_command: proposeCommand,
      approval_command: approvalCommand,
      verification_goals: verificationGoals,
    };
  }

  const requestedTimeout = options.calibrationTimeoutSec ?? 60;
  const maxStudyCap = study?.config?.max_wall_time_sec ?? 300;
  const calibrationTimeout = Math.max(
    10,
    Math.min(300, Math.floor(Math.min(requestedTimeout, maxStudyCap))),
  );
  const startupTimeout = Math.max(5, Math.min(30, calibrationTimeout));

  const firstAccessibleData = dataAccess.items.find(i => i.accessible)?.path ?? null;
  const firstHashableEval = evaluators.find(e => e.hashable)?.path ?? null;

  const metric = study?.config?.metric ?? 'val_loss';
  const direction: OptimizationDirection = study?.config?.direction ?? 'minimize';
  const protocol = study?.config?.protocol ?? {
    dataset: firstAccessibleData,
    split: 'val',
    evaluation: firstHashableEval,
  };

  const startupCheck: NonNullable<RunSpec['startup_check']> = {
    enabled: true,
    timeout_seconds: startupTimeout,
    stop_on_mismatch: study?.config?.startup_check?.stop_on_mismatch ?? true,
    ...(study?.config?.startup_check?.command?.length
      ? { command: [...study.config.startup_check.command] }
      : {}),
    ...(study?.config?.startup_check?.expected
      ? { expected: study.config.startup_check.expected }
      : {}),
  };

  const spec: RunSpec = {
    name: 'preflight-calibration',
    command,
    ...(study?.config?.eval_command_template?.length
      ? { eval_command: [...study.config.eval_command_template] }
      : {}),
    metric,
    direction,
    protocol,
    purpose: 'exploration',
    seed: 0,
    startup_check: startupCheck,
    timeout_seconds: calibrationTimeout,
  };

  return {
    available: true,
    spec,
    annotations: {
      preflight_calibration: true,
      detected_entry_point: recommended?.path ?? null,
      detected_framework: recommended?.framework ?? null,
    },
    approval_required: true,
    auto_approved: false,
    auto_launched: false,
    propose_command: proposeCommand,
    approval_command: approvalCommand,
    verification_goals: verificationGoals,
  };
}

function measuredWallTimeSec(run: Run, job: Job | null): number | null {
  const candidates = [
    run.summary_metrics?.wall_time_sec,
    run.diagnostics?.wall_time_sec,
    job?.final_wall_time_sec,
    job?.telemetry?.wall_time_sec,
  ];
  for (const val of candidates) {
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      return round2(val);
    }
  }
  if (job?.started_at && job?.finished_at) {
    const startMs = Date.parse(job.started_at);
    const endMs = Date.parse(job.finished_at);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      return round2((endMs - startMs) / 1000);
    }
  }
  return null;
}

/**
 * Inspect a completed separately-approved calibration run and verify device capture,
 * inputs/source provenance, observed startup parameters, ingested metrics, and checkpoint
 * integrity, producing calibrated runtime & VRAM estimates labeled with measured assumptions.
 * Strictly read-only: never mutates the ledger or executes project code.
 */
export function evaluateCalibrationResult(
  store: Store,
  runId: string,
  options: EvaluateCalibrationOptions = {},
): CalibrationEvaluationReport {
  const run = store.run(runId);
  const runStudy = store.study(run.study_id);
  const expectedStudy = options.studyId ? store.study(options.studyId) : runStudy;
  const job = store.jobFor(runId) ?? null;
  const checks: PreflightCheck[] = [];

  const multiplier = options.expectedFullRunMultiplier ?? 1;
  if (typeof multiplier !== 'number' || !Number.isFinite(multiplier) || multiplier <= 0) {
    throw new Error('expectedFullRunMultiplier must be a finite positive number');
  }

  // 0. Calibration provenance & study/epoch binding
  const studyMatches = !options.studyId || run.study_id === options.studyId;
  const epochMatches = (run.protocol_epoch ?? 1) === (expectedStudy.protocol_epoch ?? 1);
  const hasCalibrationAnnotation = run.annotations?.calibration === true;
  const annotatedStudyId =
    typeof run.annotations?.calibration_study_id === 'string'
      ? run.annotations.calibration_study_id
      : null;
  const annotatedStudyMatches =
    !annotatedStudyId || annotatedStudyId === (options.studyId ?? run.study_id);
  const provenanceBindingIssues: string[] = [];
  if (!studyMatches) {
    provenanceBindingIssues.push(
      `run ${run.id} belongs to study ${run.study_id}, not ${options.studyId}`,
    );
  }
  if (!epochMatches) {
    provenanceBindingIssues.push(
      `run protocol_epoch (${run.protocol_epoch ?? 1}) does not match study protocol_epoch (${expectedStudy.protocol_epoch ?? 1})`,
    );
  }
  if (!hasCalibrationAnnotation) {
    provenanceBindingIssues.push('run is missing calibration provenance annotation (annotations.calibration=true)');
  }
  if (!annotatedStudyMatches) {
    provenanceBindingIssues.push(
      `calibration_study_id annotation (${annotatedStudyId}) does not match target study (${options.studyId ?? run.study_id})`,
    );
  }
  if (provenanceBindingIssues.length === 0) {
    checks.push({
      id: 'calibration_provenance',
      label: 'Calibration provenance & study binding',
      status: 'pass',
      message: `Calibration provenance verified for study ${expectedStudy.id} (protocol_epoch=${expectedStudy.protocol_epoch ?? 1}).`,
      details: {
        study_id: run.study_id,
        protocol_epoch: run.protocol_epoch ?? 1,
        calibration_annotated: true,
      },
    });
  } else {
    checks.push({
      id: 'calibration_provenance',
      label: 'Calibration provenance & study binding',
      status: 'fail',
      message: `Calibration provenance check failed: ${provenanceBindingIssues.join('; ')}.`,
      remediation: `Propose a dedicated calibration run on study ${expectedStudy.id} via proposeCalibrationRun / mlctl preflight --propose-calibration.`,
      details: {
        run_study_id: run.study_id,
        expected_study_id: expectedStudy.id,
        run_protocol_epoch: run.protocol_epoch ?? 1,
        expected_protocol_epoch: expectedStudy.protocol_epoch ?? 1,
        calibration_annotated: hasCalibrationAnnotation,
        calibration_study_id: annotatedStudyId,
      },
    });
  }

  // 1. Separate approval & clean completion
  const nonEmptyString = (value: unknown): value is string =>
    typeof value === 'string' && value.trim().length > 0;
  const RECOGNIZED_HUMAN_AUTHORS = new Set([
    'user',
    'human',
    'researcher',
    'desktop_admin',
    'cli_dialog',
    'remote_ed25519',
  ]);
  const RECOGNIZED_HUMAN_CHANNELS = new Set([
    'cli_dialog',
    'desktop_admin',
    'remote_ed25519',
  ]);
  const approvalEvents = store.events({ aggregate_id: run.id, type: 'run.approved', limit: 20 });
  const hasExplicitApprovalEvent = Boolean(run.approval_digest) && approvalEvents.some(ev => {
    const payload =
      ev.payload && typeof ev.payload === 'object' && !Array.isArray(ev.payload)
        ? (ev.payload as Record<string, unknown>)
        : null;
    if (!payload) return false;
    const payloadDigest =
      payload.digest !== undefined
        ? payload.digest
        : payload.approval_digest !== undefined
          ? payload.approval_digest
          : undefined;
    if (
      payload.digest !== undefined &&
      payload.approval_digest !== undefined &&
      payload.digest !== payload.approval_digest
    ) {
      return false;
    }
    const digestBound = nonEmptyString(payloadDigest) && payloadDigest === run.approval_digest;
    if (!digestBound) return false;

    // Require an explicitly recognized human approval actor/channel; reject arbitrary/nonhuman fields.
    const authorFields = [payload.author, payload.by, payload.approver];
    let recognizedHumanActor = false;
    for (const rawActor of authorFields) {
      if (rawActor === undefined) continue;
      if (!nonEmptyString(rawActor)) return false;
      const normalized = rawActor.trim().toLowerCase();
      if (!RECOGNIZED_HUMAN_AUTHORS.has(normalized)) return false;
      recognizedHumanActor = true;
    }
    let recognizedHumanChannel = false;
    if (payload.channel !== undefined) {
      if (!nonEmptyString(payload.channel)) return false;
      const normalizedChannel = payload.channel.trim().toLowerCase();
      if (!RECOGNIZED_HUMAN_CHANNELS.has(normalizedChannel)) return false;
      recognizedHumanChannel = true;
    }
    return recognizedHumanActor || recognizedHumanChannel;
  });
  const expectedApprovalDigest =
    run.provenance &&
    typeof run.provenance.source_digest === 'string' &&
    /^[a-f0-9]{64}$/.test(run.provenance.source_digest)
      ? executionDigest(run.spec, run.provenance)
      : null;
  const approvalDigestMatches = Boolean(
    run.approval_digest && expectedApprovalDigest && run.approval_digest === expectedApprovalDigest,
  );
  const separatelyApproved = Boolean(
    run.approved_at && run.approval_digest && approvalDigestMatches && hasExplicitApprovalEvent,
  );
  const completedCleanly =
    run.kind === 'managed' &&
    run.status === 'completed' &&
    separatelyApproved &&
    Boolean(job && job.status === 'exited' && job.exit_code === 0);

  if (completedCleanly) {
    checks.push({
      id: 'calibration_execution',
      label: 'Calibration execution & approval',
      status: 'pass',
      message: `Calibration run ${run.id} was separately approved at ${run.approved_at} and exited cleanly (exit_code=0).`,
      details: {
        approved_at: run.approved_at,
        approval_event_count: approvalEvents.length,
        approval_digest_matches: approvalDigestMatches,
        job_id: job?.id ?? null,
        exit_code: job?.exit_code ?? null,
      },
    });
  } else {
    checks.push({
      id: 'calibration_execution',
      label: 'Calibration execution & approval',
      status: 'fail',
      message: `Calibration run ${run.id} has not completed cleanly under separate approval (status=${run.status}, approved=${separatelyApproved}, approval_digest_matches=${approvalDigestMatches}, approval_event=${hasExplicitApprovalEvent}, job_status=${job?.status ?? 'none'}, exit_code=${job?.exit_code ?? 'null'}).`,
      remediation: !separatelyApproved
        ? `Approve and launch the calibration run explicitly via: mlctl run approve ${run.id} --dialog --launch`
        : `Inspect calibration run logs via: mlctl logs ${run.id}`,
      details: {
        status: run.status,
        separately_approved: separatelyApproved,
        approval_digest_matches: approvalDigestMatches,
        has_approval_event: hasExplicitApprovalEvent,
        job_status: job?.status ?? null,
        exit_code: job?.exit_code ?? null,
      },
    });
  }

  // 2. Device recorded
  const deviceIds = job?.device_ids ?? null;
  const deviceRecorded = Array.isArray(deviceIds);
  const deviceMode: 'gpu' | 'cpu' | 'unknown' = !deviceRecorded
    ? 'unknown'
    : deviceIds.length > 0
      ? 'gpu'
      : 'cpu';
  const gpuNames: string[] = [];

  if (deviceRecorded) {
    checks.push({
      id: 'calibration_device',
      label: 'Recorded execution device',
      status: 'pass',
      message:
        deviceMode === 'gpu'
          ? `GPU execution recorded on device(s) [${deviceIds.join(', ')}]${gpuNames.length ? ` (${gpuNames.join(', ')})` : ''}.`
          : 'CPU execution recorded (device_ids=[]).',
      details: { mode: deviceMode, device_ids: deviceIds, gpu_names: gpuNames },
    });
  } else {
    checks.push({
      id: 'calibration_device',
      label: 'Recorded execution device',
      status: 'fail',
      message: 'Job device allocation (device_ids) was not recorded for this calibration run.',
      remediation: 'Re-run calibration through managed execution so device_ids are captured on the job record.',
    });
  }

  // 3. Inputs & source provenance
  const provenancePresent = Boolean(
    run.provenance &&
    typeof run.provenance.source_digest === 'string' &&
    /^[a-f0-9]{64}$/.test(run.provenance.source_digest) &&
    Array.isArray(run.provenance.files) &&
    run.provenance.files.length > 0 &&
    run.provenance.files.every(f => typeof f === 'string' && f.length > 0),
  );
  let sourceFilesVerified = false;
  let sourceVerificationScope: 'archived_snapshot' | 'live_workspace' | null = null;
  let sourceVerificationError: string | null = null;
  if (provenancePresent && run.provenance) {
    try {
      const archivedSourceDir = join(runDirectory(store, run.id), 'source');
      assertNoSymlinkStatePath(store, archivedSourceDir);
      let checkRoot: string;
      if (existsSync(archivedSourceDir)) {
        if (!lstatSync(archivedSourceDir).isDirectory()) {
          throw new Error('Archived source snapshot path is not a directory');
        }
        checkRoot = archivedSourceDir;
        sourceVerificationScope = 'archived_snapshot';
      } else {
        checkRoot = runWorkspaceRoot(store, run);
        sourceVerificationScope = 'live_workspace';
      }
      const computedDigest = digestSourceFiles(checkRoot, run.provenance.files);
      if (computedDigest === run.provenance.source_digest) {
        sourceFilesVerified = true;
      } else {
        sourceVerificationError = `Source digest mismatch (${sourceVerificationScope}): expected ${run.provenance.source_digest.slice(0, 12)}, got ${computedDigest.slice(0, 12)}`;
      }
    } catch (err) {
      sourceVerificationError = err instanceof Error ? err.message : String(err);
    }
  }
  let captureVerified: boolean | null = null;
  let captureManifestFiles: Array<{ role: string; sha256: string; captured_path: string }> = [];
  let captureError: string | null = null;
  if (run.capture) {
    try {
      const manifest = verifyCapture(store, run);
      if (manifest.run_id !== run.id || run.capture.status !== 'complete' || manifest.errors.length) {
        throw new Error('Incomplete capture or incorrect run identity');
      }
      const gpu = manifest.environment.gpu as { devices?: Array<{ name?: string }> } | undefined;
      if (Array.isArray(gpu?.devices)) {
        for (const device of gpu.devices) {
          if (typeof device?.name === 'string' && device.name.trim()) gpuNames.push(device.name.trim());
        }
      }
      captureVerified = true;
      captureManifestFiles = manifest.files.map(f => ({
        role: f.role,
        sha256: f.sha256,
        captured_path: f.captured_path,
      }));
    } catch (err) {
      captureVerified = false;
      captureError = err instanceof Error ? err.message : String(err);
    }
  }

  if (!provenancePresent || !sourceFilesVerified || captureVerified === false) {
    checks.push({
      id: 'calibration_inputs_provenance',
      label: 'Inputs & source provenance',
      status: 'fail',
      message: !provenancePresent
        ? 'Source provenance snapshot is missing or incomplete.'
        : !sourceFilesVerified
          ? `Source provenance verification failed: ${sourceVerificationError}.`
          : `Captured artifact manifest failed integrity verification: ${captureError}.`,
      remediation: 'Ensure calibration runs as a managed run with valid source files and unmodified capture artifacts.',
      details: {
        provenance_present: provenancePresent,
        source_files_verified: sourceFilesVerified,
        source_verification_scope: sourceVerificationScope,
        source_verification_error: sourceVerificationError,
        source_digest: run.provenance?.source_digest ?? null,
        capture_verified: captureVerified,
        capture_error: captureError,
      },
    });
  } else if (!run.spec.protocol.dataset || !run.spec.protocol.split || !run.spec.protocol.evaluation) {
    checks.push({
      id: 'calibration_inputs_provenance',
      label: 'Inputs & source provenance',
      status: 'warn',
      message: `Source provenance verified (${run.provenance!.files.length} file(s), digest ${run.provenance!.source_digest.slice(0, 12)}), but protocol identity is partially unspecified.`,
      remediation: 'Populate protocol { dataset, split, evaluation } and split_digest before launching baseline/study runs.',
      details: {
        source_digest: run.provenance!.source_digest,
        source_file_count: run.provenance!.files.length,
        protocol: run.spec.protocol,
        capture_verified: captureVerified,
      },
    });
  } else {
    checks.push({
      id: 'calibration_inputs_provenance',
      label: 'Inputs & source provenance',
      status: 'pass',
      message: `Source provenance (${run.provenance!.files.length} file(s)) and protocol (${run.spec.protocol.dataset}/${run.spec.protocol.split}/${run.spec.protocol.evaluation}) verified.`,
      details: {
        source_digest: run.provenance!.source_digest,
        source_file_count: run.provenance!.files.length,
        protocol: run.spec.protocol,
        split_digest: run.spec.split_digest ?? null,
        capture_verified: captureVerified,
      },
    });
  }

  // 4. Observed parameters / startup_check_report
  const report = run.startup_check_report ?? null;
  const startupCheckRequired = Boolean(
    run.spec.startup_check?.enabled ||
    runStudy.config?.startup_check?.enabled ||
    expectedStudy.config?.startup_check?.enabled,
  );
  if (!report) {
    checks.push({
      id: 'calibration_observed_parameters',
      label: 'Observed parameters & startup check',
      status: startupCheckRequired ? 'fail' : 'warn',
      message: startupCheckRequired
        ? 'Startup check is required, but no startup_check_report was recorded.'
        : 'No startup_check_report was recorded; trainer did not emit observed parameters to MLSTACK_STARTUP_REPORT_PATH.',
      remediation: 'Emit a JSON startup report (model, optimizer, scheduler, parameters) to os.environ["MLSTACK_STARTUP_REPORT_PATH"] when MLSTACK_STARTUP_CHECK=1.',
      details: {
        startup_check_present: false,
        startup_check_required: startupCheckRequired,
        declared_parameters: run.spec.parameters ?? null,
      },
    });
  } else if (report.status === 'mismatch' || report.status === 'error') {
    checks.push({
      id: 'calibration_observed_parameters',
      label: 'Observed parameters & startup check',
      status: 'fail',
      message:
        report.status === 'mismatch'
          ? `Startup check detected ${report.mismatches.length} parameter/configuration mismatch(es).`
          : `Startup check errored: ${report.error ?? 'unknown error'}.`,
      remediation: 'Fix the training script so runtime model/optimizer/parameters match the declared specification, then recalibrate.',
      details: {
        startup_check_status: report.status,
        mismatches: report.mismatches,
        error: report.error ?? null,
      },
    });
  } else if (report.status === 'unverified') {
    checks.push({
      id: 'calibration_observed_parameters',
      label: 'Observed parameters & startup check',
      status: startupCheckRequired ? 'fail' : 'warn',
      message: `Startup check ran with unverified fields: ${report.unverified_fields.join(', ')}.`,
      remediation: 'Report all expected fields (model, optimizer, scheduler, parameters) in MLSTACK_STARTUP_REPORT_PATH.',
      details: {
        startup_check_status: report.status,
        startup_check_required: startupCheckRequired,
        observed: report.observed ?? null,
        unverified_fields: report.unverified_fields,
      },
    });
  } else {
    checks.push({
      id: 'calibration_observed_parameters',
      label: 'Observed parameters & startup check',
      status: 'pass',
      message: 'Startup check verified observed model, optimizer, scheduler, and parameters.',
      details: {
        startup_check_status: report.status,
        observed: report.observed ?? null,
      },
    });
  }

  // 5. Ingested metrics (derive primaryFinal strictly from readable metricPoints; never fall back to cached summary_metrics)
  let points: ReturnType<typeof metricPoints> = [];
  let metricsReadError: string | null = null;
  if (run.ingestion === 'complete') {
    try {
      points = metricPoints(store, run);
    } catch (err) {
      metricsReadError = err instanceof Error ? err.message : String(err);
    }
  }
  const evState: 'verified' | 'missing' | 'changed' | 'absent' = run.metrics_evidence
    ? evidenceState(store, run.metrics_evidence)
    : 'absent';
  const primaryPts = points.filter(p => p.name === run.spec.metric).sort((a, b) => a.step - b.step);
  const hasNonFinitePrimary = primaryPts.some(p => typeof p.value !== 'number' || !Number.isFinite(p.value));
  const rawLastPrimary = primaryPts.at(-1)?.value;
  const primaryFinal =
    !hasNonFinitePrimary && typeof rawLastPrimary === 'number' && Number.isFinite(rawLastPrimary)
      ? rawLastPrimary
      : null;
  const primaryBest =
    primaryPts.length > 0 && !hasNonFinitePrimary
      ? run.spec.direction === 'maximize'
        ? Math.max(...primaryPts.map(p => p.value))
        : Math.min(...primaryPts.map(p => p.value))
      : null;
  const metricNames = [...new Set(points.map(p => p.name))].sort();

  const hasVerifiedMetricsEvidence = Boolean(
    run.metrics_evidence &&
    run.metrics_evidence.run_id === run.id &&
    run.metrics_evidence.kind === 'metrics' &&
    evState === 'verified',
  );

  if (
    run.ingestion === 'complete' &&
    !run.ingestion_error &&
    !metricsReadError &&
    primaryFinal !== null &&
    hasVerifiedMetricsEvidence
  ) {
    checks.push({
      id: 'calibration_metrics',
      label: 'Ingested structured metrics',
      status: 'pass',
      message: `Ingested ${points.length} metric point(s) across ${metricNames.length} series (${run.spec.metric}=${primaryFinal}).`,
      details: {
        primary_metric: run.spec.metric,
        primary_final: primaryFinal,
        primary_best: primaryBest,
        point_count: points.length,
        metric_names: metricNames,
        evidence_state: evState,
      },
    });
  } else {
    checks.push({
      id: 'calibration_metrics',
      label: 'Ingested structured metrics',
      status: 'fail',
      message: `Metric ingestion incomplete, immutable metric evidence unverified, or primary metric "${run.spec.metric}" missing (ingestion=${run.ingestion}, evidence=${evState}${run.ingestion_error ? `, error=${run.ingestion_error}` : ''}${metricsReadError ? `, read_error=${metricsReadError}` : ''}).`,
      remediation: `Write finite JSON/JSONL metrics including "${run.spec.metric}" to os.environ["MLSTACK_METRICS_JSONL_PATH"] (or MLSTACK_METRICS_PATH).`,
      details: {
        ingestion: run.ingestion,
        ingestion_error: run.ingestion_error,
        primary_metric: run.spec.metric,
        point_count: points.length,
        evidence_state: evState,
      },
    });
  }

  // 6. Checkpoint capture (when checkpoints exist)
  const registeredCkpts = run.checkpoints ?? [];
  const ckptItems = registeredCkpts.map(ckpt => ({
    step: ckpt.step,
    path: ckpt.path,
    sha256: ckpt.sha256,
    state: ckpt.run_id === run.id ? verifyCheckpointRef(store, ckpt) : 'changed' as const,
  }));
  const verifiedCkpts = ckptItems.filter(c => c.state === 'verified').length;
  const failedCkpts = ckptItems.length - verifiedCkpts;

  const registeredAbsPaths = new Set(registeredCkpts.map(c => resolve(store.root, c.path)));
  const unregisteredFiles: string[] = [];
  const ckptDir = join(runDirectory(store, run.id), 'checkpoints');
  try {
    assertNoSymlinkStatePath(store, ckptDir);
    if (existsSync(ckptDir)) {
      for (const entry of readdirSync(ckptDir, { withFileTypes: true })) {
        if (!entry.isFile() || entry.name.startsWith('.')) continue;
        const abs = join(ckptDir, entry.name);
        if (!registeredAbsPaths.has(resolve(abs))) {
          unregisteredFiles.push(relative(store.root, abs).replace(/\\/g, '/'));
        }
      }
    }
  } catch {
    // Never enumerate an unsafe directory. Only registered checkpoints count as evidence.
  }

  const inCaptureManifest: boolean | null =
    registeredCkpts.length === 0 || captureVerified === null
      ? null
      : registeredCkpts.every(ckpt =>
          captureManifestFiles.some(
            f => f.role === 'checkpoint' && f.sha256 === ckpt.sha256 && f.captured_path === ckpt.path,
          ),
        );

  if (registeredCkpts.length > 0) {
    if (failedCkpts > 0) {
      checks.push({
        id: 'calibration_checkpoints',
        label: 'Checkpoint capture',
        status: 'fail',
        message: `${failedCkpts}/${registeredCkpts.length} registered checkpoint(s) failed integrity verification.`,
        remediation: 'Re-run calibration and verify immutable checkpoints are not modified or deleted.',
        details: { items: ckptItems },
      });
    } else if (inCaptureManifest !== true) {
      checks.push({
        id: 'calibration_checkpoints',
        label: 'Checkpoint capture',
        status: options.requireCheckpoint ? 'fail' : 'warn',
        message: 'The verified capture manifest does not cover all registered checkpoints.',
        remediation: captureVerified
          ? `Add verified checkpoints with mlctl checkpoint capture ${run.id}`
          : 'Resolve the missing or invalid artifact capture before calibrating.',
        details: { verified: verifiedCkpts, items: ckptItems },
      });
    } else {
      checks.push({
        id: 'calibration_checkpoints',
        label: 'Checkpoint capture',
        status: 'pass',
        message: `Verified ${verifiedCkpts} immutable checkpoint(s)${inCaptureManifest ? ' (referenced in capture manifest)' : ''}.`,
        details: { verified: verifiedCkpts, in_capture_manifest: inCaptureManifest, items: ckptItems },
      });
    }
  } else if (unregisteredFiles.length > 0) {
    checks.push({
      id: 'calibration_checkpoints',
      label: 'Checkpoint capture',
      status: options.requireCheckpoint ? 'fail' : 'warn',
      message: options.requireCheckpoint
        ? `Verified checkpoint capture is required, but found only ${unregisteredFiles.length} unregistered file(s) in run checkpoints directory.`
        : `Found ${unregisteredFiles.length} unregistered checkpoint file(s) in run checkpoints directory; register them via saveCheckpoint for immutable hashing.`,
      remediation: `Register checkpoints using: mlctl checkpoint save ${run.id} --step <step> --file <path>`,
      details: { unregistered_files: unregisteredFiles, require_checkpoint: Boolean(options.requireCheckpoint) },
    });
  } else {
    checks.push({
      id: 'calibration_checkpoints',
      label: 'Checkpoint capture',
      status: options.requireCheckpoint ? 'fail' : 'warn',
      message: options.requireCheckpoint
        ? 'Verified checkpoint capture is required, but no checkpoints were saved during calibration.'
        : 'No checkpoints were saved during calibration; checkpoint capture remains unverified.',
      remediation: `Register a checkpoint with mlctl checkpoint save ${run.id} --step <step> --file <path>, then run mlctl checkpoint capture ${run.id}.`,
      details: { require_checkpoint: Boolean(options.requireCheckpoint) },
    });
  }

  // 7. Calibrated runtime & VRAM estimates
  const measuredWall = measuredWallTimeSec(run, job);
  let measuredVram: number | null = null;
  let vramSource: 'diagnostics' | 'telemetry' | 'startup_check' | 'cpu_mode' | 'unobserved' = 'unobserved';

  if (typeof run.diagnostics?.peak_vram_mib === 'number' && Number.isFinite(run.diagnostics.peak_vram_mib)) {
    measuredVram = Math.round(run.diagnostics.peak_vram_mib);
    vramSource = 'diagnostics';
  } else if (typeof job?.telemetry?.peak_vram_mib === 'number' && Number.isFinite(job.telemetry.peak_vram_mib)) {
    measuredVram = Math.round(job.telemetry.peak_vram_mib);
    vramSource = 'telemetry';
  } else if (
    typeof report?.observed?.estimated_vram_mib === 'number' &&
    Number.isFinite(report.observed.estimated_vram_mib)
  ) {
    measuredVram = Math.round(report.observed.estimated_vram_mib);
    vramSource = 'startup_check';
  } else if (deviceMode === 'cpu') {
    measuredVram = 0;
    vramSource = 'cpu_mode';
  }

  const stepsPerSec =
    typeof run.diagnostics?.steps_per_sec === 'number' && Number.isFinite(run.diagnostics.steps_per_sec)
      ? round2(run.diagnostics.steps_per_sec)
      : typeof job?.telemetry?.steps_per_sec === 'number' && Number.isFinite(job.telemetry.steps_per_sec)
        ? round2(job.telemetry.steps_per_sec)
        : null;

  const estWall = measuredWall !== null ? round2(measuredWall * multiplier) : null;
  const wallRange =
    estWall !== null
      ? multiplier === 1
        ? { min: round2(estWall * 0.85), max: round2(estWall * 1.25) }
        : { min: round2(estWall * 0.75), max: round2(estWall * 1.5) }
      : null;

  const vramRange =
    measuredVram !== null
      ? measuredVram === 0
        ? { min: 0, max: 0 }
        : { min: Math.round(measuredVram * 0.9), max: Math.round(measuredVram * 1.15) }
      : null;

  const uncertainty: UncertaintyLevel =
    measuredWall === null
      ? 'high'
      : multiplier === 1 && (deviceMode === 'cpu' || vramSource === 'diagnostics' || vramSource === 'telemetry')
        ? 'low'
        : 'medium';

  const assumptions: string[] = [
    `Calibrated from separately approved run ${run.id} (status=${run.status}, approved_at=${run.approved_at ?? 'none'}).`,
    measuredWall !== null
      ? `Measured calibration wall time: ${measuredWall}s on ${deviceMode === 'gpu' ? `GPU [${deviceIds!.join(', ')}]` : deviceMode === 'cpu' ? 'CPU' : 'unknown device'}.`
      : 'Wall time could not be measured from calibration run records.',
    multiplier === 1
      ? 'Scaling multiplier: 1x (assumes full run matches calibration step/epoch budget).'
      : `Scaling multiplier: ${multiplier}x linear extrapolation from calibration wall time.`,
    vramSource === 'cpu_mode'
      ? 'Measured device mode is CPU-only (device_ids=[]); peak GPU VRAM is 0 MiB.'
      : measuredVram !== null
        ? `${vramSource === 'startup_check' ? 'Startup estimate of' : 'Measured'} peak VRAM: ${measuredVram} MiB (source: ${vramSource}).`
        : 'Peak GPU VRAM was not observed in telemetry, diagnostics, or startup_check_report.',
    `Assumes full runs preserve hardware, batch size, model dimensions, and precision from calibration run ${run.id}.`,
  ];
  if (stepsPerSec !== null) {
    assumptions.push(`Observed calibration throughput: ${stepsPerSec} steps/sec.`);
  }

  const caveats: string[] = [
    'Changing batch size, sequence length, model width/depth, or precision invalidates calibrated VRAM and wall-time estimates.',
  ];
  if (multiplier > 1) {
    caveats.push('Linear wall-time extrapolation does not account for non-linear evaluation, checkpoint I/O, or thermal throttling overhead.');
  }
  if (vramSource === 'startup_check') {
    caveats.push('VRAM came from startup_check_report.observed.estimated_vram_mib rather than sustained runtime telemetry.');
  }
  if (vramSource === 'unobserved') {
    caveats.push('No GPU VRAM telemetry was sampled during calibration; short runs can finish before the telemetry poll interval.');
  }

  const calibratedEstimate: ResourceEstimate = {
    source: 'calibrated_run',
    calibrated: true,
    calibration_run_id: run.id,
    estimated_wall_time_sec: estWall,
    wall_time_range_sec: wallRange,
    estimated_peak_vram_mib: measuredVram,
    vram_range_mib: vramRange,
    uncertainty_level: uncertainty,
    assumptions,
    caveats,
  };

  const pass = checks.filter(c => c.status === 'pass').length;
  const warn = checks.filter(c => c.status === 'warn').length;
  const fail = checks.filter(c => c.status === 'fail').length;
  const status: CalibrationEvaluationReport['status'] =
    fail > 0 ? 'failed' : warn > 0 ? 'verified_with_warnings' : 'verified';

  const nextSteps = [
    ...new Set([
      ...checks.filter(c => c.status === 'fail' && c.remediation).map(c => c.remediation!),
      ...checks.filter(c => c.status === 'warn' && c.remediation).map(c => c.remediation!),
    ]),
  ];

  return {
    schema_version: 1,
    run_id: run.id,
    study_id: run.study_id,
    evaluated_at: new Date().toISOString(),
    status,
    ready_for_baseline: fail === 0,
    summary: { pass, warn, fail },
    separately_approved: separatelyApproved,
    device: {
      recorded: deviceRecorded,
      mode: deviceMode,
      device_ids: deviceIds,
      gpu_names: gpuNames,
    },
    inputs_and_provenance: {
      provenance_present: provenancePresent,
      source_digest: run.provenance?.source_digest ?? null,
      source_file_count: run.provenance?.files.length ?? 0,
      protocol: run.spec.protocol,
      split_digest: run.spec.split_digest ?? null,
      capture_verified: captureVerified,
    },
    observed_parameters: {
      startup_check_present: Boolean(report),
      startup_check_status: report?.status ?? null,
      observed: report?.observed ?? null,
      mismatches: report?.mismatches ?? [],
      unverified_fields: report?.unverified_fields ?? [],
      declared_parameters: run.spec.parameters ?? null,
    },
    metrics: {
      ingestion: run.ingestion,
      primary_metric: run.spec.metric,
      primary_final: primaryFinal,
      primary_best: primaryBest,
      point_count: points.length,
      metric_names: metricNames,
      evidence_state: evState,
    },
    checkpoint_capture: {
      checkpoints_present: registeredCkpts.length > 0,
      total: registeredCkpts.length,
      verified: verifiedCkpts,
      failed: failedCkpts,
      in_capture_manifest: inCaptureManifest,
      unregistered_files: unregisteredFiles,
      items: ckptItems,
    },
    calibrated_estimate: fail === 0 ? calibratedEstimate : null,
    checks,
    next_steps: nextSteps,
  };
}

/**
 * Side-effect-free experiment preflight inspection.
 * NEVER executes project code, NEVER mutates the ledger, NEVER auto-approves or launches runs.
 */
export function runExperimentPreflight(
  root: string,
  options: PreflightOptions = {},
): ExperimentPreflightReport {
  const realRoot = realpathSync(resolve(root));
  const maxDepth = Math.max(1, Math.min(8, options.maxDepth ?? 4));
  const maxFiles = Math.max(50, Math.min(10_000, options.maxFiles ?? 2000));

  const studyId = options.studyId ?? (options.calibrationRunId ? options.store?.run(options.calibrationRunId).study_id : undefined);
  const study = options.store && studyId ? options.store.study(studyId) : null;

  const studyCommandScripts = new Set(extractCommandScripts(realRoot, study?.config?.command_template));
  const studyEvalScripts = new Set(extractCommandScripts(realRoot, study?.config?.eval_command_template));

  const rejectedSymlinks: Array<{ path: string; reason: string }> = [];
  const skippedSymlinks: string[] = [];
  let secretPathsSkipped = 0;

  const entryPoints: DetectedEntryPoint[] = [];
  const detectedEvalPaths = new Set<string>();
  const detectedDataDirs = new Set<string>();
  const staticDataHints = new Set<string>();
  let filesScanned = 0;

  function walk(dir: string, depth: number): void {
    if (depth > maxDepth || filesScanned >= maxFiles) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (filesScanned >= maxFiles) break;
      const full = join(dir, entry.name);
      const rel = relative(realRoot, full).replace(/\\/g, '/');

      if (entry.isSymbolicLink()) {
        try {
          const target = realpathSync(full);
          if (!isInsideRoot(realRoot, target)) {
            rejectedSymlinks.push({ path: rel, reason: 'symlink_escapes_root' });
          } else {
            skippedSymlinks.push(rel);
          }
        } catch {
          rejectedSymlinks.push({ path: rel, reason: 'symlink_unresolvable' });
        }
        continue;
      }

      if (PROTECTED_PATH_SEGMENTS.has(entry.name)) {
        if (entry.name === '.ssh' || entry.name === '.aws') secretPathsSkipped += 1;
        continue;
      }
      if (isForbiddenSecretSegment(entry.name)) {
        secretPathsSkipped += 1;
        continue;
      }
      if (IGNORED_DIRS.has(entry.name)) {
        continue;
      }

      if (entry.isDirectory()) {
        if (depth === 0 && DATA_DIR_NAMES.has(entry.name.toLowerCase())) {
          detectedDataDirs.add(rel);
          continue;
        }
        if (TEST_DIR_NAMES.has(entry.name.toLowerCase())) {
          continue;
        }
        walk(full, depth + 1);
        continue;
      }

      if (!entry.isFile()) continue;
      filesScanned += 1;

      const ext = extname(entry.name).toLowerCase();
      if (!SCRIPT_EXTENSIONS.has(ext) || isTestFileName(entry.name)) continue;

      const analyzed = analyzeEntryPoint(rel, full, studyCommandScripts);
      for (const hint of analyzed.dataHints) staticDataHints.add(hint);
      if (analyzed.isEvaluatorName) {
        detectedEvalPaths.add(rel);
      } else if (analyzed.entryPoint) {
        entryPoints.push(analyzed.entryPoint);
      }
    }
  }

  walk(realRoot, 0);

  // Ensure study command_template scripts were analyzed even if nested deeper than maxDepth.
  for (const rel of studyCommandScripts) {
    if (entryPoints.some(e => e.path === rel)) continue;
    const abs = resolve(realRoot, rel);
    const analyzed = analyzeEntryPoint(rel, abs, studyCommandScripts);
    if (analyzed.entryPoint) entryPoints.push(analyzed.entryPoint);
  }

  entryPoints.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  const recommendedEntryPoint = entryPoints[0] ?? null;

  // Evaluator integrity
  const evaluatorMap = new Map<string, DetectedEvaluator['source']>();
  for (const p of study?.config?.immutable_paths ?? []) evaluatorMap.set(p, 'study_immutable');
  for (const p of studyEvalScripts) {
    if (!evaluatorMap.has(p)) evaluatorMap.set(p, 'study_eval_command');
  }
  for (const p of options.evaluatorPaths ?? []) {
    if (!evaluatorMap.has(p)) evaluatorMap.set(p, 'explicit');
  }
  for (const p of [...detectedEvalPaths].sort()) {
    if (!evaluatorMap.has(p)) evaluatorMap.set(p, 'detected');
  }

  const evaluators: DetectedEvaluator[] = [];
  for (const [evalPath, source] of evaluatorMap.entries()) {
    evaluators.push(checkEvaluatorFile(realRoot, evalPath, source));
  }

  const evalIssues: string[] = [];
  for (const ev of evaluators) {
    if (!ev.exists || !ev.hashable) {
      evalIssues.push(ev.error ?? `Evaluator ${ev.path} is not accessible or hashable`);
    }
  }

  const immutablePaths = study?.config?.immutable_paths ? [...study.config.immutable_paths] : [];
  let immutableDigestVerified: boolean | null = null;
  let immutableDigestExpected: string | null = study?.config?.immutable_digest ?? null;
  let immutableDigestActual: string | null = null;

  if (study?.config && immutablePaths.length > 0) {
    try {
      if (study.base_ref && gitRefExists(realRoot, study.base_ref)) {
        immutableDigestActual = computeImmutableDigestFromRef(realRoot, study.base_ref, immutablePaths);
      } else {
        immutableDigestActual = computeImmutableDigest(realRoot, immutablePaths);
      }
      if (immutableDigestExpected) {
        immutableDigestVerified = immutableDigestActual === immutableDigestExpected;
        if (!immutableDigestVerified) {
          evalIssues.push(
            `Immutable path digest mismatch (expected ${immutableDigestExpected.slice(0, 12)}, got ${immutableDigestActual.slice(0, 12)}).`,
          );
        }
      }
    } catch (err) {
      immutableDigestVerified = false;
      evalIssues.push(`Immutable path digest check failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const evalStatus: PreflightCheckStatus =
    evalIssues.length > 0 ? 'fail' : evaluators.length > 0 ? 'pass' : 'warn';

  const evaluatorIntegrity: EvaluatorIntegrityReport = {
    status: evalStatus,
    evaluators,
    immutable_paths: immutablePaths,
    immutable_digest_verified: immutableDigestVerified,
    immutable_digest_expected: immutableDigestExpected,
    immutable_digest_actual: immutableDigestActual,
    issues: evalIssues,
  };

  // Data / input access check
  const dataCandidates = new Map<string, DataAccessItem['source']>();
  for (const p of options.datasetPaths ?? []) dataCandidates.set(p, 'explicit');
  if (study?.config?.protocol?.dataset) {
    const ds = study.config.protocol.dataset.trim();
    if (ds && (ds.includes('/') || existsSync(resolve(realRoot, ds)))) {
      if (!dataCandidates.has(ds)) dataCandidates.set(ds, 'study_protocol');
    } else if (ds && existsSync(resolve(realRoot, 'data', ds))) {
      const candidate = `data/${ds}`;
      if (!dataCandidates.has(candidate)) dataCandidates.set(candidate, 'study_protocol');
    } else if (ds && existsSync(resolve(realRoot, 'datasets', ds))) {
      const candidate = `datasets/${ds}`;
      if (!dataCandidates.has(candidate)) dataCandidates.set(candidate, 'study_protocol');
    }
  }
  for (const dir of [...detectedDataDirs].sort()) {
    if (!dataCandidates.has(dir)) dataCandidates.set(dir, 'detected_dir');
  }
  for (const hint of [...staticDataHints].sort()) {
    if (!dataCandidates.has(hint)) dataCandidates.set(hint, 'static_hint');
  }

  const dataItems: DataAccessItem[] = [];
  for (const [dataPath, source] of dataCandidates.entries()) {
    dataItems.push(checkDataAccessPath(realRoot, dataPath, source));
  }
  const dataIssues: string[] = [];
  let hasExplicitDataFailure = false;
  for (const item of dataItems) {
    if (!item.accessible) {
      if (item.source === 'explicit' || item.kind === 'rejected') {
        hasExplicitDataFailure = true;
      }
      dataIssues.push(item.error ?? `Dataset path inaccessible: ${item.path}`);
    }
  }
  const accessibleDataCount = dataItems.filter(i => i.accessible).length;
  const dataStatus: PreflightCheckStatus =
    hasExplicitDataFailure ? 'fail' : accessibleDataCount > 0 ? 'pass' : 'warn';

  const dataAccess: DataAccessReport = {
    status: dataStatus,
    items: dataItems,
    accessible_count: accessibleDataCount,
    issues: dataIssues,
  };

  // GPU / device availability
  const detectedGpuIds = options.availableGpuIds ?? detectAvailableGpuIds(options.env);
  const gpus = probeGpuDetails(detectedGpuIds, options);
  const knownVrams = gpus
    .map(g => g.total_vram_mib)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
  const totalVramMib = knownVrams.length > 0 ? Math.min(...knownVrams) : null;

  const concurrency = study?.config
    ? resolveStudyConcurrency(study.config, { availableGpuIds: detectedGpuIds, env: options.env })
    : null;
  const slotPool = options.store
    ? getSlotPoolStatus(options.store, options.studyId, { availableGpuIds: detectedGpuIds, env: options.env })
    : null;

  const effectiveMode: 'gpu' | 'cpu' =
    concurrency ? concurrency.mode : detectedGpuIds.length > 0 ? 'gpu' : 'cpu';

  let deviceStatus: PreflightCheckStatus = 'pass';
  let deviceNote: string | null = concurrency?.note ?? null;
  if (concurrency && concurrency.effective_max_concurrent_runs <= 0) {
    deviceStatus = 'fail';
  } else if (slotPool && slotPool.mode === 'gpu' && slotPool.free_device_ids.length === 0) {
    deviceStatus = 'warn';
    deviceNote =
      deviceNote ??
      `All detected GPU device(s) are currently occupied (leased=[${slotPool.leased_device_ids.join(', ')}], quarantined=[${(slotPool.quarantined_device_ids ?? []).join(', ')}]).`;
  } else if (effectiveMode === 'cpu' && recommendedEntryPoint?.static_hints.uses_cuda) {
    deviceStatus = 'warn';
    deviceNote =
      deviceNote ??
      `Entry point ${recommendedEntryPoint.path} references CUDA/GPU, but no GPU devices were detected on this host.`;
  } else if (concurrency?.note) {
    deviceStatus = 'warn';
  }

  const device: PreflightDeviceReport = {
    status: deviceStatus,
    mode: effectiveMode,
    available_device_ids: concurrency ? concurrency.available_device_ids : [...detectedGpuIds],
    gpus,
    total_vram_mib: totalVramMib,
    allowed_device_ids: study?.config?.allowed_device_ids ? [...study.config.allowed_device_ids] : null,
    effective_max_concurrent_runs: concurrency?.effective_max_concurrent_runs ?? null,
    free_device_ids: slotPool ? [...slotPool.free_device_ids] : null,
    leased_device_ids: slotPool ? [...slotPool.leased_device_ids] : null,
    quarantined_device_ids: slotPool ? [...(slotPool.quarantined_device_ids ?? [])] : null,
    note: deviceNote,
  };

  // Remaining study budget (if studyId + store supplied)
  let budget: PreflightBudgetReport | null = null;
  if (study && options.store) {
    const usage = studyBudgetUsage(options.store, study.id);
    const cfg = study.config ?? null;
    if (cfg) {
      const runsRemaining = Math.max(0, cfg.max_runs - usage.runs_used);
      const reservedConfirmations = cfg.reserved_confirmations ?? 0;
      const explorationRemaining = Math.max(0, cfg.max_runs - reservedConfirmations - usage.exploration_runs_used);
      const wallRemaining = Math.max(0, round2(cfg.max_total_wall_time_sec - usage.total_wall_time_sec));
      const exhausted = runsRemaining <= 0 || wallRemaining <= 0;
      const budgetStatus: PreflightCheckStatus = exhausted
        ? 'fail'
        : explorationRemaining <= 0
          ? 'warn'
          : 'pass';
      const note = exhausted
        ? `Study budget exhausted (${usage.runs_used}/${cfg.max_runs} runs, ${usage.total_wall_time_sec}s/${cfg.max_total_wall_time_sec}s wall time).`
        : explorationRemaining <= 0
          ? `Only confirmation-reserved run slots remain (${runsRemaining} total, ${reservedConfirmations} reserved for confirmation).`
          : null;
      budget = {
        status: budgetStatus,
        study_id: study.id,
        study_mode: study.mode ?? 'interactive',
        study_status: study.status ?? 'active',
        runs_used: usage.runs_used,
        max_runs: cfg.max_runs,
        runs_remaining: runsRemaining,
        confirmations_used: usage.confirmations_used,
        reserved_confirmations: reservedConfirmations,
        exploration_runs_used: usage.exploration_runs_used,
        exploration_runs_remaining: explorationRemaining,
        total_wall_time_sec: usage.total_wall_time_sec,
        max_wall_time_sec: cfg.max_wall_time_sec,
        max_total_wall_time_sec: cfg.max_total_wall_time_sec,
        wall_time_remaining_sec: wallRemaining,
        exhausted,
        note,
      };
    } else {
      budget = {
        status: 'pass',
        study_id: study.id,
        study_mode: study.mode ?? 'interactive',
        study_status: study.status ?? 'active',
        runs_used: usage.runs_used,
        max_runs: null,
        runs_remaining: null,
        confirmations_used: usage.confirmations_used,
        reserved_confirmations: 0,
        exploration_runs_used: usage.exploration_runs_used,
        exploration_runs_remaining: null,
        total_wall_time_sec: usage.total_wall_time_sec,
        max_wall_time_sec: null,
        max_total_wall_time_sec: null,
        wall_time_remaining_sec: null,
        exhausted: false,
        note: 'Interactive study has no fixed autonomous budget cap.',
      };
    }
  }

  // Calibration evaluation (explicit calibrationRunId or latest completed preflight calibration run in study)
  let calibrationEvaluation: CalibrationEvaluationReport | null = null;
  if (options.store) {
    let targetCalRunId = options.calibrationRunId ?? null;
    if (!targetCalRunId && study) {
      const completedCalibration = options.store
        .runsForStudy(study.id)
        .filter(
          r =>
            r.status === 'completed' &&
            r.annotations?.calibration === true &&
            (r.protocol_epoch ?? 1) === (study.protocol_epoch ?? 1) &&
            Boolean(r.approved_at && r.approval_digest),
        )
        .at(-1);
      if (completedCalibration) targetCalRunId = completedCalibration.id;
    }
    if (targetCalRunId) {
      calibrationEvaluation = evaluateCalibrationResult(options.store, targetCalRunId, {
        requireCheckpoint: true,
        studyId,
        expectedFullRunMultiplier: options.expectedFullRunMultiplier,
      });
    }
  }

  const resourceEstimate =
    calibrationEvaluation?.calibrated_estimate ?? buildHeuristicResourceEstimate(recommendedEntryPoint, device, study);

  const calibrationDraft = buildCalibrationDraft(
    realRoot,
    recommendedEntryPoint,
    evaluators,
    dataAccess,
    study,
    options.studyId,
    options,
  );

  // Assemble summary checks
  const checks: PreflightCheck[] = [];

  if (recommendedEntryPoint) {
    checks.push({
      id: 'entry_point',
      label: 'Training entry point',
      status: recommendedEntryPoint.confidence === 'low' ? 'warn' : 'pass',
      message: `Detected training entry point ${recommendedEntryPoint.path} (${recommendedEntryPoint.framework}, confidence=${recommendedEntryPoint.confidence}).`,
      ...(recommendedEntryPoint.confidence === 'low'
        ? { remediation: 'Confirm the training entry point and specify an explicit command_template in your Study Contract.' }
        : {}),
      details: {
        path: recommendedEntryPoint.path,
        framework: recommendedEntryPoint.framework,
        confidence: recommendedEntryPoint.confidence,
        total_candidates: entryPoints.length,
      },
    });
  } else {
    checks.push({
      id: 'entry_point',
      label: 'Training entry point',
      status: 'fail',
      message: 'No training entry point detected in project root.',
      remediation: 'Add a training script (e.g., train.py, src/train.py, train.mjs) or specify command_template in a Study Contract.',
    });
  }

  if (rejectedSymlinks.length > 0) {
    checks.push({
      id: 'path_safety',
      label: 'Path & symlink safety',
      status: 'warn',
      message: `Rejected ${rejectedSymlinks.length} symlink(s) escaping project root or unresolvable (excluded from preflight).`,
      remediation: 'Replace external or broken symlinks with canonical project-contained files or explicit symlink_caches.',
      details: { rejected_symlinks: rejectedSymlinks, secret_paths_skipped: secretPathsSkipped },
    });
  } else {
    checks.push({
      id: 'path_safety',
      label: 'Path & symlink safety',
      status: 'pass',
      message: `Preflight scan stayed strictly inside project root (${secretPathsSkipped} secret path(s) skipped without reading).`,
      details: { skipped_symlinks: skippedSymlinks.length, secret_paths_skipped: secretPathsSkipped },
    });
  }

  checks.push({
    id: 'data_access',
    label: 'Data & input access',
    status: dataAccess.status,
    message:
      dataAccess.status === 'pass'
        ? `Verified read access to ${dataAccess.accessible_count} dataset/input path(s).`
        : dataAccess.status === 'fail'
          ? `Dataset access check failed: ${dataAccess.issues[0] ?? 'inaccessible path'}.`
          : 'No local dataset/input directory detected inside project root (dataset may be synthetic or fetched externally).',
    ...(dataAccess.status !== 'pass'
      ? { remediation: 'Verify dataset path exists, is readable inside the project root, and contains no symlinks or secret files.' }
      : {}),
    details: { accessible_count: dataAccess.accessible_count, total_checked: dataAccess.items.length },
  });

  checks.push({
    id: 'device_availability',
    label: 'GPU / device availability',
    status: device.status,
    message:
      device.note ??
      (device.mode === 'gpu'
        ? `Detected ${device.available_device_ids.length} GPU device(s): [${device.available_device_ids.join(', ')}]${device.total_vram_mib !== null ? ` (${device.total_vram_mib} MiB VRAM)` : ''}.`
        : 'Running in CPU-only mode (no GPU devices detected).'),
    ...(device.status !== 'pass'
      ? { remediation: 'Check GPU availability, active/quarantined jobs, or allowed_device_ids in the Study Contract.' }
      : {}),
    details: { mode: device.mode, available_device_ids: device.available_device_ids, total_vram_mib: device.total_vram_mib },
  });

  checks.push({
    id: 'evaluator_integrity',
    label: 'Evaluator integrity',
    status: evaluatorIntegrity.status,
    message:
      evaluatorIntegrity.status === 'pass'
        ? `Verified ${evaluators.length} evaluator/immutable file(s) exist and are hashable.`
        : evaluatorIntegrity.status === 'fail'
          ? `Evaluator integrity check failed: ${evaluatorIntegrity.issues[0] ?? 'missing or unhashable evaluator'}.`
          : 'No standalone evaluation script detected (evaluation may be embedded inside the training script).',
    ...(evaluatorIntegrity.status !== 'pass'
      ? { remediation: 'Provide a regular, non-symlink evaluation script and list it in immutable_paths for autonomous studies.' }
      : {}),
    details: {
      evaluators: evaluators.map(e => ({ path: e.path, hashable: e.hashable, sha256: e.sha256 })),
      immutable_digest_verified: immutableDigestVerified,
    },
  });

  if (budget) {
    checks.push({
      id: 'study_budget',
      label: 'Remaining study budget',
      status: budget.status,
      message:
        budget.note ??
        `Study budget remaining: ${budget.runs_remaining}/${budget.max_runs} run(s), ${budget.wall_time_remaining_sec}s/${budget.max_total_wall_time_sec}s wall time.`,
      ...(budget.status !== 'pass'
        ? { remediation: 'Increase study budget in a new Study Contract or reserve remaining runs for confirmation.' }
        : {}),
      details: {
        runs_used: budget.runs_used,
        runs_remaining: budget.runs_remaining,
        wall_time_remaining_sec: budget.wall_time_remaining_sec,
      },
    });
  }

  checks.push({
    id: 'calibration_status',
    label: 'Calibration & resource estimates',
    status: calibrationEvaluation
      ? calibrationEvaluation.ready_for_baseline
        ? 'pass'
        : 'fail'
      : 'warn',
    message: calibrationEvaluation
      ? calibrationEvaluation.ready_for_baseline
        ? `Resource estimates calibrated from run ${calibrationEvaluation.run_id} (uncertainty=${resourceEstimate.uncertainty_level}).`
        : `Calibration ${calibrationEvaluation.run_id} failed verification. Resource estimates remain heuristic.`
      : `Resource estimates are pre-calibration heuristics (uncertainty=${resourceEstimate.uncertainty_level}). Propose and separately approve a calibration run to measure real runtime, VRAM, parameters, metrics, and checkpoints.`,
    ...(!calibrationEvaluation && calibrationDraft.available && study?.mode !== 'autonomous'
      ? {
          remediation: `Propose a calibration run (${calibrationDraft.propose_command}) and approve it explicitly (${calibrationDraft.approval_command}).`,
        }
      : {}),
    details: {
      source: resourceEstimate.source,
      calibrated: resourceEstimate.calibrated,
      uncertainty_level: resourceEstimate.uncertainty_level,
      estimated_wall_time_sec: resourceEstimate.estimated_wall_time_sec,
      estimated_peak_vram_mib: resourceEstimate.estimated_peak_vram_mib,
    },
  });

  const pass = checks.filter(c => c.status === 'pass').length;
  const warn = checks.filter(c => c.status === 'warn').length;
  const fail = checks.filter(c => c.status === 'fail').length;
  const overallStatus: PreflightOverallStatus =
    fail > 0 ? 'blocked' : warn > 0 ? 'needs_attention' : 'ready';

  const nextSteps = [
    ...new Set([
      ...checks.filter(c => c.status === 'fail' && c.remediation).map(c => c.remediation!),
      ...checks.filter(c => c.status === 'warn' && c.remediation).map(c => c.remediation!),
    ]),
  ];

  return {
    schema_version: 1,
    project_root: realRoot,
    checked_at: new Date().toISOString(),
    read_only: true,
    status: overallStatus,
    summary: { pass, warn, fail },
    entry_points: entryPoints,
    recommended_entry_point: recommendedEntryPoint,
    evaluators,
    evaluator_integrity: evaluatorIntegrity,
    data_access: dataAccess,
    device,
    budget,
    safety: {
      rejected_symlinks: rejectedSymlinks,
      skipped_symlinks: skippedSymlinks,
      secret_paths_skipped: secretPathsSkipped,
      code_executed: false,
      ledger_mutated: false,
    },
    resource_estimate: resourceEstimate,
    calibration_draft: calibrationDraft,
    calibration_evaluation: calibrationEvaluation,
    checks,
    next_steps: [...new Set([...(calibrationEvaluation?.next_steps ?? []), ...nextSteps])],
  };
}

/**
 * Propose a separately-approved calibration run from preflight inspection.
 * Refuses autonomous studies (where plain `propose()` would create an unlaunchable
 * worktree-less run and consume study budget); calibration runs must be proposed and
 * verified on an interactive study before switching to autonomous mode.
 */
export function proposeCalibrationRun(
  store: Store,
  studyId: string,
  options: Omit<PreflightOptions, 'store' | 'studyId'> = {},
): ProposedCalibrationResult {
  const study = store.study(studyId); // Ensure study exists before preflight.
  if (study.mode === 'autonomous') {
    throw new Error(
      `Cannot propose a worktree-less calibration run on autonomous study ${study.id}: calibration runs must be proposed on an interactive study before switching to autonomous mode.`,
    );
  }
  const preflight = runExperimentPreflight(store.root, {
    ...options,
    store,
    studyId,
  });
  if (!preflight.calibration_draft.available || !preflight.calibration_draft.spec) {
    throw new Error(
      preflight.calibration_draft.reason ??
        'Cannot propose calibration run: no training entry point or study command_template detected.',
    );
  }
  const run = propose(store, studyId, preflight.calibration_draft.spec, {
    annotations: {
      ...(preflight.calibration_draft.annotations ?? {}),
      calibration: true,
      calibration_study_id: studyId,
    },
  });
  const approvalCommand = `mlctl run approve ${run.id} --dialog --launch --project ${shellArgument(store.root)}`;
  const updatedPreflight: ExperimentPreflightReport = {
    ...preflight,
    next_steps: [
      ...preflight.next_steps.filter(step => !step.includes(preflight.calibration_draft.propose_command)),
      `Review the proposed run, then approve it separately with ${approvalCommand}`,
    ],
    calibration_draft: {
      ...preflight.calibration_draft,
      approval_command: approvalCommand,
    },
  };
  return {
    preflight: updatedPreflight,
    run,
    status: 'proposed',
    approved: false,
    launched: false,
    approval_required: true,
    approval_command: approvalCommand,
  };
}
