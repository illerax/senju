import { describe, expect, it } from 'vitest';
import { drawsNothing } from '../src/shared/redraw';

describe('drawsNothing', () => {
  it('recognises the redraw an idle Codex repeats', () => {
    const redraw = '\x1b[?2026h\x1b[39m\x1b[49m\x1b[0m\x1b[37;3H\x1b[?25h\x1b[?2026l';
    expect(drawsNothing(redraw)).toBe(true);
    expect(drawsNothing(redraw + redraw)).toBe(true);
  });

  it('counts text, erasing and scrolling as drawing', () => {
    for (const data of ['x', ' ', '\n', '\x1b[37;3Hx', '\x1b[?25l\x1b[2;1H\x1b[K', '\x1b[2J', '\x1b[1S', '\x1b[1L', '\x1b[?1049h']) expect(drawsNothing(data)).toBe(false);
  });

  it('counts titles, bells and unfinished sequences as drawing', () => {
    for (const data of ['\x1b]0;⠋ working\x07', '\x07', '\x1b', '\x1b[?25']) expect(drawsNothing(data)).toBe(false);
  });
});
