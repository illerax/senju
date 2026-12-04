// Git state of terminal folders. Runs the git program, never reading the
// repository itself: a folder may be on a share that hangs, and a child
// process with a timeout cannot stall the daemon. Git is told not to take
// optional locks, so it never competes with an agent's own git commands.

import { execFile } from 'node:child_process';
import path from 'node:path';
import { changedFiles, LOG_FORMAT, parseLog, parseShortstat, parseStatus, type GitCommit, type GitDetails, type GitStatus } from '../shared/git';

const TIMEOUT_MS = 5000;
/** How long a status stays fresh; terminals in the same folder share it. */
const STATUS_TTL_MS = 2500;
/** After git failed in a folder (not a repository, no git), how long before trying again. */
const MISS_TTL_MS = 15_000;
/**
 * A git stuck on a dead share outlives its kill (uninterruptible sleep): the
 * folder is left alone this long, so stuck processes don't pile up.
 */
const STUCK_PAUSE_MS = 60_000;
/** Commits the graph lists at most. */
const MAX_COMMITS = 150;
/** Commits listed when there is no fork point to stop at. */
const RECENT_COMMITS = 40;

/** Variables that would point git at another repository than the folder's. */
const REPO_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_CEILING_DIRECTORIES'];

export class GitTracker {
  private readonly env: NodeJS.ProcessEnv;
  private readonly cache = new Map<string, { at: number; status: GitStatus | null }>();
  private readonly running = new Map<string, Promise<GitStatus | null>>();
  /** Folders where git hung, until when they are left alone. */
  private readonly stuck = new Map<string, number>();

