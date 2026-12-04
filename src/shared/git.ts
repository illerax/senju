// Git state of a terminal's folder: the branch the status bar shows, and the
// details of its window (where the branch forked, its commits, a graph). The
// daemon runs git (daemon/git.ts); parsing and the graph layout are pure.

/** The repository state of a terminal's folder, as the status bar shows it. */
export interface GitStatus {
  /** The working tree's top folder. */
  root: string;
  /** Checked out branch; null on a detached HEAD, e.g. during a rebase. */
  branch: string | null;
  /** Short hash of HEAD; empty in a repository without commits. */
  head: string;
  upstream?: string;
  /** Commits ahead of and behind the upstream. */
  ahead?: number;
  behind?: number;
  /** Files with uncommitted changes, untracked ones included. */
  changed: number;
  /** Folder name of a linked worktree; absent in the main checkout. */
  worktree?: string;
}

export interface GitCommit {
  hash: string;
  parents: string[];
  subject: string;
  author: string;
  /** Commit time, ms. */
  at: number;
  /** Branches and tags pointing at it, e.g. "HEAD -> main", "origin/main", "tag: v1.0". */
  refs: string[];
  /** On the branch: reachable from HEAD but not from the base (or the upstream when there is no base). */
  mine?: boolean;
}

/** Everything the branch window shows. */
export interface GitDetails {
  status: GitStatus;
  /** The branch this one forked from, e.g. origin/main; null when HEAD is on it or none is found. */
  base: {
    ref: string;
    /** Where the branch left the base; null when they share no history. */
    forkPoint: GitCommit | null;
    /** Commits on the branch since the fork point, and on the base since then. */
    ahead: number;
    behind: number;
  } | null;
  /** Changes of the working tree since the fork point, uncommitted ones included. */
  diff: { files: number; insertions: number; deletions: number } | null;
  uncommitted: { staged: number; unstaged: number; untracked: number; conflicts: number };
  /** Commits of HEAD, the base and the upstream down to the fork point, newest first in topological order. */
  commits: GitCommit[];
  /** More commits exist than were listed. */
  truncated: boolean;
}

/** Fields of `git log --format=` for parseLog, separated by \x1f, commits ended by \x1e. */
export const LOG_FORMAT = '%H%x1f%P%x1f%s%x1f%an%x1f%ct%x1f%D%x1e';

export function parseLog(out: string): GitCommit[] {
  const commits: GitCommit[] = [];
  for (const record of out.split('\x1e')) {
    const fields = record.replace(/^\s+/, '').split('\x1f');
    if (fields.length < 6 || !fields[0]) continue;
    const [hash, parents, subject, author, time, refs] = fields;
    commits.push({
      hash,
      parents: parents.split(' ').filter(Boolean),
      subject,
      author,
      at: Number(time) * 1000,
      refs: refs.trim() ? refs.trim().split(', ') : [],
    });
  }
  return commits;
}

/** `git status --porcelain=v2 --branch` without -z: the branch and counts of changed files. */
export function parseStatus(out: string): {
  branch: string | null;
  head: string;
  upstream?: string;
  ahead?: number;
  behind?: number;
  uncommitted: GitDetails['uncommitted'];
} {
  let branch: string | null = null;
  let head = '';
  let upstream: string | undefined;
  let ahead: number | undefined;
  let behind: number | undefined;
  const uncommitted = { staged: 0, unstaged: 0, untracked: 0, conflicts: 0 };
  for (const line of out.split('\n')) {
    if (line.startsWith('# branch.oid ')) {
      const oid = line.slice(13).trim();
      head = oid === '(initial)' ? '' : oid.slice(0, 7);
    } else if (line.startsWith('# branch.head ')) {
      const name = line.slice(14).trim();
      branch = name === '(detached)' ? null : name;
    } else if (line.startsWith('# branch.upstream ')) {
      upstream = line.slice(18).trim();
    } else if (line.startsWith('# branch.ab ')) {
      const m = /\+(\d+) -(\d+)/.exec(line);
      if (m) {
        ahead = Number(m[1]);
        behind = Number(m[2]);
      }
    } else if (line.startsWith('1 ') || line.startsWith('2 ')) {
      if (line[2] !== '.') uncommitted.staged++;
      if (line[3] !== '.') uncommitted.unstaged++;
    } else if (line.startsWith('u ')) {
      uncommitted.conflicts++;
    } else if (line.startsWith('? ')) {
      uncommitted.untracked++;
    }
  }
  return { branch, head, upstream, ahead, behind, uncommitted };
}

/** Files counted once each: a file both staged and changed again is one change. */
export function changedFiles(out: string): number {
  return out.split('\n').filter((line) => /^[12u?] /.test(line)).length;
}

/** `git diff --shortstat`: " 3 files changed, 10 insertions(+), 2 deletions(-)". */
export function parseShortstat(out: string): { files: number; insertions: number; deletions: number } {
  const num = (re: RegExp) => Number(re.exec(out)?.[1] ?? 0);
  return { files: num(/(\d+) files? changed/), insertions: num(/(\d+) insertions?\(/), deletions: num(/(\d+) deletions?\(/) };
}

/** One row of the commit graph: a commit in its lane, and the lines through the row. */
export interface GraphRow {
  commit: GitCommit;
  lane: number;
  /** Lines passing the row from top to bottom, by lane; `mine` colors them as the branch. */
  through: { lane: number; mine: boolean }[];
  /** Lines from the top of the row into the commit: its children in other lanes, and its own. */
  into: { lane: number; mine: boolean }[];
  /** Lines from the commit to the bottom of the row, toward its parents. */
  out: { lane: number; mine: boolean }[];
  /** Lanes in use in this row. */
  width: number;
}

/**
 * Places commits (newest first, in topological order) in lanes: a commit
 * takes the lane its first child left for it, other parents get lanes of
 * their own, and a lane is free again once its commit is placed. Parents
 * outside the list end the line at the commit.
 */
export function layoutGraph(commits: GitCommit[]): GraphRow[] {
  const listed = new Set(commits.map((c) => c.hash));
  /** The commit each lane leads to, and whether the line belongs to the branch. */
  let lanes: ({ hash: string; mine: boolean } | null)[] = [];
  const rows: GraphRow[] = [];
  const free = (skip = -1) => {
    const i = lanes.findIndex((l, j) => l === null && j !== skip);
    return i === -1 ? lanes.length : i;
  };
  for (const commit of commits) {
    const before = lanes;
    const into = before.flatMap((l, lane) => (l?.hash === commit.hash ? [{ lane, mine: l.mine }] : []));
    const lane = into.length ? into[0].lane : free();
    lanes = before.map((l) => (l?.hash === commit.hash ? null : l));
    const through = lanes.flatMap((l, j) => (l ? [{ lane: j, mine: l.mine }] : []));
    const mine = !!commit.mine;
    const out: GraphRow['out'] = [];
    const parents = commit.parents.filter((p) => listed.has(p));
    parents.forEach((parent, i) => {
      let target = lanes.findIndex((l) => l?.hash === parent);
      if (target === -1) {
        target = i === 0 ? lane : free(lane);
        lanes[target] = { hash: parent, mine };
      }
      out.push({ lane: target, mine });
    });
    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
    const width = Math.max(lane + 1, before.length, lanes.length);
    rows.push({ commit, lane, through, into, out, width });
  }
  return rows;
}
