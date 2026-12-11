// A browser tab: an address bar over a slot where the main process shows the
// tab's page (src/main/browsers.ts). The page is not part of this window's
// page, so the window reports where each slot is, and whether something of
// its own (a menu, a dialog, a dragged tab) is over it; the page then shows
// a picture of itself the window can draw over.

import type { BrowserMenuRequest, BrowserSlot, BrowserStatus } from '../shared/browser';
import type { MenuItem } from '../shared/menu';
import type { ViewerState } from '../shared/types';
import { senju } from './api';
import { iconButton, iconSvg } from './icons';
import { showMenu } from './menu';

export interface BrowserHooks {
  onFocus?: (viewerId: string) => void;
  /** Moves the tab to a window of its own; missing in that window. */
  popOut?: (viewerId: string) => void;
  /** Moves the tab from its own window back to a tab; only in that window. */
  dock?: (viewerId: string) => void;
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
};

/** Browser tabs of this window, by viewer id. */
const views = new Map<string, BrowserView>();

export class BrowserView {
  readonly element = el('div', 'viewer browser');
  private readonly bar = el('div', 'viewer-bar browser-bar');
  private readonly backButton = iconButton('back', 'Back');
  private readonly forwardButton = iconButton('forward', 'Forward');
  private readonly reloadButton = iconButton('reload', 'Reload');
  private readonly address = el('input', 'browser-address');
  private readonly problem = el('span', 'browser-problem');
  private readonly slot = el('div', 'browser-slot');
  private readonly picture = el('img', 'browser-picture');
  private readonly empty = el('div', 'viewer-empty', 'Loading…');
  private viewer: ViewerState | null = null;
  private status: BrowserStatus | null = null;

  constructor(
    readonly viewerId: string,
    hooks: BrowserHooks,
  ) {
    const control = (op: 'back' | 'forward' | 'reload' | 'stop' | 'devtools') => senju.browserControl(viewerId, { op });
    this.backButton.addEventListener('click', () => control('back'));
    this.forwardButton.addEventListener('click', () => control('forward'));
    this.reloadButton.addEventListener('click', () => control(this.status?.loading ? 'stop' : 'reload'));
    this.address.type = 'text';
    this.address.spellcheck = false;
    this.address.placeholder = 'Address or search';
    this.address.setAttribute('aria-label', 'Address');
    this.address.addEventListener('focus', () => this.address.select());
    this.address.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const url = this.address.value.trim();
        if (url) senju.browserControl(viewerId, { op: 'navigate', url });
        this.focus();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.address.value = this.status?.url ?? this.viewer?.url ?? '';
        this.focus();
      }
    });
    const devtools = iconButton('code', 'Developer tools (F12)');
    devtools.addEventListener('click', () => control('devtools'));
    this.bar.append(this.backButton, this.forwardButton, this.reloadButton, this.address, this.problem, devtools);
    if (hooks.popOut) {
      const popOut = iconButton('popOut', 'Open in a window of its own');
      popOut.addEventListener('click', () => hooks.popOut?.(viewerId));
      this.bar.append(popOut);
    }
    if (hooks.dock) {
      const dock = iconButton('dock', 'Return to a tab');
      dock.addEventListener('click', () => hooks.dock?.(viewerId));
      this.bar.append(dock);
    }
    this.picture.hidden = true;
    this.picture.alt = '';
    this.slot.append(this.empty, this.picture);
    this.element.append(this.bar, this.slot);
    this.element.addEventListener('focusin', () => hooks.onFocus?.(viewerId));
    this.element.addEventListener('mousedown', () => hooks.onFocus?.(viewerId));
    resizes.observe(this.slot);
    views.set(viewerId, this);
    void senju.browserStatus(viewerId).then((status) => status && !this.status && this.setStatus(status));
  }

  dispose(): void {
    resizes.unobserve(this.slot);
    if (views.get(this.viewerId) === this) views.delete(this.viewerId);
    this.element.remove();
    scheduleSlots();
  }

  update(viewer: ViewerState): void {
    this.viewer = viewer;
    if (!this.status && document.activeElement !== this.address) this.address.value = viewer.url === 'about:blank' ? '' : (viewer.url ?? '');
    scheduleSlots();
  }

  setStatus(status: BrowserStatus): void {
    this.status = status;
    if (document.activeElement !== this.address) this.address.value = status.url === 'about:blank' ? '' : status.url;
    this.backButton.disabled = !status.canGoBack;
    this.forwardButton.disabled = !status.canGoForward;
    const icon = status.loading ? 'close' : 'reload';
    if (this.reloadButton.dataset.icon !== icon) {
      this.reloadButton.dataset.icon = icon;
      this.reloadButton.innerHTML = iconSvg(icon);
      const label = status.loading ? 'Stop' : 'Reload';
      this.reloadButton.title = label;
      this.reloadButton.setAttribute('aria-label', label);
    }
    this.bar.classList.toggle('loading', status.loading);
    this.problem.textContent = status.error ?? '';
    this.problem.title = status.error ?? '';
    this.problem.hidden = !status.error;
    this.empty.textContent = status.error ?? (status.loading ? 'Loading…' : '');
  }

  /** A picture of the page while something of the window is over it; null when the page is back. */
  setFrozen(image: string | null): void {
    if (image) this.picture.src = image;
    this.picture.hidden = !image;
  }

  focus(): void {
    senju.browserControl(this.viewerId, { op: 'focus' });
  }

  focusAddress(): void {
    if (!document.hasFocus()) senju.takeKeyboard();
    this.address.focus();
    this.address.select();
  }

  /** Where the page shows, or null when the tab is not in view. */
  slotRect(): DOMRect | null {
    if (!this.slot.isConnected || document.hidden) return null;
    if (!this.slot.checkVisibility({ visibilityProperty: true })) return null;
    const rect = this.slot.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 ? rect : null;
  }

  contains(node: Element): boolean {
    return node.contains(this.slot);
  }

  async showMenu(request: BrowserMenuRequest): Promise<void> {
    const control = (op: 'back' | 'forward' | 'reload' | 'copy' | 'paste' | 'cut' | 'selectAll' | 'devtools') => senju.browserControl(this.viewerId, { op });
    const items: MenuItem[] = [
      ...(request.link
        ? [
            { id: 'openLink', label: 'Open Link in a New Tab' },
            { id: 'externalLink', label: 'Open Link in the System Browser' },
            { id: 'copyLink', label: 'Copy Link Address' },
            { id: '-', label: '' },
          ]
        : []),
      ...(request.selection ? [{ id: 'copy', label: 'Copy' }] : []),
      ...(request.editable ? [{ id: 'cut', label: 'Cut', enabled: !!request.selection }, { id: 'paste', label: 'Paste' }, { id: 'selectAll', label: 'Select All' }] : []),
      ...(request.selection || request.editable ? [{ id: '-', label: '' }] : []),
      { id: 'back', label: 'Back', enabled: request.canGoBack },
      { id: 'forward', label: 'Forward', enabled: request.canGoForward },
      { id: 'reload', label: 'Reload' },
      { id: '-', label: '' },
      { id: 'external', label: 'Open Page in the System Browser' },
      { id: 'copyAddress', label: 'Copy Page Address' },
      { id: 'devtools', label: 'Inspect' },
    ];
    const choice = await showMenu(items, { x: request.x, y: request.y });
    if (choice === 'openLink' && request.link) senju.browserControl(this.viewerId, { op: 'openInTab', url: request.link });
    if (choice === 'externalLink' && request.link) senju.browserControl(this.viewerId, { op: 'external', url: request.link });
    if (choice === 'copyLink' && request.link) senju.browserControl(this.viewerId, { op: 'copyText', text: request.link });
    if (choice === 'copyAddress') senju.browserControl(this.viewerId, { op: 'copyText', text: this.status?.url ?? this.viewer?.url ?? '' });
    if (choice === 'external') senju.browserControl(this.viewerId, { op: 'external' });
    if (choice === 'copy' || choice === 'cut' || choice === 'paste' || choice === 'selectAll' || choice === 'back' || choice === 'forward' || choice === 'reload' || choice === 'devtools') control(choice);
  }
}

