// Browser tabs: what agents ask of them through the `senju` command and its
// MCP server, and the pure helpers both sides share. The daemon keeps each
// tab's address (ViewerState.url); the page itself lives in the main process
// (src/main/browsers.ts), which carries out what agents ask.

/** What an agent can do with a browser tab. */
export const browserOps = [
  'open',
  'list',
  'close',
  'navigate',
  'snapshot',
  'screenshot',
  'click',
  'hover',
  'type',
  'press',
  'select',
  'scroll',
  'wait',
  'eval',
  'console',
] as const;
export type BrowserOp = (typeof browserOps)[number];

/** Ops the daemon answers itself; the others go to the window that has the page. */
export const daemonOps: readonly BrowserOp[] = ['open', 'list', 'close'];

export interface BrowserArgs {
  /** open, navigate: the address. */
  url?: string;
  /** navigate without a url. */
  action?: 'back' | 'forward' | 'reload';
  /** open: always a new tab, rather than the one this terminal used last. */
  newTab?: boolean;
  /** open: the tab's name. */
  name?: string;
  /** open: in a window of its own. */
  window?: boolean;
  /** An element: a ref from the last snapshot, like "e12"... */
  ref?: string;
  /** ...or a CSS selector. */
  selector?: string;
  /** click, hover, scroll: a point in the page's viewport, in CSS pixels. */
  x?: number;
  y?: number;
  /** click: which button, and a double click. */
  button?: 'left' | 'right' | 'middle';
  double?: boolean;
  /** type: the text; wait: text to wait for. */
  text?: string;
  /** type: keep what the field holds rather than replacing it. */
  append?: boolean;
  /** type: press Enter after the text. */
  submit?: boolean;
  /** press: a key, with modifiers, like "Enter" or "Control+A". */
  key?: string;
  /** select: the option, by value or label. */
  value?: string;
  /** scroll: pixels down (negative: up) and right. */
  dy?: number;
  dx?: number;
  /** wait: until the text or selector is gone instead. */
  gone?: boolean;
  /** wait: seconds at most. */
  timeout?: number;
  /** eval: JavaScript run in the page; the value of its last expression is the result. */
  script?: string;
  /** screenshot: the whole page rather than what is in view. */
  fullPage?: boolean;
  /** console: entries after this number (from a previous answer). */
  since?: number;
}

/** What a browser op answers: text for the agent, and a PNG for screenshots. */
export interface BrowserResult {
  text: string;
  /** Base64 PNG. */
  image?: string;
  /** The tab the op was on. */
  id?: string;
}

/** Where a browser tab's page shows in a window, in CSS pixels of that window's page. */
export interface BrowserSlot {
  x: number;
  y: number;
  width: number;
  height: number;
  /** Something of the window's own (a menu, a dialog, a dragged tab) is over it. */
  covered: boolean;
}

/** What a window shows of a browser tab's page beside the page itself. */
export interface BrowserStatus {
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  /** Why the page did not load. */
  error?: string;
}

/** What the user can do with a page from its tab. */
export type BrowserControl =
  | { op: 'navigate'; url: string }
  | { op: 'back' | 'forward' | 'reload' | 'stop' | 'devtools' | 'focus' | 'copy' | 'paste' | 'cut' | 'selectAll' }
  | { op: 'copyText'; text: string }
  | { op: 'openInTab'; url: string }
  | { op: 'external'; url?: string };

/** A page's context menu, opened by the window showing it. */
export interface BrowserMenuRequest {
  viewerId: string;
  /** In CSS pixels of the window's page. */
  x: number;
  y: number;
  link?: string;
  selection?: string;
  editable: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
}

/** Schemes a browser tab loads itself; others go to the system. */
export const PAGE_SCHEMES = ['http:', 'https:', 'file:', 'about:', 'data:', 'blob:'];

/**
 * An address typed or sent by an agent, made loadable: "localhost:3000" and
 * "example.com/path" get a scheme, a path becomes a file address, and
 * anything else is searched for.
 */
