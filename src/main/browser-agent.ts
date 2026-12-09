// What agents do with a browser tab's page (browsers.ts runs it): real mouse
// and keyboard input through the DevTools protocol, so pages react as to a
// person, and a text outline of the page with refs to act on.

import type { WebContents } from 'electron';
import { normalizeUrl, parseKey, type BrowserArgs, type BrowserOp, type BrowserResult } from '../shared/browser';
import { findScript, focusScript, locateScript, pageCall, scrollScript, selectScript, snapshotScript } from './browser-scripts';

/** What an op needs of the tab. */
export interface AgentPage {
  webContents: WebContents;
  /** Console messages, numbered from 1. */
  logs: { n: number; text: string }[];
  /** Makes the page render while its tab is out of view; resolves once it does. */
  wake: () => Promise<void>;
}

const SNAPSHOT_CHARS = 40_000;
const RESULT_CHARS = 50_000;
/** Claude reads images up to this width without scaling them down itself. */
const IMAGE_WIDTH = 1568;
const IMAGE_SIDE = 7900;

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([promise, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${what} took too long.`)), ms))]);
}

const cut = (text: string, max = RESULT_CHARS) => (text.length > max ? `${text.slice(0, max)}\n… cut at ${max} characters` : text);

/** Sends a DevTools protocol command, attaching to the page first. */
async function cdp<T = Record<string, unknown>>(wc: WebContents, method: string, params: Record<string, unknown> = {}): Promise<T> {
  if (!wc.debugger.isAttached()) {
    wc.debugger.attach('1.3');
    // Pages under the window's own page still act as focused, so typing reaches their fields.
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  }
  return withTimeout(wc.debugger.sendCommand(method, params) as Promise<T>, 15_000, method);
}

async function evaluate<T>(wc: WebContents, code: string): Promise<T> {
  return withTimeout(wc.executeJavaScript(code, true) as Promise<T>, 15_000, 'The page script');
}

/** Waits while the page loads, up to `ms`. */
async function settle(wc: WebContents, ms = 15_000): Promise<void> {
  if (!wc.isLoading()) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      wc.off('did-stop-loading', done);
      resolve();
    }
    wc.on('did-stop-loading', done);
  });
}

function summary(wc: WebContents): string {
  return `Page: ${wc.getTitle() || '(no title)'}\nURL: ${wc.getURL()}${wc.isLoading() ? '\n(still loading)' : ''}`;
}

/** After input that may start a navigation: let it start, then wait for it. */
async function afterInput(wc: WebContents): Promise<void> {
  await delay(150);
  await settle(wc, 10_000);
}

async function point(wc: WebContents, args: BrowserArgs): Promise<{ x: number; y: number; label: string; covered?: string }> {
  if (typeof args.x === 'number' && typeof args.y === 'number') return { x: args.x, y: args.y, label: `(${args.x}, ${args.y})` };
  if (!args.ref && !args.selector) throw new Error('Name the element by ref (from browser_snapshot) or selector, or give x and y.');
  const found = await evaluate<ReturnType<typeof locateScript>>(wc, pageCall(locateScript, { ref: args.ref, selector: args.selector }));
  if ('error' in found) throw new Error(found.error);
  // Scrolling it into view may move things that are still settling.
  await delay(50);
  return found;
}

async function mouse(wc: WebContents, type: string, x: number, y: number, extra: Record<string, unknown> = {}): Promise<void> {
  await cdp(wc, 'Input.dispatchMouseEvent', { type, x, y, ...extra });
}

async function pressKey(wc: WebContents, spec: string): Promise<void> {
  const key = parseKey(spec);
  if (!key) throw new Error(`Unknown key ${JSON.stringify(spec)}: use names like Enter, Tab, Escape, ArrowDown, PageDown, F5, a letter, or Control+A.`);
  const common = { key: key.key, code: key.code, windowsVirtualKeyCode: key.keyCode, nativeVirtualKeyCode: key.keyCode, modifiers: key.modifiers };
  await cdp(wc, 'Input.dispatchKeyEvent', { type: key.text ? 'keyDown' : 'rawKeyDown', text: key.text, unmodifiedText: key.text, ...common });
  await cdp(wc, 'Input.dispatchKeyEvent', { type: 'keyUp', ...common });
}

/** A PNG scaled down to what an agent can read. */
function encode(image: Electron.NativeImage): { data: string; width: number; height: number } {
  let { width, height } = image.getSize();
  const scale = Math.min(1, IMAGE_WIDTH / width, IMAGE_SIDE / height);
  if (scale < 1) {
    width = Math.max(1, Math.round(width * scale));
    height = Math.max(1, Math.round(height * scale));
    image = image.resize({ width, height, quality: 'good' });
  }
  return { data: image.toPNG().toString('base64'), width, height };
}

async function screenshot(page: AgentPage, args: BrowserArgs): Promise<BrowserResult> {
  const wc = page.webContents;
  let image: Electron.NativeImage;
  if (args.ref || args.selector) {
    const found = await evaluate<ReturnType<typeof locateScript>>(wc, pageCall(locateScript, { ref: args.ref, selector: args.selector }));
    if ('error' in found) throw new Error(found.error);
    await delay(100);
    const zoom = wc.getZoomFactor();
    const rect = { x: Math.max(0, Math.floor(found.left * zoom)), y: Math.max(0, Math.floor(found.top * zoom)), width: Math.ceil(found.width * zoom), height: Math.ceil(found.height * zoom) };
    if (rect.width < 1 || rect.height < 1) throw new Error(`${found.label} has no size to take a picture of.`);
    image = await withTimeout(wc.capturePage(rect, { stayHidden: true }), 15_000, 'The screenshot');
  } else if (args.fullPage) {
    const metrics = await cdp<{ cssContentSize: { width: number; height: number } }>(wc, 'Page.getLayoutMetrics');
    const width = Math.ceil(metrics.cssContentSize.width);
    const height = Math.min(Math.ceil(metrics.cssContentSize.height), 16_000);
    const shot = await cdp<{ data: string }>(wc, 'Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width, height, scale: 1 } });
    const { nativeImage } = await import('electron');
    image = nativeImage.createFromBuffer(Buffer.from(shot.data, 'base64'));
  } else {
    image = await withTimeout(wc.capturePage(undefined, { stayHidden: true }), 15_000, 'The screenshot');
  }
  if (image.isEmpty()) throw new Error('The page has nothing to show yet.');
  const png = encode(image);
  return { text: `Screenshot (${png.width}×${png.height}).\n${summary(wc)}`, image: png.data };
}

/** Carries out one op on a page. */
export async function runOp(page: AgentPage, op: BrowserOp, args: BrowserArgs, platform: string): Promise<BrowserResult> {
  const wc = page.webContents;
  await page.wake();
  if (op !== 'navigate' && op !== 'console') await settle(wc);
  switch (op) {
    case 'navigate': {
      if (args.url) {
        const url = normalizeUrl(args.url, platform);
        await wc.loadURL(url).catch((err: Error & { code?: string; errno?: number }) => {
          // A navigation the page replaced by another (a redirect done by script, say) is no failure.
          if (err.errno === -3 || err.code === 'ERR_ABORTED') return;
          throw new Error(`Could not load ${url}: ${err.code ?? err.message}`);
        });
      } else if (args.action === 'back' || args.action === 'forward') {
        const history = wc.navigationHistory;
        if (args.action === 'back' ? !history.canGoBack() : !history.canGoForward()) throw new Error(`There is no page to go ${args.action} to.`);
        if (args.action === 'back') history.goBack();
        else history.goForward();
        await afterInput(wc);
      } else if (args.action === 'reload') {
        wc.reload();
        await afterInput(wc);
      } else {
        throw new Error('Give a url, or an action: back, forward or reload.');
      }
      await settle(wc);
      return { text: summary(wc) };
    }
    case 'wait': {
      const seconds = Math.min(Math.max(Number(args.timeout) || 10, 0.1), 120);
      if (!args.text && !args.selector) {
        await settle(wc, seconds * 1000);
        return { text: summary(wc) };
      }
      const what = args.selector ? `an element matching ${args.selector}` : JSON.stringify(args.text);
      const end = Date.now() + seconds * 1000;
      for (;;) {
        const found = await evaluate<boolean>(wc, pageCall(findScript, { text: args.text, selector: args.selector })).catch(() => false);
        if (found !== !!args.gone) return { text: `${args.gone ? 'Gone' : 'Found'}: ${what}.\n${summary(wc)}` };
        if (Date.now() > end) throw new Error(`After ${seconds} s the page still ${args.gone ? 'shows' : 'does not show'} ${what}.`);
        await delay(250);
      }
    }
    case 'snapshot': {
      const outline = await evaluate<string>(wc, pageCall(snapshotScript, { selector: args.selector, max: SNAPSHOT_CHARS }));
      return { text: `${summary(wc)}\n\n${outline}` };
    }
    case 'screenshot':
      return screenshot(page, args);
    case 'click':
    case 'hover': {
      const target = await point(wc, args);
      await mouse(wc, 'mouseMoved', target.x, target.y);
      if (op === 'hover') {
        await delay(150);
        return { text: `Moved the mouse over ${target.label}.\n${summary(wc)}` };
      }
      const button = args.button ?? 'left';
      const buttons = { left: 1, right: 2, middle: 4 }[button] ?? 1;
      for (let clickCount = 1; clickCount <= (args.double ? 2 : 1); clickCount++) {
        await mouse(wc, 'mousePressed', target.x, target.y, { button, buttons, clickCount });
        await mouse(wc, 'mouseReleased', target.x, target.y, { button, buttons: 0, clickCount });
      }
      await afterInput(wc);
      const covered = target.covered ? ` Note: ${target.covered} was over it and got the click.` : '';
      return { text: `${args.double ? 'Double-clicked' : 'Clicked'} ${target.label}.${covered}\n${summary(wc)}` };
    }
    case 'type': {
      if (typeof args.text !== 'string') throw new Error('Give the text to type.');
      const field = await evaluate<ReturnType<typeof focusScript>>(wc, pageCall(focusScript, { ref: args.ref, selector: args.selector, append: args.append }));
      if ('error' in field) throw new Error(field.error);
      if (args.text) await cdp(wc, 'Input.insertText', { text: args.text });
      else if (!args.append) await pressKey(wc, 'Delete');
      if (args.submit) {
        await pressKey(wc, 'Enter');
        await afterInput(wc);
      }
      return { text: `Typed into ${field.label}${args.submit ? ' and pressed Enter' : ''}.\n${summary(wc)}` };
    }
    case 'press': {
      if (!args.key) throw new Error('Name the key, like Enter or Control+A.');
      if (args.ref || args.selector) {
        const field = await evaluate<ReturnType<typeof focusScript>>(wc, pageCall(focusScript, { ref: args.ref, selector: args.selector, append: true }));
        if ('error' in field) throw new Error(field.error);
      }
      for (const key of args.key.split(/\s+/).filter(Boolean)) await pressKey(wc, key);
      await afterInput(wc);
      return { text: `Pressed ${args.key}.\n${summary(wc)}` };
    }
    case 'select': {
      if (typeof args.value !== 'string') throw new Error('Give the option to choose, by its value or label.');
      const chosen = await evaluate<ReturnType<typeof selectScript>>(wc, pageCall(selectScript, { ref: args.ref, selector: args.selector, value: args.value }));
      if ('error' in chosen) throw new Error(chosen.error);
      await afterInput(wc);
      return { text: `${chosen.text}.\n${summary(wc)}` };
    }
    case 'scroll': {
      let x: number;
      let y: number;
      if (args.ref || args.selector) ({ x, y } = await point(wc, args));
      else if (typeof args.x === 'number' && typeof args.y === 'number') ({ x, y } = args as { x: number; y: number });
      else [x, y] = await evaluate<[number, number]>(wc, '[innerWidth / 2, innerHeight / 2]');
      const dy = typeof args.dy === 'number' ? args.dy : args.ref || args.selector ? 0 : 600;
      const dx = typeof args.dx === 'number' ? args.dx : 0;
      if (dx || dy) await mouse(wc, 'mouseWheel', x, y, { deltaX: dx, deltaY: dy });
      await delay(300);
      const at = await evaluate<ReturnType<typeof scrollScript>>(wc, pageCall(scrollScript, undefined as never));
      return { text: `Scrolled to ${at.y} of ${Math.max(0, at.height - at.viewport)} (the page is ${at.height} px tall, ${at.viewport} px in view).\n${summary(wc)}` };
    }
    case 'eval': {
      if (!args.script) throw new Error('Give the script to run.');
      const answer = await cdp<{ result: { type: string; value?: unknown; description?: string }; exceptionDetails?: { text: string; exception?: { description?: string } } }>(wc, 'Runtime.evaluate', {
        expression: args.script,
        awaitPromise: true,
        returnByValue: true,
        replMode: true,
        userGesture: true,
      });
      if (answer.exceptionDetails) throw new Error(answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text);
      const { result } = answer;
      const text = result.type === 'undefined' ? 'undefined' : 'value' in result ? (typeof result.value === 'string' ? result.value : JSON.stringify(result.value, null, 2)) : (result.description ?? result.type);
      return { text: cut(text ?? 'null') };
    }
    case 'console': {
      const since = Number(args.since) || 0;
      const entries = page.logs.filter((e) => e.n > since);
      const last = page.logs.at(-1)?.n ?? since;
      if (!entries.length) return { text: `No console messages${since ? ` after ${since}` : ''}. Next: since=${last}` };
      return { text: `${cut(entries.map((e) => `${e.n}. ${e.text}`).join('\n'))}\nNext: since=${last}` };
    }
    default:
      throw new Error(`${op} is not something a page does.`);
  }
}
