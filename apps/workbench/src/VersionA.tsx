import React, { useCallback, useEffect, useRef, useState } from 'react';
import { request } from './api.js';
import { conversationKey } from './state.js';
import type { Conversation, Registry, Thread } from './ProjectPicker.js';

type Project = Registry['projects'][number];
type Study = { id: string; title: string; active: boolean; coordinator: string | null; review: string | null; baseline: string | null };
type Item = Pick<Thread, 'id' | 'study_id' | 'title' | 'archived'> & { responding: boolean };
type Overview = { project_id: string; initialized: boolean; threads: Item[]; studies: Study[] };
type Action = 'Add project' | 'Relink' | 'Set up project' | 'New study' | 'New thread' | 'Adopt baseline' |
  'Rename' | 'Archive' | 'Reopen' | 'Clear history' | 'Forget project';
type Dialog = { action: Action; project?: Project; thread?: Thread; study?: Study };
type Run = { id: string; name: string; metric: string; protocol_epoch: number };
const base = (id: string) => '/api/projects/' + encodeURIComponent(id);
const name = (p: Project) => p.root.split('/').at(-1)!;
const short = (p: Project) => name(p).split(/[-_ ]+/).map(part => part[0]).join('').slice(0, 2).toUpperCase() || 'ML';

const paths = {
  panel: 'M3 4h18v16H3zM10 4v16', search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6',
  add: 'M12 5v14M5 12h14', edit: 'M13 4H4v16h16v-9M10 14l1-4 8-8 3 3-8 8z',
  study: 'M5 3v12a5 5 0 0 0 5 5h9M5 8h14m-2-2 2 2-2 2m0 8 2 2-2 2',
  moon: 'M20 15A9 9 0 0 1 9 3a9 9 0 1 0 11 12Z',
  chart: 'M3 4h18v16H3zM14 4v16M6 15l3-5 2 2',
};
export function Icon({ kind }: { kind: keyof typeof paths }) {
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" strokeLinecap="round" aria-hidden><path d={paths[kind]} /></svg>;
}

function ActionForm({ dialog, overview, submit, cancel }: {
  dialog: Dialog; overview?: Overview; submit: (data: FormData) => Promise<void>; cancel: () => void;
}) {
  const { action, project, thread, study } = dialog;
  const ref = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [runs, setRuns] = useState<Run[]>();
  const [auto, setAuto] = useState(false);
  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    if (action === 'Adopt baseline' && project) {
      void request<{ runs: Run[] }>(base(project.id) + '/runs?status=completed')
        .then(data => setRuns(data.runs)).catch(e => setError(String(e)));
    }
    return () => el.close();
  }, [action, project]);
  return <dialog ref={ref} aria-label={action} onCancel={e => { e.preventDefault(); if (!busy) cancel(); }}>
    <form onSubmit={async event => {
      event.preventDefault();
      if (busy) return;
      setBusy(true);
      try { await submit(new FormData(event.currentTarget)); }
      catch (e) { setError(String(e)); setBusy(false); }
    }}>
      <h2>{action}</h2>
      {project && <small>{project.root}</small>}
      {thread && <strong>{thread.title}</strong>}
      {(action === 'Add project' || action === 'Relink') &&
        <label>Absolute directory<input name="root" defaultValue={project?.root} required placeholder="/home/me/research" /></label>}
      {action === 'Relink' && <p>Attach this project's private conversations to the specified checkout.</p>}
      {action === 'Set up project' && <p>Create the local .mlstack directory and experiment ledger. No training will start.</p>}
      {action === 'Forget project' && <p>Delete all private conversations for this project. Files and experiment evidence will stay in place.</p>}
      {action === 'Clear history' && <p>Delete this thread’s messages and saved draft permanently.</p>}
      {action === 'New thread' && <label>Study<select name="study" defaultValue={study?.id ?? ''}>
        <option value="">Onboarding</option>{overview?.studies.map(s => <option key={s.id} value={s.id}>{s.title} · {s.id}</option>)}
      </select></label>}
      {['Rename', 'New thread', 'New study'].includes(action) &&
        <label>Title<input required pattern=".*\S.*" maxLength={160} name="title" defaultValue={thread?.title} /></label>}
      {action === 'New study' && <>
        <label>Hypothesis<textarea name="hypothesis" rows={3} required /></label>
        <label>Study type<select onChange={e => setAuto(e.target.value === 'auto')}>
          <option>Interactive</option><option value="auto">Autonomous draft</option>
        </select></label>
        {auto && <label>Study contract JSON<textarea name="config" rows={6} required /></label>}
        <small>Creating a study does not approve it or launch runs.</small>
      </>}
      {action === 'Adopt baseline' && <>
        <strong>{study?.title} · {study?.id}</strong>
        <span>Current baseline · {study?.baseline ?? 'None'}</span>
        <label>Completed run<select required name="run" defaultValue="">
          <option value="">{!runs ? 'Loading…' : runs.length ? 'Select a run' : 'No completed runs'}</option>
          {runs?.map(r => <option key={r.id} value={r.id}>{r.name} · {r.id} · {r.metric} · epoch {r.protocol_epoch}</option>)}
        </select></label>
      </>}
      {error && <div role="alert">{error}</div>}
      <footer><button type="button" disabled={busy} onClick={cancel}>Cancel</button>
        <button className="primary" disabled={busy}>{busy ? 'Working…' : action}</button></footer>
    </form>
  </dialog>;
}

