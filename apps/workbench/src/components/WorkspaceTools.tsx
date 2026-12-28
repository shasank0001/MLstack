import { Dialog } from '@base-ui/react/dialog';
import { Tabs } from '@base-ui/react/tabs';
import { useState } from 'react';
import { CircleAlert, CircleCheck, Info, TriangleAlert, X } from 'lucide-react';
import { ProviderSetupPanel, type ProviderSetupPanelProps } from './ProviderSetupPanel.js';
import type { Activity } from '../workspace-tools.js';
import type { DensityPreference, FontScalePreference, ThemePreference } from '../preferences.js';
import type { StudyOverviewItem } from '../types.js';

export type SettingsSection = 'General' | 'Providers' | 'Shortcuts';

type Props = {
  initialSection?: SettingsSection;
  container: HTMLElement | null;
  close: () => void;
  tool: 'Settings' | 'Inbox' | 'Setup guide';
  guide?: React.ReactNode;
  theme: ThemePreference;
  setTheme: (theme: ThemePreference) => void;
  density?: DensityPreference;
  setDensity?: (density: DensityPreference) => void;
  fontScale?: FontScalePreference;
  setFontScale?: (scale: FontScalePreference) => void;
  notifications: boolean;
  toggleNotifications: () => void;
  recover: boolean;
  toggleRecovery: () => void;
  providers: ProviderSetupPanelProps;
  events: Activity[];
  newCount?: number;
  clearEvents: (alerts: ReadonlySet<Activity>) => void;
  projects: { id: string; name: string; studies: StudyOverviewItem[] }[];
  openStudy: (project: string, study: string) => void;
};

export function WorkspaceTools(props: Props) {
  return <Dialog.Root open onOpenChange={open => { if (!open) props.close(); }}>
    <Dialog.Portal container={props.container ?? undefined}>
      <Dialog.Backdrop className="palette-backdrop"/>
      <Dialog.Popup className="palette-popup workspace-tools">
        <header>
          <Dialog.Title>{props.tool}</Dialog.Title>
          <Dialog.Close aria-label="Close"><X size={17}/></Dialog.Close>
        </header>
        {props.tool === 'Settings' ? (
          <Tabs.Root className="settings-sections" defaultValue={props.initialSection ?? 'General'}>
            <Tabs.List className="settings-nav" aria-label="Settings sections">
              {['General', 'Providers', 'Shortcuts'].map(section =>
                <Tabs.Tab key={section} value={section}>{section}</Tabs.Tab>)}
            </Tabs.List>
            <Tabs.Panel className="tools-body" value="General">
              <label>Appearance
                <select value={props.theme} onChange={e => props.setTheme(e.target.value as ThemePreference)}>
                  <option value="system">System</option><option value="dark">Dark</option><option value="light">Light</option>
                </select>
              </label>
              {props.setDensity && (
                <label>Layout density
                  <select value={props.density ?? 'comfortable'} onChange={e => props.setDensity!(e.target.value as DensityPreference)}>
                    <option value="comfortable">Comfortable</option>
                    <option value="compact">Compact</option>
                  </select>
                </label>
              )}
              {props.setFontScale && (
                <label>Text size
                  <select value={props.fontScale ?? 'md'} onChange={e => props.setFontScale!(e.target.value as FontScalePreference)}>
                    <option value="sm">Small</option>
                    <option value="md">Default</option>
                    <option value="lg">Large</option>
                  </select>
                </label>
              )}
              <label>System notifications<input type="checkbox" checked={props.notifications} onChange={props.toggleNotifications}/></label>
              <label>Restore drafts after reload<input type="checkbox" checked={props.recover} onChange={props.toggleRecovery}/></label>
              <small>Stores unsent text in this tab’s session storage. Reattach files after reloading or changing conversations. Turning this off removes the backups.</small>
            </Tabs.Panel>
            <Tabs.Panel className="tools-body" value="Providers" keepMounted>
              <ProviderSetupPanel {...props.providers}/>
            </Tabs.Panel>
            <Tabs.Panel className="tools-body" value="Shortcuts">
              <div className="shortcut-list">
                <span>Command palette</span><kbd>Ctrl K</kbd>
                <span>Search the sidebar</span><kbd>Ctrl Shift F</kbd>
                <span>Toggle sidebar</span><kbd>Ctrl B</kbd>
                <span>Find in chat, runs, logs or comparison</span><kbd>Ctrl F</kbd>
                <span>Next match</span><kbd>Enter</kbd>
                <span>Previous match</span><kbd>Shift Enter</kbd>
                <span>New line in composer</span><kbd>Shift Enter</kbd>
              </div>
            </Tabs.Panel>
          </Tabs.Root>
        ) : <div className="tools-body">{props.tool === 'Setup guide' ? props.guide : <InboxContents {...props}/>}</div>}
      </Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>;
}

