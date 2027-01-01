import type { ResearchInput, ResearchCard, EvidenceCandidate, RecallScope, RecallPreview } from '@mlstack/contracts';
import type { Store } from '@mlstack/engine';
import type { Server } from 'node:http';
import type { AgentAdapter } from '@mlstack/autonomy';
import type { StorageStatus } from './history.js';

export interface DaemonSelectOption {
  value: string;
  name: string;
}

export interface DaemonAgentSessionConfig {
  currentModel: string | null;
  models: DaemonSelectOption[];
  currentEffort: string | null;
  effortConfigId: string;
  efforts: DaemonSelectOption[];
  effortsByModel: Record<string, string[]>;
}

export interface DaemonAgentConnectionCheck {
  ok: boolean;
  state: 'ready' | 'unverified' | 'auth_required' | 'not_configured' | 'protocol_error' | 'timeout' | 'failed';
  sessionConfig?: DaemonAgentSessionConfig | null;
}

export interface CheckableAgentAdapter extends AgentAdapter {
  checkConnection(options: {
    cwd: string;
    verifySession?: boolean;
    timeoutMs?: number;
  }): Promise<DaemonAgentConnectionCheck>;
}

export function isCheckableAgentAdapter(adapter: AgentAdapter | null): adapter is CheckableAgentAdapter {
  return adapter !== null && typeof (adapter as Partial<CheckableAgentAdapter>).checkConnection === 'function';
}

export interface ResolvedDaemonAdapter {
  adapter: AgentAdapter | null;
  acpMode: 'antigravity' | 'mock';
  acpDetail: string;
}

export type DaemonAdapterResolver = (options: {
  projectRoot: string | null;
  mockAcp?: boolean;
}) => ResolvedDaemonAdapter;

export type DaemonProviderKind = 'acp' | 'codex' | 'claude' | 'mock';

export type DaemonProviderAuthState =
  | 'ready'
  | 'unverified'
  | 'auth_required'
  | 'not_configured'
  | 'protocol_error'
  | 'timeout'
  | 'failed';

export type DaemonProviderSignedInState = 'yes' | 'no' | 'unknown';

export interface DaemonProviderSummary {
  id: string;
  label: string;
  kind: DaemonProviderKind;
  available: boolean;
  installed?: boolean;
  signedIn?: DaemonProviderSignedInState;
  verified?: boolean;
  checkedAt?: string | null;
  signInCommand?: string | null;
  providerVersion?: string | null;
  authState: DaemonProviderAuthState;
  detail: string;
  action: string | null;
  sessionConfig: DaemonAgentSessionConfig | null;
  enforcement?: DaemonProviderEnforcementStatus;
}

export interface DaemonProviderCheckResult {
  providerId: string;
  ok: boolean;
  state: DaemonProviderAuthState;
  installed?: boolean;
  signedIn?: DaemonProviderSignedInState;
  verified?: boolean;
  checkedAt?: string | null;
  signInCommand?: string | null;
  providerVersion?: string | null;
  detail: string;
  action: string | null;
  sessionConfig: DaemonAgentSessionConfig | null;
  enforcement?: DaemonProviderEnforcementStatus;
}

export interface DaemonRegisteredProvider {
  id: string;
  label: string;
  kind: DaemonProviderKind;
  available: boolean;
  detail: string;
  action: string | null;
  signInCommand?: string | null;
  adapter: AgentAdapter | null;
  sessionConfig?: DaemonAgentSessionConfig | null;
}

export interface DaemonProviderEnforcementStatus {
  provider_id: string;
  provider_label?: string;
  provider_version?: string | null;
  service_account?: { username: string; uid: number | null; gid: number | null };
  callback_mediation: 'verified' | 'unverified' | 'bypass_observed';
  callback_observed?: boolean;
  supports_unattended_enforcement: boolean;
  warnings: string[];
  remedy: string | null;
  checked_at?: string;
}

export interface DaemonProviderEnforcementVerificationResult {
  ok: boolean;
  providerId: string;
  providerVersion: string | null;
  capability: DaemonProviderEnforcementStatus;
  detail: string;
  action: string | null;
}

