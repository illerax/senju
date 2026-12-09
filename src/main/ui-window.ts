// A window of the app: a BaseWindow whose page (the UI) is a view filling it.
// Browser tabs (browsers.ts) add their pages as views of the same window:
// above the UI where a tab shows its page, below it when it does not, where
// the page keeps rendering, so an agent can still click in it and take
// screenshots while the user looks at something else.

import { BaseWindow, WebContentsView, type BaseWindowConstructorOptions, type WebContents } from 'electron';

export interface UiWindow {
  window: BaseWindow;
  /** The view showing the app's page. */
  view: WebContentsView;
  webContents: WebContents;
}

const byContents = new Map<WebContents, UiWindow>();

/** Creates a window showing a page of the app; it shows once the page is ready. */
export function createUiWindow(options: BaseWindowConstructorOptions, preload: string, background: string): UiWindow {
  const window = new BaseWindow({ ...options, show: false });
  const view = new WebContentsView({ webPreferences: { preload, contextIsolation: true, sandbox: true, nodeIntegration: false } });
  view.setBackgroundColor(background);
  window.contentView.addChildView(view);
  const fit = () => {
    if (window.isDestroyed()) return;
    const { width, height } = window.getContentBounds();
    view.setBounds({ x: 0, y: 0, width, height });
  };
  fit();
  window.on('resize', fit);
  window.on('maximize', fit);
  window.on('unmaximize', fit);
  window.on('enter-full-screen', fit);
  window.on('leave-full-screen', fit);
  const ui: UiWindow = { window, view, webContents: view.webContents };
  byContents.set(view.webContents, ui);
  view.webContents.once('did-finish-load', () => {
    if (!window.isDestroyed() && !window.isVisible()) window.show();
  });
  // The window takes the keyboard focus to its page, unless a browser tab's page has it.
  window.on('focus', () => {
    if (!window.isDestroyed() && !window.contentView.children.some((child) => child !== view && child instanceof WebContentsView && child.webContents.isFocused())) view.webContents.focus();
  });
  window.on('closed', () => {
    byContents.delete(view.webContents);
    // A view's page outlives its window unless closed.
    if (!view.webContents.isDestroyed()) view.webContents.close();
  });
  return ui;
}

/** The window whose app page is `contents`. */
export function uiWindowOf(contents: WebContents): UiWindow | null {
  return byContents.get(contents) ?? null;
}

/** Every window of the app, including viewer windows. */
export function uiWindows(): UiWindow[] {
  return [...byContents.values()].filter((ui) => !ui.window.isDestroyed());
}
