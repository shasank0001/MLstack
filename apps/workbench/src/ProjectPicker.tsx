import React, { useEffect, useRef, useState } from 'react';
import { request } from './api.js';
import { conversationKey, type SteeringSubmitStatus } from './state.js';
import type { AgentMode, ChatMessage, StudySummary } from './types.js';

export interface Registry {
  launch: string;
  access: string;
  warning?: string;
  projects: { id: string; root: string; online: boolean }[];
}
export interface Thread {
  id: string;
  study_id: string | null;
  project_id: string;
  title: string;
  archived: number;
  draft: string;
  mode: AgentMode;
  messages: ChatMessage[];
  unsaved: boolean;
}
export interface Conversation {
  tab: string;
  access: string;
  thread: Thread;
  temporary: boolean;
  initialized?: boolean;
  pending: Map<string, { turnId: string; controller: AbortController }>;
  drafts: Map<string, { draft: string; mode: AgentMode }>;
  steeringDrafts?: Map<string, string>;
  steeringStatus?: Map<string, SteeringSubmitStatus>;
}

export function ProjectPicker({ render }: { render: (view: Conversation) => React.ReactNode }) {
  const [registry, setRegistry] = useState<Registry>();
  const [project, setProject] = useState('');
  const [threads, setThreads] = useState<Thread[]>([]);
  const [thread, setThread] = useState<Thread>();
  const [studies, setStudies] = useState<StudySummary[]>([]);
  const [study, setStudy] = useState('');
  const [error, setError] = useState('');
  const [tab] = useState(() => crypto.randomUUID());
  const pending = useRef<Conversation['pending']>(new Map()).current;
  const drafts = useRef<Conversation['drafts']>(new Map()).current;
  const steeringDrafts = useRef<NonNullable<Conversation['steeringDrafts']>>(new Map()).current;
  const steeringStatus = useRef<NonNullable<Conversation['steeringStatus']>>(new Map()).current;
  const last = useRef(new Map<string, string>()).current;
  const epoch = useRef(0);
  const current = registry?.projects.find(p => p.id === project);
  const prefix = '/api/projects/' + project;

  async function open(target?: string, conversation?: string, action?: string, body?: object) {
    const ticket = ++epoch.current;
    setError('');
    setThread(undefined);
    try {
      if (action) {
        const result = await request<{ id?: string }>(action, { method: 'POST', body: JSON.stringify(body) });
        if (ticket !== epoch.current) return;
        if (action === '/api/projects') target = result.id;
        if (action.endsWith('/threads')) conversation = result.id;
        if (action.endsWith('/clear') && thread) drafts.delete(conversationKey(thread));
        if (action.endsWith('/forget')) {
          for (const t of threads) drafts.delete(conversationKey(t));
          for (const key of [...steeringDrafts.keys()]) {
            if (key.startsWith(`["${project}",`)) {
              steeringDrafts.delete(key);
              steeringStatus.delete(key);
            }
          }
          last.delete(project);
        }
      }
      const data = await request<Registry>('/api/projects');
      if (ticket !== epoch.current) return;
      const p = data.projects.find(p => p.id === (target ?? data.launch)) ?? data.projects[0];
      setRegistry(data);
      setProject(p?.id ?? '');
      setThreads([]);
      setStudies([]);
      setStudy('');
      if (!p?.online) return;
      const base = '/api/projects/' + p.id;
      const [list, status] = await Promise.all([
        request<{ threads: Thread[] }>(base + '/threads'),
        request<{ studies: StudySummary[] }>(base + '/status').catch(() => ({ studies: [] })),
      ]);
      if (ticket !== epoch.current) return;
      setStudies(status.studies);
      setThreads(list.threads);
      const item = list.threads.find(t => t.id === (conversation ?? last.get(p.id))) ??
        list.threads.find(t => !t.archived);
      if (!item) return;
      const view = await request<Thread>(base + '/threads/' + item.id);
      if (ticket !== epoch.current || view.project_id !== p.id || view.id !== item.id) return;
      last.set(p.id, view.id);
      setStudy(view.study_id ?? '');
      setThread(view);
    } catch (err) {
      if (ticket === epoch.current) setError(String(err));
    }
  }

  useEffect(() => { void open(); return () => { ++epoch.current; }; }, []);
  function edit(action: string, body: object) {
    if (thread) void open(project, thread.id, prefix + '/threads/' + thread.id + '/' + action, body);
  }

  return <>
    <nav className="topbar" aria-label="Projects and conversations">
      <div className="row">
        <select aria-label="Project" value={project} onChange={e => void open(e.target.value)}>
          {registry?.projects.map(p => <option key={p.id} value={p.id}>{p.online ? '' : 'Offline · '}{p.root}</option>)}
        </select>
        <button onClick={() => {
          const root = prompt('Absolute project directory');
          if (root) void open(undefined, undefined, '/api/projects', { root, confirmed: true });
        }}>Add project</button>
        {current && !current.online && <button onClick={() => {
          const root = prompt('Relink private history to this checkout', current.root);
          if (root && confirm('Attach the saved conversations to ' + root + '?'))
            void open(project, undefined, prefix + '/relink', { root, confirmed: true });
        }}>Relink</button>}
        {current && <button onClick={() => {
          if (confirm('Forget ' + current.root + ' and delete its private conversations? Repository and ledger are preserved.'))
            void open(undefined, undefined, prefix + '/forget', { confirmed: true });
        }}>Forget project</button>}
        <button onClick={() => void open(project)}>Reload list</button>
      </div>
      {current?.online && <div className="row">
        <select aria-label="Study for new thread" value={study} onChange={e => setStudy(e.target.value)}>
          <option value="">Onboarding</option>
          {studies.map(s => <option key={s.id} value={s.id}>{s.title} ({s.id})</option>)}
        </select>
        <button onClick={() => {
          const title = prompt('Conversation title', 'Conversation');
          if (title) void open(project, undefined, prefix + '/threads', { title, study_id: study || null });
        }}>New thread</button>
        {!!threads.length && <select aria-label="Conversation" value={thread?.id ?? ''} onChange={e => void open(project, e.target.value)}>
          <option disabled value="">Choose conversation</option>
          {threads.map(t => <option key={t.id} value={t.id}>
            {t.archived ? 'Archived · ' : ''}{t.title} · {t.study_id ?? 'Onboarding'}
          </option>)}
        </select>}
        {thread && <>
          <button onClick={() => {
            const title = prompt('Conversation title', thread.title);
            if (title) edit('rename', { title });
          }}>Rename</button>
          <button onClick={() => edit('archive', { archived: !thread.archived })}>{thread.archived ? 'Reopen' : 'Archive'}</button>
          <button onClick={() => {
            if (confirm('Delete all messages and the draft in this conversation?')) edit('clear', { confirmed: true });
          }}>Clear history</button>
        </>}
      </div>}
    </nav>
    {registry?.warning && <div className="banner banner-warn">{registry.warning}</div>}
    {error && <div role="alert" className="banner banner-error">{error}</div>}
    {current && !current.online && <p>Project offline. Verify the checkout before relinking.</p>}
    {current?.online && !threads.length && <p>Choose a study or onboarding and start a new thread.</p>}
    {thread && registry && render({ thread, tab, drafts, pending, steeringDrafts, steeringStatus, access: registry.access, temporary: !!registry.warning })}
  </>;
}