export interface DaemonProviderRegistry {
  defaultProviderId(): string;
  hasProvider(id: string): boolean;
  listProviders(): DaemonProviderSummary[];
  resolveProvider(providerId?: string | null): DaemonRegisteredProvider | null;
  getAdapter(providerId?: string | null): AgentAdapter | null;
  checkProvider(
    providerId: string | null | undefined,
    options: { cwd: string; verifySession?: boolean; timeoutMs?: number },
  ): Promise<DaemonProviderCheckResult>;
  resolveProviderVersion?(
    providerId: string | null | undefined,
    options: { cwd: string; timeoutMs?: number },
  ): Promise<string | null>;
  verifyProviderEnforcement?(
    providerId: string | null | undefined,
    options: { cwd: string; timeoutSec?: number; checkTimeoutMs?: number },
  ): Promise<DaemonProviderEnforcementVerificationResult>;
  getEnforcementCapability?(providerId?: string | null): DaemonProviderEnforcementStatus | null;
  recordProviderBoundaryViolation?(
    providerId: string | null | undefined,
    summary: string,
    remedy?: string | null,
  ): void;
}

export type DaemonProviderRegistryResolver = (options: {
  projectRoot: string | null;
  mockAcp?: boolean;
}) => DaemonProviderRegistry;

export interface AgentSelectionConfig {
  provider: string | null;
  model: string | null;
  effort: string | null;
}

export type DaemonScope =
  | 'read'
  | 'write'
  | 'pause'
  | 'steer'
  | 'resume'
  | 'stop'
  | 'auto_start'
  | 'approve'
  | 'unlock'
  | 'apply'
  | 'projects';

export type DaemonTokenRole =
  | 'desktop-admin'
  | 'browser-local'
  | 'remote-monitor'
  | 'coordinator';

export interface AuthenticatedSession {
  authVersion: 1;
  role: DaemonTokenRole;
  scopes: ReadonlySet<DaemonScope>;
  tokenId: string;
  streamKey: string;
  expiresAt?: string;
}

export interface FolderPickerResult {
  cancelled: boolean;
  path: string | null;
  unavailable?: boolean;
  error?: string;
}

export type FolderPickerRunner = (options: {
  title: string;
  initialPath?: string;
}) => Promise<FolderPickerResult>;

type MemoryScope = 'project' | 'user';
type MemoryResult = Promise<{ ok: boolean; error?: string }>;
export interface DesktopMemory {
  research?: {
    library(studyId: string): { cards: ResearchCard[]; candidates: EvidenceCandidate[] };
    preview(studyId: string, scope: RecallScope, query: string, allowed?: ReadonlySet<string>): RecallPreview;
    save(studyId: string, input: ResearchInput): void;
    forget(studyId: string, id: string, revision: string): void;
  };
  browse(scope: MemoryScope, query: string, offset: number, limit: number): {
    total: number;
    records: Array<{ id: string; scope: MemoryScope; key: string; text: string; updated_at: string; source?: string; revision: string }>;
  };
  record(input: { scope: MemoryScope; key: string; text: string; source: string; expectedRevision: string | null }): MemoryResult;
  forget(id: string, scope: MemoryScope, expectedRevision: string): MemoryResult;
}

