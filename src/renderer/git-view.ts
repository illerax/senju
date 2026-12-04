// The branch window of a terminal's folder: where the branch forked from its
// base, how far each side moved since, what changed, and a graph of the
// commits down to the fork point. The daemon runs git (daemon/git.ts); the
// window asks again while open.

import { layoutGraph, type GitCommit, type GitDetails, type GitStatus, type GraphRow } from '../shared/git';
import { iconSvg } from './icons';

const REFRESH_MS = 3000;
const LANE = 14;
const ROW = 26;
const NODE = 4;
/** Stands for the working tree's changes, above HEAD. */
const UNCOMMITTED = '~uncommitted';

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
};

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function relativeTime(at: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return plural(d, 'day') + ' ago';
  const mo = Math.round(d / 30);
  if (mo < 12) return plural(mo, 'month') + ' ago';
  return plural(Math.round(d / 365), 'year') + ' ago';
}

/** The branch in a few characters for the status bar, e.g. "main ↑2 ↓1". */
export function gitLabel(status: GitStatus): string {
  const name = status.branch ?? `detached ${status.head}`;
  const sync = [status.ahead ? `↑${status.ahead}` : '', status.behind ? `↓${status.behind}` : ''].filter(Boolean).join(' ');
  return sync ? `${name} ${sync}` : name;
}

/** What the status bar item says in full, on hover. */
export function gitTitle(status: GitStatus): string {
  const lines = [status.branch ? `Branch ${status.branch}` : `Detached HEAD at ${status.head}`];
  if (status.worktree) lines.push(`Worktree ${status.worktree}`);
  if (status.upstream) {
    const sync = [status.ahead ? `${status.ahead} to push` : '', status.behind ? `${status.behind} to pull` : ''].filter(Boolean).join(', ');
    lines.push(`${status.upstream}: ${sync || 'up to date'}`);
  } else if (status.branch) lines.push('Not pushed: no upstream');
  if (status.changed) lines.push(`${plural(status.changed, 'file')} with uncommitted changes`);
  lines.push('Click for where it forked and its commits');
  return lines.join('\n');
}

export class GitView {
  private backdrop: HTMLElement | null = null;
  private body: HTMLElement | null = null;
  private title: HTMLElement | null = null;
  private subtitle: HTMLElement | null = null;
  private terminalId: string | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private previousFocus: HTMLElement | null = null;

  constructor(
    private readonly ctx: {
      /** Asks the daemon; the answer arrives through `show`. */
      request: (terminalId: string) => void;
    },
  ) {}

  get openFor(): string | null {
    return this.terminalId;
  }

