import { createContext } from 'react';
import type { WorkbenchNotification } from './notifications.js';
import type { ConversationDraft as Draft, Thread } from './types.js';
import { conversationKey } from './state.js';
import { clearDrafts, loadDrafts, storeDrafts } from './draft-session.js';

export type Activity = WorkbenchNotification & { projectId: string };
export const ActivityContext = createContext<(item: Activity) => void>(() => {});

export function appendActivity(items: Activity[], item: Activity): Activity[] {
  if (items.some(old => old.projectId === item.projectId && old.studyId === item.studyId &&
    old.dedupeKey === item.dedupeKey)) return items;
  return [item, ...items.slice(0, 49)];
}

const optIn = 'mlstack.restoreDrafts.v1';
function session() {
  try { return window.sessionStorage; } catch { return null; }
}

// Keep the live map authoritative. Persistent copies never select a permission mode.
export class WorkspaceDrafts extends Map<string, Draft> {
  private copies = new Map<string, string>();
  enabled = false;
  temporary = false;
  constructor(private warn: (message: string) => void, private storage = session()) {
    super();
    try {
      this.enabled = storage?.getItem(optIn) === 'yes';
      if (this.enabled) this.copies = loadDrafts(storage);
    } catch { /* Memory-only when the browser blocks storage. */ }
  }

  toggle(enabled: boolean) {
    try {
      if (!this.storage) throw new Error();
      if (enabled && this.temporary) { this.warn('Draft recovery is unavailable in temporary mode.'); return; }
      if (enabled) this.storage.setItem(optIn, 'yes');
      else this.storage.removeItem(optIn);
      this.enabled = enabled;
      if (enabled) {
        for (const [key, value] of this) if (!value.temporary) this.copies.set(key, value.draft);
        this.flush();
      } else {
        this.copies.clear();
        if (!clearDrafts(this.storage)) throw new Error();
      }
    } catch { this.warn('Could not update draft storage. Check browser storage permissions.'); }
  }

  hasDraft(key: string) {
    // A cleared live draft takes precedence over any stored copy.
    const live = this.get(key);
    return live ? Boolean(live.draft) : this.enabled && !this.temporary && Boolean(this.copies.get(key));
  }

  recover(thread: Thread) {
    if (this.temporary || thread.temporary) return false;
    const key = conversationKey(thread);
    const draft = this.copies.get(key);
    if (this.has(key) || draft === undefined || draft === thread.draft) return false;
    super.set(key, { draft, mode: thread.mode });
    return Boolean(draft);
  }

  private flush() {
    if (this.enabled && !storeDrafts(this.storage, this.copies)) {
      this.warn('Draft backup failed. Keep this tab open to retain unsent text.');
    }
  }

  override set(key: string, value: Draft) {
    if (this.enabled && !this.temporary && !value.temporary) {
      this.copies.delete(key);
      this.copies.set(key, value.draft);
      this.flush();
    }
    return super.set(key, value);
  }

  override delete(key: string) {
    if (this.copies.delete(key)) this.flush();
    return super.delete(key);
  }

  forget(projectId: string) {
    const prefix = JSON.stringify([projectId]).slice(0, -1) + ',';
    for (const key of this.keys()) if (key.startsWith(prefix)) super.delete(key);
    for (const key of this.copies.keys()) if (key.startsWith(prefix)) this.copies.delete(key);
    this.flush();
  }
}

// Page-local navigation history. Only return IDs still in the current project overview.
export class RecentConversations {
  private readonly projects = new Map<string, Map<string, string>>();

  visit(thread: Thread) {
    if (!thread.study_id || thread.archived) return;
    let studies = this.projects.get(thread.project_id);
    if (!studies) this.projects.set(thread.project_id, studies = new Map());
    studies.set(thread.study_id, thread.id);
  }

  forget(projectId: string) {
    this.projects.delete(projectId);
  }

  forStudy<T extends Pick<Thread, 'id' | 'study_id' | 'archived'>>(projectId: string, studyId: string, threads: T[]) {
    const recent = this.projects.get(projectId)?.get(studyId);
    const rank = (t: T) => t.archived ? 2 : t.id === recent ? 0 : 1;
    return threads.filter(t => t.study_id === studyId).sort((a, b) => rank(a) - rank(b));
  }
}
