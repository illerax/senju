import { describe, expect, it } from 'vitest';
import { normalizeUrl, parseKey } from '../src/shared/browser';
import { browserArgs, handleMcp, tools } from '../src/cli/mcp';
import { viewerLabel } from '../src/shared/viewer';
import { applyAction, shownBefore } from '../src/daemon/workspace';
import type { AppState, PaneNode } from '../src/shared/types';

function stateWith(viewers: AppState['viewers'] = {}): AppState {
  const pane: PaneNode = { type: 'pane', id: 'p1', tabs: ['t1', ...Object.keys(viewers)], activeTab: 't1' };
  return {
    version: 1,
    groups: [{ id: 'g1', name: 'G', cwd: '/w', workspaces: [{ id: 'w1', name: 'W', root: pane, focusedPaneId: 'p1' }], collapsed: false, windowId: 'win' }],
    windows: [{ id: 'win', activeWorkspaceId: 'w1', ui: {} }],
    terminals: { t1: { id: 't1', cwd: '/w', cols: 80, rows: 24, env: {} } },
    viewers,
  } as unknown as AppState;
}

describe('browser addresses', () => {
  it('makes what users and agents type loadable', () => {
    expect(normalizeUrl('localhost:3000', 'linux')).toBe('http://localhost:3000');
    expect(normalizeUrl('127.0.0.1:8080/api', 'linux')).toBe('http://127.0.0.1:8080/api');
    expect(normalizeUrl('example.com/docs', 'linux')).toBe('https://example.com/docs');
    expect(normalizeUrl('https://example.com', 'linux')).toBe('https://example.com');
    expect(normalizeUrl('myhost:5173', 'linux')).toBe('http://myhost:5173');
    expect(normalizeUrl('/tmp/a b/index.html', 'linux')).toBe('file:///tmp/a%20b/index.html');
    expect(normalizeUrl('C:\\site\\index.html', 'win32')).toBe('file:///C:/site/index.html');
    expect(normalizeUrl('about:blank', 'linux')).toBe('about:blank');
    expect(normalizeUrl('how to center a div', 'linux')).toBe('https://duckduckgo.com/?q=how%20to%20center%20a%20div');
    expect(normalizeUrl('  ', 'linux')).toBe('about:blank');
  });
});

describe('keys agents press', () => {
  it('parses names and modifiers', () => {
    expect(parseKey('Enter')).toEqual({ key: 'Enter', code: 'Enter', keyCode: 13, modifiers: 0, text: '\r' });
    expect(parseKey('Control+a')).toEqual({ key: 'a', code: 'KeyA', keyCode: 65, modifiers: 2, text: undefined });
    expect(parseKey('Shift+Tab')).toMatchObject({ key: 'Tab', modifiers: 8 });
    expect(parseKey('Shift+a')).toMatchObject({ key: 'A', text: 'A' });
    expect(parseKey('F5')).toMatchObject({ key: 'F5', keyCode: 116 });
    expect(parseKey('Control++')).toMatchObject({ key: '+', modifiers: 2 });
    expect(parseKey('Hyper+x')).toBeNull();
    expect(parseKey('NoSuchKey')).toBeNull();
  });
});

describe('browser tabs in the state', () => {
  it('opens a tab in a pane and keeps where its page went', () => {
    const state = stateWith();
    applyAction(state, { type: 'openBrowser', paneId: 'p1', url: 'about:blank' }, '/home');
    const [viewer] = Object.values(state.viewers);
    expect(viewer).toMatchObject({ file: '', url: 'about:blank' });
    const pane = state.groups[0].workspaces[0].root as PaneNode;
    expect(pane.activeTab).toBe(viewer.id);
    applyAction(state, { type: 'browserPage', viewerId: viewer.id, url: 'https://example.com/', title: ' Example ' }, '/home');
    expect(viewer).toMatchObject({ url: 'https://example.com/', title: 'Example' });
    expect(viewerLabel(viewer)).toBe('Example');
    // A page opening a window: a tab next to it, opened by the same terminal.
    viewer.source = 't1';
    applyAction(state, { type: 'openBrowser', nextTo: viewer.id, url: 'https://example.com/b' }, '/home');
    const other = Object.values(state.viewers).find((v) => v.url === 'https://example.com/b');
    expect(other?.source).toBe('t1');
    expect((state.groups[0].workspaces[0].root as PaneNode).tabs).toContain(other?.id);
  });

  it('labels a tab by its title, else its host', () => {
    expect(viewerLabel({ file: '', url: 'http://localhost:3000/app' })).toBe('localhost:3000');
    expect(viewerLabel({ file: '', url: 'about:blank' })).toBe('New tab');
    expect(viewerLabel({ file: '', url: 'file:///tmp/site/index.html' })).toBe('index.html');
    expect(viewerLabel({ file: '', url: 'https://x.dev', title: 'X', name: 'Mine' })).toBe('Mine');
  });

  it('never takes a browser tab for a file shown before', () => {
    const state = stateWith({ b1: { id: 'b1', file: '', url: 'https://x.dev', source: 't1', name: 'report' } });
    expect(shownBefore(state, 't1', { id: 'n', file: '', owned: true, name: 'report' })).toBeUndefined();
    expect(shownBefore(state, 't1', { id: 'n', file: '/a.md' }, 'b1')).toBeUndefined();
  });
});

describe('browser tools', () => {
  it('are listed with schemas', () => {
    const names = tools.map((t) => t.name);
    for (const name of ['browser_open', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_screenshot', 'browser_eval', 'browser_console', 'browser_close']) expect(names).toContain(name);
    expect(tools.find((t) => t.name === 'browser_open')?.inputSchema).toMatchObject({ required: ['url'] });
  });

  it('pass arguments to the op and answer with text and images', async () => {
    const calls: unknown[] = [];
    const host = {
      show: async () => ({ viewerId: 'v' }),
      browser: async (op: string, args: unknown, id?: string) => {
        calls.push([op, args, id]);
        return op === 'screenshot' ? { text: 'Screenshot', image: 'iVBOR', id: 'b1' } : { text: 'Page: X', id: 'b1' };
      },
    };
    const call = (name: string, args: object) => handleMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, host, '1') as Promise<{ result: { content: object[] } }>;
    expect((await call('browser_open', { url: 'localhost:3000', new_tab: true })).result.content).toEqual([{ type: 'text', text: 'Browser tab b1.\nPage: X' }]);
    expect((await call('browser_screenshot', { full_page: true, id: 'b1' })).result.content).toEqual([
      { type: 'text', text: 'Screenshot' },
      { type: 'image', data: 'iVBOR', mimeType: 'image/png' },
    ]);
    expect(calls).toEqual([
      ['open', { url: 'localhost:3000', newTab: true }, undefined],
      ['screenshot', { fullPage: true }, 'b1'],
    ]);
    const failing = { ...host, browser: async () => Promise.reject(new Error('No window of Senju is open')) };
    const failed = (await handleMcp({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'browser_click', arguments: { ref: 'e1' } } }, failing, '1')) as { result: object };
    expect(failed.result).toEqual({ content: [{ type: 'text', text: 'No window of Senju is open' }], isError: true });
    expect(browserArgs({ ref: 'e2', id: 'x', text: null })).toEqual({ ref: 'e2' });
  });
});
