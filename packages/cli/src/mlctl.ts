import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  normalizeHumanApprovalDecision,
  type HumanApprovalDecision,
  type HumanApprovalOutcome,
  type HumanApprovalResult,
} from '@mlstack/contracts';
import {
  captureRegisteredCheckpoints,
  freezeFinalists,
  decodeChallengeToken,
  defaultApproverKeyPath,
  defaultApproverPubPath,
  formatRemoteChallengeReview,
  generateApproverKeypair,
  getRemoteApprovalChallenge,
  loadTrustedApproverKeys,
  mintRemoteApprovalChallenge,
  revokeApproverKey,
  signRemoteApprovalChallenge,
  Store,
  trustApproverPublicKey,
  verifyAndExecuteRemoteApproval,
  type RemoteApprovalAction,
  type RemoteApprovalChallenge,
} from '@mlstack/engine';
import type { AggregationPoint } from '@mlstack/evaluate';
import { resolveMlctlExtensions, workbenchBindAddress, type MlctlExtensions } from './extensions.js';
import { inspectMachineDoctor } from './doctor.js';
import {
  invokeTrustedGuiApprovalDecision,
  invokeTrustedGuiPasswordPrompt,
  validateHumanApprovalMessage,
} from './human-approval.js';
import { runStdioMcpServer } from './mcp/stdio.js';
import { integrateAntigravity, integrateHostSkills, integrateT3CodePrint } from './integrate.js';
import {
  opAdoptBaseline,
  opApplyStudyRun,
  opApproveAndLaunchRun,
  opApproveRun,
  opApproveStudy,
  opApproveStudyUnlock,
  opCancelRun,
  opCompareRuns,
  opCompleteStudy,
  opCreateStudy,
  opFindPromotableCandidates,
  opImportRun,
  opInit,
  opLaunchRun,
  opListEvents,
  opListRuns,
  opListStudies,
  opListStudyReports,
  opPauseStudy,
  opPreflight,
  opPreviewRun,
  opPromoteCandidate,
  opProposeRun,
  opProposeStudyUnlock,
  opPruneStudy,
  opReconcile,
  opRejectStudyUnlock,
  opResumeStudy,
  opRevokeStudyGrant,
  opRunDiff,
  opRunLogs,
  opRunTree,
  opSaveCheckpoint,
  opShowRun,
  opShowStudy,
  opAttachStudyContract,
  opPreviewStudyContract,
  opSelectAssistedCandidate,
  opTransitionStudyWorkflow,
  opSinkList,
  opSinkRetry,
  opSinkStatus,
  opStatus,
  opSteerStudy,
  opStopStudy,
  opStudyDecisionReport,
  opStudyReadiness,
  opStudyReport,
  opStudyStep,
  opWaitRun,
} from './operations.js';

export function formatMlctlHelp(): string {
  return `mlctl — MLStack execution control plane CLI (zero LLM/Pi dependencies)

Global flags:
  --json                 Compact single-line JSON output (default: formatted JSON)
  --project <dir>        Project root directory (default: cwd)

Commands (read-only commands read .mlstack/ledger.db directly in WAL mode):
  mlctl init
  mlctl doctor [--project <dir>]
  mlctl preflight [--project <dir>] [--study <id>] [--dataset <path>] [--evaluation <path>] [--calibration-run <id>] [--propose-calibration] [--timeout <sec>] [--json]
  mlctl status [--study <id>]
  mlctl reconcile
  mlctl study create --title <t> --hypothesis <h> [--mode interactive|autonomous] [--config <json>] [--root-run <id>] [--split-role validation] [--split-digest <sha256>]
  mlctl study list
  mlctl study show <study_id>
  mlctl study handoff <study_id> --to interactive|assisted|autonomous [--reason <text>]
  mlctl study assist <study_id> --file <proposal.json> [--reason <text>]
  mlctl study contract preview|attach <study_id> --config <contract.json> [--root-run <id>] [--split-role validation] [--split-digest <sha256>]
  mlctl study approve <study_id> --dialog
  mlctl study adopt-baseline <study_id> --run <run_id>
  mlctl study pause|stop|complete|resume <study_id> [--reason <text>]
  mlctl study steer <study_id> --note <text> [--by <author>]
  mlctl study apply <study_id> --run <run_id> [--branch <name>] --dialog
  mlctl study decision <study_id> [--run <run_id>] [--out <file.md>]
  mlctl study propose-unlock <study_id> --patch <file> --reason <text> [--by <author>]
  mlctl study approve-unlock <study_id> --dialog
  mlctl study reject-unlock <study_id> --dialog [--reason <text>]
  mlctl study candidates <study_id>
  mlctl study freeze-finalists <study_id> --runs <id1,id2,...>
  mlctl study promote <study_id> --runs <id1,id2,...> [--baseline <id1,...>] [--establish-baseline] [--dry-run]
  mlctl study prune <study_id> [--keep-top-k <k>] [--dry-run]
  mlctl study readiness <study_id>
  mlctl study auto <study_id> [--recover-attempt <id>] [--max-turns <n>] [--detach|--show-status|--stop] [--daemon-url <url>] [--host <addr>] [--port <n>] [--model <m>] [--effort <e>] [--wait-on-pause] [--mock-acp]
  mlctl study step <study_id> [--prompt]
  mlctl study report <study_id> [--out <file.html>] [--name <slug>] [--list]
  mlctl profile show [name]
  mlctl profile list
  mlctl dataset inspect <path> [--label <col>] [--no-cache]  (alias: mlctl inspect <path>)
  mlctl run import --study <study_id> (--file <json> | --spec-json <json>)
  mlctl run preview --study <study_id> (--spec <file> | --spec-json <json> | --name <n> [--purpose <p>] [--parent <id|alias>] [--seed <int>] [--parameters-json <json>] [--repeat-reason <text>])
  mlctl run propose --study <study_id> (--spec <file> | --spec-json <json> | --name <n> [--purpose <p>] [--command-json <json>] [--metric <m>] [--direction maximize|minimize] [--metrics-regex <json>] [--metrics-file <path>] [--parent <id|alias>] [--seed <int>] [--parameters-json <json>] [--repeat-reason <text>] [--timeout <sec>] [--artifacts <a,b>])
  mlctl run approve <run_id> --dialog [--launch]
  mlctl run launch <run_id>
  mlctl run wait <run_id> [--timeout <sec>]
  mlctl run show <run_id>
  mlctl checkpoint save <run_id> --step <int> --file <path>
  mlctl checkpoint capture <run_id>
  mlctl runs [--study <study_id>] [--status <status>] [--limit <n>]
  mlctl runs tree [--study <study_id>]
  mlctl tree [--study <study_id>]
  mlctl diff <run_id> [--full]
  mlctl compare <baseline_id> <candidate_id> [--aggregation final|best|mean] [--seed <int>]
  mlctl compare --baseline <id1,id2,...> --candidate <id3,id4,...> [--aggregation final|best|mean] [--seed <int>]
  mlctl logs <run_id> [--tail <bytes>]
  mlctl cancel <run_id> [--orphan] [--dialog]       (--orphan requires --dialog)
  mlctl sink list | status [<run_id>] | retry <run_id> [--sink <name>]
  mlctl events [--limit <n>] [--since <seq>] [--aggregate <id>] [--type <type>]
  mlctl auth keygen [--key <path>] [--label <name>] [--passphrase-dialog|--no-passphrase] [--force]
  mlctl auth pubkey [--key <path>]
  mlctl auth trust <pubkey-or-file> [--trust-store <path>]
  mlctl auth list-keys [--trust-store <path>]
  mlctl auth revoke <fingerprint> [--trust-store <path>]
  mlctl challenge mint --action run_launch|study_approve|study_unlock|study_apply --target <id> [--study <id>] [--branch <name>] [--ttl <sec>]
  mlctl challenge show <challenge_id>
  mlctl challenge verify-and-run --receipt <token-or-file> [--trust-store <path>]
  mlctl approve-remote [<challenge-token-or-file>] [--ssh <user@host> --challenge <id> --remote-project <dir> [--remote-mlctl <cmd>]] [--key <path>] [--passphrase-dialog] --dialog
  mlctl mcp [--project <dir>]... [--access read|write] [--ui minimal|full|none]
  mlctl integrate antigravity [--scope project|global] [--project <dir>] [--shared] [--enable-training-guard] [--dry-run] [--force]
  mlctl integrate t3code --print [--project <dir>] [--write-t3-json] [--remote] [--dry-run] [--force]
  mlctl integrate --skills codex|claude [--scope project|global] [--project <dir>] [--shared] [--dry-run] [--force]
  mlctl ui [--port <n>] [--host <addr>] [--project <dir>] [--mock-acp]
`;
}

