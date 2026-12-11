// Launchers' "New Window": docks and menus start Senju again with
// NEW_WINDOW_ARG, which the running app takes as a request for a new window
// (`second-instance`). Linux packages declare the action in their desktop
// entry (package.json, install.sh); macOS gets it in the dock's menu and
// Windows in the taskbar's jump list.

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { app, Menu } from 'electron';
import { NEW_WINDOW_ARG, withNewWindowAction } from '../shared/desktop-entry';

export { NEW_WINDOW_ARG };

/** Adds "New Window" to the launchers of this platform. */
export function addNewWindowAction(newWindow: () => void): void {
  if (process.platform === 'darwin') {
    app.dock?.setMenu(Menu.buildFromTemplate([{ label: 'New Window', click: newWindow }]));
  } else if (process.platform === 'win32' && app.isPackaged) {
    app.setUserTasks([{ program: process.execPath, arguments: NEW_WINDOW_ARG, iconPath: process.execPath, iconIndex: 0, title: 'New Window', description: 'Open a new window of Senju' }]);
  } else if (process.platform === 'linux') {
    void upgradeDesktopEntry().catch(() => {});
  }
}

/**
 * The desktop entry install.sh wrote before it declared the action: without
 * it the dock's own "New Window" starts Senju again, which only shows the
 * window open already.
 */
async function upgradeDesktopEntry(): Promise<void> {
  const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  const file = path.join(dataHome, 'applications', 'senju.desktop');
  const text = await fs.readFile(file, 'utf8').catch(() => null);
  const updated = text === null ? null : withNewWindowAction(text);
  if (updated === null) return;
  await fs.writeFile(`${file}.tmp`, updated);
  await fs.rename(`${file}.tmp`, file);
}