  open(terminalId: string): void {
    this.close();
    this.terminalId = terminalId;
    this.previousFocus = document.activeElement as HTMLElement | null;
    const backdrop = el('div', 'dialog-backdrop');
    const dialog = el('div', 'dialog usage git');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.tabIndex = -1;
    const head = el('div', 'usage-head');
    const titles = el('div', 'usage-titles');
    this.title = el('h2', 'dialog-title git-title', 'Branch');
    this.subtitle = el('p', 'usage-profile');
    titles.append(this.title, this.subtitle);
    const close = el('button', 'button', 'Close');
    close.addEventListener('click', () => this.close());
    head.append(titles, close);
    this.body = el('div', 'usage-body');
    this.body.append(el('p', 'usage-note', 'Reading the repository…'));
    dialog.append(head, this.body);
    backdrop.append(dialog);
    backdrop.addEventListener('mousedown', (e) => {
      if (e.target === backdrop) this.close();
    });
    dialog.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') {
        e.preventDefault();
        this.close();
      }
    });
    document.body.append(backdrop);
    dialog.focus();
    this.backdrop = backdrop;
    this.ctx.request(terminalId);
    this.timer = setInterval(() => this.terminalId && this.ctx.request(this.terminalId), REFRESH_MS);
  }

  close(): void {
    if (!this.backdrop) return;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.backdrop.remove();
    this.backdrop = this.body = this.title = this.subtitle = null;
    this.terminalId = null;
    this.previousFocus?.focus?.();
  }

  /** The daemon's answer. */
  show(terminalId: string, details: GitDetails | null): void {
    if (!this.body || terminalId !== this.terminalId) return;
    const scroll = this.body.scrollTop;
    if (!details) {
      this.title!.textContent = 'Branch';
      this.subtitle!.textContent = '';
      this.body.replaceChildren(el('p', 'usage-note', "This tab's folder is not in a git repository, or git can't be run."));
      return;
    }
    const s = details.status;
    this.title!.replaceChildren();
    this.title!.insertAdjacentHTML('beforeend', iconSvg('branch', 16));
    this.title!.append(s.branch ?? `Detached HEAD at ${s.head}`);
    this.subtitle!.textContent = [s.root, s.worktree ? `worktree ${s.worktree}` : ''].filter(Boolean).join(' · ');
    this.body.replaceChildren(...this.render(details));
    this.body.scrollTop = scroll;
  }

  private render(d: GitDetails): HTMLElement[] {
    const s = d.status;
    const facts = el('section', 'usage-section git-facts');
    const fact = (label: string, ...value: (string | HTMLElement)[]) => {
      const row = el('div', 'git-fact');
      const v = el('span', 'git-fact-value');
      v.append(...value);
      row.append(el('span', 'git-fact-label', label), v);
      facts.append(row);
    };
    if (d.base) {
      const fork = d.base.forkPoint;
      if (fork) {
        fact('Forked from', el('span', 'git-ref', d.base.ref), ` at `, el('span', 'git-hash', fork.hash.slice(0, 7)), ` ${relativeTime(fork.at)} · `, el('span', 'usage-muted', fork.subject));
      } else fact('Base', el('span', 'git-ref', d.base.ref), el('span', 'usage-muted', ' · no common history'));
      fact('Since then', `${plural(d.base.ahead, 'commit')} on this branch · ${plural(d.base.behind, 'commit')} on ${d.base.ref}`);
    } else if (s.head) {
      fact('Base', el('span', 'usage-muted', s.branch ? 'This is the main branch, or none was found (origin/HEAD, main, master)' : 'Detached HEAD'));
    }
    if (s.upstream) {
      const sync = [s.ahead ? `${s.ahead} to push` : '', s.behind ? `${s.behind} to pull` : ''].filter(Boolean).join(' · ');
      fact('Upstream', el('span', 'git-ref', s.upstream), ` · ${sync || 'up to date'}`);
    } else if (s.branch) fact('Upstream', el('span', 'usage-muted', 'none: the branch is not pushed'));
    if (d.diff && d.base?.forkPoint) {
      if (d.diff.files) {
        fact('Changed since fork', `${plural(d.diff.files, 'file')} · `, el('span', 'git-add', `+${d.diff.insertions}`), ' ', el('span', 'git-del', `−${d.diff.deletions}`), el('span', 'usage-muted', ' · uncommitted edits included'));
      } else fact('Changed since fork', el('span', 'usage-muted', 'no changes to tracked files'));
    }
    const u = d.uncommitted;
    const parts = [u.staged ? `${u.staged} staged` : '', u.unstaged ? `${u.unstaged} modified` : '', u.untracked ? `${u.untracked} untracked` : '', u.conflicts ? `${plural(u.conflicts, 'conflict')}` : ''].filter(Boolean);
    fact('Uncommitted', parts.length ? parts.join(' · ') : el('span', 'usage-muted', 'nothing, the working tree is clean'));

    const out: HTMLElement[] = [facts];
    if (d.commits.length) {
      const graph = el('section', 'usage-section');
      graph.append(el('h3', '', d.base?.forkPoint ? `Commits since the fork point` : 'Recent commits'));
      graph.append(this.graph(d));
      if (d.truncated) graph.append(el('p', 'usage-note', 'Older commits are left out.'));
      out.push(graph);
    }
    return out;
  }

  private graph(d: GitDetails): HTMLElement {
    let commits = d.commits;
    const head = commits.find((c) => c.refs.some((r) => r === 'HEAD' || r.startsWith('HEAD -> ')));
    if (d.status.changed && head) {
      const pending: GitCommit = { hash: UNCOMMITTED, parents: [head.hash], subject: `Uncommitted changes · ${plural(d.status.changed, 'file')}`, author: '', at: 0, refs: [], mine: true };
      commits = [pending, ...commits];
    }
    const rows = layoutGraph(commits);
    const width = Math.max(...rows.map((r) => r.width)) * LANE;
    const fork = d.base?.forkPoint?.hash;
    const list = el('div', 'git-graph');
    for (const row of rows) list.append(this.row(row, width, row.commit.hash === fork, row.commit === head));
    return list;
  }

  private row(row: GraphRow, width: number, fork: boolean, head: boolean): HTMLElement {
    const c = row.commit;
    const pending = c.hash === UNCOMMITTED;
    const line = el('div', `git-row${c.mine ? ' mine' : ''}${fork ? ' fork' : ''}`);
    line.append(graphCell(row, width, head, pending));
    const text = el('div', 'git-row-text');
    if (!pending) text.append(el('span', 'git-hash', c.hash.slice(0, 7)));
    for (const ref of c.refs) {
      const isHead = ref.startsWith('HEAD -> ');
      const name = isHead ? ref.slice(8) : ref;
      if (name === 'HEAD' || name.endsWith('/HEAD')) continue;
      const tag = name.startsWith('tag: ');
      text.append(el('span', `git-badge${isHead ? ' head' : ''}${tag ? ' tag' : ''}`, tag ? name.slice(5) : name));
    }
    if (fork) text.append(el('span', 'git-badge fork', 'fork point'));
    const subject = el('span', `git-subject${pending ? ' usage-muted' : ''}`, c.subject);
    subject.title = c.subject;
    text.append(subject);
    line.append(text);
    if (!pending) {
      const meta = el('span', 'git-meta', `${c.author} · ${relativeTime(c.at)}`);
      meta.title = new Date(c.at).toLocaleString();
      line.append(meta);
    }
    return line;
  }
}

