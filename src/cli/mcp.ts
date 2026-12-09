// A minimal MCP server (JSON-RPC 2.0, one message per line on stdin and
// stdout) with the tools that show files in Senju's viewers and drive its
// browser tabs. Claude Code starts it through Senju's plugin; any agent can
// start it as `senju mcp`.

import type { BrowserArgs, BrowserOp, BrowserResult } from '../shared/browser';

export interface ShowRequest {
  file?: string;
  content?: string;
  format?: string;
  name?: string;
  window?: boolean;
  id?: string;
}

/** What the daemon answers a show request with. */
export interface Shown {
  viewerId: string;
  updated?: boolean;
}

interface RpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const formatHelp =
  'markdown, json, yaml, html, csv, tsv, image, text, or a language to highlight such as typescript, python or diff; without it the extension tells';

const common = {
  name: { type: 'string', description: 'Tab name; the file name by default' },
  format: { type: 'string', description: `How to render it: ${formatHelp}` },
  window: { type: 'boolean', description: 'Open in a window of its own instead of a tab next to the terminal' },
  id: { type: 'string', description: 'The id of a tab shown before, to update it instead of opening another' },
};

const tab = { id: { type: 'string', description: 'The browser tab (an id from browser_open or browser_list); by default the one this terminal used last' } };
const element = {
  ref: { type: 'string', description: 'The element by its ref from browser_snapshot, like "e12"' },
  selector: { type: 'string', description: 'The element by a CSS selector, instead of a ref' },
};
const point = {
  x: { type: 'number', description: 'Instead of an element: a point in the viewport, in CSS pixels (from a screenshot)' },
  y: { type: 'number' },
};

