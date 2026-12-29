import { Terminal } from '@xterm/headless';
import { describe, expect, it } from 'vitest';
import { trackMouseEncoding } from '../src/daemon/mouse-encoding';

async function encodingAfter(...output: string[]): Promise<string> {
  const term = new Terminal({ allowProposedApi: true });
  const encoding = trackMouseEncoding(term);
  for (const data of output) await new Promise<void>((resolve) => term.write(data, resolve));
  return encoding();
}

describe('trackMouseEncoding', () => {
  it('restores the encoding a program turned on', async () => {
    expect(await encodingAfter('\x1b[?1000h\x1b[?1003h\x1b[?1006h')).toBe('\x1b[?1006h');
    expect(await encodingAfter('\x1b[?1002;1006h')).toBe('\x1b[?1006h');
    expect(await encodingAfter('\x1b[?1006h\x1b[?1016h')).toBe('\x1b[?1016h');
    expect(await encodingAfter('\x1b[?10', '06h')).toBe('\x1b[?1006h');
  });

  it('is empty by default and once the program or a reset turned it off', async () => {
    expect(await encodingAfter('\x1b[?1000h')).toBe('');
    expect(await encodingAfter('\x1b[?1006h', '\x1b[?1006l')).toBe('');
    expect(await encodingAfter('\x1b[?1006h', '\x1bc')).toBe('');
  });
});
