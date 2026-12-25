import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveMlctlEntrypoint } from './mcp/stdio.js';
import { validateCanonicalDirectoryRoot } from './mcp/project.js';

const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 19;

export const INTEGRATED_SKILL_NAMES = [
  'mlstack-external',
  'ml-onboard',
  'ml-design',
  'ml-debug',
  'ml-evaluate',
  'ml-review',
  'ml-visualization',
] as const;

export interface IntegrateAntigravityOptions {
  scope: 'project' | 'global';
  projectRoot?: string;
  targetDir?: string;
  shared?: boolean;
  dryRun?: boolean;
  force?: boolean;
  enableTrainingGuard?: boolean;
  mlctlEntrypoint?: string;
}

export interface IntegrateSkillsOptions {
  host: 'codex' | 'claude';
  scope: 'project' | 'global';
  projectRoot?: string;
  targetDir?: string;
  shared?: boolean;
  dryRun?: boolean;
  force?: boolean;
}

export interface IntegrateSkillsResult {
  host: 'codex' | 'claude';
  scope: 'project' | 'global';
  target_dir: string;
  dry_run: boolean;
  written: boolean;
  skills: string[];
  files: string[];
  git_exclude_updated: boolean;
  git_exclude_path: string | null;
}

export interface IntegrateAntigravityResult {
  host: 'antigravity';
  scope: 'project' | 'global';
  target_dir: string;
  dry_run: boolean;
  written: boolean;
  node_executable: string;
  mlctl_entrypoint: string;
  pinned_project: string | null;
  skills: string[];
  files: string[];
  mcp_config: {
    mcpServers: {
      mlstack: {
        command: string;
        args: string[];
        env: Record<string, string>;
      };
    };
  };
  git_exclude_updated: boolean;
  git_exclude_path: string | null;
  notes: string[];
}

export interface IntegrateT3CodeOptions {
  projectRoot?: string;
  mlctlEntrypoint?: string;
  writeT3Json?: boolean;
  dryRun?: boolean;
  force?: boolean;
  remote?: boolean;
  dashboardPort?: number;
}

export interface T3JsonScriptEntry {
  name: string;
  command: string;
  icon?: string;
  previewUrl?: string;
  autoOpenPreview?: boolean;
  stopOnSettle?: boolean;
}

export interface IntegrateT3CodeResult {
  host: 't3code';
  server_name: 'mlstack';
  node_executable: string;
  mlctl_entrypoint: string;
  pinned_project: string | null;
  server: {
    command: string;
    args: string[];
    env: Record<string, string>;
  };
  register_prompt: string;
  t3_json?: {
    path: string;
    dry_run: boolean;
    written: boolean;
    scripts_added: string[];
    scripts_updated: string[];
    scripts_preserved: string[];
  };
  remote_setup?: {
    steps: string[];
  };
  notes: string[];
}

function assertSupportedNodeVersion(versionStr = process.versions.node): void {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(versionStr);
  if (!match) throw new Error(`Unable to parse Node.js version: ${versionStr}`);
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major < MIN_NODE_MAJOR || (major === MIN_NODE_MAJOR && minor < MIN_NODE_MINOR)) {
    throw new Error(`MLStack requires Node.js >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR} (found ${versionStr})`);
  }
}

function resolveRepoAssetsRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '../../..'),
    resolve(here, '../../../..'),
    process.cwd(),
  ];
  for (const candidate of candidates) {
    if (
      existsSync(join(candidate, 'skills', 'mlstack-external', 'SKILL.md')) &&
      existsSync(join(candidate, 'integrations', 'hosts', 'antigravity', 'mlstack', 'plugin.json'))
    ) {
      return realpathSync(candidate);
    }
  }
  throw new Error('Could not locate bundled MLStack skills and Antigravity plugin template');
}

