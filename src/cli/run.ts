// The `senju` command in Senju's terminals (src/daemon/senju-command.ts):
// shows files and content in a viewer next to the terminal it runs in, and
// serves the same as an MCP server for agents. The app itself runs it too
// (src/main/main.ts), as the installed `senju` may come first in a PATH.

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import { PROTOCOL_VERSION, type ClientMessage, type DaemonMessage } from '../shared/protocol';
import { handleMcp, type Shown, type ShowRequest } from './mcp';
import { browserOps, type BrowserArgs, type BrowserOp, type BrowserResult } from '../shared/browser';

declare const __SENJU_VERSION__: string;

const usage = `Usage:
  senju open FILE...            show files in a tab next to this terminal
  senju show [FILE]             show what is piped in (or a file)
  senju browser OP [ARGS]       open and drive a browser tab (senju browser help)
  senju mcp                     run the MCP server with the same tools

Options:
  --format, -f FORMAT   markdown, json, yaml, html, csv, image, text, or a language
                        such as python; by default the file's extension tells
  --name, -n NAME       the tab's name
  --window, -w          open in a window of its own

The tab reloads whenever the file changes. Content shown again under the same
name replaces the tab's, wherever it was moved.
`;

const browserUsage = `Usage: senju browser OP [ARGS] [--id TAB]

  open URL [--new] [--name NAME] [--window]   open a page next to this terminal
  navigate URL | back | forward | reload
  snapshot [SELECTOR]                         the page as text, with refs like e12
  screenshot [FILE] [--full] [--ref REF | --selector CSS]
  click REF|CSS [--double] [--button right]   or --x X --y Y
  hover REF|CSS
  type TEXT [--ref REF | --selector CSS] [--append] [--submit]
  press KEY [--ref REF]                       e.g. Enter, Escape, Control+A
  select VALUE --ref REF
  scroll [PIXELS] [--ref REF]                 down; negative for up
  wait [--text TEXT | --selector CSS] [--gone] [--timeout SECONDS]
  eval SCRIPT                                 run JavaScript in the page ('-' reads stdin)
  console [--since N]                         the page's console messages
  list                                        open browser tabs
  close

Ops go to the tab this terminal used last, or the one --id names.
`;

/** Sends one request to the daemon over its socket; resolves to the answer `accept` takes. */
function request<T>(msg: ClientMessage, accept: (reply: DaemonMessage) => T | undefined, timeoutMs = 10_000): Promise<T> {
  const socket = process.env.SENJU_SOCKET;
  if (!socket) return Promise.reject(new Error('senju works in terminals of Senju only.'));
  return new Promise((resolve, reject) => {
    const connection = net.connect(socket);
    const timer = setTimeout(() => finish(new Error('Senju did not answer.')), timeoutMs);
    let buffer = '';
    const finish = (result: Error | { value: T }) => {
      clearTimeout(timer);
      connection.destroy();
      if (result instanceof Error) reject(result);
      else resolve(result.value);
    };
    connection.setEncoding('utf8');
    connection.on('connect', () => connection.write(`${JSON.stringify(msg)}\n`));
    connection.on('error', (err) => finish(new Error(`Cannot reach Senju: ${err.message}`)));
    connection.on('data', (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let reply: DaemonMessage;
        try {
          reply = JSON.parse(line);
        } catch {
          continue;
        }
        if (reply.type === 'error') finish(new Error(reply.message));
        const value = accept(reply);
        if (value !== undefined) finish({ value });
      }
    });
  });
}

/** Sends one show request to the daemon; resolves to the viewer shown. */
function show(asked: ShowRequest): Promise<Shown> {
  const terminalId = process.env.SENJU_TERMINAL_ID;
  if (!process.env.SENJU_SOCKET || !terminalId) return Promise.reject(new Error('senju works in terminals of Senju only.'));
  let file = asked.file;
  if (file !== undefined) {
    file = path.resolve(file);
    if (!fs.existsSync(file)) return Promise.reject(new Error(`${file} does not exist.`));
    if (!fs.statSync(file).isFile()) return Promise.reject(new Error(`${file} is not a file.`));
  }
  const msg: ClientMessage = { type: 'show', protocol: PROTOCOL_VERSION, terminalId, ...asked, file };
  return request(msg, (reply) => (reply.type === 'shown' ? { viewerId: reply.viewerId, updated: reply.updated } : undefined));
}