export function VersionA({ render }: { render: (props: Conversation) => React.ReactNode }) {
  const [registry, setRegistry] = useState<Registry>();
  const [views, setViews] = useState(new Map<string, Overview>());
  const [project, setProject] = useState('');
  const [thread, setThread] = useState<Thread>();
  const [dialog, setDialog] = useState<Dialog>();
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [dark, setDark] = useState(() => window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false);
  const [hidden, setHidden] = useState(() => window.innerWidth < 760);
  const [tab] = useState(() => crypto.randomUUID());
  const drafts = useRef<Conversation['drafts']>(new Map()).current;
  const pending = useRef<Conversation['pending']>(new Map()).current;
  const steeringDrafts = useRef<NonNullable<Conversation['steeringDrafts']>>(new Map()).current;
  const steeringStatus = useRef<NonNullable<Conversation['steeringStatus']>>(new Map()).current;
  const last = useRef(new Map<string, string>()).current;
  const navigation = useRef(0);
  const refresh = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  const current = registry?.projects.find(p => p.id === project);
  const view = views.get(project);
  const study = view?.studies.find(s => s.id === thread?.study_id);

  const select = useCallback(async (id: string, overview?: Overview, requested?: string) => {
    const ticket = ++navigation.current;
    setProject(id);
    setThread(undefined);
    setError('');
    const item = overview?.threads.find(t => t.id === (requested ?? last.get(id))) ??
      overview?.threads.find(t => !t.archived);
    if (!item) return;
    try {
      const next = await request<Thread>(base(id) + '/threads/' + item.id);
      if (ticket !== navigation.current) return;
      if (next.project_id !== id || next.id !== item.id || next.study_id !== item.study_id) throw new Error('Thread changed. Refresh the project.');
      last.set(id, next.id);
      setThread(next);
      if (window.innerWidth < 760) setHidden(true);
    } catch (e) { if (ticket === navigation.current) setError(String(e)); }
  }, [last]);

  const load = useCallback(async (target?: string, requested?: string) => {
    const ticket = ++refresh.current;
    const origin = navigation.current;
    try {
      const data = await request<Registry>('/api/projects');
      const map = new Map<string, Overview>();
      await Promise.all(data.projects.filter(p => p.online).map(async p => {
        try {
          const value = await request<Overview>(base(p.id) + '/overview');
          if (value.project_id === p.id) map.set(p.id, value);
        } catch { /* Leave unreadable projects unavailable until the next refresh. */ }
      }));
      if (ticket !== refresh.current) return;
      setRegistry(data);
      setViews(map);
      if (target !== undefined && origin === navigation.current) {
        const id = data.projects.find(p => p.id === (target || data.launch))?.id ?? data.projects[0]?.id ?? '';
        await select(id, map.get(id), requested);
      }
    } catch (e) { if (ticket === refresh.current) setError(String(e)); }
  }, [select]);
  useEffect(() => {
    void load('');
    return () => { ++navigation.current; ++refresh.current; };
  }, [load]);
  useEffect(() => {
    if (dialog || !registry) return;
    const timer = setTimeout(() => void load(), 4000);
    return () => clearTimeout(timer);
  }, [dialog, registry, load]);
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (dialog || !(e.ctrlKey || e.metaKey)) return;
      if (e.key === 'k') {
        e.preventDefault(); setHidden(false); requestAnimationFrame(() => input.current?.focus());
      } else if (e.key === 'b') { e.preventDefault(); setHidden(prev => !prev); }
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [dialog]);

  async function submit(data: FormData) {
    if (!dialog) return;
    const { action, project: p, thread: t, study: s } = dialog;
    const field = (key: string) => String(data.get(key) ?? '').trim();
    const post = <T,>(path: string, body: object) => request<T>(path, { method: 'POST', body: JSON.stringify(body) });
    let id = p?.id ?? '';
    let desired = t?.id;
    const path = base(id);
    if (action === 'Add project') id = (await post<{ id: string }>('/api/projects', { root: field('root'), confirmed: true })).id;
    else if (action === 'New thread') {
      desired = (await post<Item>(path + '/threads', { title: field('title'), study_id: field('study') || null })).id;
    } else if (action === 'New study') {
      const config = field('config');
      const { study: created } = await post<{ study: Study }>(path + '/studies', {
        title: field('title'), hypothesis: field('hypothesis'),
        ...(config && { mode: 'autonomous', config: JSON.parse(config) }),
      });
      setSearch('');
      await load(id);
      setDialog({ action: 'New thread', project: p, study: created });
      return;
    } else if (action === 'Adopt baseline' && s) {
      await post(path + '/studies/' + encodeURIComponent(s.id) + '/adopt-baseline', { run_id: field('run') });
    } else if (t) {
      const operation = action === 'Clear history' ? 'clear' : action === 'Rename' ? 'rename' : 'archive';
      await post(path + '/threads/' + t.id + '/' + operation, { title: field('title'), archived: action === 'Archive', confirmed: true });
      if (operation === 'clear') drafts.delete(conversationKey(t));
    } else {
      const operation = action === 'Set up project' ? 'setup' : action === 'Relink' ? 'relink' : 'forget';
      await post(path + '/' + operation, { confirmed: true, root: field('root') });
      if (operation === 'forget') {
        for (const item of views.get(id)?.threads ?? []) drafts.delete(conversationKey({ ...item, project_id: id }));
        for (const key of [...steeringDrafts.keys()]) {
          if (key.startsWith(`["${id}",`)) {
            steeringDrafts.delete(key);
            steeringStatus.delete(key);
          }
        }
        last.delete(id); id = '';
      }
    }
    setSearch('');
    await load(id, desired);
    setDialog(undefined);
  }

  const available = thread && view?.threads.find(t => t.id === thread.id && t.study_id === thread.study_id);
  const query = search.trim().toLowerCase();
  const projects = registry?.projects ?? [];
  const matches = (t: Item) => t.title.toLowerCase().includes(query);
  const create = (p: Project, s?: Study) => setDialog({ action: 'New thread', project: p, study: s });
  return <div className={'version-a' + (dark ? ' dark' : '')}>
    {!hidden && <aside aria-label="Workspace sidebar">
      <div className="bar"><button aria-label="Hide sidebar" onClick={() => setHidden(true)}><Icon kind="panel"/></button>
        <b>ML<span>Stack</span></b>
        <button className="push" aria-label="Switch theme" onClick={() => setDark(!dark)}><Icon kind="moon"/></button></div>
      <div className="bar search"><Icon kind="search"/><input ref={input} placeholder="Search threads" aria-label="Search threads"
        value={search} onChange={e => setSearch(e.target.value)} onKeyDown={e => {
          if (e.key === 'Escape') setSearch('');
          if (e.key === 'Enter' || e.key === 'ArrowDown') {
            const first = document.querySelector<HTMLButtonElement>('.version-a .entry');
            if (e.key === 'Enter') first?.click();
            else first?.focus();
          }
        }}/>
        <button aria-label="New thread" disabled={!current?.online || !view} onClick={() => current && create(current, study)}><Icon kind="edit"/></button>
      </div>
      <div className="projects" onKeyDown={e => {
        if (!(e.target instanceof HTMLButtonElement) || !['ArrowUp', 'ArrowDown'].includes(e.key)) return;
        e.preventDefault();
        const items = [...e.currentTarget.querySelectorAll('button')].filter(b => b.offsetWidth);
        items[items.indexOf(e.target) + (e.key === 'ArrowDown' ? 1 : -1)]?.focus();
      }}>
        {projects.map(p => {
          const v = views.get(p.id);
          const items = v?.threads.filter(matches) ?? [];
          if (query && !items.length) return null;
          const active = p.id === project;
          const duplicate = projects.some(other => other !== p && name(other) === name(p));
          const activity = v?.studies.find(s => s.review || s.active || s.coordinator);
          return <div key={p.id}>
            <button className="project" aria-current={active} title={p.root} onClick={() => void select(p.id, v)}>
              <span className="initial">{short(p)}</span><span>{name(p)}{duplicate && <small>{p.root}</small>}</span>
              <small className="push">{!p.online ? 'Offline' : !v ? 'Unavailable' :
                v.threads.some(t => t.responding) ? 'Responding' : activity?.review ?? activity?.coordinator ?? (activity ? 'Running' : '')}</small>
              {active ? '⌄' : '›'}
            </button>
            {(active || query) && v && [undefined, ...v.studies].map(s => {
              const group = items.filter(t => t.study_id === (s?.id ?? null));
              if (query && !group.length) return null;
              return <details key={s?.id ?? 'onboarding'} open>
                <summary><Icon kind="study"/>{s?.title ?? 'Onboarding'} <small>{s?.review ?? s?.coordinator ?? (s?.active && 'Running')}</small></summary>
                {group.map(t => <button key={t.id} className="entry" aria-current={thread?.id === t.id}
                  onClick={() => void select(p.id, v, t.id)}><span>{t.title}</span>
                  <small>{t.responding ? 'Responding' : t.archived ? 'Archived' :
                    drafts.get(conversationKey({ ...t, project_id: p.id }))?.draft ? 'Draft' : ''}</small></button>)}
                <button className="entry-new" onClick={() => create(p, s)}>＋ New thread</button>
              </details>;
            })}
          </div>;
        })}
        {query && ![...views.values()].some(v => v.threads.some(matches)) && <p>No matching threads</p>}
      </div>
      <button onClick={() => setDialog({ action: 'Add project' })}><Icon kind="add"/>Add project</button>
      {current && <>
        {view && <button onClick={() => setDialog({ project: current, action: view.initialized ? 'New study' : 'Set up project' })}>
          <Icon kind="study"/>{view.initialized ? 'New study' : 'Set up project'}</button>}
        {study && <button onClick={() => setDialog({ project: current, study, action: 'Adopt baseline' })}>Adopt baseline</button>}
        <details><summary>Manage workspace</summary>
          {thread && (['Rename', thread.archived ? 'Reopen' : 'Archive', 'Clear history'] as const).map(action =>
            <button key={action} onClick={() => setDialog({ action, project: current, thread })}>{action}</button>)}
          <button onClick={() => setDialog({ action: 'Forget project', project: current })}>Forget project</button>
          <a href="?ui=classic">Classic workbench</a>
        </details>
      </>}
    </aside>}
    <div className="stage">
      {hidden && <button className="reveal" aria-label="Show sidebar" onClick={() => setHidden(false)}><Icon kind="panel"/></button>}
      {registry?.warning && <div role="alert">{registry.warning}</div>}
      {error && <div role="alert">{error} <button onClick={() => void load(project)}>Retry</button></div>}
      {thread && registry && current?.online && available ? render({ thread: { ...thread, archived: available.archived }, tab, drafts, pending, steeringDrafts, steeringStatus, access: registry.access, temporary: !!registry.warning, initialized: view?.initialized ?? false }) :
        <div className="welcome">
          <Icon kind="study"/><h1>{current ? name(current) : 'MLStack'}</h1><small>{current?.root}</small>
          {!registry ? <p>Opening workspace…</p> : !current ? <button onClick={() => setDialog({ action: 'Add project' })}>Add project</button> :
            !current.online ? <button onClick={() => setDialog({ project: current, action: 'Relink' })}>Offline · Relink project</button> :
            !view ? <button onClick={() => void load(project)}>Project unavailable · Retry</button> :
            <><p>Start with a conversation about your repository or define a study to track experiments.</p>
              <button className="primary" onClick={() => create(current)}>Start onboarding</button>
              <button onClick={() => setDialog({ project: current, action: view.initialized ? 'New study' : 'Set up project' })}>
                {view.initialized ? 'New study' : 'Set up project'}</button></>}
        </div>}
    </div>
    {dialog && <ActionForm key={dialog.action} dialog={dialog} overview={views.get(dialog.project?.id ?? '')} submit={submit} cancel={() => setDialog(undefined)}/>}
  </div>;
}
