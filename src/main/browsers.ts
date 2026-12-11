// Browser tabs' pages. Each is a WebContentsView of the main process, in the
// window that has its tab, and lives as long as the tab, wherever the user
// looks: windows report where their tabs show a page (slots), and a page goes
// above the window's own page there, or below it (still rendering, for
// agents) or hidden when no tab shows it. A page under a menu or dialog of
// the window shows a picture of itself instead, as the window's own page
// cannot draw over it.
//
// Pages share one persistent session apart from the app's, get no preload and
// no access to the app; they only load web, file and data addresses.

import { clipboard, session, shell, WebContentsView, type WebContents } from 'electron';
import type { ClientMessage, DaemonMessage } from '../shared/protocol';
import { normalizeUrl, PAGE_SCHEMES, type BrowserControl, type BrowserMenuRequest, type BrowserResult, type BrowserSlot, type BrowserStatus } from '../shared/browser';
import type { AppState } from '../shared/types';
import { runOp, type AgentPage } from './browser-agent';
import { uiWindowOf, uiWindows, type UiWindow } from './ui-window';

const PARTITION = 'persist:senju-browser';
/** How long a page out of view keeps rendering after an agent's op. */
const AWAKE_MS = 30_000;
const MAX_LOGS = 500;
/** Chromium's zoom levels per step of a tab's zoom. */
const ZOOM_STEP = 0.5;

/** A shortcut of the app, which windows send so pages do not take it. */
export interface KeyChord {
  code: string;
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
}

interface Page extends AgentPage {
  viewerId: string;
  view: WebContentsView;
  host: UiWindow | null;
  /** Above the window's own page, or below it. */
  onTop: boolean;
  visible: boolean;
  /** The size it last showed at, kept while out of view so its layout does not change. */
  size: { width: number; height: number };
  awakeUntil: number;
  awakeTimer?: NodeJS.Timeout;
  frozen: boolean;
  nextLog: number;
  status: BrowserStatus;
  zoom: number;
  reported: string;
  reportTimer?: NodeJS.Timeout;
}

const allowed = (url: string) => {
  try {
    return PAGE_SCHEMES.includes(new URL(url).protocol);
  } catch {
    return false;
  }
};

/** Addresses pages may hand to the system: mail, calls and the like, never scripts or files. */
const external = (url: string) => /^(https?|mailto|tel|sms|zoommtg|slack|msteams):/i.test(url);

export class Browsers {
  private readonly pages = new Map<string, Page>();
  /** What each window reports of its tabs' pages. */
  private readonly slots = new Map<WebContents, Record<string, BrowserSlot>>();
  private readonly keys = new Map<WebContents, KeyChord[]>();
  private sessionReady = false;

  constructor(
    private readonly daemon: { send: (msg: ClientMessage) => void },
    /** The window the state puts a tab in, which keeps its page while no window shows it. */
    private readonly homeOf: (viewerId: string) => UiWindow | null,
  ) {}

  /** Opens pages for new browser tabs and closes those of tabs that are gone. */
  update(state: AppState): void {
    for (const viewer of Object.values(state.viewers)) {
      if (viewer.url === undefined) continue;
      const page = this.pages.get(viewer.id) ?? this.open(viewer.id, viewer.url);
      const zoom = viewer.zoom ?? 0;
      if (zoom !== page.zoom) {
        page.zoom = zoom;
        page.webContents.setZoomLevel(zoom * ZOOM_STEP);
      }
    }
    for (const [id, page] of this.pages) if (state.viewers[id]?.url === undefined) this.close(page);
    this.placeAll();
  }

  /** A window reports where its tabs show pages. */
  setSlots(sender: WebContents, slots: Record<string, BrowserSlot>): void {
    if (!this.slots.has(sender)) sender.once('destroyed', () => this.forget(sender));
    this.slots.set(sender, slots);
    this.placeAll();
  }