function required(value: string | undefined, label: string): string {
  if (!value || !value.trim()) throw new Error(`Missing required argument: ${label}`);
  return value;
}

function applyCliSplitMetadata(
  target: Record<string, unknown>,
  values: { 'split-digest'?: string; 'split-role'?: string },
  sourceLabel: string,
): void {
  if (values['split-digest'] !== undefined) {
    if (target.split_digest !== undefined && target.split_digest !== values['split-digest']) {
      throw new Error(
        `--split-digest (${JSON.stringify(values['split-digest'])}) conflicts with split_digest (${JSON.stringify(target.split_digest)}) declared in ${sourceLabel}`,
      );
    }
    target.split_digest = values['split-digest'];
  }
  if (values['split-role'] !== undefined) {
    if (target.split_role !== undefined && target.split_role !== values['split-role']) {
      throw new Error(
        `--split-role (${JSON.stringify(values['split-role'])}) conflicts with split_role (${JSON.stringify(target.split_role)}) declared in ${sourceLabel}`,
      );
    }
    target.split_role = values['split-role'];
  }
}

function posixShellQuote(arg: string): string {
  if (/[\0\r\n]/.test(arg)) throw new Error('SSH remote argument must not contain NUL or newline characters');
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function validateSshTarget(target: string): string {
  const trimmed = target.trim();
  if (!trimmed || trimmed.startsWith('-') || !/^[a-zA-Z0-9._@-]+(?::\d+)?$/.test(trimmed)) {
    throw new Error(`Invalid SSH target "${target}" (use user@host or SSH config alias)`);
  }
  return trimmed;
}

function runRemoteMlctlOverSsh(
  sshTarget: string,
  remoteMlctl: string,
  remoteArgs: string[],
): unknown {
  const safeHost = validateSshTarget(sshTarget);
  const remoteCmd = [remoteMlctl, ...remoteArgs].map(posixShellQuote).join(' ');
  const stdout = execFileSync(
    'ssh',
    ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '--', safeHost, remoteCmd],
    { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
  return JSON.parse(stdout);
}

function parseIntFlag(value: string | undefined, label: string, min = 0): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min) {
    throw new Error(`${label} must be an integer >= ${min} (got ${value})`);
  }
  return parsed;
}

export interface MlctlOptions {
  /** Programmatic confirmation hook for in-process callers/tests only (never reachable via CLI binary, env vars, or flags). */
  confirm?: (message: string) => Promise<HumanApprovalResult>;
  /** Programmatic Linux dialog runner override for in-process tests only (never reachable via CLI binary, env vars, or flags). */
  dialogRunner?: (message: string) => Promise<HumanApprovalResult>;
  extensions?: Partial<MlctlExtensions>;
}

export interface HumanApprovalOptions {
  yes?: boolean;
  dialog?: boolean;
  dialogRunner?: (message: string) => Promise<HumanApprovalResult>;
}

export class HumanApprovalOutcomeError extends Error {
  readonly outcome: Exclude<HumanApprovalOutcome, 'approved'>;

  constructor(outcome: Exclude<HumanApprovalOutcome, 'approved'>, message: string) {
    super(message);
    this.name = 'HumanApprovalOutcomeError';
    this.outcome = outcome;
  }
}

function formatOutcomeErrorMessage(
  outcome: Exclude<HumanApprovalOutcome, 'approved'>,
  reason?: string,
): string {
  if (outcome === 'refused') return 'Human approval declined';
  if (outcome === 'expired') {
    return reason || 'Human approval expired without confirmation. Revalidate and reopen the request to review again.';
  }
  if (outcome === 'cancelled') {
    return reason || 'Human approval cancelled before confirmation.';
  }
  return reason || 'The approval dialog could not display and confirm the complete review.';
}

/** CLI entry points require an explicit graphical confirmation. Host callbacks stay in-process. */
export async function requireHumanApprovalDecision(
  message: string,
  yesFlagOrOptions: boolean | HumanApprovalOptions,
  confirmOverride?: (message: string) => Promise<HumanApprovalResult>,
): Promise<HumanApprovalDecision> {
  const opts = typeof yesFlagOrOptions === 'boolean' ? { yes: yesFlagOrOptions } : yesFlagOrOptions;
  if (opts.yes) throw new Error('Non-interactive --yes approval is disabled for security. Use --dialog or MLStack Desktop.');
  const confirm = confirmOverride ?? (opts.dialog ? opts.dialogRunner ?? invokeTrustedGuiApprovalDecision : undefined);
  if (!confirm) {
    throw new Error('Human approval requires explicit --dialog or MLStack Desktop. TTY input cannot approve actions.');
  }
  validateHumanApprovalMessage(message);
  return normalizeHumanApprovalDecision(await confirm(message));
}

/** CLI entry points require an explicit graphical confirmation. Host callbacks stay in-process. */
export async function requireHumanApproval(
  message: string,
  yesFlagOrOptions: boolean | HumanApprovalOptions,
  confirmOverride?: (message: string) => Promise<HumanApprovalResult>,
): Promise<void> {
  const decision = await requireHumanApprovalDecision(message, yesFlagOrOptions, confirmOverride);
  if (decision.outcome !== 'approved') {
    throw new HumanApprovalOutcomeError(
      decision.outcome,
      formatOutcomeErrorMessage(decision.outcome, decision.reason),
    );
  }
}

function makeHumanConfirm(
  opts: HumanApprovalOptions,
  confirmOverride?: (message: string) => Promise<HumanApprovalResult>,
) {
  return async (message: string): Promise<HumanApprovalDecision> =>
    requireHumanApprovalDecision(message, opts, confirmOverride);
}

