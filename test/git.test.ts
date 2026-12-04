import { describe, expect, it } from 'vitest';
import { changedFiles, layoutGraph, parseLog, parseShortstat, parseStatus, type GitCommit } from '../src/shared/git';

const commit = (hash: string, parents: string[], mine = false): GitCommit => ({ hash, parents, subject: hash, author: 'a', at: 0, refs: [], mine });

describe('parseStatus', () => {
  it('reads the branch, the upstream and the changes', () => {
    const out = [
      '# branch.oid 0123456789abcdef0123456789abcdef01234567',
      '# branch.head feat/x',
      '# branch.upstream origin/feat/x',
      '# branch.ab +2 -1',
      '1 M. N... 100644 100644 100644 a b src/a.ts',
      '1 .M N... 100644 100644 100644 a b src/b.ts',
      '1 MM N... 100644 100644 100644 a b src/c.ts',
      '2 R. N... 100644 100644 100644 a b R100 new.ts\told.ts',
      'u UU N... 100644 100644 100644 100644 a b c conflict.ts',
      '? notes.txt',
      '',
    ].join('\n');
    const s = parseStatus(out);
    expect(s).toMatchObject({ branch: 'feat/x', head: '0123456', upstream: 'origin/feat/x', ahead: 2, behind: 1 });
    expect(s.uncommitted).toEqual({ staged: 3, unstaged: 2, untracked: 1, conflicts: 1 });
    expect(changedFiles(out)).toBe(6);
  });

  it('knows a detached HEAD and a repository without commits', () => {
    expect(parseStatus('# branch.oid abcdef1234\n# branch.head (detached)\n')).toMatchObject({ branch: null, head: 'abcdef1' });
    expect(parseStatus('# branch.oid (initial)\n# branch.head main\n')).toMatchObject({ branch: 'main', head: '' });
  });
});

describe('parseLog', () => {
  it('splits commits, parents and refs', () => {
    const out = 'aaa\x1fbbb ccc\x1fMerge it\x1fAnn\x1f1700000000\x1fHEAD -> main, origin/main, tag: v1\x1e\nbbb\x1f\x1fFirst\x1fBob\x1f1600000000\x1f\x1e\n';
    expect(parseLog(out)).toEqual([
      { hash: 'aaa', parents: ['bbb', 'ccc'], subject: 'Merge it', author: 'Ann', at: 1700000000000, refs: ['HEAD -> main', 'origin/main', 'tag: v1'] },
      { hash: 'bbb', parents: [], subject: 'First', author: 'Bob', at: 1600000000000, refs: [] },
    ]);
  });
});

describe('parseShortstat', () => {
  it('reads files, insertions and deletions', () => {
    expect(parseShortstat(' 3 files changed, 10 insertions(+), 2 deletions(-)\n')).toEqual({ files: 3, insertions: 10, deletions: 2 });
    expect(parseShortstat(' 1 file changed, 1 deletion(-)\n')).toEqual({ files: 1, insertions: 0, deletions: 1 });
    expect(parseShortstat('')).toEqual({ files: 0, insertions: 0, deletions: 0 });
  });
});

describe('layoutGraph', () => {
  it('keeps a straight history in one lane', () => {
    const rows = layoutGraph([commit('c', ['b']), commit('b', ['a']), commit('a', [])]);
    expect(rows.map((r) => r.lane)).toEqual([0, 0, 0]);
    expect(rows[2].out).toEqual([]);
    expect(rows.every((r) => r.width === 1)).toBe(true);
  });

  it('puts a branch beside its base and joins them at the fork point', () => {
    // b2 - b1 on the branch, m2 - m1 on the base, both from f.
    const rows = layoutGraph([commit('b2', ['b1'], true), commit('b1', ['f'], true), commit('m2', ['m1']), commit('m1', ['f']), commit('f', ['x'])]);
    const lane = Object.fromEntries(rows.map((r) => [r.commit.hash, r.lane]));
    expect(lane).toEqual({ b2: 0, b1: 0, m2: 1, m1: 1, f: 0 });
    // The base's line joins the branch's lane on its way to the fork point.
    expect(rows[3].out).toEqual([{ lane: 0, mine: false }]);
    const fork = rows[4];
    expect(fork.into).toEqual([{ lane: 0, mine: true }]);
    expect(fork.width).toBe(1);
    // The branch line runs past the base's commits.
    expect(rows[2].through).toEqual([{ lane: 0, mine: true }]);
    // Its parent is not listed: the line ends there.
    expect(fork.out).toEqual([]);
  });

  it('gives the second parent of a merge a lane of its own', () => {
    const rows = layoutGraph([commit('m', ['a', 'b']), commit('b', ['a']), commit('a', [])]);
    expect(rows[0].out).toEqual([
      { lane: 0, mine: false },
      { lane: 1, mine: false },
    ]);
    expect(rows[1].lane).toBe(1);
    expect(rows[1].out).toEqual([{ lane: 0, mine: false }]);
    expect(rows[2].lane).toBe(0);
    expect(rows[2].width).toBe(1);
  });
});
