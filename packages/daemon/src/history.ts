import { createHash, randomUUID } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseStudyLimits, type AutoModeLimits } from './auto-limits.js';
import { publicText, type SafeUiTurnEvent } from './sanitize.js';
import { isProcessAlive, readDaemonRuntimeFile } from './runtime-file.js';

export interface ChatProposal {
  turn_id: string;
  name: string;
  run_id?: string;
}

export type StorageStatusReason = 'database_locked' | 'permissions' | 'schema';

export interface StorageStatus {
  mode: 'persistent' | 'temporary';
  reason: StorageStatusReason | null;
  file_path: string | null;
  detail: string | null;
  lock_holder_pid?: number | null;
}

/**
 * Classify a workbench SQLite open/validation/migration error into a structured,
 * sanitized `StorageStatus` for honest recovery UI.
 */
export function classifyStorageFailure(
  error: unknown,
  filePath: string | null,
  lockHolderPid: number | null = null,
): StorageStatus {
  const errObj = error && typeof error === 'object' ? (error as { code?: unknown; errstr?: unknown; message?: unknown }) : null;
  const rawMessage = error instanceof Error ? error.message : String(error ?? 'Storage unavailable');
  const code = typeof errObj?.code === 'string' ? errObj.code : '';
  const errstr = typeof errObj?.errstr === 'string' ? errObj.errstr : '';
  const combined = `${code} ${errstr} ${rawMessage}`;

  let reason: StorageStatusReason = 'schema';
  if (/\b(?:SQLITE_BUSY|SQLITE_LOCKED|EBUSY|database(?:\s+table)?\s+is\s+locked)\b/i.test(combined)) {
    reason = 'database_locked';
  } else if (
    /\b(?:EACCES|EPERM|EROFS|permission\s+denied|readonly\s+database|SQLITE_READONLY|Unsafe\s+state\s+location|owner-only\s*\(0700\)|Unsafe\s+SQLite\s+file|0600\s+required|unambiguous\s+absolute\s+path)\b/i.test(
      combined,
    )
  ) {
    reason = 'permissions';
  } else if (
    /\b(?:Unsupported\s+workbench\s+schema|Unrecognized\s+private\s+database|duplicate\s+column|no\s+such\s+(?:table|column)|SQLITE_CORRUPT|SQLITE_NOTADB|malformed)\b/i.test(
      combined,
    )
  ) {
    reason = 'schema';
  }

  return {
    mode: 'temporary',
    reason,
    file_path: filePath,
    detail: publicText(rawMessage).slice(0, 320),
    ...(reason === 'database_locked' && lockHolderPid !== null ? { lock_holder_pid: lockHolderPid } : {}),
  };
}

export interface Project { id: string; root: string; identity: string }
export interface HistoryAttachmentMeta {
  name: string;
  mime_type: string;
  kind: 'image' | 'text';
  size_bytes: number;
  sha256: string;
}
export interface HistoryTurnOptionsMeta {
  workflow?: string | null;
  profile?: string | null;
  review_edits?: boolean;
  autosave?: boolean;
}

export interface HistoryAgentSelectionMeta {
  provider: string | null;
  model: string | null;
  effort: string | null;
}
interface Thread {
  temporary?: boolean;
  id: string; project_id: string; study_id: string | null; title: string;
  archived: number; draft: string; mode: string;
  provider?: string | null; model?: string | null; effort?: string | null;
}
interface Turn {
  id: string; thread: string; digest: string; mode: string; prompt: string;
  answer: string; status: string; timestamp: string; saved: number;
  evidence: string; position: number;
}

export function conflict(message: string): never {
  throw Object.assign(new Error(message), { statusCode: 409 });
}

const stat = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
function validatePath(path: string) {
  if (!path || path === '/' || resolve(path) !== path || path.trim() !== path ||
      /[\\\p{Cc}\p{Cf}\p{Cs}\uFFFD]/u.test(path) || path.normalize('NFKC') !== path)
    conflict('Use an unambiguous absolute path');
}

