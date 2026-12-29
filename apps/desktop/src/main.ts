import { openProviderLogin } from './provider-login.js';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, ipcMain, screen } from 'electron';
import { resolveDesktopRuntimePaths, startDesktopBackend, type DesktopBackendHandle } from './backend.js';
import { openInEditor, probeEditors } from './editors.js';
import { registerDesktopIpcHandlers, unregisterDesktopIpcHandlers } from './ipc.js';
import { isAllowedFrameNavigation, isAllowedWebRequest } from './navigation-policy.js';
import { showDesktopNotification } from './notifications.js';
import { loadWindowState, resolveWindowStatePath, saveWindowState } from './window-state.js';

interface LaunchOptions {
  projectRoot: string | null;
  mockAcp: boolean;
}

function parseLaunchOptions(argv: readonly string[]): LaunchOptions {
  let projectRoot = process.env.MLSTACK_PROJECT?.trim() || null;
  let mockAcp = process.env.MLSTACK_MOCK_ACP === '1';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--project' && argv[i + 1]) {
      projectRoot = argv[i + 1]!;
      i += 1;
    } else if (arg.startsWith('--project=')) {
      projectRoot = arg.slice('--project='.length);
    } else if (arg === '--mock-acp') {
      mockAcp = true;
    }
  }
  return { projectRoot: projectRoot ? resolve(projectRoot) : null, mockAcp };
}

function resolvePreloadPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, '..', 'preload', 'preload.js');
}

function captureWindowState(win: BrowserWindow, statePath: string): void {
  if (win.isDestroyed()) return;
  try {
    const isMaximized = win.isMaximized();
    const bounds = isMaximized ? win.getNormalBounds() : win.getBounds();
    saveWindowState(
      { width: bounds.width, height: bounds.height, x: bounds.x, y: bounds.y, isMaximized },
      statePath,
    );
  } catch {
    /* Non-fatal: window bounds persistence must never break shutdown. */
  }
}

// AppImage launchers may inject --no-sandbox when the user namespace probe
// fails. Refuse before starting the privileged backend or creating a renderer.
if (app.commandLine.hasSwitch('no-sandbox')) {
  console.error('MLStack Desktop requires the Chromium sandbox. Check Linux user namespace support.');
  process.exit(1);
}
app.enableSandbox();

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
  process.exit(0);
}

let mainWindow: BrowserWindow | null = null;
let backend: DesktopBackendHandle | null = null;
let activeStop: (() => Promise<void>) | null = null;
let startupPromise: Promise<void> | null = null;
const startupAbort = new AbortController();
let isQuitting = false;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
const statePath = resolveWindowStatePath();

app.on('second-instance', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
});

process.on('SIGTERM', () => {
  app.quit();
});
process.on('SIGINT', () => {
  app.quit();
});

app.on('window-all-closed', () => {
  if (!isQuitting) app.quit();
});

function takeStopFn(): (() => Promise<void>) | null {
  const stopFn = backend?.stop ?? activeStop;
  backend = null;
  activeStop = null;
  return stopFn;
}

app.on('before-quit', event => {
  if (isQuitting) return;
  isQuitting = true;
  startupAbort.abort();
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    captureWindowState(mainWindow, statePath);
  }
  unregisterDesktopIpcHandlers(ipcMain);

  if (backend || activeStop || startupPromise) {
    event.preventDefault();
    const cleanup = (async () => {
      const stopFn = takeStopFn();
      if (stopFn) {
        await stopFn();
      } else if (startupPromise) {
        await startupPromise.catch(() => {});
        const lateStop = takeStopFn();
        if (lateStop) await lateStop();
      }
    })();
    void cleanup.catch(() => {}).finally(() => {
      app.exit(0);
    });
  }
});