/** Sends a browser op to the daemon; resolves to what it did. */
function browser(op: BrowserOp, args: BrowserArgs, id?: string): Promise<BrowserResult> {
  const terminalId = process.env.SENJU_TERMINAL_ID;
  if (!process.env.SENJU_SOCKET || !terminalId) return Promise.reject(new Error('senju works in terminals of Senju only.'));
  // A file to open in the browser is named from where the command runs.
  if ((op === 'open' || op === 'navigate') && args.url && !/^[a-z][a-z0-9+.-]*:/i.test(args.url) && /^\.{0,2}[\\/]/.test(args.url)) args = { ...args, url: path.resolve(args.url) };
  const wait = op === 'wait' ? Math.min(Math.max(Number(args.timeout) || 10, 1), 120) : 60;
  const msg: ClientMessage = { type: 'browser', protocol: PROTOCOL_VERSION, terminalId, op, args, id };
  return request(msg, (reply) => (reply.type === 'browserResult' ? reply.result : undefined), (wait + 40) * 1000).catch((err: Error) => {
    // A daemon from before browser tabs never answers.
    if (err.message === 'Senju did not answer.') throw new Error("Senju did not answer. If Senju was updated, restart its background service from the window's banner.");
    throw err;
  });
}

function parse(args: string[]): { options: Omit<ShowRequest, 'file' | 'content'>; files: string[] } {
  const options: Omit<ShowRequest, 'file' | 'content'> = {};
  const files: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const value = () => {
      const next = args[++i];
      if (next === undefined) throw new Error(`${arg} needs a value.`);
      return next;
    };
    if (arg === '--') {
      files.push(...args.slice(i + 1));
      break;
    }
    if (arg === '--format' || arg === '-f') options.format = value();
    else if (arg === '--name' || arg === '-n') options.name = value();
    else if (arg === '--window' || arg === '-w') options.window = true;
    else if (arg.startsWith('--format=')) options.format = arg.slice(9);
    else if (arg.startsWith('--name=')) options.name = arg.slice(7);
    else if (arg.startsWith('-') && arg !== '-') throw new Error(`Unknown option ${arg}.`);
    else files.push(arg);
  }
  return { options, files };
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function serveMcp(): void {
  const lines = readline.createInterface({ input: process.stdin });
  const reply = (message: object) => process.stdout.write(`${JSON.stringify(message)}\n`);
  lines.on('line', (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      reply({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const shown = (request: ShowRequest) => show({ ...request, file: request.file && path.resolve(request.file) });
    void handleMcp(message, { show: shown, browser }, __SENJU_VERSION__).then((answer) => answer && reply(answer));
  });
  lines.on('close', () => process.exit(0));
}

/**
 * Whether the app was started as the `senju` command rather than to open its
 * windows: in a terminal of Senju, or as an MCP server, which an agent may
 * start anywhere and which then says that it works in Senju only.
 */
export function isCommand(args: string[]): boolean {
  if (args[0] === 'mcp') return true;
  return !!process.env.SENJU_TERMINAL_ID && ['open', 'show', 'browser', 'help', '--help', '-h'].includes(args[0]);
}

/** Runs the command; resolves to its exit code, or never for `mcp`, which exits when its input ends. */
export async function run(args: string[]): Promise<number> {
  try {
    await command(args);
    return 0;
  } catch (err) {
    process.stderr.write(`senju: ${(err as Error).message}\n`);
    return 1;
  }
}

async function command(args: string[]): Promise<void> {
  const [name, ...rest] = args;
  if (name === 'mcp') {
    serveMcp();
    return new Promise(() => {});
  }
  if (!name || name === 'help' || name === '--help' || name === '-h') {
    process.stdout.write(usage);
    return;
  }
  if (name === 'browser') return browserCommand(rest);
  if (name !== 'open' && name !== 'show') throw new Error(`Unknown command ${name}.\n\n${usage}`);
  const { options, files } = parse(rest);
  if (name === 'show' && (files.length === 0 || files[0] === '-')) {
    if (process.stdin.isTTY) throw new Error('Pipe something into senju show, e.g. cat report.md | senju show -f markdown');
    await show({ ...options, content: await readStdin() });
    return;
  }
  if (files.length === 0) throw new Error(`Name a file to open.\n\n${usage}`);
  for (const file of files) await show({ ...options, file });
}

/** `senju browser OP ...`: prints what the op did; a screenshot goes to a file. */
async function browserCommand(args: string[]): Promise<void> {
  const [op, ...rest] = args;
  if (!op || op === 'help' || op === '--help' || op === '-h') {
    process.stdout.write(browserUsage);
    return;
  }
  if (!browserOps.includes(op as BrowserOp)) throw new Error(`Unknown browser op ${op}.\n\n${browserUsage}`);
  const flags: Record<string, string | true> = {};
  const words: string[] = [];
  const valued = ['id', 'name', 'ref', 'selector', 'button', 'text', 'timeout', 'since', 'x', 'y', 'key', 'value'];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--') {
      words.push(...rest.slice(i + 1));
      break;
    }
    const flag = /^--([a-z-]+)(?:=(.*))?$/.exec(arg);
    if (!flag) {
      words.push(arg);
      continue;
    }
    const key = flag[1];
    if (flag[2] !== undefined) flags[key] = flag[2];
    else if (valued.includes(key)) {
      const next = rest[++i];
      if (next === undefined) throw new Error(`--${key} needs a value.`);
      flags[key] = next;
    } else flags[key] = true;
  }
  const text = (key: string) => (typeof flags[key] === 'string' ? (flags[key] as string) : undefined);
  const num = (key: string) => (text(key) !== undefined && Number.isFinite(Number(text(key))) ? Number(text(key)) : undefined);
  const target = (word: string | undefined): BrowserArgs => (word === undefined ? {} : /^e\d+$/.test(word) ? { ref: word } : { selector: word });
  const element: BrowserArgs = { ref: text('ref'), selector: text('selector') };
  const [first] = words;
  let a: BrowserArgs;
  switch (op as BrowserOp) {
    case 'open':
      a = { url: first, newTab: flags.new === true, name: text('name'), window: flags.window === true };
      break;
    case 'navigate':
      a = first === 'back' || first === 'forward' || first === 'reload' ? { action: first } : { url: first };
      break;
    case 'snapshot':
      a = { selector: first ?? text('selector') };
      break;
    case 'screenshot':
      a = { ...element, fullPage: flags.full === true };
      break;
    case 'click':
    case 'hover':
      a = { ...element, ...target(first), x: num('x'), y: num('y'), double: flags.double === true, button: text('button') as BrowserArgs['button'] };
      break;
    case 'type':
      a = { ...element, text: first ?? text('text'), append: flags.append === true, submit: flags.submit === true };
      break;
    case 'press':
      a = { ...element, key: words.join(' ') || text('key') };
      break;
    case 'select':
      a = { ...element, value: first ?? text('value') };
      break;
    case 'scroll':
      a = { ...element, dy: first !== undefined ? Number(first) : undefined };
      break;
    case 'wait':
      a = { text: text('text') ?? first, selector: text('selector'), gone: flags.gone === true, timeout: num('timeout') };
      break;
    case 'eval':
      a = { script: first === '-' || (first === undefined && !process.stdin.isTTY) ? await readStdin() : words.join(' ') };
      break;
    case 'console':
      a = { since: num('since') };
      break;
    default:
      a = {};
  }
  const result = await browser(op as BrowserOp, a, text('id'));
  if (result.image) {
    const file = path.resolve(op === 'screenshot' && first ? first : `screenshot-${new Date().toISOString().replace(/[:.]/g, '-')}.png`);
    fs.writeFileSync(file, Buffer.from(result.image, 'base64'));
    process.stdout.write(`${file}\n`);
  }
  process.stdout.write(`${result.text}\n`);
}
