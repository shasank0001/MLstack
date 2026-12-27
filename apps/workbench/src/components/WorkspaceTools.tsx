import { Dialog } from '@base-ui/react/dialog';
import { X } from 'lucide-react';
import { ProviderSetupPanel, type ProviderSetupPanelProps } from './ProviderSetupPanel.js';
import type { Activity } from '../workspace-tools.js';
import type { DensityPreference, FontScalePreference, ThemePreference } from '../preferences.js';
import type { StudyOverviewItem } from '../types.js';

type Props = {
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
  clearEvents: () => void;
  projects: { id: string; name: string; studies: StudyOverviewItem[] }[];
  openStudy: (project: string, study: string) => void;
};

export function WorkspaceTools(props: Props) {
  const studies = props.projects.flatMap(p => p.studies.map(study => ({ project: p, study })));
  const attention = studies.filter(({ study }) => study.review || study.coordinator || study.active)
    .sort((a, b) => Number(Boolean(b.study.review)) - Number(Boolean(a.study.review)));
  return <Dialog.Root open onOpenChange={open => { if (!open) props.close(); }}>
    <Dialog.Portal container={props.container ?? undefined}>
      <Dialog.Backdrop className="palette-backdrop"/>
      <Dialog.Popup className="palette-popup workspace-tools">
        <header>
          <Dialog.Title>{props.tool}</Dialog.Title>
          <Dialog.Close aria-label="Close"><X size={17}/></Dialog.Close>
        </header>
        <div className="tools-body">
          {props.tool === 'Setup guide' ? props.guide : props.tool === 'Settings' ? <>
            <h3>General</h3>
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
            <h3>Providers</h3>
            {props.providers.providers.length ? <ProviderSetupPanel {...props.providers}/> : <small>No provider details available.</small>}
            <h3>Keyboard shortcuts</h3>
            <div className="shortcut-list">
              <span>Command palette</span><kbd>Ctrl K</kbd>
              <span>Find studies and threads</span><kbd>Ctrl Shift F</kbd>
              <span>Toggle sidebar</span><kbd>Ctrl B</kbd>
              <span>New line</span><kbd>Shift Enter</kbd>
            </div>
          </> : <>
            <h3>Active studies &amp; reviews</h3>
            {!attention.length && <small>No active studies or reviews in connected projects.</small>}
            {attention.map(({ project, study }) =>
              <button className="inbox-row" key={JSON.stringify([project.id, study.id])} onClick={() => props.openStudy(project.id, study.id)}>
                <b>{study.title}</b><small>{project.name} · {[study.review, study.coordinator, study.active && 'Running'].filter(Boolean).join(' · ')}</small>
              </button>)}
            <header><h3>Recent activity</h3>{props.events.length > 0 && <button onClick={props.clearEvents}>Clear activity</button>}</header>
            <small>Up to 50 alerts received from open studies since this page loaded.</small>
            {props.events.map(event => {
              const target = studies.find(({project, study}) => project.id === event.projectId && study.id === event.studyId);
              return <button className="inbox-row" disabled={!target} key={JSON.stringify([event.projectId,event.studyId,event.dedupeKey])}
                onClick={() => target && props.openStudy(target.project.id, target.study.id)}>
                <b>{event.title}</b><span>{event.body}</span>
                <small>{target?.project.name ?? 'Unavailable'} · {new Date(event.timestamp).toLocaleString()}</small>
              </button>;
            })}
          </>}
        </div>
      </Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>;
}
