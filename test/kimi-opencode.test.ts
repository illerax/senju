import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it } from 'vitest';
import { builtinRecipes, databaseSession, findSessionFile, listSessions, matchRecipe, resumeCommand, sessionFromArgs } from '../src/daemon/recipes';
import { OpencodeReader, SessionModel, otherToolActivity } from '../src/daemon/usage';

const kimi = builtinRecipes.find((r) => r.name === 'kimi')!;
const opencode = builtinRecipes.find((r) => r.name === 'opencode')!;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'senju-agents-'));
afterAll(() => {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    // Windows keeps the database locked while the reader's worker holds it open.
  }
});

const wire = (timestamp: number, type: string, payload: Record<string, unknown> = {}) => JSON.stringify({ timestamp, message: { type, payload } });

describe('Kimi CLI', () => {
  it('is recognised when run by its Python launcher', () => {
    expect(matchRecipe(builtinRecipes, ['/home/u/.local/share/uv/tools/kimi-cli/bin/python', '/home/u/.local/bin/kimi'], '/w')?.name).toBe('kimi');
    expect(matchRecipe(builtinRecipes, ['kimi', '--yolo'], '/w')?.name).toBe('kimi');
  });

  it('finds its sessions in the folder named by the md5 of the working directory', async () => {
    const cwd = '/work/project';
    const share = path.join(tmp, 'kimi');
    const dir = path.join(share, 'sessions', crypto.createHash('md5').update(cwd).digest('hex'));
    const older = '11111111-1111-4111-8111-111111111111';
    const newer = '22222222-2222-4222-8222-222222222222';
    for (const id of [older, newer]) {
      fs.mkdirSync(path.join(dir, id, 'subagents', 'a'), { recursive: true });
      fs.writeFileSync(path.join(dir, id, 'wire.jsonl'), '{}\n');
      fs.writeFileSync(path.join(dir, id, 'context.jsonl'), '');
      // A subagent's wire is not a session of the folder.
      fs.writeFileSync(path.join(dir, id, 'subagents', 'a', 'wire.jsonl'), '{}\n');
    }
    fs.utimesSync(path.join(dir, older, 'wire.jsonl'), new Date(1000_000), new Date(1000_000));
    const env = { KIMI_SHARE_DIR: share };
    const sessions = await listSessions(kimi, { cwd, env }, 0);
    expect(sessions.map((s) => s.id)).toEqual([newer, older]);
    expect(await findSessionFile(kimi, { cwd, env }, older)).toBe(path.join(dir, older, 'wire.jsonl'));
  });

  it('resumes its session with the options it ran with', () => {
    const argv = ['kimi', '--yolo', '-m', 'kimi-k3', '--session', '11111111-1111-4111-8111-111111111111', '-p', 'fix it'];
    expect(sessionFromArgs(kimi, argv)).toBe('11111111-1111-4111-8111-111111111111');
    expect(resumeCommand(kimi, argv, '/w', {}, 'abc')).toBe('kimi --yolo -m kimi-k3 --session abc');
    expect(resumeCommand(kimi, ['kimi', '-C'], '/w', {})).toBe('kimi --continue');
  });

  it('reads tokens, the context and what the agent does from wire.jsonl', () => {
    const model = new SessionModel('kimi');
    const feed = (...lines: string[]) => lines.forEach((l) => model.feed(l));
    feed(
      JSON.stringify({ type: 'metadata', protocol_version: '1.9' }),
      wire(100, 'TurnBegin', { user_input: 'fix the tests' }),
      wire(101, 'StepBegin', { n: 1 }),
      wire(102, 'ToolCall', { type: 'function', id: 'c1', function: { name: 'Shell', arguments: '{"command":"npm test"}' } }),
    );
    expect(model.status).toMatchObject({ state: 'working', activity: 'Bash: npm test', at: 102_000 });
    feed(wire(103, 'ApprovalRequest', { id: 'r1', tool_call_id: 'c1', sender: 'Shell', action: 'run', description: 'Run npm test' }));
    expect(model.status).toMatchObject({ state: 'permission', activity: 'Bash: npm test' });
    feed(
      wire(104, 'ApprovalResponse', { request_id: 'r1', response: 'approve' }),
      wire(105, 'ToolResult', { tool_call_id: 'c1', return_value: { is_error: false, output: 'ok', message: '', display: [] } }),
      wire(106, 'StatusUpdate', {
        context_tokens: 12_000,
        max_context_tokens: 262_144,
        token_usage: { input_other: 2000, output: 300, input_cache_read: 10_000, input_cache_creation: 0 },
      }),
      wire(107, 'TurnEnd'),
    );
    expect(model.status).toMatchObject({ state: 'done', at: 107_000 });
    expect(model.context).toBe(12_000);
    expect(model.window).toBe(262_144);
    expect(model.tokens).toEqual({ input: 2000, cacheRead: 10_000, cacheWrite: 0, output: 300 });
    expect(model.prompts.map((p) => p.text)).toEqual(['fix the tests']);
  });
});

