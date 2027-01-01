import { ActivityContext, RecentConversations, WorkspaceDrafts, appendActivity, type Activity } from './workspace-tools.js';
import { WorkspaceTools, type SettingsSection } from './components/WorkspaceTools.js';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Dialog as SheetDialog } from '@base-ui/react/dialog';
import {
  ChevronDown, ChevronRight, Crosshair, Inbox, ListChecks, Settings, TriangleAlert,
  FolderOpen,
  GitBranch,
  Monitor,
  Moon,
  PanelLeft,
  Plus,
  Search,
  Smartphone,
  SquarePen, X,
  Sun,
} from 'lucide-react';
import { BaselinePicker } from './components/BaselinePicker.js';
import { checkGlobalProvider, fetchGlobalProviders, pickFolder, request, RequestError, verifyGlobalProviderEnforcement } from './api.js';
import { DiffWorkerPoolProvider } from './components/DiffWorkerPoolProvider.js';
import { OnboardingChecklist } from './components/OnboardingChecklist.js';
import { OpenInIdeButton } from './components/OpenInIdeButton.js';
import { PairPhoneModal } from './components/PairPhoneModal.js';
import { RecoveryBanner } from './components/RecoveryBanner.js';
import { CommandPalette, type CommandPaletteItem } from './components/ui/CommandPalette.js';
import {
  buildAutonomousConfigFromForm,
  DEFAULT_STRUCTURED_STUDY_DRAFT,
  checkStructuredConversion,
  parseAdvancedStudyConfigJson,
  type StructuredStudyFormDraft,
} from './onboarding-logic.js';
import { getDesktopBridge, requestBrowserNotificationPermission } from './notifications.js';
import {
  applyDocumentTheme,
  loadPreferences,
  nextThemePreference,
  resolveDensity,
  resolveFontScale,
  resolveIsDark,
  savePreferences,
  type DensityPreference,
  type FontScalePreference,
  type ThemePreference,
  type WorkbenchPreferences,
} from './preferences.js';
import { conversationKey } from './state.js';
import type {
  Conversation,
  DesktopEditorInfo,
  ProviderSummary,
  Registry,
  StudyOverviewItem,
  StudyWorkspaceProps,
  Thread,
  WorkspacePaletteContribution,
} from './types.js';

type Project = Registry['projects'][number];
type Study = StudyOverviewItem;
type Item = Pick<Thread, 'id' | 'study_id' | 'title' | 'archived'> & { responding: boolean };
type Overview = { project_id: string; initialized: boolean; threads: Item[]; studies: Study[] };
type Action = 'Add project' | 'Relink' | 'Set up project' | 'New study' | 'New thread' | 'Adopt baseline' |
  'Rename' | 'Archive' | 'Reopen' | 'Clear history' | 'Forget project';
type Dialog = { action: Action; project?: Project; thread?: Thread; study?: Study };

type LastSelection = { kind: 'study'; studyId: string } | { kind: 'thread'; threadId: string };
type ActiveView =
  | { kind: 'study'; studyId: string }
  | { kind: 'thread'; thread: Thread }
  | { kind: 'opening'; threadId: string; failure?: string }
  | null;

const base = (id: string) => '/api/projects/' + encodeURIComponent(id);
const name = (p: Project) => p.root.split('/').at(-1)!;
const short = (p: Project) => name(p).split(/[-_ ]+/).map(part => part[0]).join('').slice(0, 2).toUpperCase() || 'ML';

