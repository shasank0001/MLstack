export interface DatasetInspectOptions {
  projectRoot?: string;
  labelColumn?: string;
  noCache?: boolean;
  maxColumns?: number;
}

// Resolve localhost without DNS so name service configuration cannot widen the bind.
export function workbenchBindAddress(host = '127.0.0.1'): string {
  if (host === '127.0.0.1' || host.toLowerCase() === 'localhost') return '127.0.0.1';
  if (host === '::1' || host === '[::1]') return '::1';
  throw new Error('Workbench requires a loopback host (127.0.0.1, localhost or ::1)');
}

export interface WorkbenchUiLaunchOptions {
  projectRoot: string;
  host?: string;
  port?: number;
  mockAcp?: boolean;
  noWait?: boolean;
}

export interface StudyAutoLaunchOptions {
  projectRoot: string;
  studyId: string;
  host?: string;
  port?: number;
  daemonUrl?: string;
  daemonToken?: string;
  maxTurns?: number;
  recoverAttemptId?: string;
  model?: string | null;
  effort?: string | null;
  waitOnPause?: boolean;
  mockAcp?: boolean;
  detach?: boolean;
  stop?: boolean;
  statusOnly?: boolean;
}

export interface DaemonAutoModeStatusSnapshot {
  daemon_running: boolean;
  daemon_pid: number | null;
  daemon_url: string | null;
  project_registered: boolean;
  auto_mode: Record<string, unknown> | null;
}

export interface DaemonAutoModeStopResult {
  daemon_running: boolean;
  project_registered: boolean;
  stopped: boolean;
  auto_mode: Record<string, unknown> | null;
}

export interface DaemonHealthProbe {
  running: boolean;
  pid: number | null;
  url: string | null;
}

export interface ProjectMemoryRecord {
  id: string;
  scope: 'project';
  key: string;
  text: string;
  source?: string;
  updated_at: string;
}

export interface ProjectMemoryExtension {
  list(projectRoot: string): Promise<ProjectMemoryRecord[]>;
  search(projectRoot: string, query: string): Promise<ProjectMemoryRecord[]>;
  add(
    projectRoot: string,
    input: { key: string; text: string; source?: string },
  ): Promise<{ ok: boolean; record?: ProjectMemoryRecord; error?: string }>;
}

export interface MlctlExtensions {
  inspectDataset?: (targetPath: string, options?: DatasetInspectOptions) => unknown;
  listProfiles?: () => unknown[];
  loadProfile?: (name?: string) => unknown;
  launchWorkbenchUi?: (options: WorkbenchUiLaunchOptions) => Promise<unknown>;
  startHeadlessStudyAuto?: (options: StudyAutoLaunchOptions) => Promise<unknown>;
  queryDaemonAutoModeStatus?: (options: {
    projectRoot: string;
    studyId: string;
  }) => Promise<DaemonAutoModeStatusSnapshot>;
  stopDaemonAutoMode?: (options: {
    projectRoot: string;
    studyId: string;
    reason?: string;
  }) => Promise<DaemonAutoModeStopResult>;
  probeDaemonHealth?: () => Promise<DaemonHealthProbe>;
  projectMemory?: ProjectMemoryExtension;
}

const registeredExtensions: MlctlExtensions = {};

/**
 * Register optional external integration providers (dataset inspection, bundled profiles, workbench UI, headless Auto Mode)
 * into `@mlstack/cli` while keeping the core CLI package free of external integration imports.
 */
export function registerMlctlExtensions(extensions: Partial<MlctlExtensions>): void {
  if (extensions.inspectDataset) registeredExtensions.inspectDataset = extensions.inspectDataset;
  if (extensions.listProfiles) registeredExtensions.listProfiles = extensions.listProfiles;
  if (extensions.loadProfile) registeredExtensions.loadProfile = extensions.loadProfile;
  if (extensions.launchWorkbenchUi) registeredExtensions.launchWorkbenchUi = extensions.launchWorkbenchUi;
  if (extensions.startHeadlessStudyAuto) registeredExtensions.startHeadlessStudyAuto = extensions.startHeadlessStudyAuto;
  if (extensions.queryDaemonAutoModeStatus) registeredExtensions.queryDaemonAutoModeStatus = extensions.queryDaemonAutoModeStatus;
  if (extensions.stopDaemonAutoMode) registeredExtensions.stopDaemonAutoMode = extensions.stopDaemonAutoMode;
  if (extensions.probeDaemonHealth) registeredExtensions.probeDaemonHealth = extensions.probeDaemonHealth;
  if (extensions.projectMemory) registeredExtensions.projectMemory = extensions.projectMemory;
}

export function resolveMlctlExtensions(overrides?: Partial<MlctlExtensions>): MlctlExtensions {
  return {
    inspectDataset: overrides?.inspectDataset ?? registeredExtensions.inspectDataset,
    listProfiles: overrides?.listProfiles ?? registeredExtensions.listProfiles,
    loadProfile: overrides?.loadProfile ?? registeredExtensions.loadProfile,
    launchWorkbenchUi: overrides?.launchWorkbenchUi ?? registeredExtensions.launchWorkbenchUi,
    startHeadlessStudyAuto: overrides?.startHeadlessStudyAuto ?? registeredExtensions.startHeadlessStudyAuto,
    queryDaemonAutoModeStatus: overrides?.queryDaemonAutoModeStatus ?? registeredExtensions.queryDaemonAutoModeStatus,
    stopDaemonAutoMode: overrides?.stopDaemonAutoMode ?? registeredExtensions.stopDaemonAutoMode,
    probeDaemonHealth: overrides?.probeDaemonHealth ?? registeredExtensions.probeDaemonHealth,
    projectMemory: overrides?.projectMemory ?? registeredExtensions.projectMemory,
  };
}
