import type { ServerResponse } from 'node:http';
import type { Store } from '@mlstack/engine';
import type { AgentAdapter } from '@mlstack/autonomy';
import type { ApprovalBindingStore } from '../approvals.js';
import type { ChatEditReviewBroker } from '../chat-edit-review.js';
import type { DaemonAuthManager } from '../auth.js';
import type { AutoModeController } from '../auto-mode-controller.js';
import type { History, Project } from '../history.js';
import type { DelegatedTaskManager } from '../mcp/delegation.js';
import type { PairingGrantStore } from '../remote/pairing.js';
import type { TailscaleServeManager } from '../remote/tailscale.js';
import type {
  AuthenticatedSession,
  DaemonAgentSessionConfig,
  DaemonProviderRegistry,
  DaemonScope,
  DaemonServerOptions,
  FolderPickerRunner,
} from '../types.js';

export interface ActiveChatTurn {
  thread: string | null;
  turnId: string;
  clientId: string | null;
  studyId: string | null;
  controller: AbortController;
}

export interface SseClient {
  thread: string | null;
  res: ServerResponse;
  clientId: string | null;
  studyId: string | null;
  onboardingOnly: boolean;
  tokenId: string | null;
  role: string | null;
  close?: () => void;
}

export interface ProjectRouteContext {
  project: Project;
  projectRoot: string;
  history: History;
  auth: DaemonAuthManager;
  adapter: AgentAdapter | null;
  providerRegistry: DaemonProviderRegistry;
  resolveAdapterForProvider: (providerId?: string | null) => {
    providerId: string;
    adapter: AgentAdapter | null;
    error?: string;
    statusCode?: number;
  };
  acpMode: 'antigravity' | 'mock';
  acpDetail: string;
  autoMode: AutoModeController;
  delegatedTasks: DelegatedTaskManager;
  reviews: Map<string, ApprovalBindingStore>;
  editReviews: ChatEditReviewBroker;
  memory?: DaemonServerOptions['memory'];
  sseClients: Set<SseClient>;
  sseTimers: Set<ReturnType<typeof setInterval>>;
  activeChatTurns: Map<string, ActiveChatTurn>;
  ssePollMs: number;
  approvalTtlMs?: number;
  chatTurnTimeoutSec: number;
  verify: () => void;
  canSchedule: () => boolean;
  withReadStore: <T>(fn: (store: Store) => T) => T;
  chatSnapshot: (fn: (store: Store) => void) => void;
  withWriteStore: <T>(fn: (store: Store) => T) => T;
  withWriteStoreAsync: <T>(fn: (store: Store) => Promise<T>) => Promise<T>;
  broadcastSse: (
    eventName: string,
    data: object,
    scope?: {
      thread?: string | null;
      studyId?: string | null;
      clientId?: string | null;
      interactive?: boolean;
      role?: string | null;
      tokenId?: string | null;
    },
  ) => void;
  getCachedAgentConfig: () => DaemonAgentSessionConfig | null | undefined;
  setCachedAgentConfig: (cfg: DaemonAgentSessionConfig | null | undefined) => void;
  getApprovals: (tabKey: string) => ApprovalBindingStore;
  deleteApprovals: (tabKey: string) => void;
  hasActiveApprovals: (tabKey: string, store: ApprovalBindingStore) => boolean;
  requireScope: (session: AuthenticatedSession | null, scope: DaemonScope) => AuthenticatedSession;
}

export interface DaemonRouteContext {
  readonly acpMode: 'antigravity' | 'mock';
  readonly launch: Project | null;
  history: History;
  auth: DaemonAuthManager;
  contexts: Map<string, ProjectRouteContext>;
  getOrCreateContext: (project: Project) => ProjectRouteContext;
  jobs: (project: Project, gpuOnly?: boolean) => boolean;
  folderPicker: FolderPickerRunner;
  tailscale: TailscaleServeManager;
  pairingGrants: PairingGrantStore;
  pairingTtlMs?: number;
  remoteSessionTtlMs?: number;
  isLanReachable: () => boolean;
  getPort: () => number;
  getBaseUrl: () => string;
}
