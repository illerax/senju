import { contextBridge, ipcRenderer } from 'electron';
import type { UpdateAction, UpdateStatus } from '../shared/update';
import type { BrowserControl, BrowserMenuRequest, BrowserSlot, BrowserStatus } from '../shared/browser';

type KeyChord = { code: string; ctrl: boolean; shift: boolean; alt: boolean; meta: boolean };


const api = {
  send: (msg: unknown) => ipcRenderer.send('daemon', msg),
  onMessage: (callback: (msg: unknown) => void) => {
    ipcRenderer.on('daemon', (_e, msg) => callback(msg));
  },
  state: () => ipcRenderer.invoke('state'),
  settings: () => ipcRenderer.invoke('settings'),
  saveSettings: (patch: unknown) => ipcRenderer.invoke('saveSettings', patch),
  platform: () => ipcRenderer.invoke('platform') as Promise<string>,
  homedir: () => ipcRenderer.invoke('homedir') as Promise<string>,
  saveGroupFile: (name: string) => ipcRenderer.invoke('saveGroupFile', name) as Promise<string | null>,
  openGroupFile: () => ipcRenderer.invoke('openGroupFile') as Promise<string | null>,
  pickFolder: (defaultPath?: string) => ipcRenderer.invoke('pickFolder', defaultPath) as Promise<string | null>,
  pickFile: (defaultPath?: string) => ipcRenderer.invoke('pickFile', defaultPath) as Promise<string | null>,
  clipboardRead: (type: 'clipboard' | 'selection' = 'clipboard') => ipcRenderer.invoke('clipboardRead', type) as Promise<string>,
  clipboardWrite: (text: string, type: 'clipboard' | 'selection' = 'clipboard') => ipcRenderer.send('clipboardWrite', text, type),
  openExternal: (url: string) => ipcRenderer.send('openExternal', url),
  openConfig: (what: 'settings' | 'recipes' | 'logs') => ipcRenderer.send('openConfig', what),
  stopAll: () => ipcRenderer.send('stopAll'),
  /** Closes this window; a page may not close a window it did not open. */
  closeWindow: () => ipcRenderer.send('closeWindow'),
  /** Opens a new window, empty or showing a group or a tab moved from this one. */
  newWindow: (take?: { groupId?: string; tabId?: string }) => ipcRenderer.send('newWindow', take),
  daemonOutdated: () => ipcRenderer.invoke('daemonOutdated') as Promise<boolean>,
  appInfo: () =>
    ipcRenderer.invoke('appInfo') as Promise<{ version: string; build: string; electron: string; chrome: string; node: string; platform: string; daemonOutdated: boolean }>,
  restartDaemon: () => ipcRenderer.send('restartDaemon'),
  diagnose: (event: string, details: Record<string, unknown>) => ipcRenderer.send('diagnose', event, details),
  alive: (visible: boolean) => ipcRenderer.send('alive', visible),
  diagnoseError: (event: string, error: { name: string; message: string; stack?: string; heapMB?: number }) => ipcRenderer.send('diagnoseError', event, error),
  updateStatus: () => ipcRenderer.invoke('updateStatus') as Promise<UpdateStatus>,
  updateAction: (action: UpdateAction) => ipcRenderer.send('updateAction', action),
  notify: (terminalId: string, title: string, body: string) => ipcRenderer.send('notify', terminalId, title, body),
  clearNotification: (terminalId: string) => ipcRenderer.send('clearNotification', terminalId),
  setBadge: (count: number) => ipcRenderer.send('setBadge', count),
  onNotificationClick: (callback: (terminalId: string) => void) => {
    ipcRenderer.on('notificationClick', (_e, terminalId) => callback(terminalId));
  },
  /** Settings saved in another window. */
  onSettings: (callback: (settings: unknown) => void) => {
    ipcRenderer.on('settings', (_e, settings) => callback(settings));
  },
  onUpdate: (callback: (status: UpdateStatus) => void) => {
    ipcRenderer.on('update', (_e, status) => callback(status));
  },
  // Browser tabs (src/main/browsers.ts).
  browserSlots: (slots: Record<string, BrowserSlot>) => ipcRenderer.send('browserSlots', slots),
  /** Takes the keyboard from a browser page of the window, which keeps it while the window focuses its own elements. */
  takeKeyboard: () => ipcRenderer.send('takeKeyboard'),
  browserKeys: (keys: KeyChord[]) => ipcRenderer.send('browserKeys', keys),
  browserControl: (viewerId: string, control: BrowserControl) => ipcRenderer.send('browserControl', viewerId, control),
  browserStatus: (viewerId: string) => ipcRenderer.invoke('browserStatus', viewerId) as Promise<BrowserStatus | null>,
  onBrowser: (handlers: {
    status: (viewerId: string, status: BrowserStatus) => void;
    frozen: (viewerId: string, image: string | null) => void;
    focused: (viewerId: string) => void;
    key: (viewerId: string, chord: KeyChord) => void;
    address: (viewerId: string) => void;
    menu: (request: BrowserMenuRequest) => void;
  }) => {
    ipcRenderer.on('browserStatus', (_e, viewerId, status) => handlers.status(viewerId, status));
    ipcRenderer.on('browserFrozen', (_e, viewerId, image) => handlers.frozen(viewerId, image));
    ipcRenderer.on('browserFocused', (_e, viewerId) => handlers.focused(viewerId));
    ipcRenderer.on('browserKey', (_e, viewerId, chord) => handlers.key(viewerId, chord));
    ipcRenderer.on('browserAddress', (_e, viewerId) => handlers.address(viewerId));
    ipcRenderer.on('browserMenu', (_e, request) => handlers.menu(request));
  },
};

export type SenjuApi = typeof api;

contextBridge.exposeInMainWorld('senju', api);