  setKeys(sender: WebContents, keys: KeyChord[]): void {
    if (!this.keys.has(sender) && !this.slots.has(sender)) sender.once('destroyed', () => this.forget(sender));
    this.keys.set(sender, keys);
  }

  /** The window focuses one of its own tabs: a page of it that has the keyboard gives it back. */
  takeKeyboard(sender: WebContents): void {
    for (const page of this.pages.values()) if (page.host?.webContents === sender) this.focusWindow(page);
  }

  status(viewerId: string): BrowserStatus | null {
    return this.pages.get(viewerId)?.status ?? null;
  }

  /** What the user does with a page from its tab. */
  control(viewerId: string, control: BrowserControl): void {
    const page = this.pages.get(viewerId);
    if (!page || page.webContents.isDestroyed()) return;
    const wc = page.webContents;
    switch (control.op) {
      case 'navigate': {
        const url = normalizeUrl(control.url, process.platform);
        if (allowed(url)) void wc.loadURL(url).catch(() => {});
        else if (external(url)) void shell.openExternal(url);
        break;
      }
      case 'back':
        if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
        break;
      case 'forward':
        if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
        break;
      case 'reload':
        wc.reload();
        break;
      case 'stop':
        wc.stop();
        break;
      case 'devtools':
        if (wc.isDevToolsOpened()) wc.closeDevTools();
        else wc.openDevTools({ mode: 'detach' });
        break;
      case 'external': {
        const url = control.url ?? wc.getURL();
        if (/^https?:/i.test(url)) void shell.openExternal(url);
        break;
      }
      case 'openInTab':
        if (allowed(control.url)) this.daemon.send({ type: 'action', action: { type: 'openBrowser', url: control.url, nextTo: viewerId } });
        break;
      case 'focus':
        wc.focus();
        break;
      case 'copy':
        wc.copy();
        break;
      case 'paste':
        wc.paste();
        break;
      case 'cut':
        wc.cut();
        break;
      case 'selectAll':
        wc.selectAll();
        break;
      case 'copyText':
        clipboard.writeText(control.text);
        break;
    }
  }

  /** An agent's op, from the daemon; null when this app has no page for the tab. */
  async command(msg: Extract<DaemonMessage, { type: 'browserCommand' }>): Promise<{ result?: BrowserResult; error?: string } | null> {
    const page = this.pages.get(msg.viewerId);
    if (!page || page.webContents.isDestroyed()) return null;
    try {
      return { result: await runOp(page, msg.op, msg.args ?? {}, process.platform) };
    } catch (err) {
      return { error: (err as Error).message };
    } finally {
      this.keepAwake(page);
    }
  }

  // --- pages ---

  private setupSession(): void {
    if (this.sessionReady) return;
    this.sessionReady = true;
    const pages = session.fromPartition(PARTITION);
    const permitted = new Set(['clipboard-sanitized-write', 'clipboard-read', 'pointerLock', 'fullscreen']);
    pages.setPermissionRequestHandler((_wc, permission, callback) => callback(permitted.has(permission)));
    pages.setPermissionCheckHandler((_wc, permission) => permitted.has(permission));
  }