const activityIcons = { warn: TriangleAlert, danger: CircleAlert, ok: CircleCheck, info: Info };
const activityLabels = { warn: 'Warning', danger: 'Error', ok: 'Success', info: 'Information' };

function InboxContents({ projects, events, newCount = 0, openStudy, clearEvents }: Props) {
  const [warningsOnly, setWarningsOnly] = useState(false);
  const [confirmClear, setConfirmClear] = useState<ReadonlySet<Activity> | null>(null);
  const [query, setQuery] = useState('');
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  function matches(...fields: unknown[]) {
    const text = fields.join(' ').toLowerCase();
    return terms.every(term => text.includes(term));
  }
  const studies = projects.flatMap(project => project.studies.map(study => ({ project, study })));
  const attention = studies.filter(({ project, study }) =>
    (study.review || study.coordinator || study.active) &&
    matches(project.name, project.id, study.title, study.id, study.review, study.coordinator, study.active ? 'running' : ''))
    .sort((a, b) => Number(Boolean(b.study.review)) - Number(Boolean(a.study.review)));
  const results = events.map((event, index) => ({
    event, isNew: index < newCount,
    target: studies.find(({ project, study }) => project.id === event.projectId && study.id === event.studyId),
  })).filter(({ event, target }) => matches(event.title, event.body, activityLabels[event.kind],
    event.projectId, event.studyId, target?.project.name, target?.study.title));
  const warnings = results.filter(({ event }) => event.kind === 'warn' || event.kind === 'danger');
  const visible = warningsOnly ? warnings : results;
  return <>
    <input className="inbox-search" type="search" aria-label="Search inbox" placeholder="Search projects, studies and alerts"
      value={query} onChange={event => setQuery(event.target.value)}
      onKeyDown={event => {
        if (event.key === 'Escape' && query && !event.nativeEvent.isComposing) {
          event.preventDefault();
          event.stopPropagation();
          setQuery('');
        }
      }}/>
    <h3>Active studies &amp; reviews <small>{attention.length}</small></h3>
    {!attention.length && <small>{terms.length ? 'No matching active studies or reviews.' : 'No active studies or reviews in connected projects.'}</small>}
    <div className="inbox-list">
      {attention.map(({ project, study }) =>
        <button type="button" className="inbox-row" key={JSON.stringify([project.id, study.id])}
          onClick={() => openStudy(project.id, study.id)}>
          <span className="inbox-title"><b>{study.title}</b>{study.review && <span className="inbox-review">Review</span>}</span>
          <small>{project.name} · {[study.review, study.coordinator, study.active && 'Running'].filter(Boolean).join(' · ')}</small>
        </button>)}
    </div>
    <header className="inbox-heading">
      <h3>Recent activity</h3>
      {events.length > 0 && !confirmClear &&
        <button type="button" className="btn-ghost btn-compact" onClick={() => setConfirmClear(new Set(events))}>Clear activity</button>}
    </header>
    {confirmClear && <div className="row">
      <button type="button" className="btn-compact" onClick={() => setConfirmClear(null)}>Cancel</button>
      <button type="button" className="btn-danger btn-compact" onClick={() => {
        setConfirmClear(null);
        setWarningsOnly(false);
        clearEvents(confirmClear);
      }}>Clear all {confirmClear.size} {confirmClear.size === 1 ? 'alert' : 'alerts'}</button>
    </div>}
    <small>Up to 50 alerts from studies opened in this session. Reloading clears this list.</small>
    {events.length > 0 && <div className="row" role="group" aria-label="Filter activity">
      <button type="button" className={`seg-btn${warningsOnly ? '' : ' active'}`} aria-pressed={!warningsOnly}
        onClick={() => setWarningsOnly(false)}>All ({results.length})</button>
      <button type="button" className={`seg-btn${warningsOnly ? ' active' : ''}`} aria-pressed={warningsOnly}
        onClick={() => setWarningsOnly(true)}>Warnings and errors ({warnings.length})</button>
    </div>}
    {!visible.length && <small role="status">{terms.length ? 'No matching alerts.' : warningsOnly ? 'No warnings or errors.' : 'No alerts yet.'}</small>}
    <div className="inbox-list">
      {visible.map(({ event, target, isNew }) => {
        const Icon = activityIcons[event.kind];
        return <button type="button" className="inbox-row" disabled={!target}
          key={JSON.stringify([event.projectId, event.studyId, event.dedupeKey])}
          onClick={() => target && openStudy(target.project.id, target.study.id)}>
          <span className="inbox-title">
            <Icon size={15} className={`inbox-${event.kind}`} aria-label={activityLabels[event.kind]}/>
            <b>{event.title}</b>
            {isNew && <small className="inbox-new">New</small>}
          </span>
          <span>{event.body}</span>
          <small>{target ? `${target.project.name} · ${target.study.title}` : 'Unavailable'} · {new Date(event.timestamp).toLocaleString()}</small>
        </button>;
      })}
    </div>
  </>;
}
