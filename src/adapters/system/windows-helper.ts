import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

const manifest = 'windows-helper.sha256';

function digest(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function binaryPath(systemDir: string, hash: string): string {
  // Keep running Windows executables out of the directory replaced by setup.
  return path.resolve(systemDir, '../../../../cache', 'dcs-' + hash + '.exe');
}

// Only setup compiles the packaged sources. A missing compiler or restrictive
// Windows policy leaves both PowerShell implementations available.
export function installWindowsHelper(runtimeRoot: string): boolean {
  if (process.platform !== 'win32' || process.env.DISCORD_CODING_STATUS_WINDOWS_HELPER === '0') {
    return false;
  }
  const dir = path.join(runtimeRoot, 'dist', 'adapters', 'system');
  const temp = path.join(dir, 'dcs-windows.exe');
  const receipt = path.join(dir, manifest);
  try {
    fs.rmSync(receipt, { force: true });
    const compiler = ['FrameworkArm64', 'Framework64', 'Framework']
      .map(name => path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', name, 'v4.0.30319', 'csc.exe'))
      .find(file => fs.existsSync(file));
    if (!compiler) return false;
    execFileSync(compiler, [
      '/noconfig', '/nologo', '/target:winexe', '/optimize+', '/platform:anycpu',
      '/r:System.dll', '/r:System.Management.dll',
      '/out:' + temp, 'foreground-sampler.cs', 'skydive-window.cs', 'windows-helper.cs'
    ], { cwd: dir, windowsHide: true, timeout: 15_000, stdio: 'pipe' });
    const hash = digest(temp);
    const target = binaryPath(dir, hash);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (!fs.existsSync(target) || digest(target) !== hash) fs.renameSync(temp, target);
    fs.writeFileSync(receipt, hash, 'ascii');
    return true;
  } catch {
    return false;
  } finally {
    // A blocked compiler can leave the output locked. Without a valid
    // receipt the runtime never uses the staging file.
    try { fs.rmSync(temp, { force: true }); } catch { /* best effort */ }
  }
}

export function windowsHelperPath(): string | null {
  if (process.platform !== 'win32' || process.env.DISCORD_CODING_STATUS_WINDOWS_HELPER === '0') {
    return null;
  }
  try {
    const hash = fs.readFileSync(path.join(__dirname, manifest), 'ascii');
    if (!/^[0-9a-f]{64}$/.test(hash)) return null;
    const file = binaryPath(__dirname, hash);
    return digest(file) === hash ? file : null;
  } catch {
    return null;
  }
}