async function bootstrap(): Promise<void> {
  if (isQuitting || startupAbort.signal.aborted) return;
  const launch = parseLaunchOptions(process.argv.slice(1));
  const paths = resolveDesktopRuntimePaths({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
  });

  const started = await startDesktopBackend({
    projectRoot: launch.projectRoot,
    daemonEntrypoint: paths.daemonEntrypoint,
    staticDir: paths.staticDir,
    mockAcp: launch.mockAcp,
    signal: startupAbort.signal,
    onSpawned: stop => {
      activeStop = stop;
    },
    onUnexpectedExit: (code, signal) => {
      if (isQuitting) return;
      isQuitting = true;
      startupAbort.abort();
      takeStopFn();
      unregisterDesktopIpcHandlers(ipcMain);
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        captureWindowState(mainWindow, statePath);
        mainWindow.destroy();
      }
      console.error(`MLStack Desktop backend exited (code=${code}, signal=${signal}).`);
      app.exit(1);
    },
  });

  if (isQuitting || startupAbort.signal.aborted) {
    await started.stop();
    return;
  }

  backend = started;
  activeStop = started.stop;
  const activeBackend = started;
  registerDesktopIpcHandlers(ipcMain, {
    getAllowedOrigin: () => activeBackend.origin,
    getBootstrap: () => ({
      apiBaseUrl: activeBackend.url,
      token: activeBackend.token,
      role: 'desktop-admin',
      version: activeBackend.version,
    }),
    pickFolder: async options => {
      const dialogOpts: Electron.OpenDialogOptions = {
        title: options.title ?? 'Select MLStack Project Folder',
        properties: ['openDirectory', 'createDirectory'],
        ...(options.initialPath && existsSync(options.initialPath) ? { defaultPath: options.initialPath } : {}),
      };
      const result = mainWindow && !mainWindow.isDestroyed()
        ? await dialog.showOpenDialog(mainWindow, dialogOpts)
        : await dialog.showOpenDialog(dialogOpts);
      if (result.canceled || result.filePaths.length === 0) {
        return { cancelled: true, path: null };
      }
      return { cancelled: false, path: result.filePaths[0] ?? null };
    },
    probeEditors: () => probeEditors(),
    openProviderLogin,
    openInEditor: options => openInEditor(options),
    notify: payload => {
      showDesktopNotification(payload);
    },
  });

  const displayAreas = screen.getAllDisplays().map(d => d.workArea);
  const initialState = loadWindowState(statePath, displayAreas);
  const preloadPath = resolvePreloadPath();

  const win = new BrowserWindow({
    width: initialState.width,
    height: initialState.height,
    ...(initialState.x !== undefined && initialState.y !== undefined ? { x: initialState.x, y: initialState.y } : {}),
    minWidth: 720,
    minHeight: 520,
    show: false,
    title: 'MLStack',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
    },
  });
  mainWindow = win;

  // Navigation, child-iframe, network, popup, webview, and browser-permission lockdown.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, targetUrl) => {
    try {
      const parsed = new URL(targetUrl);
      if (parsed.origin !== activeBackend.origin) {
        event.preventDefault();
      }
    } catch {
      event.preventDefault();
    }
  });
  win.webContents.on('will-frame-navigate', details => {
    if (
      !isAllowedFrameNavigation({
        url: details.url,
        isMainFrame: details.isMainFrame,
        allowedOrigin: activeBackend.origin,
      })
    ) {
      details.preventDefault();
    }
  });
  win.webContents.session.webRequest.onBeforeRequest((details, callback) => {
    const allowed = isAllowedWebRequest({
      url: details.url,
      resourceType: details.resourceType,
      isChildFrame: details.frame?.parent != null,
      allowedOrigin: activeBackend.origin,
    });
    callback(allowed ? {} : { cancel: true });
  });
  win.webContents.on('will-attach-webview', event => {
    event.preventDefault();
  });
  win.webContents.session.setPermissionRequestHandler((_wc, _permission, callback) => {
    callback(false);
  });

  const scheduleSave = () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      captureWindowState(win, statePath);
    }, 300);
  };
  win.on('resize', scheduleSave);
  win.on('move', scheduleSave);
  win.on('close', () => captureWindowState(win, statePath));
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });

  win.once('ready-to-show', () => {
    if (initialState.isMaximized) win.maximize();
    win.show();
  });
  win.webContents.once('did-finish-load', () => {
    console.log(`MLStack Desktop ready (${activeBackend.url}, acp=${activeBackend.acpMode})`);
  });

  await win.loadURL(activeBackend.url);
}

startupPromise = app.whenReady().then(bootstrap).catch(error => {
  if (isQuitting) return;
  const message = error instanceof Error ? error.message : String(error);
  console.error(`MLStack Desktop failed to start: ${message}`);
  try {
    dialog.showErrorBox('MLStack Failed to Start', message);
  } catch {
    /* Ignore in headless environments without dialog support. */
  }
  const stopFn = backend?.stop ?? activeStop;
  backend = null;
  activeStop = null;
  if (stopFn) {
    void stopFn().finally(() => app.exit(1));
  } else {
    app.exit(1);
  }
});
