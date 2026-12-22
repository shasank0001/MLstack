import { createContext } from 'react';
import type { WorkbenchNotification } from './notifications.js';
import type { AgentMode, Thread } from './types.js';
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

type Draft = { draft: string; mode: AgentMode };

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
        for (const [key, value] of this) this.copies.set(key, value.draft);
        this.flush();
      } else {
        this.copies.clear();
        if (!clearDrafts(this.storage)) throw new Error();
      }
    } catch { this.warn('Could not update draft storage. Check browser storage permissions.'); }
  }

  recover(thread: Thread) {
    if (this.temporary) return false;
    const key = conversationKey(thread);
    const draft = this.copies.get(key);
    if (this.has(key) || draft === undefined || draft === thread.draft) return false;
    super.set(key, { draft, mode: thread.mode });
    return Boolean(draft);
  }

  private flush() {
    if (this.enabled && !storeDrafts(this.storage, this.copies)) {
      this.warn('Draft backup failed. Keep this tab open or save the conversation.');
    }
  }

  override set(key: string, value: Draft) {
    if (this.enabled && !this.temporary) {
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
