import { randomBytes } from 'node:crypto';
import {
  buildStudyStatePacket,
  type AgentAdapter,
  type AgentTurnEvent,
  type StudyStatePacket,
} from '@mlstack/autonomy';
import { Store } from '@mlstack/engine';
import { emptyOnboardingPacket } from '../http-utils.js';
import {
  createUiEventStream,
  sanitizeInteractiveTurnResult,
  sanitizePublicFailureMessage,
  type SafeUiTurnEvent,
} from '../sanitize.js';

export type DelegatedTaskStatus = 'running' | 'completed' | 'failed' | 'timeout' | 'cancelled';

export interface DelegatedTaskRecord {
  task_id: string;
  provider: string;
  adapter: string;
  model: string | null;
  effort: string | null;
  role: string;
  study_id: string | null;
  status: DelegatedTaskStatus;
  created_at: string;
  finished_at: string | null;
  summary: string | null;
  events: SafeUiTurnEvent[];
}

interface InternalDelegatedTask {
  record: DelegatedTaskRecord;
  controller: AbortController;
  promise: Promise<DelegatedTaskRecord>;
}

const MAX_RETAINED_TASKS = 64;
const MAX_CONCURRENT_TASKS = 4;
const MAX_RAW_EVENTS = 256;
const MAX_WAIT_MS = 45_000;

/**
 * In-memory manager for bounded cross-provider subagent delegation invoked via `mlstack-mcp`.
 *
 * Security invariants:
 * - Every delegated task executes strictly in read-only `discuss` mode (`allow_execution: false`,
 *   `persistTranscript: false`) so child agents can never approve runs, mutate `.mlstack/`, or edit files.
 * - Providers are resolved explicitly by the caller (never silently substituted).
 * - Output is sanitized through `sanitizeInteractiveTurnResult` before exposure.
 * - Enforces concurrency limits, manager-owned hard deadlines, and bounded event retention.
 */
export class DelegatedTaskManager {
  private readonly tasks = new Map<string, InternalDelegatedTask>();
  private readonly maxConcurrent: number;

  constructor(options: { maxConcurrent?: number } = {}) {
    this.maxConcurrent = Math.max(1, Math.min(16, Math.floor(options.maxConcurrent ?? MAX_CONCURRENT_TASKS)));
  }

  activeCount(): number {
    let n = 0;
    for (const entry of this.tasks.values()) {
      if (entry.record.status === 'running') n++;
    }
    return n;
  }

  private pruneOldTasks(): void {
    if (this.tasks.size <= MAX_RETAINED_TASKS) return;
    for (const [id, entry] of this.tasks.entries()) {
      if (this.tasks.size <= MAX_RETAINED_TASKS) break;
      if (entry.record.status !== 'running') {
        this.tasks.delete(id);
      }
    }
  }

