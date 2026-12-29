import { contextBridge, ipcRenderer } from 'electron';
import type { EditorInfo, OpenInEditorResult } from './editors.js';
import type {
  DesktopBootstrapPayload,
  DesktopNotificationPayload,
  OpenInEditorOptions,
  PickFolderOptions,
  PickFolderResult,
} from './ipc.js';

// Keep strictly self-contained for `sandbox: true` CommonJS preload:
// zero runtime imports other than `electron`.
const bridge = Object.freeze({
  getBootstrap: (): Promise<DesktopBootstrapPayload> => ipcRenderer.invoke('mlstack:get-bootstrap'),
  pickFolder: (options?: PickFolderOptions): Promise<PickFolderResult> =>
    ipcRenderer.invoke('mlstack:pick-folder', options),
  openProviderLogin: (id: string): Promise<void> => ipcRenderer.invoke('mlstack:open-provider-login', id),
  probeEditors: (): Promise<EditorInfo[]> => ipcRenderer.invoke('mlstack:probe-editors'),
  openInEditor: (options: OpenInEditorOptions): Promise<OpenInEditorResult> =>
    ipcRenderer.invoke('mlstack:open-in-editor', options),
  notify: (payload: DesktopNotificationPayload): Promise<void> => ipcRenderer.invoke('mlstack:notify', payload),
});

contextBridge.exposeInMainWorld('mlstackDesktop', bridge);