/** Browser tools by name: the op each runs, and its arguments. */
const browserTools: Record<string, { op: BrowserOp; title: string; description: string; properties: Record<string, object>; required?: string[] }> = {
  browser_open: {
    op: 'open',
    title: 'Open a page in a Senju browser tab',
    description:
      "Opens a web page (or a local file, or localhost:PORT) in a Senju browser tab next to this terminal, where the user sees it, and waits for it to load. Reuses the tab this terminal used last unless new_tab is set. Use it to check a web app you are building, read documentation, or do something in a site for the user. The tab shares cookies with Senju's other browser tabs, so the user can sign in there for you.",
    properties: {
      url: { type: 'string', description: 'The address; "localhost:3000" and bare domains work' },
      new_tab: { type: 'boolean', description: 'Open another tab instead of reusing the last one' },
      name: { type: 'string', description: 'Tab name; the page title by default' },
      window: { type: 'boolean', description: 'Open in a window of its own' },
      ...tab,
    },
    required: ['url'],
  },
  browser_navigate: {
    op: 'navigate',
    title: 'Go to an address, back, forward or reload',
    description: 'Loads an address in the browser tab, or goes back, forward, or reloads.',
    properties: { url: { type: 'string' }, action: { type: 'string', enum: ['back', 'forward', 'reload'] }, ...tab },
  },
  browser_snapshot: {
    op: 'snapshot',
    title: 'Read the page',
    description:
      'Returns the page as text: headings, text, and every element you can act on with a ref like [e12], its role, name and state (values, checked, disabled, link targets). Take one before clicking or typing, and again after the page changes; refs from older snapshots may be gone.',
    properties: { selector: { type: 'string', description: 'Only the part of the page in this element' }, ...tab },
  },
  browser_screenshot: {
    op: 'screenshot',
    title: 'Take a screenshot of the page',
    description: 'A PNG of what the browser tab shows, of the whole page, or of one element. Use it to check layout and visuals; use browser_snapshot to read text and find elements.',
    properties: { full_page: { type: 'boolean', description: 'The whole page, not only what is in view' }, ...element, ...tab },
  },
  browser_click: {
    op: 'click',
    title: 'Click an element',
    description: 'Clicks an element with the real mouse, as a person would, after scrolling it into view; waits for a page it opens to load.',
    properties: { ...element, ...point, button: { type: 'string', enum: ['left', 'right', 'middle'] }, double: { type: 'boolean', description: 'Double-click' }, ...tab },
  },
  browser_hover: {
    op: 'hover',
    title: 'Move the mouse over an element',
    description: 'Moves the mouse over an element, for menus and tooltips that open on hover.',
    properties: { ...element, ...point, ...tab },
  },
  browser_type: {
    op: 'type',
    title: 'Type into a field',
    description: 'Types text into a field (replacing what it holds unless append is set) with real keyboard input; without an element, into the focused one.',
    properties: { text: { type: 'string' }, ...element, append: { type: 'boolean', description: 'Keep what the field holds' }, submit: { type: 'boolean', description: 'Press Enter afterwards' }, ...tab },
    required: ['text'],
  },
  browser_press: {
    op: 'press',
    title: 'Press keys',
    description: 'Presses keys in the page, like "Enter", "Escape", "Tab", "ArrowDown", "PageDown" or "Control+A"; several separated by spaces. With an element, focuses it first.',
    properties: { key: { type: 'string' }, ...element, ...tab },
    required: ['key'],
  },
  browser_select: {
    op: 'select',
    title: 'Choose an option of a select',
    description: 'Chooses an option of a <select> element by its value or label. For custom dropdowns, click them instead.',
    properties: { value: { type: 'string' }, ...element, ...tab },
    required: ['value'],
  },
  browser_scroll: {
    op: 'scroll',
    title: 'Scroll the page',
    description: 'Scrolls with the mouse wheel: the page, or the element under the ref (scrolled into view, or scrolled inside with dy).',
    properties: { dy: { type: 'number', description: 'Pixels down, negative for up; 600 by default' }, dx: { type: 'number' }, ...element, ...tab },
  },
  browser_wait: {
    op: 'wait',
    title: 'Wait for the page',
    description: 'Waits until text or an element shows on the page (or is gone), or without either until the page loaded.',
    properties: { text: { type: 'string' }, selector: { type: 'string' }, gone: { type: 'boolean', description: 'Wait until it is gone instead' }, timeout: { type: 'number', description: 'Seconds, 10 by default, at most 120' }, ...tab },
  },
  browser_eval: {
    op: 'eval',
    title: 'Run JavaScript in the page',
    description: 'Runs JavaScript in the page and returns the value of its last expression (awaited when a promise), as JSON.',
    properties: { script: { type: 'string' }, ...tab },
    required: ['script'],
  },
  browser_console: {
    op: 'console',
    title: "Read the page's console",
    description: "The page's console messages, errors and failed loads, numbered; pass since to get only newer ones.",
    properties: { since: { type: 'number', description: 'The number from a previous answer' }, ...tab },
  },
  browser_list: {
    op: 'list',
    title: 'List browser tabs',
    description: "Senju's open browser tabs with their ids, titles and addresses.",
    properties: {},
  },
  browser_close: {
    op: 'close',
    title: 'Close a browser tab',
    description: 'Closes the browser tab. Close tabs you opened only for yourself once done; leave those the user should see.',
    properties: { ...tab },
  },
};

export const tools = [
  {
    name: 'show_file',
    title: 'Show a file in Senju',
    description:
      'Shows a file to the user in a Senju tab next to this terminal, rendered by its format: Markdown, JSON and YAML as collapsible trees, HTML (scripts run, nothing loads from the network), CSV as a table, images, and source code with highlighting. The tab reloads whenever the file changes, so keep writing to the same file to update what the user sees, wherever the user moved the tab; showing the file again brings its tab to the front. Use it when the user asks to see, show, open or preview a file or a result; do not open files unasked.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'The file, absolute or relative to the working directory' }, ...common },
      required: ['path'],
    },
  },
  {
    name: 'show_content',
    title: 'Show content in Senju',
    description:
      'Shows text to the user in a Senju tab next to this terminal without writing a file: a report, a plan, a table, data or an HTML page, rendered by its format. Use it when the user asks to see or show a result; do not open tabs unasked. To update what you showed, call it again with the same name (or the id it returned): the tab is replaced wherever the user moved it.',
    inputSchema: {
      type: 'object',
      properties: { content: { type: 'string', description: 'What to show' }, ...common },
      required: ['content', 'format'],
    },
  },
  ...Object.entries(browserTools).map(([name, tool]) => ({
    name,
    title: tool.title,
    description: tool.description,
    inputSchema: { type: 'object', properties: tool.properties, ...(tool.required ? { required: tool.required } : {}) },
  })),
];