// --- where pages show ---

let reported = '';
let scheduled = false;
let dragging = false;
const resizes = new ResizeObserver(() => scheduleSlots());

/** Reports the slots of this window's browser tabs on the next frame. */
export function scheduleSlots(): void {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    reportSlots();
  });
}

function reportSlots(): void {
  const slots: Record<string, BrowserSlot> = {};
  const shown = [...views.values()].map((view) => ({ view, rect: view.slotRect() })).filter((s) => s.rect);
  // Whatever the window draws on top of its layout: menus, dialogs, popovers.
  const overlays = shown.length
    ? [...document.body.children]
        .filter((child) => child.tagName !== 'SCRIPT' && !shown.some((s) => s.view.contains(child)) && child.checkVisibility())
        .map((child) => child.getBoundingClientRect())
    : [];
  for (const { view, rect } of shown) {
    const r = rect as DOMRect;
    const covered = dragging || overlays.some((o) => o.width > 0 && o.height > 0 && o.left < r.right && o.right > r.left && o.top < r.bottom && o.bottom > r.top);
    slots[view.viewerId] = { x: r.left, y: r.top, width: r.width, height: r.height, covered };
  }
  const json = JSON.stringify(slots);
  if (json === reported) return;
  reported = json;
  senju.browserSlots(slots);
}

/** Starts following the layout, and routes what the main process says about pages to their tabs. */
export function watchBrowserSlots(handlers: {
  focused: (viewerId: string) => void;
  /** A shortcut of the app pressed in a page. */
  key: (viewerId: string, chord: { code: string; ctrl: boolean; shift: boolean; alt: boolean; meta: boolean }) => void;
}): void {
  new MutationObserver(() => {
    if (views.size) scheduleSlots();
  }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'class', 'style', 'open'] });
  window.addEventListener('resize', scheduleSlots);
  document.addEventListener('visibilitychange', scheduleSlots);
  window.addEventListener('dragstart', () => {
    dragging = true;
    scheduleSlots();
  }, true);
  const dropped = () => {
    dragging = false;
    scheduleSlots();
  };
  window.addEventListener('dragend', dropped, true);
  window.addEventListener('drop', dropped, true);
  // Layout can move without anything above noticing, as a sidebar's animation.
  setInterval(() => views.size && scheduleSlots(), 1000);
  senju.onBrowser({
    status: (id, status) => views.get(id)?.setStatus(status),
    frozen: (id, image) => views.get(id)?.setFrozen(image),
    focused: handlers.focused,
    key: handlers.key,
    address: (id) => views.get(id)?.focusAddress(),
    menu: (request) => void views.get(request.viewerId)?.showMenu(request),
  });
}
