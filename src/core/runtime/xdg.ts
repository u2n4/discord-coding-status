import * as os from 'node:os';
import * as path from 'node:path';

export function linuxConfigHome(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  return xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), '.config');
}