/** What the MCP server asks of Senju. */
export interface McpHost {
  show: (request: ShowRequest) => Promise<Shown>;
  browser: (op: BrowserOp, args: BrowserArgs, id?: string) => Promise<BrowserResult>;
}

/** Tool arguments, as the agent sends them, made into a browser op's. */
export function browserArgs(args: Record<string, unknown>): BrowserArgs {
  const out: Record<string, unknown> = {};
  const names: Record<string, string> = { new_tab: 'newTab', full_page: 'fullPage' };
  for (const [key, value] of Object.entries(args)) if (key !== 'id' && value !== null && value !== undefined) out[names[key] ?? key] = value;
  return out as BrowserArgs;
}

/**
 * Answers one message; null for notifications. `show` opens the viewer and
 * resolves to what the daemon answered, or throws with the reason it could not.
 */
export async function handleMcp(message: RpcMessage, host: McpHost, version: string): Promise<object | null> {
  const { id, method, params = {} } = message;
  if (id === undefined || id === null) return null;
  const result = (value: object) => ({ jsonrpc: '2.0', id, result: value });
  const error = (code: number, text: string) => ({ jsonrpc: '2.0', id, error: { code, message: text } });
  switch (method) {
    case 'initialize': {
      const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      return result({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'senju', version },
        instructions:
          'Shows files and content to the user in Senju tabs next to this terminal, and opens and drives browser tabs there. Show things only when the user asks to see something; use the browser when a task needs one.',
      });
    }
    case 'ping':
      return result({});
    case 'tools/list':
      return result({ tools });
    case 'tools/call': {
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      const text = (key: string) => (typeof args[key] === 'string' ? (args[key] as string) : undefined);
      const browserTool = typeof params.name === 'string' ? browserTools[params.name] : undefined;
      if (browserTool) {
        try {
          const done = await host.browser(browserTool.op, browserArgs(args), text('id'));
          const content: object[] = [{ type: 'text', text: done.id && browserTool.op === 'open' ? `Browser tab ${done.id}.\n${done.text}` : done.text }];
          if (done.image) content.push({ type: 'image', data: done.image, mimeType: 'image/png' });
          return result({ content });
        } catch (err) {
          return result({ content: [{ type: 'text', text: (err as Error).message }], isError: true });
        }
      }
      const request: ShowRequest = { format: text('format'), name: text('name'), window: args.window === true, id: text('id') };
      if (params.name === 'show_file') {
        if (!text('path')) return result({ content: [{ type: 'text', text: 'path is required' }], isError: true });
        request.file = text('path');
      } else if (params.name === 'show_content') {
        if (text('content') === undefined) return result({ content: [{ type: 'text', text: 'content is required' }], isError: true });
        request.content = text('content');
      } else {
        return error(-32602, `Unknown tool ${String(params.name)}`);
      }
      try {
        const shown = await host.show(request);
        const what = request.file ? `${request.file} is` : 'It is';
        const line = `${what} ${shown.updated ? 'updated in its' : 'shown in a'} Senju tab, id ${shown.viewerId}.`;
        return result({ content: [{ type: 'text', text: line }] });
      } catch (err) {
        return result({ content: [{ type: 'text', text: (err as Error).message }], isError: true });
      }
    }
    default:
      return error(-32601, `Method not found: ${String(method)}`);
  }
}
