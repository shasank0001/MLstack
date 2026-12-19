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
  model?: string | null;
  effort?: string | null;
  waitOnPause?: boolean;
  mockAcp?: boolean;
  detach?: boolean;
  stop?: boolean;
  statusOnly?: boolean;
}

export interface MlctlExtensions {
  inspectDataset?: (targetPath: string, options?: DatasetInspectOptions) => unknown;
  listProfiles?: () => unknown[];
  loadProfile?: (name?: string) => unknown;
  launchWorkbenchUi?: (options: WorkbenchUiLaunchOptions) => Promise<unknown>;
  startHeadlessStudyAuto?: (options: StudyAutoLaunchOptions) => Promise<unknown>;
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
}

export function resolveMlctlExtensions(overrides?: Partial<MlctlExtensions>): MlctlExtensions {
  return {
    inspectDataset: overrides?.inspectDataset ?? registeredExtensions.inspectDataset,
    listProfiles: overrides?.listProfiles ?? registeredExtensions.listProfiles,
    loadProfile: overrides?.loadProfile ?? registeredExtensions.loadProfile,
    launchWorkbenchUi: overrides?.launchWorkbenchUi ?? registeredExtensions.launchWorkbenchUi,
    startHeadlessStudyAuto: overrides?.startHeadlessStudyAuto ?? registeredExtensions.startHeadlessStudyAuto,
  };
}