export async function runMlctl(argv: string[], options: MlctlOptions = {}): Promise<{ code: number; output: unknown }> {
  if (argv[0] === 'mcp') {
    const mcpArgs = parseArgs({
      args: argv.slice(1),
      allowPositionals: true,
      options: {
        project: { type: 'string', multiple: true },
        access: { type: 'string' },
        ui: { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
    if (mcpArgs.values.help) {
      return {
        code: 0,
        output: {
          help: `mlctl mcp — MLStack stdio MCP server for external coding agents (T3 Code, Antigravity, CLI)\n\nUsage:\n  mlctl mcp [--project <dir>]... [--access read|write] [--ui minimal|full|none]\n\nOptions:\n  --project <dir>           Pin allowed project root (repeatable; exact canonical match)\n  --access <read|write>     Access profile (default: write; "read" disables all write/proposal/control tools)\n  --ui <minimal|full|none>  MCP App widget mode (default: minimal — live monitoring & run cards only; "full" enables all 5 widgets; "none" returns structured data only)\n  -h, --help                Show this help\n`,
        },
      };
    }
    if (mcpArgs.positionals.length > 0) {
      throw new Error(`Unexpected positional arguments for mlctl mcp: ${mcpArgs.positionals.join(' ')}`);
    }
    const rawAccess = mcpArgs.values.access?.trim();
    if (rawAccess !== undefined && rawAccess !== 'read' && rawAccess !== 'write') {
      throw new Error(`Invalid --access value "${rawAccess}": expected "read" or "write".`);
    }
    const rawUi = mcpArgs.values.ui?.trim();
    if (rawUi !== undefined && rawUi !== 'minimal' && rawUi !== 'full' && rawUi !== 'none') {
      throw new Error(`Invalid --ui value "${rawUi}": expected "minimal", "full", or "none".`);
    }
    await runStdioMcpServer({
      pinnedProjects: mcpArgs.values.project ?? [],
      accessMode: rawAccess ?? 'write',
      ...(rawUi ? { uiMode: rawUi } : {}),
    });
    return { code: 0, output: undefined };
  }

  if (argv[0] === 'integrate') {
    const intArgs = parseArgs({
      args: argv.slice(1),
      allowPositionals: true,
      options: {
        scope: { type: 'string' },
        project: { type: 'string' },
        target: { type: 'string' },
        skills: { type: 'string' },
        shared: { type: 'boolean', default: false },
        'enable-training-guard': { type: 'boolean', default: false },
        'write-t3-json': { type: 'boolean', default: false },
        remote: { type: 'boolean', default: false },
        port: { type: 'string' },
        'dry-run': { type: 'boolean', default: false },
      'establish-baseline': { type: 'boolean', default: false },
        force: { type: 'boolean', default: false },
        print: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
    const hostTarget = intArgs.positionals[0];
    if (intArgs.values.help || (!hostTarget && !intArgs.values.skills)) {
      return {
        code: 0,
        output: {
          help: `mlctl integrate — Install or print MLStack external host integrations\n\nUsage:\n  mlctl integrate antigravity [--scope project|global] [--project <dir>] [--shared] [--enable-training-guard] [--dry-run] [--force]\n  mlctl integrate t3code --print [--project <dir>] [--write-t3-json] [--remote] [--dry-run] [--force]\n  mlctl integrate --skills codex|claude [--scope project|global] [--project <dir>] [--shared] [--dry-run] [--force]\n`,
        },
      };
    }
    if (intArgs.values.skills || hostTarget === 'codex' || hostTarget === 'claude') {
      const skillsHost = (intArgs.values.skills ?? hostTarget) as string;
      if (skillsHost !== 'codex' && skillsHost !== 'claude') {
        throw new Error(`--skills must be "codex" or "claude" (got "${skillsHost}")`);
      }
      const scope = (intArgs.values.scope ?? 'project') as string;
      if (scope !== 'project' && scope !== 'global') {
        throw new Error(`--scope must be "project" or "global" (got "${scope}")`);
      }
      return {
        code: 0,
        output: integrateHostSkills({
          host: skillsHost,
          scope,
          ...(intArgs.values.project ? { projectRoot: intArgs.values.project } : {}),
          ...(intArgs.values.target ? { targetDir: intArgs.values.target } : {}),
          shared: intArgs.values.shared,
          dryRun: intArgs.values['dry-run'],
          force: intArgs.values.force,
        }),
      };
    }
    if (hostTarget === 'antigravity' || hostTarget === 'agy') {
      const scope = (intArgs.values.scope ?? 'project') as string;
      if (scope !== 'project' && scope !== 'global') {
        throw new Error(`--scope must be "project" or "global" (got "${scope}")`);
      }
      return {
        code: 0,
        output: integrateAntigravity({
          scope,
          ...(intArgs.values.project ? { projectRoot: intArgs.values.project } : {}),
          ...(intArgs.values.target ? { targetDir: intArgs.values.target } : {}),
          shared: intArgs.values.shared,
          enableTrainingGuard: intArgs.values['enable-training-guard'],
          dryRun: intArgs.values['dry-run'],
          force: intArgs.values.force,
        }),
      };
    }
    if (hostTarget === 't3code' || hostTarget === 't3-code') {
      if (!intArgs.values.print && !intArgs.values['write-t3-json'] && !intArgs.values.remote) {
        throw new Error(
          'mlctl integrate t3code never edits T3 Code settings directly. Pass --print (and optionally --write-t3-json or --remote) to emit the MCP config and registration prompt.',
        );
      }
      const dashPort = parseIntFlag(intArgs.values.port, '--port', 1024);
      return {
        code: 0,
        output: integrateT3CodePrint({
          ...(intArgs.values.project ? { projectRoot: intArgs.values.project } : {}),
          writeT3Json: intArgs.values['write-t3-json'],
          remote: intArgs.values.remote,
          dryRun: intArgs.values['dry-run'],
          force: intArgs.values.force,
          ...(dashPort !== undefined ? { dashboardPort: dashPort } : {}),
        }),
      };
    }
    throw new Error(`Unknown integrate target: ${hostTarget} (expected antigravity or t3code)`);
  }

  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
      yes: { type: 'boolean', short: 'y', default: false },
      dialog: { type: 'boolean', default: false },
      launch: { type: 'boolean', default: false },
      project: { type: 'string' },
      study: { type: 'string' },
      title: { type: 'string' },
      hypothesis: { type: 'string' },
      mode: { type: 'string' },
      config: { type: 'string' },
      'root-run': { type: 'string' },
      run: { type: 'string' },
      runs: { type: 'string' },
      'keep-top-k': { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      'establish-baseline': { type: 'boolean', default: false },
      prompt: { type: 'boolean', default: false },
      patch: { type: 'string' },
      to: { type: 'string' },
      reason: { type: 'string' },
      note: { type: 'string' },
      branch: { type: 'string' },
      by: { type: 'string' },
      spec: { type: 'string' },
      'spec-json': { type: 'string' },
      file: { type: 'string' },
      name: { type: 'string' },
      parent: { type: 'string' },
      purpose: { type: 'string' },
      'parameters-json': { type: 'string' },
      'repeat-reason': { type: 'string' },
      'annotations-json': { type: 'string' },
      'split-digest': { type: 'string' },
      'split-role': { type: 'string' },
      status: { type: 'string' },
      limit: { type: 'string' },
      since: { type: 'string' },
      aggregate: { type: 'string' },
      type: { type: 'string' },
      tail: { type: 'string' },
      baseline: { type: 'string' },
      candidate: { type: 'string' },
      aggregation: { type: 'string' },
      seed: { type: 'string' },
      step: { type: 'string' },
      orphan: { type: 'boolean', default: false },
      label: { type: 'string' },
      'no-cache': { type: 'boolean', default: false },
      timeout: { type: 'string' },
      artifacts: { type: 'string' },
      'command-json': { type: 'string' },
      metric: { type: 'string' },
      direction: { type: 'string' },
      dataset: { type: 'string' },
      split: { type: 'string' },
      evaluation: { type: 'string' },
      'metrics-file': { type: 'string' },
      'metrics-regex': { type: 'string' },
      sink: { type: 'string' },
      out: { type: 'string' },
      port: { type: 'string' },
      host: { type: 'string' },
      'mock-acp': { type: 'boolean', default: false },
      'max-turns': { type: 'string' },
      'recover-attempt': { type: 'string' },
      model: { type: 'string' },
      effort: { type: 'string' },
      'daemon-url': { type: 'string' },
      detach: { type: 'boolean', default: false },
      stop: { type: 'boolean', default: false },
      'show-status': { type: 'boolean', default: false },
      'wait-on-pause': { type: 'boolean', default: false },
      list: { type: 'boolean', default: false },
      key: { type: 'string' },
      'trust-store': { type: 'string' },
      'passphrase-dialog': { type: 'boolean', default: false },
      'no-passphrase': { type: 'boolean', default: false },
      force: { type: 'boolean', default: false },
      full: { type: 'boolean', default: false },
      action: { type: 'string' },
      target: { type: 'string' },
      ttl: { type: 'string' },
      receipt: { type: 'string' },
      ssh: { type: 'string' },
      challenge: { type: 'string' },
      'remote-project': { type: 'string' },
      'remote-mlctl': { type: 'string' },
      'propose-calibration': { type: 'boolean', default: false },
      'calibration-run': { type: 'string' },
    },
  });

  const [cmd, sub, arg3] = positionals;
  if (values.help || !cmd || cmd === 'help') {
    return { code: 0, output: { help: formatMlctlHelp() } };
  }

  const ext = resolveMlctlExtensions(options.extensions);
  if (cmd === 'doctor') {
    const root = resolve(values.project ?? process.env.MLSTACK_PROJECT ?? process.cwd());
    const report = await inspectMachineDoctor(root, {
      probeDaemon: ext.probeDaemonHealth,
    });
    return { code: 0, output: report };
  }
  if (cmd === 'preflight') {
    const root = resolve(values.project ?? process.env.MLSTACK_PROJECT ?? process.cwd());
    const calibrationTimeoutSec = parseIntFlag(values.timeout, '--timeout', 10);
    const result = opPreflight(root, {
      studyId: values.study,
      proposeCalibration: values['propose-calibration'],
      calibrationRunId: values['calibration-run'],
      datasetPaths: values.dataset === undefined ? undefined : [values.dataset],
      evaluatorPaths: values.evaluation === undefined ? undefined : [values.evaluation],
      ...(calibrationTimeoutSec !== undefined ? { calibrationTimeoutSec } : {}),
    });
    return { code: 0, output: result };
  }
  if (cmd === 'auth') {
    if (sub === 'keygen') {
      let passphrase: string | undefined;
      if (values['passphrase-dialog']) {
        const entered = await invokeTrustedGuiPasswordPrompt('Create Passphrase for MLStack Approver Key');
        if (!entered) throw new Error('Key generation cancelled: no passphrase entered.');
        passphrase = entered;
      } else if (!values['no-passphrase']) {
        throw new Error(
          'Specify --passphrase-dialog (recommended, prompts via local Zenity) or explicitly opt into --no-passphrase for an unencrypted mode-0600 key.',
        );
      }
      const generated = generateApproverKeypair({
        keyPath: values.key,
        passphrase,
        label: values.label,
        force: values.force,
      });
      return { code: 0, output: generated };
    }
    if (sub === 'pubkey') {
      const pubPath = defaultApproverPubPath(values.key ?? defaultApproverKeyPath());
      if (!existsSync(pubPath)) {
        throw new Error(`No approver public key found at ${pubPath}. Run \`mlctl auth keygen\` first.`);
      }
      const line = readFileSync(pubPath, 'utf8').trim();
      return { code: 0, output: { pub_path: pubPath, public_key_line: line } };
    }
    if (sub === 'trust') {
      const keyInput = required(arg3, '<pubkey-or-file>');
      const res = trustApproverPublicKey(keyInput, { trustStorePath: values['trust-store'] });
      return { code: 0, output: res };
    }
    if (sub === 'list-keys') {
      return { code: 0, output: loadTrustedApproverKeys(values['trust-store']) };
    }
    if (sub === 'revoke') {
      const fp = required(arg3, '<fingerprint>');
      return { code: 0, output: revokeApproverKey(fp, { trustStorePath: values['trust-store'] }) };
    }
    throw new Error(`Unknown auth subcommand: ${sub ?? '(none)'}`);
  }
  if (cmd === 'approve-remote') {
    if (values.yes) {
      throw new Error('Refusing --yes on approve-remote: remote approvals always require local --dialog confirmation.');
    }
    if (!values.dialog) {
      throw new Error('approve-remote requires --dialog to confirm the exact signed challenge in local Zenity.');
    }
    let challenge: RemoteApprovalChallenge;
    const sshHost = values.ssh?.trim();
    const remoteMlctl = values['remote-mlctl']?.trim() || 'mlctl';
    const remoteProject = values['remote-project']?.trim();
    if (sshHost) {
      const challengeId = required(values.challenge ?? sub, '--challenge <id>');
      const projectArg = required(remoteProject, '--remote-project <dir>');
      const fetched = runRemoteMlctlOverSsh(sshHost, remoteMlctl, [
        'challenge',
        'show',
        challengeId,
        '--project',
        projectArg,
        '--json',
      ]) as {
        challenge?: RemoteApprovalChallenge;
        challenge_token?: string;
        consumed_at?: string | null;
        superseded_at?: string | null;
        superseded_by_challenge_id?: string | null;
      };
      if (fetched.challenge_token) {
        challenge = decodeChallengeToken(fetched.challenge_token);
      } else if (fetched.challenge) {
        challenge = fetched.challenge;
      } else {
        throw new Error(`Remote host ${sshHost} did not return a valid challenge payload`);
      }
      if (challenge.challenge_id !== challengeId) {
        throw new Error(
          `Remote host ${sshHost} returned mismatched challenge_id "${challenge.challenge_id}" (expected "${challengeId}"). Refusing to open approval dialog.`,
        );
      }
      const normReqProj = projectArg.replace(/\/+$/, '') || '/';
      const normGotProj = String(challenge.project_root || '').replace(/\/+$/, '') || '/';
      if (normGotProj !== normReqProj) {
        throw new Error(
          `Remote host ${sshHost} returned challenge for project "${challenge.project_root}", which does not match requested --remote-project "${projectArg}". Refusing to open approval dialog.`,
        );
      }
      if (fetched.consumed_at) {
        throw new Error(
          `Remote approval challenge ${challenge.challenge_id} was already consumed at ${fetched.consumed_at}.`,
        );
      }
      if (fetched.superseded_at) {
        throw new Error(
          `Remote approval challenge ${challenge.challenge_id} was superseded at ${fetched.superseded_at} by ${fetched.superseded_by_challenge_id ?? 'a newer challenge'}.`,
        );
      }
    } else {
      const rawArg = required(sub, '<challenge-token-or-file>');
      const tokenText =
        !rawArg.startsWith('mlch1.') && existsSync(rawArg)
          ? readFileSync(rawArg, 'utf8').trim()
          : rawArg.trim();
      challenge = decodeChallengeToken(tokenText);
    }

    const expiresMs = Date.parse(challenge.expires_at);
    if (!Number.isFinite(expiresMs) || Date.now() > expiresMs) {
      throw new Error(
        `Remote approval challenge ${challenge.challenge_id} already expired at ${challenge.expires_at}. Mint a fresh challenge and retry.`,
      );
    }

    const reviewText = formatRemoteChallengeReview(challenge);
    const confirm = makeHumanConfirm(
      { yes: false, dialog: true, dialogRunner: options.dialogRunner },
      options.confirm,
    );
    const decision = await confirm(reviewText);
    if (decision.outcome !== 'approved') {
      if (decision.outcome === 'display_failed') {
        throw new HumanApprovalOutcomeError('display_failed', formatOutcomeErrorMessage('display_failed', decision.reason));
      }
      return {
        code: 1,
        output: {
          approved: false,
          signed: false,
          outcome: decision.outcome,
          ...(decision.reason ? { reason: decision.reason } : {}),
          challenge_id: challenge.challenge_id,
        },
      };
    }

    let passphrase: string | undefined;
    if (values['passphrase-dialog']) {
      const entered = await invokeTrustedGuiPasswordPrompt('Unlock MLStack Approver Key to Sign Receipt');
      if (entered === null) {
        return {
          code: 1,
          output: { approved: false, signed: false, challenge_id: challenge.challenge_id, reason: 'passphrase cancelled' },
        };
      }
      passphrase = entered;
    }

    const signed = signRemoteApprovalChallenge(challenge, {
      keyPath: values.key,
      passphrase,
    });

    if (sshHost && remoteProject) {
      const remoteExec = runRemoteMlctlOverSsh(sshHost, remoteMlctl, [
        'challenge',
        'verify-and-run',
        '--receipt',
        signed.receipt_token,
        '--project',
        remoteProject,
        '--json',
      ]);
      return {
        code: 0,
        output: {
          approved: true,
          signed: true,
          submitted_via_ssh: sshHost,
          challenge_id: challenge.challenge_id,
          key_fingerprint: signed.receipt.key_fingerprint,
          remote_result: remoteExec,
        },
      };
    }

    return {
      code: 0,
      output: {
        approved: true,
        signed: true,
        challenge_id: challenge.challenge_id,
        key_fingerprint: signed.receipt.key_fingerprint,
        receipt_token: signed.receipt_token,
        verify_command: `mlctl challenge verify-and-run --receipt ${signed.receipt_token} --project ${challenge.project_root}`,
      },
    };
  }
  if (cmd === 'ui') {
    if (!ext.launchWorkbenchUi) {
      throw new Error('Workbench UI extension is not registered in this CLI runtime');
    }
    const requestedRoot = values.project ?? process.env.MLSTACK_PROJECT ?? process.cwd();
    if (requestedRoot.split('/').includes('..')) throw new Error('Use a canonical workbench project directory');
    const root = resolve(requestedRoot);
    const port = parseIntFlag(values.port, '--port', 0);
    const result = await ext.launchWorkbenchUi({
      projectRoot: root,
      host: workbenchBindAddress(values.host),
      port: port ?? 4173,
      mockAcp: values['mock-acp'],
    });
    return { code: 0, output: result };
  }
  if (cmd === 'study' && sub === 'auto') {
    if (!ext.startHeadlessStudyAuto) {
      throw new Error('Headless daemon coordinator extension (mlstackd) is not registered in this CLI runtime');
    }
    const studyId = required(arg3 ?? values.study, '<study_id>');
    const requestedRoot = values.project ?? process.env.MLSTACK_PROJECT ?? process.cwd();
    if (requestedRoot.split('/').includes('..')) throw new Error('Use a canonical project directory');
    const root = resolve(requestedRoot);
    const port = parseIntFlag(values.port, '--port', 0);
    const maxTurns = parseIntFlag(values['max-turns'], '--max-turns', 1);
    const result = await ext.startHeadlessStudyAuto({
      projectRoot: root,
      studyId,
      host: workbenchBindAddress(values.host),
      ...(port !== undefined ? { port } : {}),
      ...(values['daemon-url'] ? { daemonUrl: values['daemon-url'] } : {}),
      ...(maxTurns !== undefined ? { maxTurns } : {}),
      ...(values['recover-attempt'] !== undefined ? { recoverAttemptId: required(values['recover-attempt'], '--recover-attempt') } : {}),
      ...(values.model ? { model: values.model } : {}),
      ...(values.effort ? { effort: values.effort } : {}),
      ...(values['wait-on-pause'] ? { waitOnPause: true } : {}),
      mockAcp: values['mock-acp'],
      detach: values.detach,
      stop: values.stop,
      statusOnly: values['show-status'],
    });
    return { code: 0, output: result };
  }
  if (cmd === 'inspect' || (cmd === 'dataset' && sub === 'inspect')) {
    if (!ext.inspectDataset) {
      throw new Error('Dataset inspection extension is not registered in this CLI runtime');
    }
    const targetPath = required(cmd === 'dataset' ? arg3 : sub, '<path>');
    const root = resolve(values.project ?? process.env.MLSTACK_PROJECT ?? process.cwd());
    const result = ext.inspectDataset(targetPath, {
      projectRoot: root,
      labelColumn: values.label,
      noCache: values['no-cache'],
    });
    return { code: 0, output: result };
  }
  if (cmd === 'profile') {
    if (sub === 'list') {
      if (!ext.listProfiles) throw new Error('Profile discovery extension is not registered in this CLI runtime');
      return { code: 0, output: { profiles: ext.listProfiles() } };
    }
    if (sub === 'show' || !sub) {
      if (!ext.loadProfile) throw new Error('Profile loader extension is not registered in this CLI runtime');
      return { code: 0, output: ext.loadProfile(arg3 ?? 'researcher') };
    }
    throw new Error(`Unknown profile subcommand: ${sub}`);
  }

  const root = resolve(values.project ?? process.env.MLSTACK_PROJECT ?? process.cwd());
  const isReadOnlyCommand =
    cmd === 'status' ||
    cmd === 'runs' ||
    cmd === 'tree' ||
    cmd === 'diff' ||
    cmd === 'compare' ||
    cmd === 'logs' ||
    cmd === 'events' ||
    (cmd === 'sink' && (sub === 'list' || sub === 'status')) ||
    (cmd === 'challenge' && sub === 'show') ||
    (cmd === 'study' && ((sub === 'contract' && arg3 === 'preview') || sub === 'list' || sub === 'show' || sub === 'readiness' || sub === 'step' || sub === 'candidates' || sub === 'report' || sub === 'decision' || (sub === 'prune' && values['dry-run']) || (sub === 'promote' && values['dry-run']))) ||
    (cmd === 'run' && (sub === 'show' || sub === 'wait' || sub === 'preview'));

  const humanConfirm = makeHumanConfirm(
    { yes: values.yes, dialog: values.dialog, dialogRunner: options.dialogRunner },
    options.confirm,
  );
  const store = new Store(root, { readOnly: isReadOnlyCommand });
  try {
    switch (cmd) {
      case 'init':
        return { code: 0, output: opInit(store) };

      case 'reconcile':
        return { code: 0, output: opReconcile(store) };

      case 'status':
        return { code: 0, output: opStatus(store, values.study) };

      case 'study': {
        switch (sub) {
          case 'list':
            return { code: 0, output: { studies: opListStudies(store, true) } };
          case 'show': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            return { code: 0, output: opShowStudy(store, studyId) };
          }
          case 'handoff': {
            const target = values.to;
            if (target !== 'interactive' && target !== 'assisted' && target !== 'autonomous') {
              throw new Error('--to must be interactive, assisted or autonomous');
            }
            return { code: 0, output: opTransitionStudyWorkflow(store, required(arg3 ?? values.study, '<study_id>'),
              target, { actor: 'cli', reason: values.reason }) };
          }
          case 'assist': {
            const proposal = JSON.parse(readFileSync(resolve(required(values.file, '--file')), 'utf8'));
            return { code: 0, output: opSelectAssistedCandidate(store, required(arg3 ?? values.study, '<study_id>'),
              proposal, { actor: 'cli', reason: values.reason }) };
          }
          case 'contract': {
            const studyId = required(positionals[3] ?? values.study, '<study_id>');
            const config = JSON.parse(readFileSync(resolve(required(values.config, '--config')), 'utf8'));
            if (config && typeof config === 'object' && !Array.isArray(config)) {
              if (values['root-run']) config.root_run_id = values['root-run'];
              applyCliSplitMetadata(config as Record<string, unknown>, values, '--config');
            }
            if (arg3 === 'preview') return { code: 0, output: { preview: opPreviewStudyContract(store, studyId, config) } };
            if (arg3 !== 'attach') throw new Error('Expected contract preview or attach');
            return { code: 0, output: opAttachStudyContract(store, studyId, config, { actor: 'cli', reason: values.reason }) };
          }
          case 'create': {
            const title = required(values.title, '--title');
            const hypothesis = required(values.hypothesis, '--hypothesis');
            const mode = values.mode ?? (values.config ? 'autonomous' : 'interactive');
            if (mode !== 'interactive' && mode !== 'autonomous') {
              throw new Error(`--mode must be interactive or autonomous (got ${mode})`);
            }
            if (mode !== 'autonomous' && (values['split-role'] !== undefined || values['split-digest'] !== undefined)) {
              throw new Error('--split-role and --split-digest on study create require --mode autonomous with --config');
            }
            const cfg =
              mode === 'autonomous'
                ? (JSON.parse(readFileSync(resolve(required(values.config, '--config')), 'utf8')) as Record<string, unknown>)
                : undefined;
            if (cfg && typeof cfg === 'object' && !Array.isArray(cfg)) {
              applyCliSplitMetadata(cfg, values, '--config');
            }
            const study = opCreateStudy(store, {
              title,
              hypothesis,
              mode,
              config: cfg,
              rootRunId: values['root-run'],
            });
            return { code: 0, output: { study } };
          }
          case 'approve': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            const res = await opApproveStudy(store, studyId, humanConfirm);
            if (!res.approved) {
              throw new HumanApprovalOutcomeError(res.outcome, formatOutcomeErrorMessage(res.outcome, res.reason));
            }
            return { code: 0, output: { study: res.study, outcome: res.outcome } };
          }
          case 'adopt-baseline': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            const runId = required(values.run, '--run');
            return { code: 0, output: { study: opAdoptBaseline(store, studyId, runId) } };
          }
          case 'pause': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            return { code: 0, output: { study: opPauseStudy(store, studyId, values.reason) } };
          }
          case 'steer': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            const note = required(values.note, '--note');
            return { code: 0, output: opSteerStudy(store, studyId, note, values.by) };
          }
          case 'apply': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            const runId = required(values.run, '--run');
            const res = await opApplyStudyRun(store, studyId, runId, humanConfirm, { branchName: values.branch });
            if (!res.applied) {
              throw new HumanApprovalOutcomeError(res.outcome, formatOutcomeErrorMessage(res.outcome, res.reason));
            }
            return { code: 0, output: res.result };
          }
          case 'decision': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            return { code: 0, output: opStudyDecisionReport(store, studyId, { outPath: values.out, runId: values.run }) };
          }
          case 'stop': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            return { code: 0, output: { study: opStopStudy(store, studyId, values.reason) } };
          }
          case 'revoke': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            return {
              code: 0,
              output: opRevokeStudyGrant(store, studyId, {
                reason: values.reason,
                by: values.by ?? 'cli',
              }),
            };
          }
          case 'complete': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            return { code: 0, output: { study: opCompleteStudy(store, studyId, values.reason) } };
          }
          case 'resume': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            return { code: 0, output: { study: opResumeStudy(store, studyId, values.reason) } };
          }
          case 'candidates': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            return { code: 0, output: opFindPromotableCandidates(store, studyId) };
          }
          case 'propose-unlock': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            const patch = required(values.patch, '--patch');
            const reason = required(values.reason, '--reason');
            return { code: 0, output: { study: opProposeStudyUnlock(store, studyId, patch, reason, values.by ?? 'cli') } };
          }
          case 'approve-unlock': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            const res = await opApproveStudyUnlock(store, studyId, humanConfirm, { detailedPrompt: true });
            if (!res.approved) {
              throw new HumanApprovalOutcomeError(res.outcome, formatOutcomeErrorMessage(res.outcome, res.reason));
            }
            return { code: 0, output: res.result };
          }
          case 'reject-unlock': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            const study = store.study(studyId);
            const proposal = study.pending_unlock;
            if (!proposal) throw new Error('Study has no pending unlock proposal to reject');
            const expectedTransitionId = study.last_transition?.id ?? null;
            const review = `Reject unlock ${proposal.id} for study ${studyId}?\nReason for proposal: ${proposal.reason}\nPatch SHA-256: ${proposal.patch_sha256}\nRejection reason: ${values.reason ?? '(none)'}`;
            const decision = await humanConfirm(review);
            if (decision.outcome !== 'approved') {
              throw new HumanApprovalOutcomeError(decision.outcome, formatOutcomeErrorMessage(decision.outcome, decision.reason));
            }
            const rejected = opRejectStudyUnlock(store, studyId, values.reason, {
              expectedUnlockId: proposal.id,
              expectedPatchSha256: proposal.patch_sha256,
              expectedProtocolEpoch: study.protocol_epoch ?? 1,
              expectedTransitionId,
            });
            return { code: 0, output: rejected };
          }
          case 'freeze-finalists': {
            const ids = required(values.runs, '--runs').split(',').map(id => id.trim());
            return { code: 0, output: freezeFinalists(store, required(arg3 ?? values.study, '<study_id>'), ids) };
          }
          case 'promote': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            const candIds = required(values.runs, '--runs').split(',').map(s => s.trim()).filter(Boolean);
            const baseIds = values.baseline ? values.baseline.split(',').map(s => s.trim()).filter(Boolean) : undefined;
            return {
              code: 0,
              output: opPromoteCandidate(store, studyId, candIds, baseIds, values['dry-run'], {
                allowBaselineEstablishment: Boolean(values['establish-baseline']),
              }),
            };
          }
          case 'prune': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            const keepTopK = parseIntFlag(values['keep-top-k'], '--keep-top-k', 1);
            return { code: 0, output: opPruneStudy(store, studyId, { keepTopK, dryRun: values['dry-run'] }) };
          }
          case 'readiness': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            return { code: 0, output: opStudyReadiness(store, studyId) };
          }
          case 'step': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            const packet = opStudyStep(store, studyId);
            if (values.prompt) {
              return {
                code: 0,
                output: {
                  study_id: studyId,
                  iteration: packet.iteration,
                  can_continue: packet.can_continue,
                  next_action: packet.next_action,
                  prompt: packet.prompt,
                },
              };
            }
            return { code: 0, output: packet };
          }
          case 'report': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            if (values.list) {
              return { code: 0, output: opListStudyReports(store, studyId) };
            }
            return {
              code: 0,
              output: opStudyReport(store, studyId, values.out, values.name ? { name: values.name } : undefined),
            };
          }
          default:
            throw new Error(`Unknown study subcommand: ${sub ?? '(none)'}`);
        }
      }

      case 'run': {
        switch (sub) {
          case 'import': {
            const studyId = required(values.study, '--study');
            let payload: unknown;
            if (values.file) {
              payload = JSON.parse(readFileSync(resolve(values.file), 'utf8'));
            } else if (values['spec-json']) {
              payload = JSON.parse(values['spec-json']);
            } else {
              throw new Error('Missing required argument: --file or --spec-json');
            }
            return { code: 0, output: { run: opImportRun(store, studyId, payload) } };
          }
          case 'preview':
          case 'propose': {
            const studyId = required(values.study, '--study');
            let specObj: Record<string, unknown>;
            if (values.spec) {
              specObj = JSON.parse(readFileSync(resolve(values.spec), 'utf8')) as Record<string, unknown>;
              if (specObj && typeof specObj === 'object' && !Array.isArray(specObj)) {
                applyCliSplitMetadata(specObj, values, '--spec');
              }
            } else if (values['spec-json']) {
              specObj = JSON.parse(values['spec-json']) as Record<string, unknown>;
              if (specObj && typeof specObj === 'object' && !Array.isArray(specObj)) {
                applyCliSplitMetadata(specObj, values, '--spec-json');
              }
            } else if (values.name) {
              const command = values['command-json'] ? JSON.parse(values['command-json']) : undefined;
              const metricsRegex = values['metrics-regex'] ? JSON.parse(values['metrics-regex']) : undefined;
              const parameters = values['parameters-json'] ? JSON.parse(values['parameters-json']) : undefined;
              const annotations = values['annotations-json'] ? JSON.parse(values['annotations-json']) : undefined;
              const hasExplicitProtocol = values.dataset !== undefined || values.split !== undefined || values.evaluation !== undefined;
              specObj = {
                name: values.name,
                ...(values.purpose ? { purpose: values.purpose } : {}),
                ...(command !== undefined ? { command } : {}),
                ...(values.metric ? { metric: values.metric } : {}),
                ...(values.direction ? { direction: values.direction } : {}),
                ...(hasExplicitProtocol || command !== undefined
                  ? {
                      protocol: {
                        dataset: values.dataset ?? null,
                        split: values.split ?? null,
                        evaluation: values.evaluation ?? null,
                      },
                    }
                  : {}),
                ...(command !== undefined
                  ? { timeout_seconds: parseIntFlag(values.timeout, '--timeout', 1) ?? 300 }
                  : values.timeout !== undefined
                    ? { timeout_seconds: parseIntFlag(values.timeout, '--timeout', 1) }
                    : {}),
                ...(values['metrics-file'] ? { metrics_file: values['metrics-file'] } : {}),
                ...(metricsRegex !== undefined ? { metrics_regex: metricsRegex } : {}),
                ...(values.parent ? { parent_ref: values.parent } : {}),
                ...(values.seed !== undefined ? { seed: parseIntFlag(values.seed, '--seed', -2147483648) } : {}),
                ...(parameters !== undefined ? { parameters } : {}),
                ...(values['repeat-reason'] ? { repeat_reason: values['repeat-reason'] } : {}),
                ...(annotations !== undefined ? { annotations } : {}),
                ...(values.artifacts ? { artifacts: values.artifacts.split(',').map(s => s.trim()).filter(Boolean) } : {}),
                ...(values['split-digest'] !== undefined ? { split_digest: values['split-digest'] } : {}),
                ...(values['split-role'] !== undefined ? { split_role: values['split-role'] } : {}),
              };
            } else {
              throw new Error('Missing required argument: --spec, --spec-json, or --name');
            }
            if (sub === 'preview') {
              return { code: 0, output: { preview: opPreviewRun(store, studyId, specObj) } };
            }
            return { code: 0, output: { run: opProposeRun(store, studyId, specObj) } };
          }
          case 'approve': {
            const runId = required(arg3 ?? values.run, '<run_id>');
            if (values.launch) {
              const res = await opApproveAndLaunchRun(store, runId, humanConfirm);
              if (!res.launched) {
                throw new HumanApprovalOutcomeError(res.outcome, formatOutcomeErrorMessage(res.outcome, res.reason));
              }
              return { code: 0, output: { approved: true, launched: true, outcome: res.outcome, run: store.run(runId), job: res.job } };
            }
            const res = await opApproveRun(store, runId, humanConfirm);
            if (!res.approved) {
              throw new HumanApprovalOutcomeError(res.outcome, formatOutcomeErrorMessage(res.outcome, res.reason));
            }
            return { code: 0, output: { run: res.run, outcome: res.outcome } };
          }
          case 'launch': {
            const runId = required(arg3 ?? values.run, '<run_id>');
            return { code: 0, output: opLaunchRun(store, runId) };
          }
          case 'wait': {
            const runId = required(arg3 ?? values.run, '<run_id>');
            const timeoutSec = parseIntFlag(values.timeout, '--timeout', 1) ?? 120;
            return await opWaitRun(store, runId, timeoutSec);
          }
          case 'show': {
            const runId = required(arg3 ?? values.run, '<run_id>');
            return { code: 0, output: opShowRun(store, runId) };
          }
          default:
            throw new Error(`Unknown run subcommand: ${sub ?? '(none)'}`);
        }
      }

      case 'checkpoint': {
        if (sub === 'capture') {
          const runId = required(arg3 ?? values.run, '<run_id>');
          return { code: 0, output: { capture: captureRegisteredCheckpoints(store, runId) } };
        }
        if (sub === 'save') {
          const runId = required(arg3 ?? values.run, '<run_id>');
          const step = parseIntFlag(required(values.step, '--step'), '--step', 0)!;
          const filePath = required(values.file, '--file');
          return { code: 0, output: { checkpoint: opSaveCheckpoint(store, runId, step, filePath) } };
        }
        throw new Error(`Unknown checkpoint subcommand: ${sub ?? '(none)'}`);
      }

      case 'runs': {
        if (sub === 'tree') {
          return { code: 0, output: opRunTree(store, values.study) };
        }
        return {
          code: 0,
          output: opListRuns(store, {
            studyId: values.study,
            status: values.status,
            limit: parseIntFlag(values.limit, '--limit', 1),
          }),
        };
      }

      case 'tree':
        return { code: 0, output: opRunTree(store, values.study) };

      case 'diff': {
        const runId = required(sub ?? values.run, '<run_id>');
        return { code: 0, output: opRunDiff(store, runId, { full: Boolean(values.full) }) };
      }

      case 'compare': {
        let baselineIds: string[] = [];
        let candidateIds: string[] = [];
        if (values.baseline || values.candidate) {
          baselineIds = required(values.baseline, '--baseline').split(',').map(s => s.trim()).filter(Boolean);
          candidateIds = required(values.candidate, '--candidate').split(',').map(s => s.trim()).filter(Boolean);
        } else {
          baselineIds = [required(sub, '<baseline_id>')];
          candidateIds = [required(arg3, '<candidate_id>')];
        }
        const aggregation = (values.aggregation ?? 'final') as AggregationPoint;
        if (!['final', 'best', 'mean'].includes(aggregation)) {
          throw new Error('--aggregation must be final, best, or mean');
        }
        const rngSeed = values.seed !== undefined ? Number(values.seed) : 20261210;
        if (!Number.isInteger(rngSeed)) throw new Error('--seed must be an integer');
        return { code: 0, output: opCompareRuns(store, baselineIds, candidateIds, { aggregation, rngSeed }) };
      }

      case 'logs': {
        const runId = required(sub ?? values.run, '<run_id>');
        const tailBytes = Math.min(65536, parseIntFlag(values.tail, '--tail', 256) ?? 6000);
        return { code: 0, output: opRunLogs(store, runId, tailBytes) };
      }

      case 'cancel': {
        const runId = required(sub ?? values.run, '<run_id>');
        const res = await opCancelRun(store, runId, {
          orphan: values.orphan,
          confirm: values.orphan ? humanConfirm : undefined,
        });
        if (!res.cancelled) {
          const outcome = res.outcome ?? 'refused';
          throw new HumanApprovalOutcomeError(outcome, formatOutcomeErrorMessage(outcome, res.reason));
        }
        return { code: 0, output: { job: res.job } };
      }

      case 'sink': {
        if (sub === 'list') return { code: 0, output: opSinkList(store) };
        if (sub === 'status') return { code: 0, output: opSinkStatus(store, arg3 ?? values.run) };
        if (sub === 'retry') {
          const runId = required(arg3 ?? values.run, '<run_id>');
          return await opSinkRetry(store, runId, values.sink);
        }
        throw new Error(`Unknown sink subcommand: ${sub ?? '(none)'}`);
      }

      case 'events':
        return {
          code: 0,
          output: opListEvents(store, {
            limit: parseIntFlag(values.limit, '--limit', 1) ?? 100,
            since_seq: parseIntFlag(values.since, '--since', 0),
            aggregate_id: values.aggregate,
            type: values.type,
          }),
        };

      case 'challenge': {
        if (sub === 'mint') {
          const action = required(values.action, '--action') as RemoteApprovalAction;
          if (!['run_launch', 'study_approve', 'study_unlock', 'study_apply'].includes(action)) {
            throw new Error('--action must be run_launch, study_approve, study_unlock, or study_apply');
          }
          const targetId = required(values.target ?? arg3 ?? values.run ?? values.study, '--target <id>');
          const ttlSeconds = parseIntFlag(values.ttl, '--ttl', 30);
          const minted = mintRemoteApprovalChallenge(store, {
            action,
            targetId,
            studyId: values.study,
            branchName: values.branch,
            ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
          });
          return { code: 0, output: minted };
        }
        if (sub === 'show') {
          const challengeId = required(arg3 ?? values.challenge, '<challenge_id>');
          const found = getRemoteApprovalChallenge(store, challengeId);
          if (!found) throw new Error(`Unknown remote approval challenge: ${challengeId}`);
          return { code: 0, output: found };
        }
        if (sub === 'verify-and-run') {
          const rawReceipt = required(values.receipt ?? arg3, '--receipt <token-or-file>');
          const receiptToken =
            !rawReceipt.startsWith('mlrc1.') && existsSync(rawReceipt)
              ? readFileSync(rawReceipt, 'utf8').trim()
              : rawReceipt.trim();
          const res = verifyAndExecuteRemoteApproval(store, receiptToken, {
            trustStorePath: values['trust-store'],
          });
          return { code: 0, output: res };
        }
        throw new Error(`Unknown challenge subcommand: ${sub ?? '(none)'}`);
      }

      default:
        throw new Error(`Unknown command: ${cmd}`);
    }
  } finally {
    store.close();
  }
}

export async function runMlctlCli(
  argv: string[],
  options: Pick<MlctlOptions, 'extensions'> = {},
): Promise<void> {
  const compact = argv.includes('--json');
  try {
    const { code, output } = await runMlctl(argv, {
      ...(options.extensions ? { extensions: options.extensions } : {}),
    });
    if (output === undefined) {
      // Streaming commands such as `mlctl mcp` own stdout directly and emit nothing after exit.
    } else if (output && typeof output === 'object' && 'help' in output && !compact) {
      console.log((output as { help: string }).help);
    } else {
      console.log(compact ? JSON.stringify(output) : JSON.stringify(output, null, 2));
    }
    process.exitCode = code;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    const outcome =
      error instanceof HumanApprovalOutcomeError
        ? error.outcome
        : error && typeof error === 'object' && 'outcome' in error && typeof (error as { outcome: unknown }).outcome === 'string'
          ? (error as { outcome: string }).outcome
          : undefined;
    const payload =
      outcome !== undefined
        ? { error: msg, outcome, reopenable: outcome !== 'refused' }
        : error instanceof Error && 'reason_code' in error
          ? { error: msg, reason_code: error.reason_code }
          : { error: msg };
    console.error(compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2));
    process.exitCode = 1;
  }
}