function createClientTabId(): string {
  if (typeof crypto !== 'undefined') {
    if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    if (typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      bytes[6] = (bytes[6]! & 0x0f) | 0x40;
      bytes[8] = (bytes[8]! & 0x3f) | 0x80;
      const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
  }
  return `tab-${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 14)}`;
}

function Icon({ kind }: { kind: 'panel' | 'search' | 'add' | 'edit' | 'study' }) {
  switch (kind) {
    case 'panel': return <PanelLeft size={17} aria-hidden="true" />;
    case 'search': return <Search size={16} aria-hidden="true" />;
    case 'add': return <Plus size={17} aria-hidden="true" />;
    case 'edit': return <SquarePen size={16} aria-hidden="true" />;
    case 'study': return <GitBranch size={16} aria-hidden="true" />;
  }
}

function ActionForm({ dialog, overview, submit, cancel }: {
  dialog: Dialog; overview?: Overview; submit: (data: FormData) => Promise<void>; cancel: () => void;
}) {
  const { action, project, thread, study } = dialog;
  const destructive = action === 'Forget project' || action === 'Clear history';
  const ref = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const [pickerMessage, setPickerMessage] = useState('');
  const [error, setError] = useState('');
  const [baseline, setBaseline] = useState('');
  const [auto, setAuto] = useState(false);
  const [advancedJson, setAdvancedJson] = useState(false);
  const [studyDraft, setStudyDraft] = useState<StructuredStudyFormDraft>(DEFAULT_STRUCTURED_STUDY_DRAFT);
  const [studyExtraFields, setStudyExtraFields] = useState<Record<string, unknown>>({});
  const [configJson, setConfigJson] = useState('');
  const initialJson = useRef('');
  const discardDialog = useRef<HTMLDialogElement>(null);
  const [conversionError, setConversionError] = useState('');
  const [rootPath, setRootPath] = useState(project?.root ?? '');

  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, [action, project]);

  const handleToggleAdvancedJson = () => {
    setError('');
    if (!advancedJson) {
      const built = buildAutonomousConfigFromForm(studyDraft, studyExtraFields);
      if (!built.ok) {
        setConversionError(built.errors.join(' '));
        return;
      }
      setConversionError('');
      initialJson.current = JSON.stringify(built.config, null, 2);
      setConfigJson(initialJson.current);
      setAdvancedJson(true);
      return;
    }
    const parsed = parseAdvancedStudyConfigJson(configJson);
    if (!parsed.ok) {
      setConversionError(parsed.error);
      return;
    }
    const hydrated = checkStructuredConversion(parsed.config);
    if (!hydrated.ok) {
      setConversionError(hydrated.error);
      return;
    }
    setConversionError('');
    setStudyDraft(hydrated.draft);
    setStudyExtraFields(hydrated.extraFields);
    setAdvancedJson(false);
  };

  const handleBrowse = async () => {
    if (picking || busy) return;
    setPicking(true);
    setPickerMessage('');
    try {
      const picked = await pickFolder(rootPath.trim() || undefined);
      if (picked.unavailable) {
        setPickerMessage(picked.error ?? 'Folder picker unavailable. Enter the absolute directory path manually.');
      } else if (!picked.cancelled && picked.path) {
        setRootPath(picked.path);
      }
    } catch (e) {
      setPickerMessage(e instanceof Error ? e.message : String(e));
    } finally {
      setPicking(false);
    }
  };

  const setDraftField = <K extends keyof StructuredStudyFormDraft>(
    field: K,
    value: StructuredStudyFormDraft[K],
  ) => {
    setConversionError('');
    setStudyDraft(prev => ({ ...prev, [field]: value }));
  };

  const contractEdited = Object.entries(studyDraft).some(([key, value]) =>
    value !== DEFAULT_STRUCTURED_STUDY_DRAFT[key as keyof StructuredStudyFormDraft]) ||
    Object.keys(studyExtraFields).length > 0 || (advancedJson && configJson !== initialJson.current);

  function requestClose() {
    if (busy) return;
    if (action === 'New study') {
      const fields = ref.current!.querySelector('form')!;
      const edited = [...fields.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[name="title"], [name="hypothesis"]')]
        .some(input => input.value.trim());
      if (edited || contractEdited) {
        discardDialog.current?.showModal();
        return;
      }
    }
    cancel();
  }

  return <dialog
    ref={ref}
    aria-label={action}
    aria-describedby={destructive ? 'removal-impact' : undefined}
    className={action === 'New study' && auto ? 'dialog-wide' : undefined}
    onCancel={e => { e.preventDefault(); requestClose(); }}
  >
    <form onSubmit={async event => {
      event.preventDefault();
      if (busy) return;
      setError('');
      const formData = new FormData(event.currentTarget);
      if (action === 'Adopt baseline' && (!baseline || formData.get('run') !== baseline)) return;
      if (action === 'New study' && auto) {
        if (advancedJson) {
          const parsed = parseAdvancedStudyConfigJson(configJson);
          if (!parsed.ok) {
            setError(parsed.error);
            return;
          }
          formData.set('config', JSON.stringify(parsed.config));
        } else {
          const built = buildAutonomousConfigFromForm(studyDraft, studyExtraFields);
          if (!built.ok) {
            setError(built.errors.join(' '));
            return;
          }
          formData.set('config', JSON.stringify(built.config));
        }
      }
      setBusy(true);
      try { await submit(formData); }
      catch (e) { setError(String(e)); setBusy(false); }
    }}>
      <h2>{action}</h2>
      {project && <small>{project.root}</small>}
      {thread && <strong>{thread.title}</strong>}
      {(action === 'Add project' || action === 'Relink') && (
        <div className="field-stack">
          <label>Absolute directory
            <div className="browse-row">
              <input
                name="root"
                value={rootPath}
                onChange={e => setRootPath(e.target.value)}
                required
                placeholder="/home/me/research"
              />
              <button
                type="button"
                className="browse-btn"
                disabled={busy || picking}
                onClick={() => void handleBrowse()}
              >
                <FolderOpen size={14} aria-hidden="true" />
                {picking ? 'Browsing…' : 'Browse…'}
              </button>
            </div>
          </label>
          {pickerMessage && <small role="status" className="picker-hint">{pickerMessage}</small>}
        </div>
      )}
      {action === 'Relink' && <p>Attach this project's private conversations to the specified checkout.</p>}
      {action === 'Set up project' && <p>Create the local .mlstack directory and experiment ledger. No training will start.</p>}
      {destructive && (
        <div className="removal-impact" id="removal-impact">
          <TriangleAlert size={16} aria-hidden="true"/>
          <div>
            {action === 'Forget project' ? <>
              <strong>Remove this project and delete all its private conversations?</strong>
              {overview && <small>{overview.threads.length} {overview.threads.length === 1 ? 'conversation' : 'conversations'} · {overview.threads.filter(t => t.archived).length} archived</small>}
              <p>Saved drafts and archived conversations will be deleted. Repository files, the ledger and experiment evidence will stay on disk.</p>
            </> : <>
              <strong>Delete all messages and the draft in this thread?</strong>
              <p>The thread will keep its name and return to Discuss mode.{!thread?.archived && ' Archive it instead to keep the history.'}</p>
            </>}
            <strong>This cannot be undone.</strong>
          </div>
        </div>
      )}
      {action === 'New thread' && <label>Study<select name="study" defaultValue={study?.id ?? ''}>
        <option value="">Repo / Onboarding</option>{overview?.studies.map(s => <option key={s.id} value={s.id}>{s.title} · {s.id}</option>)}
      </select></label>}
      {action === 'New thread' && <>
        <label className="temporary-choice"><input type="checkbox" name="temporary"/> Temporary chat</label>
        <small>Discuss only. Messages and drafts stay in memory until the server stops. Your provider’s own history settings still apply.</small>
      </>}
      {['Rename', 'New thread', 'New study'].includes(action) &&
        <label>Title<input required pattern=".*\S.*" maxLength={160} name="title" defaultValue={thread?.title} /></label>}
      {action === 'New study' && <>
        <label>Hypothesis<textarea name="hypothesis" rows={3} required /></label>
        <label>Study type<select value={auto ? 'auto' : 'interactive'} onChange={e => setAuto(e.target.value === 'auto')}>
          <option value="interactive">Interactive</option><option value="auto">Autonomous draft</option>
        </select></label>
        {!auto && contractEdited && <small role="status">
          Creating an interactive study will omit your contract edits. Switch back to Autonomous draft to keep them.
        </small>}
        {auto && (
          <div className="structured-study-form">
            <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              <strong style={{ fontSize: 13 }}>Study contract</strong>
              <button
                type="button"
                className="btn-ghost btn-compact"
                aria-pressed={advancedJson}
                onClick={handleToggleAdvancedJson}
              >
                {advancedJson ? 'Structured form' : 'Advanced JSON'}
              </button>
            </div>
            {conversionError && <div role="alert">{conversionError}</div>}
            {advancedJson ? (
              <label>Study contract JSON
                <textarea
                  name="config"
                  rows={9}
                  value={configJson}
                  onChange={e => { setConfigJson(e.target.value); setConversionError(''); }}
                  spellCheck={false}
                  className="mono"
                  required
                />
              </label>
            ) : (
              <>
                <label>Training command
                  <input
                    type="text"
                    value={studyDraft.commandTemplate}
                    onChange={e => setDraftField('commandTemplate', e.target.value)}
                    placeholder="python3 train.py"
                    required
                  />
                </label>
                <label>Eval command (optional)
                  <input
                    type="text"
                    value={studyDraft.evalCommandTemplate}
                    onChange={e => setDraftField('evalCommandTemplate', e.target.value)}
                    placeholder="python3 eval.py"
                  />
                </label>
                <div className="form-grid-2">
                  <label>Primary metric
                    <input
                      type="text"
                      value={studyDraft.metric}
                      onChange={e => setDraftField('metric', e.target.value)}
                      placeholder="val_loss"
                    />
                  </label>
                  <label>Direction
                    <select
                      value={studyDraft.direction}
                      onChange={e => setDraftField('direction', e.target.value as 'minimize' | 'maximize')}
                    >
                      <option value="minimize">Minimize</option>
                      <option value="maximize">Maximize</option>
                    </select>
                  </label>
                </div>
                <div className="form-grid-2">
                  <label>Immutable paths (comma-separated)
                    <input
                      type="text"
                      value={studyDraft.immutablePaths}
                      onChange={e => setDraftField('immutablePaths', e.target.value)}
                      placeholder="eval.py, data/splits.json"
                      required
                    />
                  </label>
                  <label>Mutable paths (comma-separated)
                    <input
                      type="text"
                      value={studyDraft.mutablePaths}
                      onChange={e => setDraftField('mutablePaths', e.target.value)}
                      placeholder="train.py, model.py"
                      required
                    />
                  </label>
                </div>
                <label>Allowed output paths (optional, comma-separated)
                  <input
                    type="text"
                    value={studyDraft.allowedOutputPaths}
                    onChange={e => setDraftField('allowedOutputPaths', e.target.value)}
                    placeholder="results, checkpoints"
                  />
                </label>
                <div className="form-grid-3">
                  <label>Max runs
                    <input
                      type="number"
                      min={1}
                      step={1}
                      value={studyDraft.maxRuns}
                      onChange={e => setDraftField('maxRuns', e.target.value)}
                      required
                    />
                  </label>
                  <label>Max sec / run
                    <input
                      type="number"
                      min={1}
                      step={1}
                      value={studyDraft.maxWallTimeSec}
                      onChange={e => setDraftField('maxWallTimeSec', e.target.value)}
                      required
                    />
                  </label>
                  <label>Total wall sec
                    <input
                      type="number"
                      min={1}
                      step={1}
                      value={studyDraft.maxTotalWallTimeSec}
                      onChange={e => setDraftField('maxTotalWallTimeSec', e.target.value)}
                      required
                    />
                  </label>
                </div>
                <div className="form-grid-3">
                  <label>Max concurrent
                    <input
                      type="number"
                      min={1}
                      step={1}
                      value={studyDraft.maxConcurrentRuns}
                      onChange={e => setDraftField('maxConcurrentRuns', e.target.value)}
                      required
                    />
                  </label>
                  <label>Promote seeds
                    <input
                      type="number"
                      min={1}
                      step={1}
                      value={studyDraft.promoteAfterSeeds}
                      onChange={e => setDraftField('promoteAfterSeeds', e.target.value)}
                      required
                    />
                  </label>
                  <label>Sandbox
                    <select
                      value={studyDraft.sandboxMode}
                      onChange={e => setDraftField('sandboxMode', e.target.value as 'auto' | 'required' | 'off')}
                    >
                      <option value="auto">Auto</option>
                      <option value="required">Required</option>
                      <option value="off">Off</option>
                    </select>
                  </label>
                </div>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={studyDraft.promoteRequireCi}
                    onChange={e => setDraftField('promoteRequireCi', e.target.checked)}
                  />
                  <span>Require 95% bootstrap CI (requires at least 5 seeds)</span>
                </label>
                <details className="form-details">
                  <summary>Evaluation protocol (optional — fill all 3)</summary>
                  <div className="form-grid-3">
                    <label>Dataset
                      <input
                        type="text"
                        value={studyDraft.dataset}
                        onChange={e => setDraftField('dataset', e.target.value)}
                        placeholder="cifar10"
                      />
                    </label>
                    <label>Split
                      <input
                        type="text"
                        value={studyDraft.split}
                        onChange={e => setDraftField('split', e.target.value)}
                        placeholder="val"
                      />
                    </label>
                    <label>Evaluation
                      <input
                        type="text"
                        value={studyDraft.evaluation}
                        onChange={e => setDraftField('evaluation', e.target.value)}
                        placeholder="top1"
                      />
                    </label>
                  </div>
                </details>
              </>
            )}
          </div>
        )}
        <small>Creating a study saves an unapproved draft; it does not approve it or launch runs.</small>
      </>}
      {action === 'Adopt baseline' && study && project && (
        <BaselinePicker study={study} studies={overview?.studies ?? []} projectUrl={base(project.id)}
          value={baseline} onChange={setBaseline} busy={busy}/>
      )}
      {error && <div role="alert">{error}</div>}
      <footer><button type="button" disabled={busy} onClick={requestClose}>Cancel</button>
        <button className={destructive ? 'btn-danger' : 'primary'} disabled={busy || (action === 'Adopt baseline' && !baseline)}>{busy ? 'Working…' : action}</button></footer>
    </form>
    {action === 'New study' && <dialog ref={discardDialog} className="discard-study"
      aria-labelledby="discard-study-title" aria-describedby="discard-study-detail"
      onCancel={event => event.stopPropagation()}>
      <h2 id="discard-study-title">Discard this study draft?</h2>
      <p id="discard-study-detail">Closing will erase the title, hypothesis and any contract edits.</p>
      <footer>
        <button type="button" onClick={() => discardDialog.current?.close()}>Keep editing</button>
        <button type="button" className="btn-danger" onClick={cancel}>Discard draft</button>
      </footer>
    </dialog>}
  </dialog>;
}

function readSystemDark(): boolean {
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
}

export function VersionA({
  render,
  renderStudy,
}: {
  render: (props: Conversation) => React.ReactNode;
  renderStudy?: (props: StudyWorkspaceProps) => React.ReactNode;
}) {
  const initialPrefs = useMemo(() => loadPreferences(), []);
  const [registry, setRegistry] = useState<Registry>();
  const remoteMonitor = registry?.session_role === 'remote-monitor';
  const [registryFailure, setRegistryFailure] = useState<{ message: string; denied: boolean } | null>(null);
  const pairingEnded = remoteMonitor && registryFailure?.denied;
  const [views, setViews] = useState(new Map<string, Overview>());
  const [project, setProject] = useState('');
  const [activeView, setActiveView] = useState<ActiveView>(null);
  const [dialog, setDialog] = useState<Dialog>();
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [collapsedStudies, setCollapsedStudies] = useState<Set<string>>(() => new Set());
  const projectList = useRef<HTMLDivElement>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [pairModalOpen, setPairModalOpen] = useState(false);
  const [workspacePalette, setWorkspacePalette] = useState<WorkspacePaletteContribution | null>(null);
  const [desktopEditors, setDesktopEditors] = useState<DesktopEditorInfo[]>([]);
  const [providerFocus, setProviderFocus] = useState<string>();
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('General');
  const [providerState, setProviderState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [providerRetry, setProviderRetry] = useState(0);
  const [providerRevision, setProviderRevision] = useState(0);
  const [globalProviders, setGlobalProviders] = useState<ProviderSummary[]>([]);
  const [globalDefaultProvider, setGlobalDefaultProvider] = useState('');
  const [globalAcpMode, setGlobalAcpMode] = useState<'antigravity' | 'mock'>('antigravity');
  const [reviewedProjects, setReviewedProjects] = useState(new Set<string>());
  const isDesktopApp = Boolean(getDesktopBridge());
  const [prefs, setPrefs] = useState<WorkbenchPreferences>(initialPrefs);
  const [systemDark, setSystemDark] = useState<boolean>(readSystemDark);
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth < 760 : false,
  );
  const [mobileHidden, setMobileHidden] = useState(true);
  const hidden = isMobileViewport ? mobileHidden : prefs.sidebarHidden ?? false;
  useEffect(() => {
    if (!isMobileViewport) setMobileHidden(true);
  }, [isMobileViewport]);
  const [tab] = useState(createClientTabId);

  const [drafts] = useState(() => new WorkspaceDrafts(setError));
  const [recent] = useState(() => new RecentConversations());
  const [showArchived, setShowArchived] = useState(false);
  const [hideOffline, setHideOffline] = useState(true);
  const [restored, setRestored] = useState(false);
  const [recover, setRecover] = useState(drafts.enabled);
  const [tool, setTool] = useState<'Settings' | 'Inbox' | 'Setup guide' | null>(null);
  const [events, setEvents] = useState<Activity[]>([]);
  const [seenActivity, setSeenActivity] = useState(() => new WeakSet<Activity>());
  const newCount = events.filter(event => !seenActivity.has(event)).length;
  const inboxLabel = newCount ? `Inbox, ${newCount} new ${newCount === 1 ? 'alert' : 'alerts'}` : 'Inbox';
  function closeTool() {
    if (tool === 'Inbox') setSeenActivity(new WeakSet(events));
    setTool(null);
  }
  const recordActivity = useCallback((item: Activity) => {
    setEvents(prev => appendActivity(prev, item));
  }, []);
  const pending = useRef<Conversation['pending']>(new Map()).current;
  const steeringDrafts = useRef<NonNullable<Conversation['steeringDrafts']>>(new Map()).current;
  const steeringStatus = useRef<NonNullable<Conversation['steeringStatus']>>(new Map()).current;
  const lastSelection = useRef(new Map<string, LastSelection>()).current;
  const navigation = useRef(0);
  const threadRead = useRef<AbortController | null>(null);
  const refresh = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const dark = resolveIsDark(prefs.theme, systemDark);
  const density = resolveDensity(prefs);
  const fontScale = resolveFontScale(prefs);

  useEffect(() => {
    applyDocumentTheme(prefs.theme, dark, density, fontScale);
  }, [prefs.theme, dark, density, fontScale]);

  useEffect(() => {
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    if (!mq || typeof mq.addEventListener !== 'function') return;
    const onChange = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const updateMobile = () => setIsMobileViewport(window.innerWidth < 760);
    updateMobile();
    const mq = window.matchMedia?.('(max-width: 759px)');
    if (mq && typeof mq.addEventListener === 'function') {
      const onMqChange = (event: MediaQueryListEvent) => setIsMobileViewport(event.matches);
      mq.addEventListener('change', onMqChange);
      window.addEventListener('resize', updateMobile);
      return () => {
        mq.removeEventListener('change', onMqChange);
        window.removeEventListener('resize', updateMobile);
      };
    }
    window.addEventListener('resize', updateMobile);
    return () => window.removeEventListener('resize', updateMobile);
  }, []);

  const updatePrefs = useCallback((patch: Partial<WorkbenchPreferences>) => {
    setPrefs(prev => {
      const next: WorkbenchPreferences = {
        ...prev,
        ...patch,
      };
      savePreferences(next);
      return next;
    });
  }, []);

  const setSidebarHidden = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      if (isMobileViewport) setMobileHidden(next);
      else updatePrefs({ sidebarHidden: typeof next === 'function' ? next(hidden) : next });
    },
    [isMobileViewport, hidden, updatePrefs],
  );

  const openTool = useCallback((target: 'Settings' | 'Inbox' | 'Setup guide', section: SettingsSection = 'General', provider?: string) => {
    setProviderFocus(provider);
    setSettingsSection(section);
    if (isMobileViewport) setSidebarHidden(true);
    setTool(target);
  }, [isMobileViewport, setSidebarHidden]);

  const cycleTheme = useCallback(() => {
    updatePrefs({ theme: nextThemePreference(prefs.theme) });
  }, [prefs.theme, updatePrefs]);

  const setTheme = useCallback(
    (theme: ThemePreference) => {
      updatePrefs({ theme });
    },
    [updatePrefs],
  );

  const setDensity = useCallback(
    (nextDensity: DensityPreference) => {
      updatePrefs({ density: nextDensity === 'compact' ? 'compact' : undefined });
    },
    [updatePrefs],
  );

  const setFontScale = useCallback(
    (nextScale: FontScalePreference) => {
      updatePrefs({ fontScale: nextScale === 'md' ? undefined : nextScale });
    },
    [updatePrefs],
  );

  const toggleNotifications = useCallback(() => {
    updatePrefs({ notificationsEnabled: !prefs.notificationsEnabled });
  }, [prefs.notificationsEnabled, updatePrefs]);

  const supportsStudies = Boolean(renderStudy);
  const current = registry?.projects.find(p => p.id === project);
  const view = views.get(project);
  const activeThread = activeView?.kind === 'thread' ? activeView.thread : undefined;
  const activeStudyId =
    activeView?.kind === 'study'
      ? activeView.studyId
      : activeView?.kind === 'thread'
        ? activeView.thread.study_id
        : null;
  const study = view?.studies.find(s => s.id === activeStudyId);

  const selectStudy = useCallback(
    (id: string, studyId: string) => {
      threadRead.current?.abort();
      ++navigation.current;
      setProject(id);
      setActiveView({ kind: 'study', studyId });
      lastSelection.set(id, { kind: 'study', studyId });
      setError('');
      if (window.innerWidth < 760) setMobileHidden(true);
    },
    [lastSelection],
  );

  const select = useCallback(
    async (id: string, overview?: Overview, requested?: string) => {
      threadRead.current?.abort();
      if (window.innerWidth < 760) setMobileHidden(true);
      const ticket = ++navigation.current;
      setProject(id);
      setActiveView(null);
      setError('');

      let item: Item | undefined;
      if (requested) {
        item = overview?.threads.find(t => t.id === requested);
      } else {
        const saved = lastSelection.get(id);
        if (saved?.kind === 'study' && supportsStudies && overview?.studies.some(s => s.id === saved.studyId)) {
          setActiveView({ kind: 'study', studyId: saved.studyId });
          return;
        }
        if (saved?.kind === 'thread') {
          item = overview?.threads.find(t => t.id === saved.threadId);
        }
        if (!item) {
          item = overview?.threads.find(t => !t.archived);
        }
        if (!item && supportsStudies && overview && overview.studies.length > 0) {
          const firstStudy = overview.studies[0]!;
          setActiveView({ kind: 'study', studyId: firstStudy.id });
          lastSelection.set(id, { kind: 'study', studyId: firstStudy.id });
          return;
        }
      }

      if (!item) return;
      const controller = new AbortController();
      threadRead.current = controller;
      setActiveView({ kind: 'opening', threadId: item.id });
      try {
        const next = await request<Thread>(base(id) + '/threads/' + encodeURIComponent(item.id), { signal: controller.signal });
        if (ticket !== navigation.current) return;
        if (next.project_id !== id || next.id !== item.id || next.study_id !== item.study_id) {
          throw new Error('Thread changed. Refresh the project.');
        }
        recent.visit(next);
        setRestored(drafts.recover(next));
        lastSelection.set(id, { kind: 'thread', threadId: next.id });
        setActiveView({ kind: 'thread', thread: next });
      } catch (error) {
        if (ticket !== navigation.current) return;
        const failure = error instanceof Error ? error.message : 'Could not open this conversation.';
        setActiveView({ kind: 'opening', threadId: item.id, failure });
      } finally {
        if (threadRead.current === controller) threadRead.current = null;
      }
    },
    [lastSelection, supportsStudies, drafts, recent],
  );

  const load = useCallback(
    async (target?: string, requested?: string, requestedStudyId?: string) => {
      const ticket = ++refresh.current;
      const origin = navigation.current;
      try {
        const data = await request<Registry>('/api/projects');
        const map = new Map<string, Overview>();
        const unavailable = new Set<string>();
        await Promise.all(
          data.projects.filter(p => p.online).map(async p => {
            try {
              const value = await request<Overview>(base(p.id) + '/overview');
              if (value.project_id === p.id) {
                // Paired phones enter the study monitor even if the project has saved chats.
                map.set(p.id, data.session_role === 'remote-monitor' ? { ...value, threads: [] } : value);
              }
            } catch (error) {
              if (error instanceof RequestError && [401, 403].includes(error.status)) {
                if (data.session_role === 'remote-monitor') throw error;
              } else if (!(error instanceof RequestError) || error.status >= 500) {
                unavailable.add(p.id);
              }
            }
          }),
        );
        if (ticket !== refresh.current) return;
        drafts.temporary = Boolean(data.warning);
        setRegistry(data);
        setRegistryFailure(unavailable.size ? { message: 'Some project details are unavailable. Retrying…', denied: false } : null);
        setViews(previous => {
          // A transient overview outage must not unmount an active composer.
          const next = new Map(map);
          for (const id of unavailable) {
            const cached = previous.get(id);
            if (cached) next.set(id, data.session_role === 'remote-monitor' ? { ...cached, threads: [] } : cached);
          }
          return next;
        });
        if (target !== undefined && origin === navigation.current) {
          const id = data.projects.find(p => p.id === (target || data.launch))?.id ?? data.projects[0]?.id ?? '';
          if (requestedStudyId && supportsStudies) {
            selectStudy(id, requestedStudyId);
          } else {
            await select(id, map.get(id), requested);
          }
        }
      } catch (e) {
        if (ticket === refresh.current) {
          const denied = e instanceof RequestError && [401, 403].includes(e.status);
          setRegistryFailure({ message: e instanceof Error ? e.message : String(e), denied });
        }
      }
    },
    [select, selectStudy, supportsStudies, drafts],
  );

  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge?.probeEditors) return;
    let active = true;
    void bridge
      .probeEditors()
      .then(list => {
        if (active && Array.isArray(list)) setDesktopEditors(list);
      })
      .catch(() => {
        /* Editor detection is optional; omit Open in IDE cleanly on failure. */
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    void load('');
    return () => {
      threadRead.current?.abort();
      ++navigation.current;
      ++refresh.current;
    };
  }, [load]);

  useEffect(() => {
    if (dialog || pairingEnded || (!registry && !registryFailure)) return;
    const retry = () => void load(!registry || (registryFailure && !activeView) ? project : undefined);
    const timer = setTimeout(retry, 4000);
    window.addEventListener('online', retry);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('online', retry);
    };
  }, [dialog, registry, registryFailure, pairingEnded, activeView, project, load]);

  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing || e.altKey || e.repeat ||
          dialog || tool || pairModalOpen || !(e.ctrlKey || e.metaKey)) return;
      // Leave a review or confirmation in control of the keyboard.
      if (document.querySelector('.modal-card, dialog[open]')) return;
      const lowered = e.key.toLowerCase();
      if (lowered === 'k' && !e.shiftKey) {
        e.preventDefault();
        setPaletteOpen(prev => !prev);
      } else if (paletteOpen) {
        return;
      } else if (lowered === 'f' && e.shiftKey) {
        e.preventDefault();
        setSidebarHidden(false);
        requestAnimationFrame(() => input.current?.focus());
      } else if (lowered === 'b' && !e.shiftKey) {
        e.preventDefault();
        setSidebarHidden(prev => !prev);
      }
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [dialog, tool, pairModalOpen, paletteOpen, setSidebarHidden]);

  async function submit(data: FormData) {
    if (!dialog) return;
    const { action, project: p, thread: t, study: s } = dialog;
    const field = (key: string) => String(data.get(key) ?? '').trim();
    const post = <T,>(path: string, body: object) => request<T>(path, { method: 'POST', body: JSON.stringify(body) });
    let id = p?.id ?? '';
    let desired = t?.id;
    let desiredStudy: string | undefined;
    const path = base(id);
    if (action === 'Add project') {
      id = (await post<{ id: string }>('/api/projects', { root: field('root'), confirmed: true })).id;
    } else if (action === 'New thread') {
      desired = (await post<Item>(path + '/threads', { title: field('title'), study_id: field('study') || null, ...(data.has('temporary') && { temporary: true }) })).id;
    } else if (action === 'New study') {
      const config = field('config');
      const { study: created } = await post<{ study: Study }>(path + '/studies', {
        title: field('title'),
        hypothesis: field('hypothesis'),
        ...(config && { mode: 'autonomous', config: JSON.parse(config) }),
      });
      setSearch('');
      if (renderStudy) {
        await load(id, undefined, created.id);
        setDialog(undefined);
        return;
      }
      await load(id);
      setDialog({ action: 'New thread', project: p, study: created });
      return;
    } else if (action === 'Adopt baseline' && s) {
      await post(path + '/studies/' + encodeURIComponent(s.id) + '/adopt-baseline', { run_id: field('run') });
      desiredStudy = activeView?.kind === 'study' ? activeView.studyId : undefined;
    } else if (t) {
      const operation = action === 'Clear history' ? 'clear' : action === 'Rename' ? 'rename' : 'archive';
      await post(path + '/threads/' + t.id + '/' + operation, {
        title: field('title'),
        archived: action === 'Archive',
        confirmed: true,
      });
      if (operation === 'clear') drafts.delete(conversationKey(t));
    } else {
      const operation = action === 'Set up project' ? 'setup' : action === 'Relink' ? 'relink' : 'forget';
      await post(path + '/' + operation, { confirmed: true, root: field('root') });
      if (operation === 'forget') {
        const forgotten = id;
        drafts.forget(forgotten);
        recent.forget(forgotten);
        setEvents(items => items.filter(item => item.projectId !== forgotten));
        for (const key of [...steeringDrafts.keys()]) {
          if (key.startsWith(`["${id}",`)) {
            steeringDrafts.delete(key);
            steeringStatus.delete(key);
          }
        }
        lastSelection.delete(id);
        id = '';
      }
    }
    setSearch('');
    await load(id, desired, desiredStudy);
    setDialog(undefined);
  }

  // User navigation to the current conversation must preserve its local files.
  // Explicit reloads after edits still go through select() to read updated state.
  const navigate = useCallback((id: string, overview?: Overview, threadId?: string) => {
    if (id === project && activeThread && (!threadId || threadId === activeThread.id) &&
        overview?.threads.some(item => item.id === activeThread.id && item.study_id === activeThread.study_id)) {
      // Restore the mounted composer without replacing its draft or pending files.
      if (threadId) workspacePalette?.actions.find(action => action.id === 'ws:chat')?.onSelect();
      if (window.innerWidth < 760) setMobileHidden(true);
      return;
    }
    void select(id, overview, threadId);
  }, [activeThread, project, select, workspacePalette]);

  const projects = registry?.projects ?? [];
  const duplicateNames = useMemo(() => {
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const project of projects) {
      const label = name(project);
      if (seen.has(label)) duplicates.add(label);
      seen.add(label);
    }
    return duplicates;
  }, [projects]);
  const hasDraft = useCallback((projectId: string, thread: Item) =>
    !remoteMonitor && drafts.hasDraft(conversationKey({ ...thread, project_id: projectId })), [drafts, remoteMonitor]);
  const paletteItems = useMemo<CommandPaletteItem[]>(() => {
    if (!paletteOpen) return [];
    const items: CommandPaletteItem[] = [];
    for (const p of projects) {
      const v = views.get(p.id);
      const label = duplicateNames.has(name(p)) ? p.root : name(p);
      items.push({
        id: `project:${p.id}`,
        category: 'Projects',
        title: name(p),
        subtitle: p.root,
        keywords: [p.id, p.online ? 'online' : 'offline'],
        onSelect: () => navigate(p.id, v),
      });
      if (v) {
        for (const s of v.studies) {
          items.push({
            id: `study:${p.id}:${s.id}`,
            category: 'Studies',
            title: s.title,
            subtitle: `${label} · ${s.id}`,
            keywords: [p.root, p.id, s.review ?? '', s.coordinator ?? '', s.active ? 'running' : ''],
            onSelect: () => {
              if (renderStudy) selectStudy(p.id, s.id);
              else {
                const firstThread = v.threads.find(t => t.study_id === s.id);
                if (firstThread) navigate(p.id, v, firstThread.id);
              }
            },
          });
        }
        const titles = new Map(v.studies.map(s => [s.id, s.title]));
        for (const t of v.threads) {
          const draft = hasDraft(p.id, t);
          const context = t.study_id ? titles.get(t.study_id) ?? t.study_id : 'Repo';
          items.push({
            id: `thread:${p.id}:${t.id}`,
            category: 'Threads',
            title: t.title,
            subtitle: `${label} · ${context}${t.archived ? ' · Archived' : ''}${draft ? ' · Draft' : ''}`,
            keywords: [p.root, p.id, t.id, t.study_id ?? '', t.archived ? 'archived' : 'active', draft ? 'has:draft' : ''],
            onSelect: () => navigate(p.id, v, t.id),
          });
        }
      }
    }

    for (const action of workspacePalette?.actions ?? []) {
      items.push(action);
    }

    items.push(
      {
        id: 'nav:toggle-sidebar',
        category: 'Navigation',
        title: hidden ? 'Show sidebar' : 'Hide sidebar',
        keywords: ['sidebar', 'panel'],
        onSelect: () => setSidebarHidden(prev => !prev),
      },
    );
    const tools = remoteMonitor ? ['Inbox'] as const : ['Inbox', 'Settings', 'Setup guide'] as const;
    for (const target of tools) {
      items.push({ id: 'nav:' + target, category: 'Navigation', title: 'Open ' + target,
        onSelect: () => openTool(target) });
    }
    if (!remoteMonitor && registry) items.push(
      {
        id: 'nav:providers', category: 'Navigation', title: 'Provider settings',
        keywords: ['agents', 'verify', 'authentication', 'models'],
        onSelect: () => openTool('Settings', 'Providers'),
      },
      {
        id: 'nav:shortcuts', category: 'Navigation', title: 'Keyboard shortcuts',
        keywords: ['settings', 'keys', 'help'],
        onSelect: () => openTool('Settings', 'Shortcuts'),
      },
      {
        id: 'nav:add-project',
        category: 'Navigation',
        title: 'Add project…',
        keywords: ['open', 'folder', 'repo'],
        onSelect: () => setDialog({ action: 'Add project' }),
      },
    );
    if (!remoteMonitor && current && view) {
      items.push({
        id: 'nav:new-study',
        category: 'Navigation',
        title: view.initialized ? 'New study…' : 'Set up project…',
        keywords: ['create', 'study', 'init'],
        onSelect: () => setDialog({ project: current, action: view.initialized ? 'New study' : 'Set up project' }),
      });
      items.push({
        id: 'nav:new-thread',
        category: 'Navigation',
        title: 'New thread…',
        keywords: ['chat', 'conversation'],
        onSelect: () => setDialog({ project: current, study, action: 'New thread' }),
      });
    }

    if (current?.online) {
      const bridge = getDesktopBridge();
      if (bridge?.openInEditor) {
        for (const editor of desktopEditors) {
          if (!editor.available) continue;
          items.push({
            id: `ide:${editor.id}:${current.id}`,
            category: 'Navigation',
            title: `Open project in ${editor.label}`,
            subtitle: current.root,
            keywords: ['ide', 'editor', editor.executable],
            onSelect: () => {
              void bridge
                .openInEditor!({ editorId: editor.id, path: current.root })
                .then(res => {
                  if (!res.ok) setError(res.error ?? `Failed to open project in ${editor.label}.`);
                })
                .catch(e => setError(e instanceof Error ? e.message : String(e)));
            },
          });
        }
      }
    }

    items.push(
      {
        id: 'theme:system',
        category: 'Appearance',
        title: `Theme: System${prefs.theme === 'system' ? ' (active)' : ''}`,
        keywords: ['dark', 'light', 'auto'],
        onSelect: () => setTheme('system'),
      },
      {
        id: 'theme:light',
        category: 'Appearance',
        title: `Theme: Light${prefs.theme === 'light' ? ' (active)' : ''}`,
        keywords: ['appearance', 'bright'],
        onSelect: () => setTheme('light'),
      },
      {
        id: 'theme:dark',
        category: 'Appearance',
        title: `Theme: Dark${prefs.theme === 'dark' ? ' (active)' : ''}`,
        keywords: ['appearance', 'night'],
        onSelect: () => setTheme('dark'),
      },
      {
        id: 'density:toggle',
        category: 'Appearance',
        title: `Density: ${density === 'compact' ? 'Switch to Comfortable' : 'Switch to Compact'}`,
        keywords: ['compact', 'comfortable', 'spacing', 'layout'],
        onSelect: () => setDensity(density === 'compact' ? 'comfortable' : 'compact'),
      },
      {
        id: 'font:scale',
        category: 'Appearance',
        title: `Text size: ${fontScale === 'sm' ? 'Small → Default' : fontScale === 'md' ? 'Default → Large' : 'Large → Small'}`,
        keywords: ['font', 'text', 'size', 'zoom', 'scale'],
        onSelect: () => setFontScale(fontScale === 'sm' ? 'md' : fontScale === 'md' ? 'lg' : 'sm'),
      },
    );
    return items;
  }, [paletteOpen, hasDraft, registry, openTool, remoteMonitor, projects, duplicateNames, views, workspacePalette, hidden, current, view, study, prefs.theme, density, fontScale, desktopEditors, navigate, selectStudy, renderStudy, setSidebarHidden, setTheme, setDensity, setFontScale]);

  const availableThread =
    activeThread && view?.threads.find(t => t.id === activeThread.id && t.study_id === activeThread.study_id);
  const resolvedThread = useMemo(
    () => (activeThread && availableThread ? { ...activeThread, archived: availableThread.archived } : null),
    [activeThread, availableThread?.archived],
  );
  const availableStudy =
    activeView?.kind === 'study' ? view?.studies.find(s => s.id === activeView.studyId) : undefined;
  const opening = activeView?.kind === 'opening' && !remoteMonitor && current?.online
    ? view?.threads.find(thread => thread.id === activeView.threadId) : undefined;
  const showingWelcome = !opening && !resolvedThread && !(activeView?.kind === 'study' && renderStudy && current?.online && availableStudy);

  const hasRegistry = Boolean(registry);
  const showProviders = !remoteMonitor && (showingWelcome || tool === 'Settings' || tool === 'Setup guide');
  useEffect(() => {
    if (!hasRegistry || !showProviders) return;
    let active = true;
    setProviderState('loading');
    void fetchGlobalProviders()
      .then(res => {
        if (!active) return;
        if (!Array.isArray(res?.providers)) {
          setProviderState('failed');
          return;
        }
        setProviderState('ready');
        setGlobalProviders(res.providers);
        setGlobalDefaultProvider(typeof res.default_provider === 'string' ? res.default_provider : '');
        if (res.acp_mode === 'mock' || res.acp_mode === 'antigravity') {
          setGlobalAcpMode(res.acp_mode);
        }
      })
      .catch(() => {
        if (active) setProviderState('failed');
      });
    return () => {
      active = false;
    };
  }, [hasRegistry, showProviders, providerRetry]);

  const handleVerifyGlobalProvider = useCallback(async (providerId: string) => {
    const res = await checkGlobalProvider(providerId);
    setProviderRevision(value => value + 1);
    const targetId = res.provider_id || providerId;
    setGlobalProviders(prev =>
      prev.map(p => {
        if (p.id !== targetId) return p;
        if (res.provider) return res.provider;
        return {
          ...p,
          installed: res.installed ?? p.installed ?? p.available,
          signedIn: res.signed_in ?? p.signedIn,
          verified: res.verified ?? (res.ok && res.state === 'ready'),
          checkedAt: res.checked_at ?? new Date().toISOString(),
          signInCommand: res.sign_in_command ?? p.signInCommand ?? null,
          providerVersion: res.provider_version ?? p.providerVersion ?? null,
          enforcement: res.enforcement ?? p.enforcement,
          authState: res.state as ProviderSummary['authState'],
          detail: res.detail,
          action: res.action,
          sessionConfig: res.config ?? p.sessionConfig,
        };
      }),
    );
  }, []);

  const handleVerifyGlobalProviderEnforcement = useCallback(async (providerId: string) => {
    const res = await verifyGlobalProviderEnforcement(providerId);
    setProviderRevision(value => value + 1);
    const targetId = res.provider_id || providerId;
    setGlobalProviders(prev =>
      prev.map(p => {
        if (p.id !== targetId) return p;
        if (res.provider) return res.provider;
        return {
          ...p,
          providerVersion: res.provider_version ?? p.providerVersion ?? null,
          enforcement: res.enforcement ?? p.enforcement,
        };
      }),
    );
  }, []);

  const query = search.trim().toLowerCase();
  const terms = query.split(/\s+/);
  const matches = (item: { title: string; id: string }, context = '', draft = false) => {
    const own = (item.title + ' ' + item.id + (draft ? ' has:draft' : '')).toLowerCase();
    // A path alone should find the project without expanding every descendant.
    return terms.some(term => own.includes(term)) &&
      terms.every(term => own.includes(term) || context.includes(term));
  };
  const create = (p: Project, s?: Study) => setDialog({ action: 'New thread', project: p, study: s });
  const themeIcon = prefs.theme === 'light' ? <Sun size={16} aria-hidden="true" /> : prefs.theme === 'dark' ? <Moon size={16} aria-hidden="true" /> : <Monitor size={16} aria-hidden="true" />;
  const themeTitle = `Theme: ${prefs.theme} (click to cycle)`;

  const linkedThreadsForStudy = (studyId: string | null) =>
    studyId ? recent.forStudy(project, studyId, view?.threads ?? []) :
      (view?.threads ?? []).filter(t => t.study_id === null);

  const guideDialog = (action: Action, target?: Study) => {
    setTool(null);
    setDialog({ action, project: current, study: target });
  };
  const guideStudy = study ?? view?.studies[0];
  const guide = current?.online && !view
    ? <button onClick={() => void load()}>Project unavailable · Retry</button>
    : <OnboardingChecklist
        key={JSON.stringify([project, guideStudy?.id])}
        hasProject={Boolean(current)}
        projectOnline={Boolean(current?.online)}
        initialized={view?.initialized ?? false}
        acpMode={globalAcpMode}
        defaultProvider={globalDefaultProvider}
        providers={globalProviders}
        providerState={providerState} retryProviders={() => setProviderRetry(n => n + 1)}
        studies={study ? [study] : view?.studies ?? []}
        approvalReviewed={reviewedProjects.has(project)}
        onAddProject={() => guideDialog('Add project')}
        onRelinkProject={() => guideDialog('Relink')}
        onSetupProject={() => guideDialog('Set up project')}
        onVerifyProvider={handleVerifyGlobalProvider}
        onVerifyEnforcement={isDesktopApp ? handleVerifyGlobalProviderEnforcement : undefined}
        onCreateStudy={() => guideDialog('New study')}
        onStartOnboardingChat={() => guideDialog('New thread', guideStudy)}
        onAdoptBaseline={s => guideDialog('Adopt baseline', s)}
        onOpenStudy={renderStudy ? sid => { setTool(null); selectStudy(project, sid); } : undefined}
        onAcknowledgeApproval={() => setReviewedProjects(prev => new Set(prev).add(project))}
      />;

  if (pairingEnded) return (
    <div className={'version-a' + (dark ? ' dark' : '')}>
      <section className="welcome" role="alert">
        <h1>Pairing ended</h1>
        <p>Open Pair Phone in MLStack Desktop and scan a new QR code to reconnect.</p>
      </section>
    </div>
  );

  const hiddenOfflineCount = projects.filter(p => !p.online && p.id !== project).length;
  const matchesProject = (p: Project) => matches({ id: p.id, title: p.root });
  const browsableProjects = projects.filter(p => p.online || p.id === project || !hideOffline);
  const matchingThreads = new Set<Item>();
  const matchingStudies = new Set<Study>();
  const visibleProjects = !query ? browsableProjects : projects.filter(p => {
    const overview = views.get(p.id);
    const path = (p.root + ' ' + p.id).toLowerCase();
    const contexts = new Map<string, string>();
    let found = matchesProject(p);
    for (const study of overview?.studies ?? []) {
      contexts.set(study.id, path + ' ' + (study.title + ' ' + study.id).toLowerCase());
      if (matches(study, path)) {
        matchingStudies.add(study);
        found = true;
      }
    }
    if (!remoteMonitor) for (const thread of overview?.threads ?? []) {
      if (matches(thread, thread.study_id ? contexts.get(thread.study_id) ?? path : path, hasDraft(p.id, thread))) {
        matchingThreads.add(thread);
        found = true;
      }
    }
    return found;
  });

  const sidebarContent = (
    <aside aria-label="Workspace sidebar">
      <div className="bar">
        <button type="button" aria-label="Hide sidebar" onClick={() => setSidebarHidden(true)}><Icon kind="panel"/></button>
        <b className="brand-mark"><span className="brand-lamp" aria-hidden="true" /><span>ML<span>Stack</span></span></b>
        <button
          type="button"
          className="push palette-trigger"
          aria-label="Command palette"
          title="Command palette (Ctrl+K / Cmd+K)"
          onClick={() => setPaletteOpen(true)}
        >
          <span>Ctrl K</span>
        </button>
        <button type="button" aria-label="Switch theme" title={themeTitle} onClick={cycleTheme}>{themeIcon}</button>
      </div>
      <div className="bar search"><Icon kind="search"/><input ref={input} placeholder="Search" title="Search workspace (Ctrl+Shift+F)" aria-label={remoteMonitor ? 'Search projects and studies' : 'Search projects, studies and threads'}
        value={search} onChange={e => setSearch(e.target.value)} onKeyDown={e => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Escape' && search) {
            e.preventDefault();
            e.stopPropagation();
            setSearch('');
          }
          if (e.key === 'Enter' || e.key === 'ArrowDown') {
            e.preventDefault();
            const first = projectList.current?.querySelector<HTMLButtonElement>(
              query ? '[data-match=true]' : '.study-entry, .entry, .project',
            );
            if (e.key === 'Enter') first?.click();
            else first?.focus();
          }
        }}/>
        {search && <button type="button" aria-label="Clear sidebar search" onClick={() => {
          setSearch('');
          input.current?.focus();
        }}><X size={14} aria-hidden="true"/></button>}
        {!remoteMonitor && <button type="button" aria-label="New thread" disabled={!current?.online || !view} onClick={() => current && create(current, study)}><Icon kind="edit"/></button>}
      </div>
      {projects.some(p => views.get(p.id)?.threads.some(t => t.archived)) && !query &&
        <button type="button" className="archive-toggle" aria-pressed={showArchived}
          onClick={() => setShowArchived(!showArchived)}>{showArchived ? 'Hide' : 'Show'} archived conversations</button>}
      <div ref={projectList} className="projects" onKeyDown={e => {
        if (!(e.target instanceof HTMLButtonElement) || !['ArrowUp', 'ArrowDown'].includes(e.key)) return;
        e.preventDefault();
        const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')].filter(b => b.offsetWidth);
        const index = items.indexOf(e.target);
        if (index === 0 && e.key === 'ArrowUp') input.current?.focus();
        else items[index + (e.key === 'ArrowDown' ? 1 : -1)]?.focus();
      }}>
        {visibleProjects.map(p => {
          const v = views.get(p.id);
          const items = v?.threads.filter(t => (!query || matchingThreads.has(t)) && (
            !t.archived || showArchived || query || (activeThread?.id === t.id && project === p.id)
          )) ?? [];
          const active = p.id === project;
          const duplicate = duplicateNames.has(name(p));
          const activity = v?.studies.find(s => s.review || s.active || s.coordinator);
          const repoThreads = items.filter(t => t.study_id === null);
          const threadEntry = (t: Item) => (
            <button type="button" key={t.id} className="entry" title={t.title}
              data-match={Boolean(query)} aria-current={active && (activeThread?.id ?? opening?.id) === t.id}
              onClick={() => navigate(p.id, v, t.id)}>
              <span>{t.title}</span>
              <small>{t.responding ? 'Responding' : t.archived ? 'Archived' :
                hasDraft(p.id, t) ? 'Draft' : ''}</small>
            </button>
          );
          return <div key={p.id}>
            <button type="button" className={'project' + (!p.online ? ' is-offline' : '')} aria-current={active} data-match={Boolean(query && matchesProject(p))} title={p.root} onClick={() => navigate(p.id, v)}>
              <span className="initial">{short(p)}</span><span>{name(p)}{duplicate && <small>{p.root}</small>}</span>
              <small className="push">{!p.online ? 'Offline' : !v ? 'Unavailable' :
                v.threads.some(t => t.responding) ? 'Responding' : activity?.review ?? activity?.coordinator ?? (activity ? 'Running' : '')}</small>
              {active || query ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
            </button>
            {(active || query) && v && (
              <div className="project-tree">
                {v.studies.map(s => {
                  const group = items.filter(t => t.study_id === s.id);
                  if (query && !group.length && !matchingStudies.has(s)) return null;
                  const studySelected = active && activeView?.kind === 'study' && activeView.studyId === s.id;
                  const key = JSON.stringify([p.id, s.id]);
                  const collapsible = !remoteMonitor && !query && group.length > 0;
                  const collapsed = collapsible && collapsedStudies.has(key);
                  return <div key={s.id} className="study-group">
                    <div className="study-row">
                      {collapsible && <button type="button" className="study-disclosure"
                        aria-label={`${collapsed ? 'Expand' : 'Collapse'} ${s.title}`} aria-expanded={!collapsed}
                        onClick={() => setCollapsedStudies(previous => {
                          const next = new Set(previous);
                          if (next.has(key)) next.delete(key);
                          else next.add(key);
                          return next;
                        })}>
                        {collapsed ? <ChevronRight size={13}/> : <ChevronDown size={13}/>}
                      </button>}
                      <button
                        type="button"
                        className="study-entry" title={s.title}
                        data-match={matchingStudies.has(s)}
                        aria-current={studySelected ? 'page' : undefined}
                        onClick={() => {
                          if (renderStudy) selectStudy(p.id, s.id);
                          else {
                            const first = group[0] ?? v.threads.find(t => t.study_id === s.id);
                            if (first) navigate(p.id, v, first.id);
                            else create(p, s);
                          }
                        }}
                      >
                        {!collapsible && <Icon kind="study" />}
                        <span>{s.title}</span>
                        <small className="push">{s.review ?? s.coordinator ?? (s.active ? 'Running' : '')}</small>
                      </button>
                    </div>
                    {!collapsed && group.map(threadEntry)}
                    {!remoteMonitor && !collapsed && !query && <button type="button" className="entry-new" onClick={() => create(p, s)}><Plus size={13} aria-hidden="true" />New thread</button>}
                  </div>;
                })}
                {!remoteMonitor && (!query || repoThreads.length > 0) && (
                  <details key={query ? 'search' : 'browse'} open>
                    <summary><Icon kind="edit" />Repo Threads</summary>
                    {repoThreads.map(threadEntry)}
                    {!query && <button type="button" className="entry-new" onClick={() => create(p)}><Plus size={13} aria-hidden="true" />New thread</button>}
                  </details>
                )}
              </div>
            )}
          </div>;
        })}
        {!query && hiddenOfflineCount > 0 && (
          <button
            type="button"
            className="offline-toggle"
            aria-pressed={!hideOffline}
            onClick={() => setHideOffline(prev => !prev)}
          >
            {hideOffline ? `Show ${hiddenOfflineCount} offline` : `Hide ${hiddenOfflineCount} offline`}
          </button>
        )}
        {query && !visibleProjects.length && <p className="sidebar-empty" role="status">
          {remoteMonitor ? 'No matching projects or studies' : 'No matching projects, studies or threads'}
        </p>}
      </div>
      <div className="sidebar-footer">
        <div className="workspace-actions">
          <button type="button" aria-label={inboxLabel} onClick={() => openTool('Inbox')}>
            <Inbox size={14} aria-hidden="true" />Inbox
            {newCount > 0 && <span className="inbox-count">{newCount}</span>}
          </button>
          {!remoteMonitor && <button type="button" onClick={() => openTool('Settings')}><Settings size={14} aria-hidden="true" />Settings</button>}
        </div>
        {remoteMonitor ? <p className="muted" style={{ margin: '4px 8px 0' }}>Paired monitor · Use Desktop for chat, setup and approvals.</p> : <>
        {current && view && (
          <button type="button" onClick={() => setDialog({ project: current, action: view.initialized ? 'New study' : 'Set up project' })}>
            <Icon kind="study"/>{view.initialized ? 'New study' : 'Set up project'}
          </button>
        )}
        {current && study && (
          <button type="button" onClick={() => setDialog({ project: current, study, action: 'Adopt baseline' })}>
            <Crosshair size={14} aria-hidden="true" />Adopt baseline
          </button>
        )}
        <details className="workspace-setup"><summary>Workspace setup</summary>
          <button type="button" onClick={() => openTool('Setup guide')}><ListChecks size={14} aria-hidden="true" />Setup guide</button>
          <button type="button" onClick={() => setDialog({ action: 'Add project' })}><Icon kind="add"/>Add project</button>
          {isDesktopApp && (
            <button type="button" onClick={() => setPairModalOpen(true)}>
              <Smartphone size={14} aria-hidden="true" />
              Pair Phone
            </button>
          )}
        </details>
        {current && (
          <details><summary>Manage workspace</summary>
            {activeThread && (['Rename', activeThread.archived ? 'Reopen' : 'Archive', 'Clear history'] as const).map(action =>
              <button type="button" key={action} className={action === 'Clear history' ? 'removal-action' : undefined}
                onClick={() => setDialog({ action, project: current, thread: activeThread })}>{action}</button>)}
            {current.online
              ? <button type="button" className="removal-action" onClick={() => setDialog({ action: 'Forget project', project: current })}>Forget project</button>
              : <button type="button" onClick={() => setDialog({ action: 'Relink', project: current })}>Relink project</button>}
          </details>
        )}
        </>}
      </div>
    </aside>
  );

  return <DiffWorkerPoolProvider theme={dark ? 'dark' : 'light'}>
    <div ref={rootRef} className={'version-a' + (dark ? ' dark' : '')} data-theme-pref={prefs.theme}>
    {isMobileViewport ? (
      <SheetDialog.Root open={!hidden && !dialog && !pairModalOpen && !paletteOpen} modal onOpenChange={open => setSidebarHidden(!open)}>
        <SheetDialog.Portal container={rootRef.current ?? undefined}>
          <SheetDialog.Backdrop className="sidebar-sheet-backdrop" data-testid="sidebar-sheet-backdrop" />
          <SheetDialog.Popup className="sidebar-sheet-popup" aria-label="Workspace navigation">
            <SheetDialog.Title className="sr-only">Workspace navigation</SheetDialog.Title>
            {sidebarContent}
          </SheetDialog.Popup>
        </SheetDialog.Portal>
      </SheetDialog.Root>
    ) : (
      hidden ? (
        <nav className="sidebar-rail" aria-label="Collapsed workspace sidebar">
          <button type="button" className="rail-btn" aria-label="Show sidebar" title="Show sidebar" onClick={() => setSidebarHidden(false)}>
            <Icon kind="panel" />
          </button>
          <span className="rail-divider" aria-hidden="true" />
          <div className="rail-projects">
            {browsableProjects.map(p => {
              const active = p.id === project;
              const v = views.get(p.id);
              return (
                <button
                  key={p.id}
                  type="button"
                  className={'rail-project' + (!p.online ? ' is-offline' : '')}
                  aria-current={active ? 'true' : undefined}
                  aria-label={`${duplicateNames.has(name(p)) ? p.root : name(p)}${!p.online ? ' (offline)' : ''}`}
                  title={`${name(p)} · ${p.root}`}
                  onClick={() => navigate(p.id, v)}
                >
                  <span className="initial">{short(p)}</span>
                </button>
              );
            })}
          </div>
          <div className="rail-footer">
            <button type="button" className="rail-btn" aria-label="Command palette" title="Command palette (Ctrl+K / Cmd+K)" onClick={() => setPaletteOpen(true)}>
              <Icon kind="search" />
            </button>
            <button type="button" className="rail-btn" aria-label={inboxLabel} title={inboxLabel} data-new={newCount > 0} onClick={() => openTool('Inbox')}>
              <Inbox size={15} aria-hidden="true" />
            </button>
            {!remoteMonitor && (
              <button type="button" className="rail-btn" aria-label="Settings" title="Settings" onClick={() => openTool('Settings')}>
                <Settings size={15} aria-hidden="true" />
              </button>
            )}
            <button type="button" className="rail-btn" aria-label="Switch theme" title={themeTitle} onClick={cycleTheme}>
              {themeIcon}
            </button>
          </div>
        </nav>
      ) : sidebarContent
    )}
    <ActivityContext.Provider value={recordActivity}>
    <div className="stage">
      {hidden && isMobileViewport && <button type="button" className="reveal" aria-label="Show sidebar" onClick={() => setSidebarHidden(false)}><Icon kind="panel"/></button>}
      {restored && activeThread && <div role="status" className="banner banner-with-actions">
        Draft restored from this tab. Reattach any files before sending.
        <button onClick={() => setRestored(false)}>Dismiss</button>
      </div>}
      <RecoveryBanner
        storageStatus={registry?.storage_status}
        warning={registry?.warning}
        fetchError={registryFailure?.message ?? (error || null)}
        onRetryStorage={() => void load(activeView && registryFailure ? undefined : project)}
        onDismissError={registryFailure ? undefined : () => setError('')}
      />
      {activeView?.kind === 'study' && renderStudy && registry && current?.online && availableStudy ? (
        renderStudy({
          remoteMonitor,
          projectId: current.id,
          projectRoot: current.root,
          editors: desktopEditors,
          studyId: availableStudy.id,
          studyOverview: availableStudy,
          tab,
          access: registry.access,
          temporary: !!registry.warning,
          initialized: view?.initialized ?? false,
          steeringDrafts,
          steeringStatus,
          dark,
          notificationsEnabled: prefs.notificationsEnabled,
          onToggleNotifications: toggleNotifications,
          onOpenPalette: hidden && isMobileViewport ? () => setPaletteOpen(true) : undefined,
          providerRevision,
          onOpenProviders: remoteMonitor ? undefined : id => openTool('Settings', 'Providers', id),
          onRegisterPaletteActions: setWorkspacePalette,
          linkedThreads: linkedThreadsForStudy(availableStudy.id),
          projectStudies: view?.studies ?? [],
          onCreateStudy: () => current && setDialog({ project: current, action: view?.initialized ? 'New study' : 'Set up project' }),
          onSetupProject: () => current && setDialog({ project: current, action: 'Set up project' }),
          onSelectThread: tid => navigate(current.id, view, tid),
          onNewStudyThread: sid => {
            const targetStudy = view?.studies.find(s => s.id === sid);
            if (current) create(current, targetStudy);
          },
        })
      ) : resolvedThread && registry && current?.online ? (
        render({
          thread: resolvedThread,
          projectRoot: current.root,
          editors: desktopEditors,
          tab,
          drafts,
          pending,
          steeringDrafts,
          steeringStatus,
          access: registry.access,
          temporary: !!registry.warning,
          initialized: view?.initialized ?? false,
          dark,
          notificationsEnabled: prefs.notificationsEnabled,
          onToggleNotifications: toggleNotifications,
          onOpenStudyDashboard: renderStudy ? sid => selectStudy(current.id, sid) : undefined,
          onOpenPalette: hidden && isMobileViewport ? () => setPaletteOpen(true) : undefined,
          providerRevision,
          onOpenProviders: remoteMonitor ? undefined : id => openTool('Settings', 'Providers', id),
          onRegisterPaletteActions: setWorkspacePalette,
          linkedThreads: linkedThreadsForStudy(resolvedThread.study_id),
          projectStudies: view?.studies ?? [],
          onCreateStudy: () => current && setDialog({ project: current, action: view?.initialized ? 'New study' : 'Set up project' }),
          onSetupProject: () => current && setDialog({ project: current, action: 'Set up project' }),
          onSelectThread: tid => navigate(current.id, view, tid),
          onNewStudyThread: sid => {
            const targetStudy = view?.studies.find(s => s.id === sid);
            if (current) create(current, targetStudy);
          },
        })
      ) : opening && current && activeView?.kind === 'opening' ? (
        <div className="welcome thread-opening">
          <small>{current.root}</small>
          <h1>{opening.title}</h1>
          {activeView.failure ? <>
            <p role="alert">{activeView.failure}</p>
            <button type="button" className="primary" onClick={() => void select(current.id, view, opening.id)}>Retry conversation</button>
          </> : <p role="status">Opening conversation…</p>}
        </div>
      ) : (
        <div className="welcome">
          <header className="welcome-heading">
            <Icon kind="study"/>
            <div><h1>{current ? name(current) : 'MLStack'}</h1>
              {current && <small>{current.root}</small>}
            </div>
          </header>
          {!registry ? <p>Opening workspace…</p> : remoteMonitor ? (
            <><p>Open an available study from the sidebar. Create or relink projects on Desktop.</p>
              <button onClick={() => void load(project)}>Refresh studies</button></>
          ) : !current ? (
            <>
              <p>Choose a local Git repository to start tracking experiments.</p>
              {guide}
            </>
          ) : !current.online ? <button type="button" onClick={() => setDialog({ project: current, action: 'Relink' })}>Offline · Relink project</button> :
            !view ? <button type="button" onClick={() => void load(project)}>Project unavailable · Retry</button> :
            <>
              <div className="row welcome-actions">
                {view.studies.length > 0 && <button type="button" className="primary" onClick={() => setDialog({ project: current, action: 'New study' })}>
                  New study</button>}
                <button type="button" onClick={() => create(current)}>Start onboarding chat</button>
                <OpenInIdeButton projectRoot={current.root} editors={desktopEditors} onError={setError} />
              </div>
              {guide}
            </>}
        </div>
      )}
    </div>
    </ActivityContext.Provider>
    {tool && <WorkspaceTools tool={tool}
      initialSection={settingsSection}
      guide={<>
        <strong>{current ? name(current) : 'MLStack'}{guideStudy && ' / ' + guideStudy.title}</strong>
        {guide}
      </>} container={rootRef.current} close={closeTool}
      theme={prefs.theme} setTheme={setTheme}
      density={density} setDensity={setDensity}
      fontScale={fontScale} setFontScale={setFontScale}
      notifications={prefs.notificationsEnabled}
      toggleNotifications={() => {
        if (!prefs.notificationsEnabled) void requestBrowserNotificationPermission();
        toggleNotifications();
      }}
      recover={recover} toggleRecovery={() => { drafts.toggle(!recover); setRecover(drafts.enabled); }}
      providers={{ initialProviderId: providerFocus, providerState, retryProviders: () => setProviderRetry(n => n + 1), providers: globalProviders, defaultProvider: globalDefaultProvider,
        acpMode: globalAcpMode, onVerifyProvider: handleVerifyGlobalProvider, onVerifyEnforcement: isDesktopApp ? handleVerifyGlobalProviderEnforcement : undefined }}
      events={events} newCount={newCount} clearEvents={alerts => setEvents(current => current.filter(event => !alerts.has(event)))}
      projects={projects.map(p => ({
        id: p.id,
        name: duplicateNames.has(name(p)) ? p.root : name(p),
        studies: views.get(p.id)?.studies ?? [],
      }))}
      openStudy={(id, sid) => { closeTool(); selectStudy(id, sid); }}
    />}
    {paletteOpen && (
      <CommandPalette
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        container={rootRef.current}
        items={paletteItems}
      />
    )}
    {dialog && <ActionForm key={dialog.action} dialog={dialog} overview={views.get(dialog.project?.id ?? '')} submit={submit} cancel={() => setDialog(undefined)}/>}
    {isDesktopApp && <PairPhoneModal open={pairModalOpen} onClose={() => setPairModalOpen(false)} />}
  </div>
  </DiffWorkerPoolProvider>;
}