  private open(viewerId: string, url: string): Page {
    this.setupSession();
    const view = new WebContentsView({ webPreferences: { partition: PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false, safeDialogs: true } });
    view.setBackgroundColor('#ffffff');
    view.setVisible(false);
    const wc = view.webContents;
    const page: Page = {
      viewerId,
      view,
      webContents: wc,
      host: null,
      onTop: false,
      visible: false,
      size: { width: 1280, height: 800 },
      awakeUntil: 0,
      frozen: false,
      logs: [],
      nextLog: 1,
      status: { url, title: '', loading: true, canGoBack: false, canGoForward: false },
      zoom: 0,
      reported: `${url}\n`,
      wake: () => this.wake(page),
    };
    this.pages.set(viewerId, page);
    wc.setWindowOpenHandler(({ url: target }) => {
      if (allowed(target)) this.daemon.send({ type: 'action', action: { type: 'openBrowser', url: target, nextTo: viewerId } });
      else if (external(target)) void shell.openExternal(target);
      return { action: 'deny' };
    });
    const guard = (e: Electron.Event<{ url: string }>) => {
      if (allowed(e.url)) return;
      e.preventDefault();
      if (external(e.url)) void shell.openExternal(e.url);
    };
    wc.on('will-navigate', guard);
    wc.on('will-redirect', guard);
    const changed = () => this.changed(page);
    for (const event of ['did-start-loading', 'did-stop-loading', 'did-navigate', 'did-navigate-in-page', 'page-title-updated'] as const) wc.on(event as 'did-stop-loading', changed);
    wc.on('did-start-navigation', (details) => {
      if (details.isMainFrame && !details.isSameDocument) page.status = { ...page.status, error: undefined };
    });
    wc.on('did-fail-load', (_e, code, description, failedUrl, isMainFrame) => {
      // -3 is a load the page replaced by another.
      if (!isMainFrame || code === -3) return;
      page.status = { ...page.status, error: `${description || 'The page did not load'} (${code})`, url: failedUrl || page.status.url };
      this.log(page, `[load failed] ${failedUrl}: ${description} (${code})`);
      this.changed(page);
    });
    wc.on('render-process-gone', (_e, details) => {
      if (details.reason === 'clean-exit') return;
      page.status = { ...page.status, loading: false, error: `The page stopped (${details.reason}): reload it` };
      this.changed(page);
    });
    wc.on('console-message', (event) => {
      const e = event as unknown as { level?: string | number; message?: string; lineNumber?: number; sourceId?: string };
      const levels = ['debug', 'info', 'warning', 'error'];
      const level = typeof e.level === 'number' ? levels[e.level] : e.level;
      const where = e.sourceId ? ` (${e.sourceId.split('/').pop()}:${e.lineNumber ?? 0})` : '';
      this.log(page, `[${level ?? 'log'}] ${e.message ?? ''}${where}`);
    });
    wc.on('focus', () => this.ui(page)?.webContents.send('browserFocused', viewerId));
    wc.on('zoom-changed', (_e, direction) => {
      this.daemon.send({ type: 'action', action: { type: 'zoomTab', terminalId: viewerId, zoom: page.zoom + (direction === 'in' ? 1 : -1) } });
    });
    wc.on('context-menu', (_e, params) => {
      const host = this.ui(page);
      const slot = host && this.slots.get(host.webContents)?.[viewerId];
      if (!host || !slot) return;
      const menu: BrowserMenuRequest = {
        viewerId,
        x: slot.x + params.x,
        y: slot.y + params.y,
        link: params.linkURL || undefined,
        selection: params.selectionText || undefined,
        editable: params.isEditable,
        canGoBack: wc.navigationHistory.canGoBack(),
        canGoForward: wc.navigationHistory.canGoForward(),
      };
      host.webContents.send('browserMenu', menu);
    });
    wc.on('before-input-event', (e, input) => this.onKey(page, e, input));
    void wc.loadURL(allowed(url) ? url : 'about:blank').catch(() => {});
    return page;
  }

  private close(page: Page): void {
    this.pages.delete(page.viewerId);
    clearTimeout(page.awakeTimer);
    clearTimeout(page.reportTimer);
    if (page.host && !page.host.window.isDestroyed()) page.host.window.contentView.removeChildView(page.view);
    if (!page.webContents.isDestroyed()) page.webContents.close();
  }

  private forget(sender: WebContents): void {
    this.slots.delete(sender);
    this.keys.delete(sender);
    for (const page of this.pages.values()) if (page.host?.webContents === sender) page.host = null;
    this.placeAll();
  }

  private log(page: Page, text: string): void {
    page.logs.push({ n: page.nextLog++, text: text.length > 2000 ? `${text.slice(0, 2000)}…` : text });
    if (page.logs.length > MAX_LOGS) page.logs.splice(0, page.logs.length - MAX_LOGS);
  }