  startTask(options: {
    projectRoot: string;
    providerId: string;
    adapter: AgentAdapter;
    task: string;
    role?: string;
    model?: string | null;
    effort?: string | null;
    studyId?: string | null;
    timeoutSec?: number;
  }): { record: DelegatedTaskRecord; promise: Promise<DelegatedTaskRecord> } {
    this.pruneOldTasks();
    if (this.activeCount() >= this.maxConcurrent) {
      throw new Error(
        `Delegation concurrency limit reached (${this.maxConcurrent} active subagents). Wait for or cancel an existing task first.`,
      );
    }
    const taskId = `sub-${randomBytes(8).toString('hex')}`;
    const role = (options.role?.trim() || 'research').slice(0, 48);
    const timeoutSec = Math.max(1, Math.min(300, Math.floor(options.timeoutSec ?? 90)));
    const hardDeadlineMs = timeoutSec * 1000;

    let packet: StudyStatePacket = emptyOnboardingPacket();
    let immutablePaths: string[] = [];
    if (options.studyId) {
      const store = new Store(options.projectRoot, { readOnly: true });
      try {
        const study = store.study(options.studyId);
        immutablePaths = study.config?.immutable_paths ?? [];
        packet = buildStudyStatePacket(store, options.studyId);
      } finally {
        store.close();
      }
    }

    const controller = new AbortController();
    const record: DelegatedTaskRecord = {
      task_id: taskId,
      provider: options.providerId,
      adapter: options.adapter.name,
      model: options.model ?? null,
      effort: options.effort ?? null,
      role,
      study_id: options.studyId ?? null,
      status: 'running',
      created_at: new Date().toISOString(),
      finished_at: null,
      summary: null,
      events: [],
    };

    const projectEvent = createUiEventStream();
    const rawEvents: AgentTurnEvent[] = [];
    const prompt = `[Delegated ${role} subagent task]\n${options.task.trim()}`;

    const promise = (async (): Promise<DelegatedTaskRecord> => {
      let timedOutByManager = false;
      let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
      const deadlinePromise = new Promise<'__manager_timeout__'>(resolveTimeout => {
        deadlineTimer = setTimeout(() => {
          timedOutByManager = true;
          controller.abort();
          resolveTimeout('__manager_timeout__');
        }, hardDeadlineMs);
        deadlineTimer.unref?.();
      });

      try {
        const adapterPromise = options.adapter.runTurn({
          worktreeDir: options.projectRoot,
          statePacket: packet,
          prompt,
          ...(options.model ? { model: options.model } : {}),
          ...(options.effort ? { effort: options.effort } : {}),
          permissions: {
            // Strictly read-only: delegated subagents NEVER edit files, execute commands, or approve runs.
            mode: 'discuss',
            allow_execution: false,
            mutable_paths: [],
            immutable_paths: immutablePaths,
          },
          timeout: timeoutSec,
          persistTranscript: false,
          signal: controller.signal,
          onEvent: ev => {
            if (controller.signal.aborted || record.status !== 'running') return;
            if (rawEvents.length < MAX_RAW_EVENTS) {
              rawEvents.push(ev);
            }
            const safe = projectEvent(ev);
            if (safe && record.events.length < 64) {
              record.events.push(safe);
            }
          },
        });
        // Prevent unhandled rejection if adapter rejects after manager-owned deadline fires.
        void adapterPromise.catch(() => {});

        const raced = await Promise.race([adapterPromise, deadlinePromise]);
        if (raced === '__manager_timeout__' || timedOutByManager) {
          if (record.status === 'running') {
            record.status = 'timeout';
            record.summary = `Delegated task timed out after ${timeoutSec}s.`;
            record.finished_at = new Date().toISOString();
          }
          return { ...record, events: [...record.events] };
        }
        const sanitized = sanitizeInteractiveTurnResult(raced, rawEvents);
        const mappedStatus: DelegatedTaskStatus =
          controller.signal.aborted || sanitized.result.status === 'cancelled'
            ? 'cancelled'
            : sanitized.result.status === 'timeout'
              ? 'timeout'
              : sanitized.result.status === 'failed'
                ? 'failed'
                : 'completed';
        if (record.status === 'running') {
          record.status = mappedStatus;
          record.summary = sanitized.result.summary;
          record.events = sanitized.events.slice(0, 64);
          record.finished_at = new Date().toISOString();
        }
      } catch {
        if (record.status === 'running') {
          record.status = timedOutByManager ? 'timeout' : controller.signal.aborted ? 'cancelled' : 'failed';
          record.summary = timedOutByManager
            ? `Delegated task timed out after ${timeoutSec}s.`
            : controller.signal.aborted
              ? 'Delegated task cancelled.'
              : sanitizePublicFailureMessage('chat_turn');
          record.finished_at = new Date().toISOString();
        }
      } finally {
        if (deadlineTimer) clearTimeout(deadlineTimer);
      }
      return { ...record, events: [...record.events] };
    })();

    // Prevent unhandled rejections for background async tasks.
    void promise.catch(() => {});

    this.tasks.set(taskId, { record, controller, promise });
    return { record: { ...record, events: [...record.events] }, promise };
  }

  async waitForTask(taskId: string, timeoutMs = MAX_WAIT_MS): Promise<DelegatedTaskRecord | null> {
    const entry = this.tasks.get(taskId);
    if (!entry) return null;
    if (entry.record.status !== 'running') {
      return { ...entry.record, events: [...entry.record.events] };
    }
    const boundedMs = Math.max(100, Math.min(MAX_WAIT_MS, Math.floor(timeoutMs)));
    await Promise.race([
      entry.promise,
      new Promise<void>(resolveWait => {
        const timer = setTimeout(resolveWait, boundedMs);
        timer.unref?.();
      }),
    ]);
    return { ...entry.record, events: [...entry.record.events] };
  }

  getTask(taskId: string): DelegatedTaskRecord | null {
    const entry = this.tasks.get(taskId);
    if (!entry) return null;
    return { ...entry.record, events: [...entry.record.events] };
  }

  cancelTask(taskId: string): { found: boolean; cancelled: boolean; record: DelegatedTaskRecord | null } {
    const entry = this.tasks.get(taskId);
    if (!entry) return { found: false, cancelled: false, record: null };
    if (entry.record.status !== 'running') {
      return { found: true, cancelled: false, record: { ...entry.record, events: [...entry.record.events] } };
    }
    entry.controller.abort();
    entry.record.status = 'cancelled';
    entry.record.summary = 'Delegated task cancelled.';
    entry.record.finished_at = new Date().toISOString();
    return { found: true, cancelled: true, record: { ...entry.record, events: [...entry.record.events] } };
  }

  cancelAll(): void {
    for (const entry of this.tasks.values()) {
      if (entry.record.status === 'running') {
        entry.controller.abort();
        entry.record.status = 'cancelled';
        entry.record.summary = 'Delegated task cancelled.';
        entry.record.finished_at = new Date().toISOString();
      }
    }
  }

  async cancelAllAndWait(timeoutMs = 2000): Promise<void> {
    const running: Promise<unknown>[] = [];
    for (const entry of this.tasks.values()) {
      if (entry.record.status === 'running') {
        entry.controller.abort();
        entry.record.status = 'cancelled';
        entry.record.summary = 'Delegated task cancelled.';
        entry.record.finished_at = new Date().toISOString();
        running.push(entry.promise.catch(() => {}));
      }
    }
    if (running.length === 0) return;
    await Promise.race([
      Promise.all(running),
      new Promise<void>(resolveWait => {
        const timer = setTimeout(resolveWait, Math.max(50, timeoutMs));
        timer.unref?.();
      }),
    ]);
  }
}