function assertNoSymlinkAncestors(targetPath: string): void {
  const resolved = resolve(targetPath);
  if (resolved.split('/').includes('.mlstack')) {
    throw new Error(`Refusing to write integration files inside .mlstack: ${resolved}`);
  }
  // Check every existing ancestor and target itself for symlinks.
  const parts = resolved.split('/').filter(Boolean);
  let cur = '/';
  for (const part of parts) {
    cur = join(cur, part);
    if (!existsSync(cur)) {
      try {
        // Also catch dangling symlinks via lstatSync
        if (lstatSync(cur).isSymbolicLink()) {
          throw new Error(`Refusing to write through symlink: ${cur}`);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
        throw error;
      }
      break;
    }
    const st = lstatSync(cur);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to write through symlink: ${cur}`);
    }
  }
}

function collectRelativeFiles(rootDir: string, prefix = ''): Array<{ rel: string; content: Buffer }> {
  const results: Array<{ rel: string; content: Buffer }> = [];
  const entries = readdirSync(rootDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const abs = join(rootDir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      results.push(...collectRelativeFiles(abs, rel));
    } else if (entry.isFile()) {
      results.push({ rel, content: readFileSync(abs) });
    }
  }
  return results;
}

function resolveGitExcludeFile(projectRoot: string): string | null {
  const dotGit = join(projectRoot, '.git');
  if (!existsSync(dotGit)) return null;
  const st = lstatSync(dotGit);
  if (st.isSymbolicLink()) return null;
  if (st.isDirectory()) {
    return join(dotGit, 'info', 'exclude');
  }
  if (st.isFile() && st.size <= 8192) {
    const text = readFileSync(dotGit, 'utf8');
    const match = /^gitdir:\s*(.+)$/m.exec(text);
    if (!match?.[1]) return null;
    const gitdir = resolve(projectRoot, match[1].trim());
    // In a git linked worktree, Git reads `<commondir>/info/exclude` (not the per-worktree gitdir).
    const commondirFile = join(gitdir, 'commondir');
    if (existsSync(commondirFile)) {
      const cdSt = lstatSync(commondirFile);
      if (!cdSt.isSymbolicLink() && cdSt.isFile() && cdSt.size <= 4096) {
        const relCommon = readFileSync(commondirFile, 'utf8').trim();
        if (relCommon) {
          const commonDir = resolve(gitdir, relCommon);
          return join(commonDir, 'info', 'exclude');
        }
      }
    }
    return join(gitdir, 'info', 'exclude');
  }
  return null;
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function appendGitExcludeEntry(excludePath: string, entry: string): boolean {
  assertNoSymlinkAncestors(excludePath);
  mkdirSync(dirname(excludePath), { recursive: true });
  const existing = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : '';
  const lines = existing.split(/\r?\n/);
  if (lines.some(l => l.trim() === entry)) {
    return false;
  }
  const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
  const tmp = `${excludePath}.tmp-${randomUUID()}`;
  writeFileSync(tmp, `${existing}${prefix}${entry}\n`, 'utf8');
  renameSync(tmp, excludePath);
  return true;
}

export function buildMcpServerConfig(options: {
  pinnedProject?: string | null;
  mlctlEntrypoint?: string;
}): {
  nodeExecutable: string;
  mlctlEntrypoint: string;
  pinnedProject: string | null;
  server: { command: string; args: string[]; env: Record<string, string> };
} {
  assertSupportedNodeVersion();
  const nodeExecutable = realpathSync(process.execPath);
  const mlctlEntrypoint = resolveMlctlEntrypoint(options.mlctlEntrypoint);
  const pinnedProject = options.pinnedProject
    ? validateCanonicalDirectoryRoot(resolve(options.pinnedProject), '--project')
    : null;
  const args = [mlctlEntrypoint, 'mcp', ...(pinnedProject ? ['--project', pinnedProject] : [])];
  return {
    nodeExecutable,
    mlctlEntrypoint,
    pinnedProject,
    server: {
      command: nodeExecutable,
      args,
      env: {},
    },
  };
}

export function integrateAntigravity(options: IntegrateAntigravityOptions): IntegrateAntigravityResult {
  const scope = options.scope;
  if (scope === 'global' && options.projectRoot) {
    throw new Error(
      'Cannot combine --scope global with --project. Omit --project for a global multi-project install, or pass --scope project --project <dir>.',
    );
  }
  const pinnedProject =
    scope === 'project'
      ? validateCanonicalDirectoryRoot(resolve(options.projectRoot ?? process.cwd()), '--project')
      : null;

  const targetDir = options.targetDir
    ? resolve(options.targetDir)
    : scope === 'project'
      ? join(pinnedProject!, '.agents', 'plugins', 'mlstack')
      : join(homedir(), '.gemini', 'config', 'plugins', 'mlstack');

  assertNoSymlinkAncestors(targetDir);

  const assetsRoot = resolveRepoAssetsRoot();
  const templateDir = join(assetsRoot, 'integrations', 'hosts', 'antigravity', 'mlstack');
  const skillsRoot = join(assetsRoot, 'skills');

  const cfg = buildMcpServerConfig({
    pinnedProject,
    mlctlEntrypoint: options.mlctlEntrypoint,
  });

  const mcpConfig = {
    mcpServers: {
      mlstack: cfg.server,
    },
  };

  const stagedFiles: Array<{ rel: string; content: Buffer }> = [];
  for (const file of collectRelativeFiles(templateDir)) {
    // Generate hooks.json dynamically with the resolved absolute Node executable.
    if (file.rel === 'hooks.json') continue;
    stagedFiles.push(file);
  }
  const hooksConfig = {
    'mlstack-training-guard': {
      enabled: Boolean(options.enableTrainingGuard),
      PreToolUse: [
        {
          matcher: 'run_command',
          hooks: [
            {
              type: 'command',
              command: `${shellSingleQuote(cfg.nodeExecutable)} ./hooks/training-guard.mjs`,
              timeout: 10,
            },
          ],
        },
      ],
    },
  };
  stagedFiles.push({
    rel: 'hooks.json',
    content: Buffer.from(`${JSON.stringify(hooksConfig, null, 2)}\n`, 'utf8'),
  });
  stagedFiles.push({
    rel: 'mcp_config.json',
    content: Buffer.from(`${JSON.stringify(mcpConfig, null, 2)}\n`, 'utf8'),
  });
  for (const skillName of INTEGRATED_SKILL_NAMES) {
    const skillDir = join(skillsRoot, skillName);
    if (!existsSync(join(skillDir, 'SKILL.md'))) {
      throw new Error(`Missing bundled skill ${skillName} under ${skillsRoot}`);
    }
    for (const file of collectRelativeFiles(skillDir, `skills/${skillName}`)) {
      stagedFiles.push(file);
    }
  }
  stagedFiles.sort((a, b) => a.rel.localeCompare(b.rel));

  const excludePath = scope === 'project' && !options.shared ? resolveGitExcludeFile(pinnedProject!) : null;
  const excludeEntry = '.agents/plugins/mlstack/';

  const notes: string[] = [];
  if (scope === 'project') {
    notes.push(
      'Project-scoped plugins added to .git/info/exclude are not copied into new git worktrees (e.g. T3 Code worktree threads). Use --scope global if you work across git worktrees.',
    );
  } else {
    notes.push(
      'Global Antigravity plugin serves all initialized MLStack projects; every mlstack_* tool call requires an explicit canonical project_root.',
    );
  }

  if (options.dryRun) {
    return {
      host: 'antigravity',
      scope,
      target_dir: targetDir,
      dry_run: true,
      written: false,
      node_executable: cfg.nodeExecutable,
      mlctl_entrypoint: cfg.mlctlEntrypoint,
      pinned_project: cfg.pinnedProject,
      skills: [...INTEGRATED_SKILL_NAMES],
      files: stagedFiles.map(f => f.rel),
      mcp_config: mcpConfig,
      git_exclude_updated: false,
      git_exclude_path: excludePath,
      notes,
    };
  }

  if (existsSync(targetDir)) {
    const existingSt = lstatSync(targetDir);
    if (existingSt.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlinked target: ${targetDir}`);
    }
    if (!options.force) {
      throw new Error(
        `Antigravity plugin already exists at ${targetDir}. Re-run with --force to update it cleanly.`,
      );
    }
  }

  const parentDir = dirname(targetDir);
  mkdirSync(parentDir, { recursive: true });
  const stageDir = join(parentDir, `.mlstack-plugin-stage-${randomUUID()}`);
  try {
    mkdirSync(stageDir, { recursive: true });
    for (const f of stagedFiles) {
      const dest = join(stageDir, f.rel);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, f.content);
    }
    if (existsSync(targetDir)) {
      const backupDir = join(parentDir, `.mlstack-plugin-old-${randomUUID()}`);
      renameSync(targetDir, backupDir);
      try {
        renameSync(stageDir, targetDir);
      } catch (err) {
        renameSync(backupDir, targetDir);
        throw err;
      }
      rmSync(backupDir, { recursive: true, force: true });
    } else {
      renameSync(stageDir, targetDir);
    }
  } catch (err) {
    rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }

  let gitExcludeUpdated = false;
  if (excludePath) {
    gitExcludeUpdated = appendGitExcludeEntry(excludePath, excludeEntry);
  }

  return {
    host: 'antigravity',
    scope,
    target_dir: targetDir,
    dry_run: false,
    written: true,
    node_executable: cfg.nodeExecutable,
    mlctl_entrypoint: cfg.mlctlEntrypoint,
    pinned_project: cfg.pinnedProject,
    skills: [...INTEGRATED_SKILL_NAMES],
    files: stagedFiles.map(f => f.rel),
    mcp_config: mcpConfig,
    git_exclude_updated: gitExcludeUpdated,
    git_exclude_path: excludePath,
    notes,
  };
}