  /** The page's address or title changed: windows show it, and the daemon keeps it for a restart. */
  private changed(page: Page): void {
    const wc = page.webContents;
    if (wc.isDestroyed()) return;
    const url = wc.getURL() || page.status.url;
    page.status = {
      ...page.status,
      url,
      title: wc.getTitle() === url ? '' : wc.getTitle(),
      loading: wc.isLoading(),
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward(),
    };
    for (const ui of uiWindows()) ui.webContents.send('browserStatus', page.viewerId, page.status);
    const report = `${url}\n${page.status.title}`;
    clearTimeout(page.reportTimer);
    if (report === page.reported || !url || url === 'about:blank') return;
    page.reportTimer = setTimeout(() => {
      page.reported = report;
      this.daemon.send({ type: 'action', action: { type: 'browserPage', viewerId: page.viewerId, url, title: page.status.title || undefined } });
    }, 500);
  }

  // --- where pages show ---

  /** The window whose page has the tab's slot, else the one the state puts the tab in. */
  private ui(page: Page): UiWindow | null {
    return page.host && !page.host.window.isDestroyed() ? page.host : null;
  }

  private placeAll(): void {
    for (const page of this.pages.values()) this.place(page);
  }

  private place(page: Page): void {
    let host: UiWindow | null = null;
    let slot: BrowserSlot | null = null;
    for (const [contents, slots] of this.slots) {
      const s = slots[page.viewerId];
      const ui = s && uiWindowOf(contents);
      if (ui && !ui.window.isDestroyed()) {
        host = ui;
        slot = s;
      }
    }
    host ??= this.homeOf(page.viewerId) ?? this.ui(page);
    const view = page.view;
    if (page.host !== host) {
      if (page.host && !page.host.window.isDestroyed()) page.host.window.contentView.removeChildView(view);
      page.host = host;
      page.onTop = false;
      if (host) host.window.contentView.addChildView(view, 0);
    }
    if (!host) {
      page.visible = false;
      return;
    }
    if (slot) {
      const bounds = { x: Math.round(slot.x), y: Math.round(slot.y), width: Math.max(1, Math.round(slot.width)), height: Math.max(1, Math.round(slot.height)) };
      page.size = { width: bounds.width, height: bounds.height };
      view.setBounds(bounds);
      if (slot.covered) void this.freeze(page);
      else this.unfreeze(page);
      this.setVisible(page, true);
      return;
    }
    if (page.frozen) this.unfreeze(page, false);
    if (Date.now() < page.awakeUntil) {
      view.setBounds({ x: 0, y: 0, ...page.size });
      this.setTop(page, false);
      this.setVisible(page, true);
    } else {
      this.setVisible(page, false);
    }
  }

  private setVisible(page: Page, visible: boolean): void {
    if (page.visible === visible) return;
    if (!visible) this.focusWindow(page);
    page.visible = visible;
    page.view.setVisible(visible);
  }

  /** Puts the page above the window's own page, or below it. */
  private setTop(page: Page, top: boolean): void {
    const host = this.ui(page);
    if (!host || page.onTop === top) return;
    if (!top && !page.frozen) this.focusWindow(page);
    page.onTop = top;
    const parent = host.window.contentView;
    parent.removeChildView(page.view);
    if (top) parent.addChildView(page.view);
    else parent.addChildView(page.view, 0);
  }

  /** Something of the window covers the page: its tab shows a picture of it while the page goes below. */
  private async freeze(page: Page): Promise<void> {
    if (page.frozen) return;
    page.frozen = true;
    const host = this.ui(page);
    if (page.onTop && page.visible && host) {
      const image = await page.webContents.capturePage().catch(() => null);
      if (!page.frozen || host.webContents.isDestroyed()) return;
      if (image && !image.isEmpty()) {
        host.webContents.send('browserFrozen', page.viewerId, image.toDataURL());
        // Let the window draw the picture before the page goes from over it.
        await new Promise((resolve) => setTimeout(resolve, 40));
        if (!page.frozen) return;
      }
    }
    this.setTop(page, false);
  }