export interface DaemonServerOptions {
  memory?: (store: Store) => DesktopMemory;
  recoverStudyId?: string;
  /** Optional launch project root; omit or pass `null` for projectless mode. */
  projectRoot?: string | null;
  host?: string;
  port?: number;
  /** Force offline mock ACP mode (zero live provider calls). */
  mockAcp?: boolean;
  /** Optional explicit AgentAdapter override (primarily for tests). */
  adapter?: AgentAdapter;
  /** Optional default adapter resolver (e.g. Antigravity ACP discovery). */
  resolveDefaultAdapter?: DaemonAdapterResolver;
  /** Optional multi-provider registry override (for Antigravity, Codex, Claude, Mistral Vibe, Gemini CLI, etc.). */
  providerRegistry?: DaemonProviderRegistry;
  /** Optional multi-provider registry resolver registered by the daemon entrypoint. */
  resolveProviderRegistry?: DaemonProviderRegistryResolver;
  /**
   * Optional explicit path to a built static web directory.
   * When omitted, `mlstackd` runs strictly headless (non-API routes return 404).
   */
  staticDir?: string;
  /** SSE SQLite WAL polling interval in ms (default 250ms). */
  ssePollIntervalMs?: number;
  /** Optional TTL in ms for server-prepared human approval bindings (default 10 minutes). */
  approvalTtlMs?: number;
  /** Optional per-turn interactive chat timeout in seconds (default 120s). */
  chatTurnTimeoutSec?: number;
  /**
   * Optional pre-supplied `desktop-admin` secret (e.g. via stdin/FD pipe from Electron or tests).
   * Full scopes including `approve`, `unlock`, `apply`. Never injected into HTML or written to disk.
   */
  adminToken?: string;
  /**
   * Enable loopback-only `browser-local` session token (default true when `staticDir` is set or `adminToken` is unset).
   * Only `browser-local` tokens are ever injected into static `index.html`.
   */
  browserLocal?: boolean;
  /** Optional explicit `remote-monitor` token(s) (`read`, `pause`, `steer`, `resume`, `stop` only). */
  remoteMonitorTokens?: string[];
  /** Optional explicit `coordinator` token (used by headless `mlctl study auto`; zero approval scopes). */
  coordinatorToken?: string;
  /** When true, accept connections from RFC1918 / Tailscale CGNAT / ULA / link-local peers in addition to loopback. */
  allowPrivateNetwork?: boolean;
  /** Additional exact hostnames allowed in the `Host` header when `allowPrivateNetwork` is enabled. */
  allowedHosts?: string[];
  /** Require an explicit token even on loopback GET endpoints (default false for backwards compatibility). */
  requireAuthForReads?: boolean;
  /** Publish owner-only `daemon-runtime.json` in `XDG_STATE_HOME/mlstack/` (default true when private state is available). */
  publishRuntimeFile?: boolean;
  /** Optional injectable OS folder picker runner (defaults to Linux `zenity`). */
  folderPicker?: FolderPickerRunner;
  /** Optional injectable Tailscale CLI runner for offline Tailscale Serve tests. */
  tailscaleRunner?: (
    args: string[],
    timeoutMs?: number,
  ) => Promise<{ ok: boolean; stdout: string; stderr: string; exitCode: number | null }>;
  /** Optional HTTPS port for Tailscale Serve (default 443). */
  tailscaleHttpsPort?: number;
  /** Optional pairing grant TTL override in ms (default 5 minutes). */
  pairingTtlMs?: number;
  /** Optional server-side TTL in ms for paired `remote-monitor` sessions (default 12 hours). */
  remoteSessionTtlMs?: number;
}

export interface DaemonServerHandle {
  server: Server;
  host: string;
  port: number;
  url: string;
  /**
   * Primary session token for callers: `browser-local` token when enabled, otherwise `adminToken` or `coordinatorToken`.
   * Note: `adminToken` is never injected into static HTML.
   */
  token: string;
  adminToken?: string;
  coordinatorToken: string;
  authVersion: 1;
  acpMode: 'antigravity' | 'mock';
  acpDetail: string;
  headless: boolean;
  storageWarning?: string;
  storageStatus?: StorageStatus;
  runtimeFile?: string;
  issueRemoteMonitorToken(explicitToken?: string): {
    token: string;
    streamKey: string;
    role: 'remote-monitor';
    scopes: DaemonScope[];
  };
  close: () => Promise<void>;
}

export interface DaemonStartInfo {
  url: string;
  host: string;
  port: number;
  project: string | null;
  acp_mode: 'antigravity' | 'mock';
  acp_detail: string;
  headless: boolean;
}

export interface StartDaemonOptions extends DaemonServerOptions {
  /** If true, return immediately with handle info without blocking on SIGINT (used by tests). */
  noWait?: boolean;
  /** Invoked as soon as the daemon binds and is ready to accept connections (never includes secrets). */
  onReady?: (info: DaemonStartInfo) => void;
  /** Optional inherited read-only pipe FD whose EOF signals parent death and triggers clean daemon shutdown. */
  parentLifelineFd?: number;
}