export function integrateT3CodePrint(options: IntegrateT3CodeOptions = {}): IntegrateT3CodeResult {
  const cfg = buildMcpServerConfig({
    pinnedProject: options.projectRoot ?? null,
    mlctlEntrypoint: options.mlctlEntrypoint,
  });
  const scopePhrase = cfg.pinnedProject
    ? `for project ${cfg.pinnedProject}`
    : 'environment-wide across my projects';
  const registerPrompt = `Register an MCP server named "mlstack" ${scopePhrase} using t3_mcp_server_update with server=${JSON.stringify(cfg.server)}.`;

  let t3JsonResult: IntegrateT3CodeResult['t3_json'] | undefined;
  if (options.writeT3Json) {
    const targetProject = validateCanonicalDirectoryRoot(
      resolve(options.projectRoot ?? process.cwd()),
      '--project',
    );
    const t3JsonPath = join(targetProject, 't3.json');
    assertNoSymlinkAncestors(t3JsonPath);
    if (existsSync(t3JsonPath) && lstatSync(t3JsonPath).isSymbolicLink()) {
      throw new Error(`Refusing to modify symlinked t3.json: ${t3JsonPath}`);
    }
    const port =
      typeof options.dashboardPort === 'number' &&
      Number.isInteger(options.dashboardPort) &&
      options.dashboardPort >= 1024 &&
      options.dashboardPort <= 65535
        ? options.dashboardPort
        : 4173;
    const mlctlCmd = `${JSON.stringify(cfg.nodeExecutable)} ${JSON.stringify(cfg.mlctlEntrypoint)}`;
    const mlstackScripts: T3JsonScriptEntry[] = [
      {
        name: 'MLStack Dashboard',
        command: `${mlctlCmd} ui --project . --host 127.0.0.1 --port ${port}`,
        icon: 'play',
        previewUrl: `http://127.0.0.1:${port}`,
        autoOpenPreview: true,
        stopOnSettle: true,
      },
      {
        name: 'MLStack Status',
        command: `${mlctlCmd} status --project .`,
        icon: 'configure',
      },
      {
        name: 'MLStack Doctor',
        command: `${mlctlCmd} doctor --project .`,
        icon: 'configure',
      },
    ];

    let existingObj: Record<string, unknown> = {
      $schema: 'https://t3.codes/schema/t3.json',
      scripts: [],
    };
    if (existsSync(t3JsonPath)) {
      const parsed = JSON.parse(readFileSync(t3JsonPath, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`Existing ${t3JsonPath} must be a JSON object`);
      }
      existingObj = { ...(parsed as Record<string, unknown>) };
      if (!existingObj.$schema) {
        existingObj.$schema = 'https://t3.codes/schema/t3.json';
      }
    }
    const existingScriptsRaw = Array.isArray(existingObj.scripts)
      ? (existingObj.scripts as Array<Record<string, unknown>>)
      : [];
    const mergedScripts: Array<Record<string, unknown>> = existingScriptsRaw.map(s => ({ ...s }));
    const scriptsAdded: string[] = [];
    const scriptsUpdated: string[] = [];
    const scriptsPreserved: string[] = [];

    for (const s of mergedScripts) {
      const nm = typeof s.name === 'string' ? s.name : '';
      if (nm && !mlstackScripts.some(m => m.name === nm)) {
        scriptsPreserved.push(nm);
      }
    }

    for (const mlScript of mlstackScripts) {
      const idx = mergedScripts.findIndex(s => s.name === mlScript.name);
      if (idx === -1) {
        mergedScripts.push({ ...mlScript });
        scriptsAdded.push(mlScript.name);
      } else if (options.force) {
        mergedScripts[idx] = { ...mlScript };
        scriptsUpdated.push(mlScript.name);
      } else {
        scriptsPreserved.push(mlScript.name);
      }
    }

    existingObj.scripts = mergedScripts;
    if (!options.dryRun) {
      writeFileSync(t3JsonPath, `${JSON.stringify(existingObj, null, 2)}\n`, 'utf8');
    }
    t3JsonResult = {
      path: t3JsonPath,
      dry_run: Boolean(options.dryRun),
      written: !options.dryRun,
      scripts_added: scriptsAdded,
      scripts_updated: scriptsUpdated,
      scripts_preserved: scriptsPreserved,
    };
  }

  const remoteSetup = options.remote
    ? {
        steps: [
          '1. On your local laptop: `mlctl auth keygen --passphrase-dialog` (creates Ed25519 keypair) and copy `mlctl auth pubkey`.',
          '2. On your remote GPU host: trust the public key (`mlctl auth trust "<pubkey>"`, or place in root-owned `/etc/mlstack/trusted-approvers.pub`), register `mlstack` MCP in that T3 environment, and run `mlctl doctor --project <repo>`.',
          '3. When an agent on the remote GPU host proposes a run/contract/unlock/apply, approve from your laptop via `mlctl approve-remote --ssh <user@gpu-host> --challenge <id> --remote-project <dir> --dialog` (or pass the `mlch1.` token directly).',
          '4. For live visuals on a remote host: use MLStack inline MCP App widgets (`ui://mlstack/*`) directly in T3 Code, or forward the dashboard directly over SSH (`ssh -L 4173:127.0.0.1:4173 <user@gpu-host>`) — `mlstackd` intentionally rejects proxied `X-Forwarded-*` browser-local sessions.',
        ],
      }
    : undefined;

  return {
    host: 't3code',
    server_name: 'mlstack',
    node_executable: cfg.nodeExecutable,
    mlctl_entrypoint: cfg.mlctlEntrypoint,
    pinned_project: cfg.pinnedProject,
    server: cfg.server,
    register_prompt: registerPrompt,
    ...(t3JsonResult ? { t3_json: t3JsonResult } : {}),
    ...(remoteSetup ? { remote_setup: remoteSetup } : {}),
    notes: [
      'MLStack never modifies T3 Code settings files directly. Paste register_prompt into T3 Code to register the stdio MCP server via t3_mcp_server_update.',
      'T3 Code threads running Antigravity also load plugins installed by `mlctl integrate antigravity --scope global`. Codex and Claude threads receive MCP initialize.instructions automatically and can also install skills via `mlctl integrate --skills codex|claude`.',
      'Locally on Desktop, the `MLStack Dashboard` t3.json script opens `mlctl ui` directly in T3 Code preview (direct loopback). For remote SSH hosts, use inline MCP App widgets (`ui://mlstack/*`) or direct `ssh -L 4173:127.0.0.1:4173` forwarding so `mlstackd` browser-local proxy protections stay intact.',
    ],
  };
}