  private unfreeze(page: Page, top = true): void {
    if (top) this.setTop(page, true);
    if (!page.frozen) return;
    page.frozen = false;
    this.ui(page)?.webContents.send('browserFrozen', page.viewerId, null);
  }

  /** Renders a page out of view, below its window's page, for an agent's op. */
  private async wake(page: Page): Promise<void> {
    const wasVisible = page.visible;
    page.awakeUntil = Date.now() + AWAKE_MS;
    this.place(page);
    if (!page.host) throw new Error('No window of Senju has this browser tab; open the window it is in.');
    // A page just made visible needs a frame before it takes input.
    if (!wasVisible) await new Promise((resolve) => setTimeout(resolve, 150));
  }

  private keepAwake(page: Page): void {
    page.awakeUntil = Date.now() + AWAKE_MS;
    clearTimeout(page.awakeTimer);
    page.awakeTimer = setTimeout(() => this.place(page), AWAKE_MS + 100);
  }

  /**
   * Gives the keyboard back to the window's own page when this page has it: a
   * page out of view keeps the keyboard otherwise, and every key, the app's
   * shortcuts too, goes nowhere until the user clicks the window.
   */
  private focusWindow(page: Page): void {
    const host = this.ui(page);
    if (host && !host.webContents.isDestroyed() && !page.webContents.isDestroyed() && page.webContents.isFocused()) host.webContents.focus();
  }

  // --- keys ---

  private onKey(page: Page, e: Electron.Event, input: Electron.Input): void {
    if (input.type !== 'keyDown') return;
    const host = this.ui(page);
    const wc = page.webContents;
    const chord = { code: input.code, ctrl: input.control, shift: input.shift, alt: input.alt, meta: input.meta };
    const app = host && this.keys.get(host.webContents)?.some((k) => k.code === chord.code && k.ctrl === chord.ctrl && k.shift === chord.shift && k.alt === chord.alt && k.meta === chord.meta);
    if (host && app) {
      e.preventDefault();
      // The window handles it and focuses what it shows next: a terminal there
      // only gets keys once the window's page has the keyboard back. A page
      // that stays focused is focused again by the window.
      this.focusWindow(page);
      host.webContents.send('browserKey', page.viewerId, chord);
      return;
    }
    const mac = process.platform === 'darwin';
    const mod = mac ? input.meta : input.control;
    const plain = mod && !input.alt && !input.shift;
    const handled = () => e.preventDefault();
    if (plain && input.code === 'KeyL') {
      handled();
      this.focusWindow(page);
      host?.webContents.send('browserAddress', page.viewerId);
    } else if (input.code === 'F5' || (mod && !input.alt && input.code === 'KeyR')) {
      handled();
      if (input.shift) wc.reloadIgnoringCache();
      else wc.reload();
    } else if ((input.alt && !input.control && !input.meta && !input.shift && input.code === 'ArrowLeft') || (mac && plain && input.code === 'BracketLeft')) {
      handled();
      if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
    } else if ((input.alt && !input.control && !input.meta && !input.shift && input.code === 'ArrowRight') || (mac && plain && input.code === 'BracketRight')) {
      handled();
      if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
    } else if (input.code === 'F12' || (mod && input.code === 'KeyI' && (mac ? input.alt : input.shift))) {
      handled();
      this.control(page.viewerId, { op: 'devtools' });
    } else if (mac && input.meta && !input.control && !input.alt) {
      // Without an Edit menu macOS gives pages no editing shortcuts.
      const edit: Record<string, () => void> = { KeyC: () => wc.copy(), KeyV: () => wc.paste(), KeyX: () => wc.cut(), KeyA: () => wc.selectAll(), KeyZ: () => (input.shift ? wc.redo() : wc.undo()) };
      const run = edit[input.code];
      if (run) {
        handled();
        run();
      }
    }
  }
}
