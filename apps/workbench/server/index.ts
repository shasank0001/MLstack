export {
  ApprovalBindingStore,
  type ApplyApprovalReviewBinding,
  type ApprovalKind,
  type ApprovalReviewBinding,
  type StudyApprovalReviewBinding,
  type UnlockApprovalReviewBinding,
} from './approvals.js';
export {
  AutoModeController,
  type AutoModeState,
  type LiveAutoModeStatus,
} from './auto-mode-controller.js';
export {
  createWorkbenchServer,
  type WorkbenchServerHandle,
  type WorkbenchServerOptions,
} from './http.js';
export { MockAntigravityAcpAdapter, type MockAntigravityOptions } from './mock-acp.js';
export {
  sanitizeInteractiveTurnResult,
  sanitizeUiTurnEvent,
  sanitizeUiTurnEvents,
  type SafeUiTurnEvent,
} from './sanitize.js';

import { createWorkbenchServer, type WorkbenchServerOptions } from './http.js';

export interface StartWorkbenchUiOptions extends WorkbenchServerOptions {
  /** If true, return immediately with handle info without blocking on SIGINT (used by tests). */
  noWait?: boolean;
}

/**
 * CLI entrypoint helper used by `mlctl ui`.
 * Starts the local Workbench server on 127.0.0.1 and waits until SIGINT/SIGTERM (unless `noWait` is true).
 */
export async function startWorkbenchUi(options: StartWorkbenchUiOptions): Promise<{
  url: string;
  host: string;
  port: number;
  project: string;
  acp_mode: 'antigravity' | 'mock';
  acp_detail: string;
}> {
  const handle = await createWorkbenchServer(options);
  const info = {
    url: handle.url,
    host: handle.host,
    port: handle.port,
    project: options.projectRoot,
    acp_mode: handle.acpMode,
    acp_detail: handle.acpDetail,
  };

  if (options.noWait) {
    await handle.close();
    return info;
  }

  console.error(`MLStack Workbench listening at ${handle.url}`);
  console.error(`Project: ${options.projectRoot}`);
  console.error(`Agent backend: ${handle.acpMode} (${handle.acpDetail})`);
  if (handle.storageWarning) console.error(handle.storageWarning);
  console.error('Press Ctrl+C to stop.');

  await new Promise<void>(resolveWait => {
    const shutdown = () => {
      process.off('SIGINT', shutdown);
      process.off('SIGTERM', shutdown);
      void handle.close().finally(resolveWait);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });

  return info;
}