export function integrateHostSkills(options: IntegrateSkillsOptions): IntegrateSkillsResult {
  const { host, scope } = options;
  if (scope === 'global' && options.projectRoot) {
    throw new Error(
      'Cannot combine --scope global with --project. Omit --project for a global skills install, or pass --scope project --project <dir>.',
    );
  }
  const dotDir = host === 'codex' ? '.codex' : '.claude';
  const pinnedProject =
    scope === 'project'
      ? validateCanonicalDirectoryRoot(resolve(options.projectRoot ?? process.cwd()), '--project')
      : null;

  const targetDir = options.targetDir
    ? resolve(options.targetDir)
    : scope === 'project'
      ? join(pinnedProject!, dotDir, 'skills')
      : join(homedir(), dotDir, 'skills');

  assertNoSymlinkAncestors(targetDir);

  const assetsRoot = resolveRepoAssetsRoot();
  const skillsRoot = join(assetsRoot, 'skills');

  const stagedBySkill = new Map<string, Array<{ rel: string; content: Buffer }>>();
  const allFileRels: string[] = [];
  for (const skillName of INTEGRATED_SKILL_NAMES) {
    const skillDir = join(skillsRoot, skillName);
    if (!existsSync(join(skillDir, 'SKILL.md'))) {
      throw new Error(`Missing bundled skill ${skillName} under ${skillsRoot}`);
    }
    const files = collectRelativeFiles(skillDir);
    stagedBySkill.set(skillName, files);
    for (const f of files) {
      allFileRels.push(`${skillName}/${f.rel}`);
    }
  }
  allFileRels.sort((a, b) => a.localeCompare(b));

  const excludePath = scope === 'project' && !options.shared ? resolveGitExcludeFile(pinnedProject!) : null;
  const excludeEntries = INTEGRATED_SKILL_NAMES.map(s => `${dotDir}/skills/${s}/`);

  if (options.dryRun) {
    return {
      host,
      scope,
      target_dir: targetDir,
      dry_run: true,
      written: false,
      skills: [...INTEGRATED_SKILL_NAMES],
      files: allFileRels,
      git_exclude_updated: false,
      git_exclude_path: excludePath,
    };
  }

  // Check every skill subdir before writing anything so partial updates never happen.
  for (const skillName of INTEGRATED_SKILL_NAMES) {
    const destSkillDir = join(targetDir, skillName);
    assertNoSymlinkAncestors(destSkillDir);
    if (existsSync(destSkillDir)) {
      const st = lstatSync(destSkillDir);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to overwrite symlinked skill target: ${destSkillDir}`);
      }
      if (!options.force) {
        throw new Error(
          `Skill "${skillName}" already exists at ${destSkillDir}. Re-run with --force to update MLStack skills cleanly.`,
        );
      }
    }
  }

  mkdirSync(targetDir, { recursive: true });
  // Two-phase commit across all skills: stage everything first, retain backups until every swap succeeds.
  const stagedDirs: Array<{ skillName: string; stageDir: string; destSkillDir: string; backupDir: string | null }> = [];
  const swapped: Array<{ destSkillDir: string; backupDir: string | null }> = [];
  try {
    for (const [skillName, files] of stagedBySkill.entries()) {
      const destSkillDir = join(targetDir, skillName);
      const stageDir = join(targetDir, `.mlstack-skill-stage-${skillName}-${randomUUID()}`);
      mkdirSync(stageDir, { recursive: true });
      for (const f of files) {
        const destFile = join(stageDir, f.rel);
        mkdirSync(dirname(destFile), { recursive: true });
        writeFileSync(destFile, f.content);
      }
      stagedDirs.push({ skillName, stageDir, destSkillDir, backupDir: null });
    }
    for (const item of stagedDirs) {
      if (existsSync(item.destSkillDir)) {
        const backupDir = join(targetDir, `.mlstack-skill-old-${item.skillName}-${randomUUID()}`);
        renameSync(item.destSkillDir, backupDir);
        item.backupDir = backupDir;
      }
      renameSync(item.stageDir, item.destSkillDir);
      swapped.push({ destSkillDir: item.destSkillDir, backupDir: item.backupDir });
    }
    for (const item of stagedDirs) {
      if (item.backupDir) rmSync(item.backupDir, { recursive: true, force: true });
    }
  } catch (err) {
    // Roll back already-swapped skills in reverse order before cleaning staged dirs.
    for (let i = swapped.length - 1; i >= 0; i -= 1) {
      const s = swapped[i]!;
      try {
        rmSync(s.destSkillDir, { recursive: true, force: true });
        if (s.backupDir && existsSync(s.backupDir)) {
          renameSync(s.backupDir, s.destSkillDir);
        }
      } catch { /* best-effort rollback */ }
    }
    for (const item of stagedDirs) {
      rmSync(item.stageDir, { recursive: true, force: true });
      if (item.backupDir && existsSync(item.backupDir) && !existsSync(item.destSkillDir)) {
        try { renameSync(item.backupDir, item.destSkillDir); } catch { /* best-effort */ }
      }
    }
    throw err;
  }

  let gitExcludeUpdated = false;
  if (excludePath) {
    for (const entry of excludeEntries) {
      if (appendGitExcludeEntry(excludePath, entry)) {
        gitExcludeUpdated = true;
      }
    }
  }

  return {
    host,
    scope,
    target_dir: targetDir,
    dry_run: false,
    written: true,
    skills: [...INTEGRATED_SKILL_NAMES],
    files: allFileRels,
    git_exclude_updated: gitExcludeUpdated,
    git_exclude_path: excludePath,
  };
}