function opencodeDb(): string {
  const file = path.join(tmp, 'opencode.db');
  const db = new DatabaseSync(file);
  db.exec(`
    create table session_v2 (id text primary key, directory text not null, parent_id text, time_updated integer not null, time_archived integer);
    create table session_message (id text primary key, session_id text not null, type text not null, seq integer not null, time_created integer not null, time_updated integer not null, data text not null);
    create table session_part (message_id text not null, session_id text not null, ordinal integer not null, type text not null, time_created integer not null, time_updated integer not null, data text not null);
    insert into session_v2 values ('ses_a', '/work', null, 2000, null), ('ses_b', '/work', null, 5000, null),
      ('ses_sub', '/work', 'ses_b', 6000, null), ('ses_old', '/work', null, 10, null), ('ses_other', '/elsewhere', null, 7000, null);
  `);
  const message = db.prepare('insert into session_message values (?, ?, ?, ?, ?, ?, ?)');
  message.run('m1', 'ses_b', 'user', 1, 1000, 1000, JSON.stringify({ text: 'add a test' }));
  message.run('m2', 'ses_b', 'assistant', 2, 1100, 1100, JSON.stringify({ time: { created: 1100 }, model: { id: 'kimi-k3', providerID: 'moonshotai' } }));
  db.prepare('insert into session_part values (?, ?, ?, ?, ?, ?, ?)').run('m2', 'ses_b', 0, 'tool', 1200, 1200, JSON.stringify({ type: 'tool', name: 'bash', state: { status: 'running', input: { command: 'npm test' } } }));
  db.close();
  return file;
}

describe('OpenCode', () => {
  it('finds the sessions of a folder in its database, without subagents', async () => {
    const db = opencodeDb();
    const env = { XDG_DATA_HOME: tmp };
    fs.mkdirSync(path.join(tmp, 'opencode'), { recursive: true });
    fs.renameSync(db, path.join(tmp, 'opencode', 'opencode.db'));
    const sessions = await listSessions(opencode, { cwd: '/work', env }, 100);
    expect(sessions).toEqual([
      { id: 'ses_b', mtime: 5000 },
      { id: 'ses_a', mtime: 2000 },
    ]);
    expect(await findSessionFile(opencode, { cwd: '/work', env }, 'ses_b')).toBe(databaseSession(path.join(tmp, 'opencode', 'opencode.db'), 'ses_b'));
    // A database that is not there has no sessions.
    expect(await listSessions(opencode, { cwd: '/work', env: { XDG_DATA_HOME: path.join(tmp, 'none') } }, 0)).toEqual([]);
  });

  it('is recognised by its launcher and its binary', () => {
    expect(matchRecipe(builtinRecipes, ['opencode'], '/w')?.name).toBe('opencode');
    expect(matchRecipe(builtinRecipes, ['/usr/lib/node_modules/@opencode/cli/bin/opencode.exe', '--auto'], '/w')?.name).toBe('opencode');
  });

  it('resumes its session', () => {
    const argv = ['opencode', '--auto', '-s', 'ses_b', '--prompt', 'hi'];
    expect(sessionFromArgs(opencode, argv)).toBe('ses_b');
    expect(resumeCommand(opencode, argv, '/w', {}, 'ses_c')).toBe('opencode --auto --session ses_c');
    expect(resumeCommand(opencode, ['opencode'], '/w', {})).toBe('opencode --continue');
  });

  it('reads tokens and what the agent does from the rows of a session, again as they change', async () => {
    const file = path.join(tmp, 'opencode', 'opencode.db');
    const reader = new OpencodeReader(databaseSession(file, 'ses_b'));
    expect(await reader.update()).toBe(true);
    expect(reader.model.status).toMatchObject({ state: 'working', activity: 'Bash: npm test' });
    expect(reader.model.model).toBe('kimi-k3');
    expect(reader.model.provider).toBe('moonshotai');
    expect(await reader.update()).toBe(false);

    const db = new DatabaseSync(file);
    db.prepare('update session_part set time_updated = 1300, data = ? where message_id = ?').run(JSON.stringify({ type: 'tool', name: 'bash', state: { status: 'completed', input: { command: 'npm test' }, output: 'ok' } }), 'm2');
    db.prepare('update session_message set time_updated = 1400, data = ? where id = ?').run(
      JSON.stringify({ time: { created: 1100, completed: 1400 }, model: { id: 'kimi-k3', providerID: 'moonshotai' }, tokens: { input: 500, output: 40, reasoning: 10, cache: { read: 9000, write: 100 } } }),
      'm2',
    );
    db.prepare('insert into session_message values (?, ?, ?, ?, ?, ?, ?)').run('m3', 'ses_b', 'idle', 3, 1500, 1500, JSON.stringify({ outcome: 'succeeded' }));
    db.close();

    expect(await reader.update()).toBe(true);
    expect(reader.model.status).toMatchObject({ state: 'done', at: 1500 });
    expect(reader.model.tokens).toEqual({ input: 500, cacheRead: 9000, cacheWrite: 100, output: 50 });
    expect(reader.model.context).toBe(9600);
    expect(reader.model.requests).toBe(1);
    expect(reader.model.prompts.map((p) => p.text)).toEqual(['add a test']);
  });

  it('reports a failed turn with its error', () => {
    const model = new SessionModel('opencode');
    model.opencode({ kind: 'message', id: 'i', type: 'idle', at: 5, data: { outcome: 'failed', error: { message: 'This model is not available' } } });
    expect(model.status).toEqual({ state: 'error', at: 5, error: 'This model is not available' });
  });
});

describe('tool calls of other agents', () => {
  it('are named like Claude Code tools', () => {
    expect(otherToolActivity('ReadFile', '{"path":"/etc/hosts"}')).toBe('Read /etc/hosts');
    expect(otherToolActivity('edit', '{"filePath":"/etc/hosts"}')).toBe('Edit /etc/hosts');
    expect(otherToolActivity('Shell', '{"command":"ls\\nwc"}')).toBe('Bash: ls');
    expect(otherToolActivity('todowrite', '{}')).toBe('todowrite');
    expect(otherToolActivity('bash', '{"comm')).toBe('Bash');
  });
});
