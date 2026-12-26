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
  type DaemonServerHandle,
  type DaemonServerOptions,
  type StartDaemonOptions,
} from '@mlstack/daemon';
export { resolveAntigravityAdapter as resolveAntigravityDefaultAdapter } from '../../../integrations/agents/antigravity/index.js';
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
