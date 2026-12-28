// Tells a program's output that changes the screen from output that does not.

/**
 * One sequence without a visible change: a cursor move or its save and
 * restore, colors for text to come, and the modes for the cursor's visibility
 * and blinking and for synchronized updates.
 */
const INVISIBLE = /\r|\x1b(?:[78]|\[(?:[\d;]*[ABCDEFGHfdsu`]|[\d;:]*m|\?(?:12|25|2026)(?:;(?:12|25|2026))*[hl]))/y;

/**
 * Whether output only places the cursor and draws nothing. An idle agent may
 * repeat that now and then (Codex does about once a minute), which is not
 * work. A sequence cut in two between chunks counts as drawing.
 */
export function drawsNothing(data: string): boolean {
  let at = 0;
  while (at < data.length) {
    INVISIBLE.lastIndex = at;
    if (!INVISIBLE.test(data)) return false;
    at = INVISIBLE.lastIndex;
  }
  return true;
}
