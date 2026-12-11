import { describe, expect, it } from 'vitest';
import { withNewWindowAction } from '../src/shared/desktop-entry';

const old = `[Desktop Entry]
Name=Senju
Exec="/home/u/.local/bin/senju" %U
Icon=senju
Type=Application
StartupWMClass=Senju
`;

describe('withNewWindowAction', () => {
  it('adds the action to an entry of install.sh', () => {
    expect(withNewWindowAction(old)).toBe(`[Desktop Entry]
Name=Senju
Exec="/home/u/.local/bin/senju" %U
Icon=senju
Type=Application
StartupWMClass=Senju
Actions=new-window;

[Desktop Action new-window]
Name=New Window
Exec="/home/u/.local/bin/senju" --new-window
`);
  });

  it('keeps an entry that has actions, or is not Senju\'s', () => {
    const updated = withNewWindowAction(old)!;
    expect(withNewWindowAction(updated)).toBeNull();
    expect(withNewWindowAction(old.replace('StartupWMClass=Senju', 'StartupWMClass=Other'))).toBeNull();
  });
});
