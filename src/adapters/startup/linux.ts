import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { linuxConfigHome } from '../../core/runtime/xdg';
import * as path from 'node:path';

const owner = 'X-DiscordCodingStatus-Managed=true';

export { linuxConfigHome };

export function linuxAutostartPath(): string {
  return path.join(linuxConfigHome(), 'autostart', 'discord-coding-status.desktop');
}

// Desktop Entry string escaping is applied before Exec argument unquoting.
// The desktop starts Node directly, without a shell or a user profile.
export function desktopExecArg(value: string): string {
  if (!value || /[\x00-\x1f]/.test(value)) throw new Error('Invalid desktop launcher path');
  const quoted = value.replace(/["$\x60\\]/g, ch => '\\' + ch);
  return '"' + quoted.replace(/\\/g, '\\\\').replace(/%/g, '%%') + '"';
}

export function linuxDesktopEntry(script: string, node = process.execPath): string {
  if (node.includes('=')) throw new Error('The Node executable path cannot contain "=" in an XDG launcher.');
  return [
    '[Desktop Entry]', 'Type=Application', 'Name=Discord Coding Status',
    owner, 'Terminal=false', 'Exec=' + desktopExecArg(node) + ' ' + desktopExecArg(script) + ' daemon', ''
  ].join('\n');
}

// Validate the saved binary independently of the Node version running status.
export function linuxLauncherMatches(entry: string, script: string): boolean {
  const exec = entry.split('\n').find(line => line.startsWith('Exec="'));
  const suffix = ' ' + desktopExecArg(script) + ' daemon';
  if (!exec?.endsWith(suffix)) return false;
  const node = exec.slice(6, -suffix.length - 1)
    .replace(/%%/g, '%').replace(/\\\\/g, '\\').replace(/\\(["$\x60\\])/g, '$1');
  if (!path.isAbsolute(node) || entry !== linuxDesktopEntry(script, node)) return false;
  try {
    fs.accessSync(node, fs.constants.X_OK);
    return fs.statSync(node).isFile();
  } catch { return false; }
}

// Refuse to follow a link or overwrite another app's startup entry.
export function readLinuxAutostart(): string | null {
  const file = linuxAutostartPath();
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isFile()) {
    const content = fs.readFileSync(file, 'utf8');
    if (content.split(/\r?\n/).includes(owner)) return content;
  }
  throw new Error('An unmanaged file already exists at ' + file);
}

export function installLinuxAutostart(script: string): string {
  const file = linuxAutostartPath();
  const body = linuxDesktopEntry(script);
  const existing = readLinuxAutostart();
  if (existing === body) return file;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temp, body, { flag: 'wx', mode: 0o600 });
  try {
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  return file;
}

export function uninstallLinuxAutostart(): void {
  if (readLinuxAutostart() !== null) fs.unlinkSync(linuxAutostartPath());
}

export function startLinuxDaemon(script: string, logDir: string, lockPid: () => number | undefined): void {
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const fd = fs.openSync(path.join(logDir, 'discord-coding-status.log'),
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW, 0o600);
  try {
    const stats = fs.fstatSync(fd);
    if (stats.isFile() && stats.size > 1024 * 1024) fs.ftruncateSync(fd, 0);
    const child = spawn(process.execPath, [script, 'daemon'], {
      cwd: path.dirname(script), detached: true, stdio: ['ignore', fd, fd]
    });
    child.once('error', () => { /* Missing PID or lock is reported below. */ });
    child.unref();
    if (!child.pid) throw new Error('Could not start the Linux daemon');
    const wait = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + 5000;
    do {
      if (lockPid() === child.pid) return;
      const proc = '/proc/' + child.pid + '/stat';
      try {
        const stat = fs.readFileSync(proc, 'utf8');
        if (stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z')) break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
      }
      Atomics.wait(wait, 0, 0, 40);
    } while (Date.now() < deadline);
    throw new Error('The Linux daemon did not acquire its lock. Check ' + logDir);
  } finally {
    fs.closeSync(fd);
  }
}