export function normalizeUrl(input: string, platform: string): string {
  const text = input.trim();
  if (!text) return 'about:blank';
  if (platform === 'win32' ? /^[a-z]:[\\/]/i.test(text) || text.startsWith('\\\\') : text.startsWith('/')) {
    const path = text.replace(/\\/g, '/');
    return `file://${path.startsWith('/') ? '' : '/'}${encodeURI(path).replace(/#/g, '%23').replace(/\?/g, '%3F')}`;
  }
  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?([/?#]|$)/i.test(text)) return `http://${text}`;
  if (/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^[^/:]+:\d+([/?#]|$)/.test(text)) return text;
  if (/^\d{1,3}(\.\d{1,3}){3}(:\d+)?([/?#]|$)/.test(text)) return `http://${text}`;
  if (!/\s/.test(text) && /^[^/?#]+\.[a-z]{2,}(:\d+)?([/?#]|$)/i.test(text)) return `https://${text}`;
  if (!/\s/.test(text) && /^[^/?#.]+:\d+([/?#]|$)/.test(text)) return `http://${text}`;
  return `https://duckduckgo.com/?q=${encodeURIComponent(text)}`;
}

/** A key for CDP's Input.dispatchKeyEvent. */
export interface KeyPress {
  key: string;
  code: string;
  keyCode: number;
  /** Alt 1, Ctrl 2, Meta 4, Shift 8. */
  modifiers: number;
  /** What the key types, when it types something. */
  text?: string;
}

const namedKeys: Record<string, [key: string, code: string, keyCode: number, text?: string]> = {
  enter: ['Enter', 'Enter', 13, '\r'],
  return: ['Enter', 'Enter', 13, '\r'],
  tab: ['Tab', 'Tab', 9],
  escape: ['Escape', 'Escape', 27],
  esc: ['Escape', 'Escape', 27],
  backspace: ['Backspace', 'Backspace', 8],
  delete: ['Delete', 'Delete', 46],
  space: [' ', 'Space', 32, ' '],
  arrowup: ['ArrowUp', 'ArrowUp', 38],
  arrowdown: ['ArrowDown', 'ArrowDown', 40],
  arrowleft: ['ArrowLeft', 'ArrowLeft', 37],
  arrowright: ['ArrowRight', 'ArrowRight', 39],
  up: ['ArrowUp', 'ArrowUp', 38],
  down: ['ArrowDown', 'ArrowDown', 40],
  left: ['ArrowLeft', 'ArrowLeft', 37],
  right: ['ArrowRight', 'ArrowRight', 39],
  home: ['Home', 'Home', 36],
  end: ['End', 'End', 35],
  pageup: ['PageUp', 'PageUp', 33],
  pagedown: ['PageDown', 'PageDown', 34],
  insert: ['Insert', 'Insert', 45],
};

const modifierBits: Record<string, number> = { alt: 1, option: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, command: 4, shift: 8 };

/** Parses "Enter", "Control+A" or "Shift+Tab"; null for a key it does not know. */
export function parseKey(spec: string): KeyPress | null {
  const parts = spec.split('+').map((p) => p.trim());
  // "Control++" means the plus key.
  if (spec.endsWith('++')) parts.splice(-2, 2, '+');
  const name = parts.pop();
  if (!name) return null;
  let modifiers = 0;
  for (const part of parts) {
    const bit = modifierBits[part.toLowerCase()];
    if (!bit) return null;
    modifiers |= bit;
  }
  const shift = (modifiers & 8) !== 0;
  const types = (modifiers & ~8) === 0;
  const named = namedKeys[name.toLowerCase()];
  if (named) {
    const [key, code, keyCode, text] = named;
    return { key, code, keyCode, modifiers, text: types ? text : undefined };
  }
  const fn = /^f([1-9]|1[0-2])$/i.exec(name);
  if (fn) return { key: `F${fn[1]}`, code: `F${fn[1]}`, keyCode: 111 + Number(fn[1]), modifiers };
  if (name.length !== 1) return null;
  if (/[a-z]/i.test(name)) {
    const key = shift ? name.toUpperCase() : name.toLowerCase();
    return { key, code: `Key${name.toUpperCase()}`, keyCode: name.toUpperCase().charCodeAt(0), modifiers, text: types ? key : undefined };
  }
  if (/[0-9]/.test(name)) return { key: name, code: `Digit${name}`, keyCode: name.charCodeAt(0), modifiers, text: types ? name : undefined };
  return { key: name, code: '', keyCode: 0, modifiers, text: types ? name : undefined };
}
