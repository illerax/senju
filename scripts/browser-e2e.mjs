// Drives browser tabs end to end: the app against a throwaway state
// directory, a local web server, and the ops agents send through the
// `senju` command (src/cli), checked by what they answer. A screenshot of the
// screen goes to the out folder when `xwd` is there (under xvfb-run).
// Usage: node scripts/browser-e2e.mjs [outDir]  (after npm run build)
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { _electron } from 'playwright-core';

const out = path.resolve(process.argv[2] ?? 'browser-e2e');
fs.mkdirSync(out, { recursive: true });
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'senju-browser-'));
const env = { ...process.env, SENJU_HOME: home, XDG_RUNTIME_DIR: home };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const report = (label, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok || !detail ? '' : `\n     ${String(detail).split('\n').slice(0, 8).join('\n     ')}`}`);
  if (!ok) failures++;
};

const pages = {
  '/': `<!doctype html><title>Test shop</title><h1>Welcome</h1>
    <p>Some text about the shop.</p>
    <label>Email <input id="email" placeholder="you@example.com"></label>
    <select id="size"><option value="s">Small</option><option value="l">Large</option></select>
    <button id="go" onclick="document.getElementById('out').textContent = 'Hello ' + document.getElementById('email').value + ' ' + document.getElementById('size').value; console.log('clicked go')">Go</button>
    <p id="out"></p>
    <a href="/second">Second page</a>
    <div style="height:3000px"></div><p id="bottom">The end</p>
    <script>console.warn('page ready')</script>`,
  '/second': `<!doctype html><title>Second</title><h2>Another page</h2><form action="/third"><input name="q" aria-label="Query"></form>`,
  '/third': `<!doctype html><title>Third</title><p>Got it</p>`,
};
const server = http.createServer((req, res) => {
  const page = pages[new URL(req.url, 'http://x').pathname];
  res.writeHead(page ? 200 : 404, { 'content-type': 'text/html' });
  res.end(page ?? 'not found');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

/** One request to the daemon, as the `senju` command sends it. */
function daemon(msg, accept, timeout = 60_000) {
  return new Promise((resolve, reject) => {
    const s = net.connect(path.join(home, 'daemon.sock'), () => s.write(`${JSON.stringify(msg)}\n`));
    let buffer = '';
    const timer = setTimeout(() => (s.destroy(), reject(new Error('timeout'))), timeout);
    s.setEncoding('utf8');
    s.on('data', (chunk) => {
      buffer += chunk;
      for (let i; (i = buffer.indexOf('\n')) >= 0; ) {
        const reply = JSON.parse(buffer.slice(0, i));
        buffer = buffer.slice(i + 1);
        const value = accept(reply);
        if (value !== undefined) {
          clearTimeout(timer);
          s.destroy();
          resolve(value);
        }
      }
    });
    s.on('error', reject);
  });
}
const hello = (extra) => daemon({ type: 'hello', protocol: 0 }, (r) => (r.type === 'state' ? r.state : undefined)).then((state) => (extra ? extra(state) : state));
const act = (action) => daemon({ type: 'action', action }, () => undefined, 300).catch(() => {});

let protocol;
let terminalId;
async function browser(op, args = {}, id) {
  const reply = await daemon({ type: 'browser', protocol, terminalId, op, args, id }, (r) => (r.type === 'browserResult' || r.type === 'error' ? r : undefined), 120_000);
  if (reply.type === 'error') return { error: reply.message, text: '' };
  return reply.result;
}

const flags = process.env.CI ? ['--no-sandbox', '--disable-gpu'] : ['--no-sandbox'];
/** The window of the app, not a browser tab's page, which Playwright lists as windows too. */
async function uiPage(electron) {
  for (;;) {
    const found = electron.windows().find((w) => w.url().includes('index.html'));
    if (found) return found;
    await electron.waitForEvent('window', { timeout: 30_000 });
  }
}
let app = await _electron.launch({ args: [...flags, '.'], env });
let page = await uiPage(app);
await page.waitForSelector('.empty');
await act({ type: 'createGroup', name: 'web', cwd: os.tmpdir(), windowId: (await hello()).windows[0].id });
await page.waitForSelector('.pane .xterm');
const state = await hello();
terminalId = Object.keys(state.terminals)[0];
// The protocol the daemon speaks, from its hello.
protocol = await daemon({ type: 'hello', protocol: 0 }, (r) => (r.type === 'hello' ? r.protocol : undefined));

try {
  const opened = await browser('open', { url: `${base}/` });
  report('open loads the page next to the terminal', opened.text.includes('Page: Test shop') && !!opened.id, opened.error ?? opened.text);
  await page.waitForSelector('.browser .browser-address');
  const address = await page.$eval('.browser-address', (e) => e.value);
  report('the tab shows the address', address === `${base}/`, address);
  const named = await page.waitForFunction(() => [...document.querySelectorAll('.tab .tab-label')].some((e) => e.textContent === 'Test shop'), null, { timeout: 5000 }).catch(() => null);
  report('the tab is named after the page', !!named, await page.$$eval('.tab .tab-label', (els) => els.map((e) => e.textContent).join(', ')));

  const snap = await browser('snapshot');
  const ref = (pattern) => new RegExp(`\\[(e\\d+)\\] ${pattern}`).exec(snap.text)?.[1];
  const email = ref('textbox "Email"');
  const go = ref('button "Go"');
  const size = ref('combobox');
  report('snapshot lists headings, text and elements with refs', snap.text.includes('# Welcome') && snap.text.includes('Some text about the shop.') && !!email && !!go && !!size, snap.text);

  const typed = await browser('type', { ref: email, text: 'ann@example.com' });
  report('type fills a field', !typed.error, typed.error);
  const selected = await browser('select', { ref: size, value: 'Large' });
  report('select chooses an option by label', selected.text.startsWith('Selected "Large"'), selected.error ?? selected.text);
  const clicked = await browser('click', { ref: go });
  report('click presses a button', clicked.text.startsWith('Clicked'), clicked.error ?? clicked.text);
  const waited = await browser('wait', { text: 'Hello ann@example.com l', timeout: 5 });
  report('wait sees what the click did', waited.text.startsWith('Found'), waited.error ?? waited.text);

  const logs = await browser('console');
  report('console has the page messages', logs.text.includes('[warning] page ready') && logs.text.includes('clicked go'), logs.text);
  const evaluated = await browser('eval', { script: 'document.title + " " + (1 + 1)' });
  report('eval returns the value', evaluated.text === 'Test shop 2', evaluated.error ?? evaluated.text);
  const scrolled = await browser('scroll', { dy: 800 });
  report('scroll moves the page', /^Scrolled to [1-9]/.test(scrolled.text), scrolled.error ?? scrolled.text);

  const shot = await browser('screenshot');
  report('screenshot returns a PNG', !!shot.image && Buffer.from(shot.image, 'base64').subarray(1, 4).toString() === 'PNG', shot.error ?? shot.text);

  // The user opens another tab over the page: it is out of view, and agents still drive it.
  const paneOf = (st, id) => {
    const find = (node) => (node.type === 'pane' ? (node.tabs.includes(id) ? node : null) : node.children.map(find).find(Boolean));
    return st.groups.flatMap((g) => g.workspaces).map((w) => find(w.root)).find(Boolean);
  };
  await act({ type: 'createTab', paneId: paneOf(await hello(), opened.id).id });
  await sleep(800);
  const browserPane = paneOf(await hello(), opened.id);
  report('another tab covers the page', browserPane.activeTab !== opened.id, JSON.stringify(browserPane));
  const hidden = await browser('click', { selector: 'a[href="/second"]' });
  report('click works while the tab is out of view', hidden.text.includes('Page: Second'), hidden.error ?? hidden.text);
  const hiddenShot = await browser('screenshot');
  report('screenshot works while the tab is out of view', !!hiddenShot.image, hiddenShot.error ?? hiddenShot.text);
  const submitted = await browser('type', { selector: 'input[name=q]', text: 'shoes', submit: true });
  report('type with submit sends the form', submitted.text.includes('Page: Third') && submitted.text.includes('q=shoes'), submitted.error ?? submitted.text);
  const back = await browser('navigate', { action: 'back' });
  report('navigate goes back', back.text.includes('Page: Second'), back.error ?? back.text);

  await sleep(800);
  const listed = await browser('list');
  report('list shows the tab', listed.text.includes(opened.id) && listed.text.includes('Second'), listed.text);
  const kept = await hello();
  report('the daemon keeps the address for a restart', kept.viewers[opened.id]?.url?.startsWith(`${base}/second`), JSON.stringify(kept.viewers[opened.id]));

  // The user opens a tab from a terminal and types an address.
  await page.locator('.xterm').first().click();
  await page.keyboard.press('Control+Shift+L');
  await page.waitForFunction(() => document.activeElement?.classList.contains('browser-address') && document.activeElement.value === '');
  await page.keyboard.type(`${base}/third`);
  await page.keyboard.press('Enter');
  await sleep(1000);
  const tabs = Object.values((await hello()).viewers).filter((v) => v.url !== undefined);
  report('a new tab from the keyboard loads the address typed', tabs.length === 2 && tabs.some((v) => v.url === `${base}/third`), JSON.stringify(tabs.map((v) => v.url)));

  // The keyboard is in a page and a shortcut switches to a terminal: the window takes the keyboard back.
  const thirdId = tabs.find((v) => v.url === `${base}/third`)?.id;
  const focusedIs = () =>
    app.evaluate(({ webContents }) => {
      const wc = webContents.getFocusedWebContents();
      return wc ? (wc.getURL().includes('index.html') ? 'window' : wc.getURL()) : 'none';
    });
  await page.evaluate((id) => window.senju.browserControl(id, { op: 'focus' }), thirdId);
  await sleep(300);
  const before = await focusedIs();
  await app.evaluate(({ webContents }, url) => {
    const wc = webContents.getAllWebContents().find((w) => w.getURL() === url);
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Tab', modifiers: ['control'] });
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Tab', modifiers: ['control'] });
  }, `${base}/third`);
  await sleep(1000);
  const after = await focusedIs();
  report('a shortcut from a page to a terminal gives the window the keyboard', before === `${base}/third` && after === 'window', `${before} -> ${after}`);
  await page.keyboard.press('Control+Shift+Tab');
  await sleep(1000);
  const returned = await focusedIs();
  report('a shortcut back to the page gives it the keyboard', returned === `${base}/third`, returned);

  const missing = await browser('click', { ref: 'e999' });
  report('a stale ref says to take a new snapshot', /new snapshot/.test(missing.error ?? ''), missing.error ?? missing.text);

  // A menu of the window over a page: the page shows a picture of itself under the menu.
  await page.locator('.tab.active', { has: page.locator('.tab-mark.file') }).first().click({ button: 'right' });
  await page.waitForSelector('.menu');
  await sleep(500);
  const frozen = await page.$eval('.browser-picture', (img) => !img.hidden && img.src.startsWith('data:image/png'));
  report('a page under a menu shows its picture', frozen);
  if (process.env.DISPLAY) {
    try {
      execFileSync('sh', ['-c', `xwd -root -silent > "${path.join(out, 'menu.xwd')}"`]);
    } catch {
      // No xwd.
    }
  }
  await page.keyboard.press('Escape');
  await sleep(500);
  report('the page comes back when the menu closes', await page.$eval('.browser-picture', (img) => img.hidden));

  if (process.env.DISPLAY) {
    try {
      execFileSync('sh', ['-c', `xwd -root -silent > "${path.join(out, 'screen.xwd')}"`]);
      console.log(`screen saved to ${path.join(out, 'screen.xwd')}`);
    } catch {
      // No xwd: the checks above are what count.
    }
  }

  // A tab in a window of its own.
  const own = await browser('open', { url: `${base}/third`, newTab: true, window: true });
  const ownSnap = await browser('snapshot', {}, own.id);
  report('a tab in a window of its own is driven too', ownSnap.text.includes('Got it'), own.error ?? ownSnap.error ?? ownSnap.text);
  await browser('close', {}, own.id);

  // The app restarts while the daemon keeps running: the page opens again where it was.
  const exitedOnce = new Promise((r) => app.process().once('exit', r));
  // The app may be gone before Playwright hears back.
  await app.evaluate(({ app }) => app.quit()).catch(() => {});
  await exitedOnce;
  app = await _electron.launch({ args: [...flags, '.'], env });
  page = await uiPage(app);
  await page.waitForSelector('.browser .browser-address');
  const again = await browser('snapshot', {}, opened.id);
  report('the page opens again after the app restarts', again.text.includes('Page: Second'), again.error ?? again.text);

  const closed = await browser('close', {}, opened.id);
  await sleep(300);
  report('close closes the tab', closed.text.startsWith('Closed') && !(await hello()).viewers[opened.id], closed.error ?? closed.text);
} catch (err) {
  report('browser e2e', false, err.stack);
} finally {
  // The app first, as it would start the daemon again; then the daemon, which left running would keep the output of whatever ran this test open.
  if (app.process().exitCode === null) {
    const exited = new Promise((r) => app.process().once('exit', r));
    await Promise.race([app.evaluate(({ app }) => app.quit()).catch(() => {}), sleep(5000)]);
    await Promise.race([exited, sleep(10_000)]);
    if (app.process().exitCode === null) app.process().kill();
  }
  await daemon({ type: 'shutdown' }, () => undefined, 3000).catch(() => {});
  await sleep(2000);
  server.close();
  fs.rmSync(home, { recursive: true, force: true });
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