function identity(root: string) {
  validatePath(root);
  if (realpathSync.native(root) !== root || !stat(root)?.isDirectory()) conflict('Invalid or linked project directory');
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const info = stat(join(root, '.mlstack/ledger.db' + suffix));
    if (info && (!info.isFile() || info.nlink !== 1n)) conflict('Linked ledger sidecar');
  }
  return [root, join(root, '.git'), join(root, '.mlstack'), join(root, '.mlstack/ledger.db')].map(path => {
    const info = stat(path);
    if (!info) return null;
    if (info.isSymbolicLink() || (info.isFile() && info.nlink !== 1n)) conflict('Linked project metadata');
    return [info.dev, info.ino, info.birthtimeNs].join(':');
  }).join('/');
}

function privateFile(root: string) {
  const base = process.env.XDG_STATE_HOME || join(homedir(), '.local/state');
  validatePath(base);
  const dir = join(base, 'mlstack');
  for (let path = dir; path !== '/'; path = dirname(path)) {
    const info = stat(path);
    if (path === root || stat(join(path, '.git')) || stat(join(path, '.mlstack')) ||
        (info && (!info.isDirectory() || (info.uid !== 0n && Number(info.uid) !== process.getuid!()) ||
          ((info.mode & 0o022n) && !(info.mode & 0o1000n))))) conflict('Unsafe state location or inside a repository');
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const directory = stat(dir)!;
  if (Number(directory.uid) !== process.getuid!() || (directory.mode & 0o777n) !== 0o700n)
    conflict('State directory must be owner-only (0700)');
  const file = join(dir, 'workbench.sqlite');
  for (const suffix of ['', '-journal', '-shm', '-wal']) {
    const info = stat(file + suffix);
    if (info && (!info.isFile() || info.nlink !== 1n || Number(info.uid) !== process.getuid!() ||
        (info.mode & 0o777n) !== 0o600n)) conflict('Unsafe SQLite file or sidecar (0600 required)');
  }
  if (!stat(file)) closeSync(openSync(file, 'wx', 0o600));
  return file;
}

function open(file: string) {
  const db = new DatabaseSync(file);
  try {
    // Only one server may recover pending turns or own scheduling for this registry.
    db.exec('PRAGMA foreign_keys=ON; PRAGMA locking_mode=EXCLUSIVE; PRAGMA secure_delete=ON');
    const version = Number(db.prepare('PRAGMA user_version').get()!.user_version);
    if (version !== 3 && version !== 2 && version !== 1 && version !== 0) conflict('Unsupported workbench schema');
    if (!version && db.prepare('SELECT 1 FROM sqlite_master').get()) conflict('Unrecognized private database');
    if ((version === 1 || version === 2) && file !== ':memory:') {
      const backup = file + `.v${version}-` + randomUUID() + '.bak';
      closeSync(openSync(backup, 'wx', 0o600));
      db.prepare('VACUUM INTO ?').run(backup);
    }
    db.exec('BEGIN EXCLUSIVE');
    if (version === 0) db.exec(`
      CREATE TABLE projects(id TEXT PRIMARY KEY, root TEXT UNIQUE, identity TEXT UNIQUE);
      CREATE TABLE threads(id TEXT PRIMARY KEY, project_id TEXT REFERENCES projects ON DELETE CASCADE,
        study_id TEXT, title TEXT, archived INTEGER DEFAULT 0, draft TEXT DEFAULT '', mode TEXT DEFAULT 'discuss',
        created TEXT DEFAULT CURRENT_TIMESTAMP, updated TEXT DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE turns(thread TEXT REFERENCES threads ON DELETE CASCADE, id TEXT, digest TEXT,
        mode TEXT, prompt TEXT, answer TEXT, status TEXT, timestamp TEXT, evidence TEXT, position INTEGER,
        PRIMARY KEY(thread,id));
      PRAGMA user_version=1;`);
    if (version < 2) db.exec(`
      ALTER TABLE projects ADD COLUMN last_thread TEXT;
      CREATE TABLE cleared(thread TEXT REFERENCES threads ON DELETE CASCADE, id TEXT, PRIMARY KEY(thread,id));
      PRAGMA user_version=2;`);
    if (version < 3) {
      const threadCols = new Set(
        (db.prepare('PRAGMA table_info(threads)').all() as Array<{ name?: string }>).map(c => c.name),
      );
      if (!threadCols.has('provider')) db.exec('ALTER TABLE threads ADD COLUMN provider TEXT;');
      if (!threadCols.has('model')) db.exec('ALTER TABLE threads ADD COLUMN model TEXT;');
      if (!threadCols.has('effort')) db.exec('ALTER TABLE threads ADD COLUMN effort TEXT;');
      db.exec(`
        CREATE TABLE IF NOT EXISTS study_agent_config(
          project_id TEXT REFERENCES projects ON DELETE CASCADE,
          study_id TEXT NOT NULL,
          provider TEXT,
          model TEXT,
          effort TEXT,
          updated TEXT DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY(project_id, study_id)
        );
        CREATE TABLE IF NOT EXISTS remote_pairing_grants(
          code_hash TEXT PRIMARY KEY,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          redeemed_at TEXT,
          created_by TEXT NOT NULL
        );
        PRAGMA user_version=3;
      `);
    }
    db.exec(`CREATE TABLE IF NOT EXISTS study_recovery_config(
      project_id TEXT REFERENCES projects ON DELETE CASCADE,
      study_id TEXT NOT NULL, attempt_id TEXT NOT NULL, provider TEXT NOT NULL,
      model TEXT, effort TEXT, PRIMARY KEY(project_id, study_id)
    )`);
    const agentColumns = db.prepare('PRAGMA table_info(study_agent_config)').all();
    if (!agentColumns.some(column => column.name === 'limits_v1')) {
      db.exec('ALTER TABLE study_agent_config ADD COLUMN limits_v1 TEXT');
    }
    const recoveryColumns = db.prepare('PRAGMA table_info(study_recovery_config)').all();
    if (!recoveryColumns.some(column => column.name === 'limits_v1')) {
      db.exec('ALTER TABLE study_recovery_config ADD COLUMN limits_v1 TEXT');
    }
    db.exec("UPDATE turns SET status='interrupted',answer='Interrupted by restart.' WHERE status='running'; COMMIT");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

const MAX_TEMPORARY_THREADS_PER_PROJECT = 32;
const MAX_TEMPORARY_THREADS_TOTAL = 128;

export class History {
  readonly db: DatabaseSync;
  readonly warning?: string;
  readonly file?: string;
  readonly storageStatus: StorageStatus;
  private temporaryThreads = new Map<string, { thread: Thread; cleared: Set<string>; seq: number }>();
  private temporarySeq = 0;
  private cache = new Map<string, Turn[]>();
  private readonly getSecrets: () => readonly string[];

  constructor(root: string, tokenOrSecrets: string | (() => readonly string[]), streamKey?: string) {
    if (typeof tokenOrSecrets === 'function') {
      this.getSecrets = tokenOrSecrets;
    } else {
      const fixed = streamKey ? [tokenOrSecrets, streamKey] : [tokenOrSecrets];
      this.getSecrets = () => fixed;
    }
    const candidateFile = join(process.env.XDG_STATE_HOME || join(homedir(), '.local/state'), 'mlstack', 'workbench.sqlite');
    let resolvedFile = candidateFile;
    try {
      const path = privateFile(root);
      resolvedFile = path;
      this.db = open(path);
      this.file = path;
      this.storageStatus = {
        mode: 'persistent',
        reason: null,
        file_path: path,
        detail: null,
      };
    } catch (error) {
      let lockHolderPid: number | null = null;
      const previewStatus = classifyStorageFailure(error, resolvedFile, null);
      if (previewStatus.reason === 'database_locked') {
        const meta = readDaemonRuntimeFile();
        if (meta && meta.pid !== process.pid && isProcessAlive(meta.pid)) {
          lockHolderPid = meta.pid;
        }
      }
      this.storageStatus = classifyStorageFailure(error, resolvedFile, lockHolderPid);
      this.warning = 'Temporary session. Private history unavailable. ' + String(error);
      this.db = open(':memory:');
    }
  }

  clean(text: string) {
    let out = text;
    for (const secret of this.getSecrets()) {
      if (secret) out = out.replaceAll(secret, '[redacted]');
    }
    return publicText(out);
  }

  projects() { return this.db.prepare('SELECT * FROM projects').all() as unknown as Project[]; }

  online(p: Project) {
    try { return identity(p.root) === p.identity; } catch { return false; }
  }

  register(root: string, relink?: string) {
    const key = identity(root);
    if ((this.file && (this.file.startsWith(root + '/') || root.startsWith(dirname(this.file) + '/'))) || this.projects().some(p => p.id !== relink &&
      (root === p.root || root.startsWith(p.root + '/') || p.root.startsWith(root + '/') || p.identity === key)))
      conflict('Duplicate or overlapping project or private directory');
    const id = relink ?? randomUUID();
    if (relink) this.db.prepare('UPDATE projects SET root=?,identity=? WHERE id=?').run(root, key, id);
    else this.db.prepare('INSERT INTO projects(id,root,identity) VALUES(?,?,?)').run(id, root, key);
    return { id, root, identity: key };
  }

  acceptSetup(p: Project) {
    const next = identity(p.root);
    // Only the new state directory and ledger may change during explicit setup.
    if (!p.identity.endsWith('//') || !next.startsWith(p.identity.slice(0, -1)))
      conflict('Checkout changed during setup. Verify it before relinking.');
    const changed = this.db.prepare('UPDATE projects SET identity=? WHERE id=? AND identity=?')
      .run(next, p.id, p.identity);
    if (!changed.changes) conflict('Registration changed during setup');
  }

  threads(p: Project) {
    const stored = this.db.prepare('SELECT * FROM threads WHERE project_id=? ORDER BY id IS (SELECT last_thread FROM projects WHERE id=threads.project_id) DESC,updated DESC,rowid DESC')
      .all(p.id) as unknown as Thread[];
    const temporary = [...this.temporaryThreads.values()]
      .filter(item => item.thread.project_id === p.id)
      .sort((a, b) => b.seq - a.seq);
    const activeTemporary = temporary.filter(item => !item.thread.archived).map(item => item.thread);
    const archivedTemporary = temporary.filter(item => item.thread.archived).map(item => item.thread);
    return [...activeTemporary, ...stored, ...archivedTemporary];
  }

  thread(p: Project, id: unknown) {
    return this.threads(p).find(t => t.id === id) ?? conflict('Unknown thread in this project');
  }

  create(p: Project, study: string | null, title: string, temporary = false): Thread {
    const id = randomUUID();
    const cleanTitle = this.clean(title).trim().slice(0, 160) || 'Conversation';
    if (temporary) {
      let projectCount = 0;
      for (const item of this.temporaryThreads.values()) {
        if (item.thread.project_id === p.id) projectCount += 1;
      }
      if (projectCount >= MAX_TEMPORARY_THREADS_PER_PROJECT || this.temporaryThreads.size >= MAX_TEMPORARY_THREADS_TOTAL) {
        conflict('Too many temporary chats open. Close or restart to clear older temporary chats.');
      }
      const thread = { id, project_id: p.id, study_id: study, title: cleanTitle,
        archived: 0, draft: '', mode: 'discuss', temporary: true };
      this.temporaryThreads.set(id, { thread, cleared: new Set(), seq: ++this.temporarySeq });
      return thread;
    }
    this.db.prepare('INSERT INTO threads(id,project_id,study_id,title) VALUES(?,?,?,?)')
      .run(id, p.id, study, cleanTitle);
    this.remember(id);
    return this.thread(p, id);
  }

  private remember(id: string) {
    this.db.prepare('UPDATE projects SET last_thread=? WHERE id=(SELECT project_id FROM threads WHERE id=?)').run(id, id);
  }

  turns(id: string) {
    let rows = this.cache.get(id);
    if (!rows) {
      rows = this.db.prepare('SELECT *,1 AS saved FROM turns WHERE thread=? ORDER BY position').all(id) as unknown as Turn[];
      this.cache.set(id, rows);
    }
    return rows;
  }

  view(t: Thread) {
    const turns = this.turns(t.id);
    return { ...t, unsaved: !t.temporary && turns.some(r => !r.saved), messages: turns.flatMap(r => {
      const common = { mode: r.mode, timestamp: r.timestamp };
      const refs = JSON.parse(r.evidence);
      const evidence = Array.isArray(refs) ? refs : refs.runs;
      const attachments = !Array.isArray(refs) && Array.isArray(refs.attachments) && refs.attachments.length > 0
        ? (refs.attachments as HistoryAttachmentMeta[])
        : undefined;
      return [{ ...common, id: 'u-' + r.id, role: 'user', text: r.prompt, ...(attachments ? { attachments } : {}) },
        { ...common, id: 'a-' + r.id, role: 'assistant', text: r.answer, status: r.status,
          evidence, events: refs.tools ?? [], ...(refs.proposal ? { proposal: refs.proposal } : {}) }];
    }) };
  }

  begin(
    t: Thread,
    id: string,
    client: string | null,
    prompt: string,
    mode: string,
    runs: string[],
    attachments?: ReadonlyArray<HistoryAttachmentMeta>,
    agentSelection?: HistoryAgentSelectionMeta,
    turnOptions?: HistoryTurnOptionsMeta,
  ) {
    if (this.clean(id) !== id) conflict('Invalid request ID');
    const rows = this.turns(t.id);
    if (t.temporary && mode !== 'discuss') conflict('Temporary chats only support Discuss');
    if (this.temporaryThreads.get(t.id)?.cleared.has(id) || this.db.prepare('SELECT 1 FROM cleared WHERE thread=? AND id=?').get(t.id, id))
      conflict('This request was cleared');
    // Strictly project metadata only; never persist binary bytes, base64, or attachment content.
    const meta: HistoryAttachmentMeta[] = attachments && attachments.length > 0
      ? attachments.map(a => ({
          name: this.clean(a.name),
          mime_type: a.mime_type,
          kind: a.kind,
          size_bytes: a.size_bytes,
          sha256: a.sha256,
        }))
      : [];
    const normalizedAgent: HistoryAgentSelectionMeta | null = agentSelection
      ? {
          provider: agentSelection.provider ?? null,
          model: agentSelection.model ?? null,
          effort: agentSelection.effort ?? null,
        }
      : null;
    const normalizedOptions: HistoryTurnOptionsMeta | null =
      turnOptions && (turnOptions.workflow || turnOptions.profile || turnOptions.review_edits || turnOptions.autosave)
        ? {
            workflow: turnOptions.workflow ?? null,
            profile: turnOptions.profile ?? null,
            review_edits: Boolean(turnOptions.review_edits),
            ...(turnOptions.autosave && { autosave: true }),
          }
        : null;
    const digestPayload: unknown[] = [client, mode, prompt];
    if (meta.length > 0) digestPayload.push(meta);
    if (normalizedAgent) digestPayload.push(normalizedAgent);
    if (normalizedOptions) digestPayload.push(normalizedOptions);
    const digest = createHash('sha256').update(JSON.stringify(digestPayload)).digest('hex');
    const existing = rows.find(r => r.id === id);
    if (existing) {
      if (digest !== existing.digest) conflict('Conflicting request ID');
      return { existing };
    }
    if (t.archived || rows.some(r => r.status === 'running')) conflict('Thread archived or busy');
    const initialEvidence =
      meta.length > 0 || normalizedAgent || normalizedOptions
        ? JSON.stringify({
            runs: runs.slice(0, 8),
            ...(meta.length > 0 ? { attachments: meta } : {}),
            ...(normalizedAgent ? { agent: normalizedAgent } : {}),
            ...(normalizedOptions ? { options: normalizedOptions } : {}),
          })
        : JSON.stringify(runs.slice(0, 8));
    const turn = { thread: t.id, id, digest, mode, prompt: this.clean(prompt), answer: '', status: 'running',
      timestamp: new Date().toISOString(), position: (rows.at(-1)?.position ?? -1) + 1, saved: 0, evidence: initialEvidence };
    // The Workbench requests local history explicitly. Bare Discuss calls remain read-only.
    if (!t.temporary && (mode !== 'discuss' || turnOptions?.autosave)) {
      this.db.exec('BEGIN');
      try {
        this.remember(t.id);
        this.persist(turn);
        if (turnOptions?.autosave && normalizedAgent) {
          this.db.prepare(`UPDATE threads SET draft='', mode=?, provider=?, model=?, effort=?, updated=CURRENT_TIMESTAMP WHERE id=?`)
            .run(mode, normalizedAgent.provider, normalizedAgent.model, normalizedAgent.effort, t.id);
        }
        this.db.exec('COMMIT');
      } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    }
    if (t.temporary) {
      const session = this.temporaryThreads.get(t.id);
      if (session) session.seq = ++this.temporarySeq;
    }
    rows.push(turn);
    return { turn };
  }

  private persist(r: Turn) {
    this.db.prepare(`INSERT INTO turns VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(thread,id) DO UPDATE SET answer=excluded.answer,status=excluded.status,evidence=excluded.evidence`)
      .run(r.thread, r.id, r.digest, r.mode, r.prompt, r.answer, r.status, r.timestamp, r.evidence, r.position);
    r.saved = 1;
  }

  proposal(turn: Turn): ChatProposal | undefined {
    return JSON.parse(turn.evidence).proposal;
  }

  bindProposal(turn: Turn, runId: string) {
    const refs = JSON.parse(turn.evidence);
    refs.proposal.run_id = runId;
    turn.evidence = JSON.stringify(refs);
    if (turn.saved) this.persist(turn);
  }

  finish(turn: Turn, status: string, answer: string, events: SafeUiTurnEvent[] = [], proposal?: ChatProposal) {
    const cleaned = this.clean(answer);
    const tools = events.filter(e => e.type === 'tool_call' || e.type === 'tool_result' || e.type === 'permission')
      .slice(0, 256).map(e => ({
        type: e.type,
        timestamp: turn.timestamp,
        ...(cleaned === answer && e.textOffset !== undefined ? { textOffset: e.textOffset } : {}),
        ...(e.type === 'permission' ? { action: this.clean(e.action), allowed: e.allowed }
          : { name: this.clean(e.name ?? 'Tool'), callId: e.callId, status: e.type === 'tool_call' ? e.status : undefined }),
      }));
    const prev = JSON.parse(turn.evidence);
    const runs = Array.isArray(prev) ? prev : prev.runs;
    const attachments = !Array.isArray(prev) && Array.isArray(prev.attachments) && prev.attachments.length > 0
      ? prev.attachments
      : undefined;
    const agent = !Array.isArray(prev) && prev.agent && typeof prev.agent === 'object' ? prev.agent : undefined;
    const options = !Array.isArray(prev) && prev.options && typeof prev.options === 'object' ? prev.options : undefined;
    turn.evidence = JSON.stringify({
      runs,
      tools,
      ...(proposal ? { proposal } : {}),
      ...(attachments ? { attachments } : {}),
      ...(agent ? { agent } : {}),
      ...(options ? { options } : {}),
    });
    turn.answer = cleaned;
    turn.status = status;
    if (turn.saved) this.persist(turn);
  }

  edit(t: Thread, action: string, body: Record<string, unknown>) {
    const rows = this.turns(t.id);
    if (rows.some(r => r.status === 'running')) conflict('Thread busy');
    if (t.temporary) {
      const session = this.temporaryThreads.get(t.id)!;
      if (action === 'clear' && body.confirmed === true) {
        for (const row of rows) session.cleared.add(row.id);
        this.cache.delete(t.id);
      } else if (action === 'rename' && typeof body.title === 'string' && body.title.trim()) {
        session.thread.title = this.clean(body.title.trim()).slice(0, 160);
      } else if (action === 'archive') {
        session.thread.archived = body.archived === false ? 0 : 1;
      } else conflict('Invalid temporary chat operation');
      session.seq = ++this.temporarySeq;
      return;
    }
    const cleanOpt = (raw: unknown, prev: string | null | undefined): string | null => {
      if (raw === undefined) return prev ?? null;
      if (raw === null || raw === '') return null;
      if (typeof raw !== 'string') conflict('Invalid agent selection value');
      const trimmed = raw.trim();
      if (!trimmed) return null;
      if (!/^[A-Za-z0-9._:/-]{1,96}$/.test(trimmed)) conflict('Invalid agent selection identifier');
      return trimmed;
    };
    if (action === 'save') {
      const draft = typeof body.draft === 'string' ? this.clean(body.draft) : t.draft;
      const mode = body.mode ?? t.mode;
      if (mode !== 'plan' && mode !== 'act' && mode !== 'discuss') conflict('Invalid mode');
      const provider = cleanOpt(body.provider, t.provider);
      const model = cleanOpt(body.model, t.model);
      const effort = cleanOpt(body.effort, t.effort);
      const pending = rows.filter(r => !r.saved);
      this.db.exec('BEGIN');
      try {
        this.remember(t.id);
        for (const row of pending) this.persist(row);
        this.db
          .prepare('UPDATE threads SET draft=?,mode=?,provider=?,model=?,effort=?,updated=CURRENT_TIMESTAMP WHERE id=?')
          .run(draft, mode, provider, model, effort, t.id);
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        for (const row of pending) row.saved = 0;
        throw error;
      }
    } else if (action === 'clear' && body.confirmed === true) {
      this.db.exec('BEGIN');
      try {
        const retire = this.db.prepare('INSERT INTO cleared VALUES(?,?)');
        for (const row of rows) retire.run(t.id, row.id);
        this.db.prepare('DELETE FROM turns WHERE thread=?').run(t.id);
        this.db.prepare("UPDATE threads SET draft='',mode='discuss' WHERE id=?").run(t.id);
        this.db.exec('COMMIT');
        this.cache.delete(t.id);
      } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    } else if (action === 'rename' && typeof body.title === 'string' && body.title.trim()) {
      this.db.prepare('UPDATE threads SET title=? WHERE id=?').run(this.clean(body.title.trim()).slice(0, 160), t.id);
    } else if (action === 'archive') {
      this.db.prepare('UPDATE threads SET archived=? WHERE id=?').run(body.archived === false ? 0 : 1, t.id);
    } else conflict('Invalid action or missing confirmation');
  }

  getStudyAgentConfig(
    p: Project,
    studyId: string,
  ): { provider: string | null; model: string | null; effort: string | null; limits?: AutoModeLimits } {
    const row = this.db
      .prepare('SELECT provider, model, effort, limits_v1 FROM study_agent_config WHERE project_id=? AND study_id=?')
      .get(p.id, studyId) as { provider?: string | null; model?: string | null; effort?: string | null; limits_v1?: string | null } | undefined;
    return {
      provider: row?.provider ?? null,
      model: row?.model ?? null,
      effort: row?.effort ?? null,
      ...(row?.limits_v1 != null ? { limits: parseStudyLimits(JSON.parse(row.limits_v1)) } : {}),
    };
  }

  setStudyAgentConfig(
    p: Project,
    studyId: string,
    config: { provider?: string | null; model?: string | null; effort?: string | null; limits?: unknown },
  ): { provider: string | null; model: string | null; effort: string | null; limits?: AutoModeLimits } {
    const clean = (raw: unknown): string | null => {
      if (raw === undefined || raw === null || raw === '') return null;
      if (typeof raw !== 'string') conflict('Invalid study agent selection');
      const trimmed = raw.trim();
      if (!trimmed) return null;
      if (!/^[A-Za-z0-9._:/-]{1,96}$/.test(trimmed)) conflict('Invalid study agent identifier');
      return trimmed;
    };
    const prev = this.getStudyAgentConfig(p, studyId);
    const provider = config.provider !== undefined ? clean(config.provider) : prev.provider;
    const model = config.model !== undefined ? clean(config.model) : prev.model;
    const effort = config.effort !== undefined ? clean(config.effort) : prev.effort;
    const limits = config.limits === undefined ? prev.limits :
      config.limits === null ? undefined : parseStudyLimits(config.limits);
    this.db
      .prepare(
        `INSERT INTO study_agent_config(project_id, study_id, provider, model, effort, limits_v1, updated)
         VALUES(?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(project_id, study_id) DO UPDATE
         SET provider=excluded.provider, model=excluded.model, effort=excluded.effort, limits_v1=excluded.limits_v1, updated=CURRENT_TIMESTAMP`,
      )
      .run(p.id, studyId, provider, model, effort, limits ? JSON.stringify(limits) : null);
    return { provider, model, effort, ...(limits ? { limits } : {}) };
  }

  forget(p: Project) {
    for (const t of this.threads(p)) {
      this.cache.delete(t.id);
      this.temporaryThreads.delete(t.id);
    }
    this.db.prepare('DELETE FROM projects WHERE id=?').run(p.id);
  }
}
