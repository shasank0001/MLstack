export interface DatasetInspectOptions {
  projectRoot?: string;
  labelColumn?: string;
  noCache?: boolean;
  maxColumns?: number;
}

export interface MlctlExtensions {
  inspectDataset?: (targetPath: string, options?: DatasetInspectOptions) => unknown;
  listProfiles?: () => unknown[];
  loadProfile?: (name?: string) => unknown;
}

const registeredExtensions: MlctlExtensions = {};

/**
 * Register optional external integration providers (dataset inspection, bundled profiles)
 * into `@mlstack/cli` while keeping the core CLI package free of external integration imports.
 */
export function registerMlctlExtensions(extensions: Partial<MlctlExtensions>): void {
  if (extensions.inspectDataset) registeredExtensions.inspectDataset = extensions.inspectDataset;
  if (extensions.listProfiles) registeredExtensions.listProfiles = extensions.listProfiles;
  if (extensions.loadProfile) registeredExtensions.loadProfile = extensions.loadProfile;
}

export function resolveMlctlExtensions(overrides?: Partial<MlctlExtensions>): MlctlExtensions {
  return {
    inspectDataset: overrides?.inspectDataset ?? registeredExtensions.inspectDataset,
    listProfiles: overrides?.listProfiles ?? registeredExtensions.listProfiles,
    loadProfile: overrides?.loadProfile ?? registeredExtensions.loadProfile,
  };
}
