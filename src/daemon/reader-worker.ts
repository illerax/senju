// Reads that run synchronously by nature, in a worker thread: queries of the
// SQLite databases agents keep their sessions in (OpenCode), and large JSON
// files (OpenCode's model catalog). The daemon's thread never waits on them:
// each read has a timeout, and a worker stuck on a file system that stopped
// answering is abandoned and its file paused for a while.

import { Worker } from 'node:worker_threads';

/** Plain JavaScript, run with eval so the bundle needs no second entry point. */
const SOURCE = `
const { parentPort } = require('node:worker_threads');
const fs = require('node:fs');
let sqlite = null;
const dbs = new Map();
const used = new Map();
function open(file) {
  let db = dbs.get(file);
  if (!db) {
    sqlite = sqlite || require('node:sqlite');
    db = new sqlite.DatabaseSync(file, { readOnly: true, timeout: 1000 });
    dbs.set(file, db);
  }
  used.set(file, Date.now());
  return db;
}
// An open database can't be deleted or replaced on Windows: close the idle ones.
setInterval(() => {
  for (const [file, db] of dbs) {
    if (Date.now() - (used.get(file) || 0) < 30000) continue;
    dbs.delete(file);
    try { db.close(); } catch {}
  }
}, 10000).unref();
function limits(file) {
  const catalog = JSON.parse(fs.readFileSync(file, 'utf8'));
  const out = {};
  for (const [provider, entry] of Object.entries(catalog || {})) {
    for (const [id, model] of Object.entries((entry && entry.models) || {})) {
      const context = model && model.limit && model.limit.context;
      if (typeof context === 'number' && context > 0) out[provider + '/' + id] = context;
    }
  }
  return out;
}
parentPort.on('message', ({ id, op, file, sql, params }) => {
  try {
    if (op === 'limits') return parentPort.postMessage({ id, result: limits(file) });
    let rows;
    try {
      rows = open(file).prepare(sql).all(params || {});
    } catch (error) {
      // The file may have been replaced; reopen it next time.
      const db = dbs.get(file);
      dbs.delete(file);
      try { if (db) db.close(); } catch {}
      throw error;
    }
    parentPort.postMessage({ id, result: rows });
  } catch (error) {
    parentPort.postMessage({ id, error: String((error && error.message) || error) });
  }
});
`;

const TIMEOUT_MS = 5000;
/** How long a file whose read timed out is left alone. */
const STUCK_PAUSE_MS = 60_000;

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout; worker: Worker };

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, Pending>();
const stuck = new Map<string, number>();

function start(): Worker {
  if (worker) return worker;
  const w = new Worker(SOURCE, { eval: true });
  w.unref();
  w.on('message', ({ id, result, error }: { id: number; result?: unknown; error?: string }) => {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    clearTimeout(p.timer);
    if (error !== undefined) p.reject(new Error(error));
    else p.resolve(result);
  });
  const fail = (error: Error) => {
    if (worker === w) worker = null;
    for (const [id, p] of pending) {
      if (p.worker !== w) continue;
      clearTimeout(p.timer);
      p.reject(error);
      pending.delete(id);
    }
  };
  w.on('error', fail);
  w.on('exit', () => fail(new Error('reader worker exited')));
  worker = w;
  return w;
}

function call<T>(file: string, message: Record<string, unknown>): Promise<T> {
  const until = stuck.get(file);
  if (until && until > Date.now()) return Promise.reject(new Error(`${file} did not answer`));
  return new Promise<T>((resolve, reject) => {
    const id = nextId++;
    const w = start();
    const timer = setTimeout(() => {
      // The worker may be stuck in a read that cannot be interrupted: drop it with every read it holds.
      stuck.set(file, Date.now() + STUCK_PAUSE_MS);
      pending.delete(id);
      reject(new Error(`${file} did not answer`));
      if (worker === w) worker = null;
      void w.terminate();
    }, TIMEOUT_MS);
    timer.unref();
    pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer, worker: w });
    w.postMessage({ id, file, ...message });
  });
}

/** Rows of a read-only query of a SQLite database; named parameters are passed without their prefix. */
export function querySqlite<T = Record<string, unknown>>(file: string, sql: string, params: Record<string, string | number | null> = {}): Promise<T[]> {
  return call<T[]>(file, { op: 'query', sql, params });
}

/** The context window of each model in a models.dev catalog (OpenCode's models.json), by "provider/model". */
export function catalogLimits(file: string): Promise<Record<string, number>> {
  return call<Record<string, number>>(file, { op: 'limits' });
}