  constructor(env: Record<string, string | undefined>) {
    const clean: NodeJS.ProcessEnv = { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
    for (const name of REPO_VARS) delete clean[name];
    this.env = clean;
  }

  private git(cwd: string, args: string[]): Promise<string> {
    if ((this.stuck.get(cwd) ?? 0) > Date.now()) return Promise.reject(new Error('git hung in this folder'));
    return new Promise((resolve, reject) => {
      // Waits no longer than the kill should take, even when the kill can't end git.
      const timer = setTimeout(() => {
        this.stuck.set(cwd, Date.now() + STUCK_PAUSE_MS);
        reject(new Error('git hung'));
      }, TIMEOUT_MS + 1000);
      execFile('git', ['-C', cwd, ...args], { env: this.env, timeout: TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
        clearTimeout(timer);
        if (err && (err as { killed?: boolean }).killed) this.stuck.set(cwd, Date.now() + STUCK_PAUSE_MS);
        if (err) reject(err);
        else resolve(stdout);
      });
    });
  }

  private tryGit(cwd: string, args: string[]): Promise<string | null> {
    return this.git(cwd, args).catch(() => null);
  }

  /** The status of a folder, from the cache while fresh; null outside a repository. */
  status(cwd: string, fresh = false): Promise<GitStatus | null> {
    const cached = this.cache.get(cwd);
    const ttl = cached?.status ? STATUS_TTL_MS : MISS_TTL_MS;
    // A hung folder keeps its last known state.
    if ((this.stuck.get(cwd) ?? 0) > Date.now()) return Promise.resolve(cached?.status ?? null);
    if (!fresh && cached && Date.now() - cached.at < ttl) return Promise.resolve(cached.status);
    const running = this.running.get(cwd);
    if (running) return running;
    const read = this.readStatus(cwd)
      .then((read) => read?.status ?? null, () => null)
      .then((status) => {
        this.cache.set(cwd, { at: Date.now(), status });
        return status;
      })
      .finally(() => this.running.delete(cwd));
    this.running.set(cwd, read);
    return read;
  }

  /** Forgets folders no terminal is in any more. */
  keepOnly(cwds: Iterable<string>): void {
    const keep = new Set(cwds);
    for (const cwd of this.cache.keys()) if (!keep.has(cwd)) this.cache.delete(cwd);
    for (const [cwd, until] of this.stuck) if (!keep.has(cwd) || until < Date.now()) this.stuck.delete(cwd);
  }

  private async readStatus(cwd: string): Promise<{ status: GitStatus; uncommitted: GitDetails['uncommitted'] } | null> {
    const dirs = await this.tryGit(cwd, ['rev-parse', '--show-toplevel', '--absolute-git-dir']);
    if (!dirs) return null;
    const [root, gitDir] = dirs.split('\n').map((s) => s.trim());
    // A bare repository or the inside of .git has no working tree.
    if (!root || !gitDir) return null;
    const out = await this.git(cwd, ['status', '--porcelain=v2', '--branch']);
    const parsed = parseStatus(out);
    const status: GitStatus = { root, branch: parsed.branch, head: parsed.head, changed: changedFiles(out) };
    if (parsed.upstream) {
      status.upstream = parsed.upstream;
      status.ahead = parsed.ahead;
      status.behind = parsed.behind;
    }
    // A linked worktree keeps its git dir in <common>/worktrees/<name>.
    if (path.basename(path.dirname(gitDir)) === 'worktrees') status.worktree = path.basename(root);
    return { status, uncommitted: parsed.uncommitted };
  }

  /** The branch this one forked from: origin's default branch, else main or master. */
  private async baseRef(cwd: string, status: GitStatus): Promise<string | null> {
    const remoteHead = (await this.tryGit(cwd, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD']))?.trim();
    const candidates = ['origin/main', 'origin/master', 'main', 'master'];
    const existing = (await this.tryGit(cwd, ['for-each-ref', '--format=%(refname:short)', ...candidates.flatMap((c) => (c.startsWith('origin/') ? [`refs/remotes/${c}`] : [`refs/heads/${c}`]))])) ?? '';
    const found = new Set(existing.split('\n').map((s) => s.trim()));
    const ordered = [...(remoteHead ? [remoteHead] : []), ...candidates.filter((c) => found.has(c))];
    // On the base itself, or on a local copy of it, the upstream tells the rest.
    return ordered.find((ref) => ref !== status.branch && ref !== status.upstream) ?? null;
  }

  /** Everything the branch window shows; null outside a repository. */
  async details(cwd: string): Promise<GitDetails | null> {
    const read = await this.readStatus(cwd);
    this.cache.set(cwd, { at: Date.now(), status: read?.status ?? null });
    if (!read) return null;
    const { status, uncommitted } = read;
    const empty: GitDetails = { status, base: null, diff: null, uncommitted, commits: [], truncated: false };
    if (!status.head) return empty;

    const baseRef = await this.baseRef(cwd, status);
    const forkHash = baseRef ? (await this.tryGit(cwd, ['merge-base', 'HEAD', baseRef]))?.trim() || null : null;
    let base: GitDetails['base'] = null;
    if (baseRef) {
      const counts = (await this.tryGit(cwd, ['rev-list', '--left-right', '--count', `HEAD...${baseRef}`]))?.trim().split(/\s+/).map(Number) ?? [0, 0];
      base = { ref: baseRef, forkPoint: null, ahead: counts[0] || 0, behind: counts[1] || 0 };
    }

    const tips = ['HEAD', ...(baseRef ? [baseRef] : []), ...(status.upstream ? [status.upstream] : [])];
    const stop = forkHash ? ['--not', `${forkHash}^@`] : [];
    const limit = forkHash ? MAX_COMMITS : RECENT_COMMITS;
    const logOut = await this.git(cwd, ['log', '--topo-order', `--format=${LOG_FORMAT}`, `-n`, String(limit + 1), ...tips, ...stop, '--']);
    let commits = parseLog(logOut);
    const truncated = commits.length > limit;
    commits = commits.slice(0, limit);

    // The branch's own commits: since the base, or not yet pushed.
    const other = baseRef ?? status.upstream;
    if (other) {
      const mine = new Set((await this.tryGit(cwd, ['rev-list', '-n', String(limit), 'HEAD', '--not', other, '--']))?.split('\n').map((s) => s.trim()) ?? []);
      for (const commit of commits) if (mine.has(commit.hash)) commit.mine = true;
    }

    let forkPoint: GitCommit | null = null;
    if (forkHash) {
      forkPoint = commits.find((c) => c.hash === forkHash) ?? null;
      if (!forkPoint) forkPoint = parseLog(await this.git(cwd, ['log', '-n', '1', `--format=${LOG_FORMAT}`, forkHash, '--']))[0] ?? null;
    }
    if (base) base.forkPoint = forkPoint;
    const diffOut = forkHash ? await this.tryGit(cwd, ['diff', '--shortstat', forkHash, '--']) : null;
    return { ...empty, base, diff: diffOut === null ? null : parseShortstat(diffOut), commits, truncated };
  }
}
