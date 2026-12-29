// The mouse encoding a program asked for, which snapshots of its screen need.

import type { Terminal } from '@xterm/headless';

/** Modes that choose how mouse reports are written: SGR, and SGR in pixels. */
const ENCODINGS = [1006, 1016];

/**
 * Follows the mouse encoding of a terminal. The serialize addon restores
 * mouse tracking but not its encoding, so a window opened on a running
 * full-screen program would report the wheel in a form the program does not
 * read. Returns the sequence that restores the encoding, empty for the default.
 */
export function trackMouseEncoding(term: Terminal): () => string {
  let encoding = 0;
  // Returning false leaves the sequence to xterm's own handler.
  term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => {
    for (const mode of params) if (ENCODINGS.includes(mode as number)) encoding = mode as number;
    return false;
  });
  term.parser.registerCsiHandler({ prefix: '?', final: 'l' }, (params) => {
    // As in xterm, turning either off returns to the default.
    if (params.some((mode) => ENCODINGS.includes(mode as number))) encoding = 0;
    return false;
  });
  term.parser.registerEscHandler({ final: 'c' }, () => {
    encoding = 0;
    return false;
  });
  return () => (encoding ? `\x1b[?${encoding}h` : '');
}
