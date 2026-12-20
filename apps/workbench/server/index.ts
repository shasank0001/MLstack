export {
  ApprovalBindingStore,
  AutoModeController,
  History,
  MOCK_ACP_SESSION_CONFIG,
  MockAntigravityAcpAdapter,
  acceptsPrivateNetworkConnection,
  createDaemonServer,
  createUiEventStream,
  isAllowedHostHeader,
  isLoopbackAddress,
  isPrivateIpAddress,
  readSecretFromFd,
  sanitizeInteractiveTurnResult,
  sanitizeUiTurnEvent,
  sanitizeUiTurnEvents,
  startDaemonServer,
  streamAutoModeTurn,
  type ApplyApprovalReviewBinding,
  type ApprovalKind,
  type ApprovalReviewBinding,
  type AutoModeState,
  type DaemonServerHandle,
  type DaemonServerOptions,
  type LiveAutoModeStatus,
  type MockAntigravityOptions,
  type SafeUiTurnEvent,
  type StartDaemonOptions,
  type StudyApprovalReviewBinding,
  type UnlockApprovalReviewBinding,
} from '@mlstack/daemon';

import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createDaemonServer,
  startDaemonServer,
  type DaemonAdapterResolver,
  type DaemonServerHandle,
  type DaemonServerOptions,
  type StartDaemonOptions,
} from '@mlstack/daemon';
import {
  AntigravityAcpAdapter,
  discoverAntigravityAcpBinary,
} from '../../../integrations/agents/antigravity/index.js';
import { createDefaultProviderRegistry } from '../../../integrations/agents/registry.js';

export type WorkbenchServerOptions = DaemonServerOptions;
export type WorkbenchServerHandle = DaemonServerHandle;
export type StartWorkbenchUiOptions = StartDaemonOptions;

function defaultStaticDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // Compiled path: <repoRoot>/dist/apps/workbench/server/index.js -> <repoRoot>/apps/workbench/dist/web
  const fromDist = resolve(here, '../../../../apps/workbench/dist/web');
  if (existsSync(fromDist)) return fromDist;
  // Fallback when invoked from source tree
  return resolve(here, '../dist/web');
}

export const resolveAntigravityDefaultAdapter: DaemonAdapterResolver = () => {
  try {
    const found = discoverAntigravityAcpBinary();
    return {
      adapter: new AntigravityAcpAdapter({ executablePath: found.executable, args: found.args }),
      acpMode: 'antigravity',
      acpDetail: `CLI found via ${found.source}. Each turn opens a fresh ACP session. Run \`agy login\` to sign in before use.`,
    };
  } catch {
    return {
      adapter: null,
      acpMode: 'antigravity',
      acpDetail: 'ACP unavailable. Install agy on PATH, sign in and restart, or explicitly launch with --mock-acp.',
    };
  }
};

/**
 * Compatibility launcher wiring Version A static assets and Antigravity ACP discovery into `@mlstack/daemon`.
 */
export async function createWorkbenchServer(
  options: WorkbenchServerOptions,
): Promise<WorkbenchServerHandle> {
  return createDaemonServer({
    ...options,
    staticDir: options.staticDir ?? defaultStaticDir(),
    resolveDefaultAdapter: options.resolveDefaultAdapter,
    resolveProviderRegistry:
      options.resolveProviderRegistry ??
      (options.resolveDefaultAdapter ? undefined : () => createDefaultProviderRegistry()),
    browserLocal: options.browserLocal ?? true,
  });
}

/**
 * CLI entrypoint helper used by `mlctl ui`.
 * Starts the local Workbench server on 127.0.0.1 and waits until SIGINT/SIGTERM (unless `noWait` is true).
 */
export async function startWorkbenchUi(options: StartWorkbenchUiOptions): Promise<{
  url: string;
  host: string;
  port: number;
  project: string | null;
  acp_mode: 'antigravity' | 'mock';
  acp_detail: string;
}> {
  const info = await startDaemonServer({
    ...options,
    staticDir: options.staticDir ?? defaultStaticDir(),
    resolveDefaultAdapter: options.resolveDefaultAdapter,
    resolveProviderRegistry:
      options.resolveProviderRegistry ??
      (options.resolveDefaultAdapter ? undefined : () => createDefaultProviderRegistry()),
    browserLocal: options.browserLocal ?? true,
  });
  return {
    url: info.url,
    host: info.host,
    port: info.port,
    project: info.project,
    acp_mode: info.acp_mode,
    acp_detail: info.acp_detail,
  };
}