const SVG = 'http://www.w3.org/2000/svg';

/** The lines and the node of one row of the graph. */
function graphCell(row: GraphRow, width: number, head: boolean, pending: boolean): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('class', 'git-lanes');
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(ROW));
  svg.setAttribute('viewBox', `0 0 ${width} ${ROW}`);
  const x = (lane: number) => lane * LANE + LANE / 2;
  const mid = ROW / 2;
  const cx = x(row.lane);
  const path = (d: string, mine: boolean) => {
    const p = document.createElementNS(SVG, 'path');
    p.setAttribute('d', d);
    p.setAttribute('class', mine ? 'git-line mine' : 'git-line');
    svg.append(p);
  };
  for (const t of row.through) path(`M${x(t.lane)} 0V${ROW}`, t.mine);
  for (const i of row.into) {
    const xi = x(i.lane);
    path(xi === cx ? `M${cx} 0V${mid}` : `M${xi} 0C${xi} ${mid * 0.7} ${cx} ${mid * 0.3} ${cx} ${mid}`, i.mine);
  }
  for (const o of row.out) {
    const xo = x(o.lane);
    path(xo === cx ? `M${cx} ${mid}V${ROW}` : `M${cx} ${mid}C${cx} ${mid * 1.7} ${xo} ${mid * 1.3} ${xo} ${ROW}`, o.mine);
  }
  const node = document.createElementNS(SVG, 'circle');
  node.setAttribute('cx', String(cx));
  node.setAttribute('cy', String(mid));
  node.setAttribute('r', String(head ? NODE + 1 : NODE));
  node.setAttribute('class', `git-node${row.commit.mine ? ' mine' : ''}${head ? ' head' : ''}${pending ? ' pending' : ''}`);
  svg.append(node);
  return svg;
}
