// Senju's desktop entry on Linux, as install.sh writes it.

/** Asks a running Senju for a new window, from a launcher's "New Window". */
export const NEW_WINDOW_ARG = '--new-window';

const ACTION = 'new-window';

/** The entry with the new-window action added, or null when it has it or is not Senju's. */
export function withNewWindowAction(text: string): string | null {
  if (!/^StartupWMClass=Senju$/m.test(text) || /^\[Desktop Action /m.test(text) || /^Actions=/m.test(text)) return null;
  const exec = /^Exec=("[^"]*"|\S+)/m.exec(text)?.[1];
  if (!exec) return null;
  const entry = text.replace(/\n*$/, '\n').replace(/^(\[Desktop Entry\]\n(?:(?!\[).*\n)*)/, `$1Actions=${ACTION};\n`);
  return `${entry}\n[Desktop Action ${ACTION}]\nName=New Window\nExec=${exec} ${NEW_WINDOW_ARG}\n`;
}
