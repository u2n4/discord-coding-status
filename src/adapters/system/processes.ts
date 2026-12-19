'use strict';

import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { windowsHelperPath } from './windows-helper';
import { promisify } from 'node:util';
import type { ProcessInfo } from '../../core/tools/types';

const execFileAsync = promisify(execFile);
const PS_TIMEOUT_MS = 5_000;
const LSOF_TIMEOUT_MS = 2_000;

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code || '')
      : '';
    return code === 'EPERM';
  }
}

export async function getProcessList(): Promise<ProcessInfo[]> {
  if (process.platform === 'win32') {
    return getWindowsProcessList();
  }

  const args = ['-axww', '-o', 'pid=,ppid=,time=,lstart=,args='];
  const { stdout } = await execFileAsync('ps', args, {
    env: { ...process.env, LC_ALL: 'C' },
    timeout: PS_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024
  }) as { stdout: string };

  return stdout
    .split('\n')
    .map(line => parseProcessLine(line))
    .filter((processInfo): processInfo is ProcessInfo => Boolean(processInfo));
}

// Shared CIM JSON parser: mirrors getWindowsProcessList row mapping so the
// targeted foreground refresh in process-cache reuses identical semantics.
export function parseWindowsProcessListJson(stdout: string): ProcessInfo[] {
  if (!stdout.trim()) {
    return [];
  }

  const parsed = JSON.parse(stdout) as unknown;
  const rows = Array.isArray(parsed) ? parsed : [parsed];

  return rows
    .map((row): ProcessInfo | null => {
      const record = asRecord(row);
      const parsedPid = extractNumberLike(record?.ProcessId);
      if (parsedPid === null) {
        return null;
      }

      const parsedPpid = extractNumberLike(record?.ParentProcessId);
      const parsedCommandLine = extractString(record?.CommandLine);
      // UIAccess can hide both the path and command line from a normal user.
      // Only admit Skydive when the Windows snapshot found its visible window.
      const skydive = extractString(record?.Name)?.toLowerCase() === 'skydive.exe';
      if (skydive && record?.SkydiveVisible !== true) return null;
      const parsedExecutablePath = extractString(record?.ExecutablePath) || (skydive ? 'Skydive.exe' : null);
      const parsedLine = [parsedExecutablePath, parsedCommandLine].filter(Boolean).join(' ');

      if (!parsedLine) {
        return null;
      }

      const parsedUserTicks = extractNumberLike(record?.UserModeTime) || 0;
      const parsedKernelTicks = extractNumberLike(record?.KernelModeTime) || 0;

      return {
        pid: parsedPid,
        ppid: parsedPpid ?? undefined,
        line: parsedLine,
        raw: parsedLine,
        executablePath: parsedExecutablePath,
        commandLine: parsedCommandLine,
        // A visible control overlay remains active while the user works elsewhere.
        cpuMs: skydive ? undefined : (parsedUserTicks + parsedKernelTicks) / 10_000,
        createdAtMs: parseCreationDate(record?.CreationDate)
      };
    })
    .filter((processInfo): processInfo is ProcessInfo => Boolean(processInfo));
}

const WINDOWS_CENSUS_FILTER = "Name='node.exe' OR Name='bun.exe' OR Name='claude.exe' OR Name='codex.exe' OR Name='ChatGPT.exe' OR Name='Skydive.exe' OR Name='grok.exe' OR Name='Antigravity.exe' OR Name='agy.exe' OR Name='Cursor.exe' OR Name='opencode.exe' OR Name='pi.exe' OR Name='pwsh.exe' OR Name='powershell.exe' OR Name='cmd.exe' OR Name='WindowsTerminal.exe' OR Name='conhost.exe' OR Name='OpenConsole.exe' OR Name LIKE 'muse%' OR Name LIKE 'T3 Code (%).exe' OR Name='T3 Code.exe' OR Name='t3code.exe'";
const skydiveSource = path.join(__dirname, 'skydive-window.cs').replace(/'/g, "''");
export const WINDOWS_PROCESS_COLUMNS = [
  'Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine,UserModeTime,KernelModeTime,CreationDate,Name,',
  '@{Name="SkydiveVisible";Expression={if ($_.Name -eq "Skydive.exe") {',
  `  if (-not ('Win32.SkydiveWindow' -as [type])) { Add-Type -LiteralPath '${skydiveSource}' };`,
  '  [Win32.SkydiveWindow]::IsOpen($_.ProcessId)',
  '}}}'
].join('');

const WINDOWS_CENSUS_QUERY = [
  `@(Get-CimInstance Win32_Process -Filter "${WINDOWS_CENSUS_FILTER}" |`,
  WINDOWS_PROCESS_COLUMNS + ') |',
  'ConvertTo-Json -Compress'
].join(' ');

async function getWindowsProcessListOneShot(): Promise<ProcessInfo[]> {
  const { stdout } = await execFileAsync('powershell.exe', [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    WINDOWS_CENSUS_QUERY
  ], {
    timeout: PS_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024
  }) as { stdout: string };

  return parseWindowsProcessListJson(stdout);
}

// --- persistent census helper ----------------------------------------------
// Starting powershell.exe costs ~0.6 s of CPU, which dominated the daemon's
// footprint at one census every 10 s. The daemon (only the daemon: short CLI
// commands keep the one-shot path) uses one WMI worker or PowerShell for
// each census over stdin. The helper exits by itself when the daemon's pipe
// closes, so it cannot outlive a crashed or killed daemon. Any failure falls
// back to the one-shot spawn; repeated failures disable the helper for a while.

const CENSUS_END_MARKER = '<<dcs-census-end>>';
const CENSUS_END_LINE = new RegExp('^' + CENSUS_END_MARKER + '\\r?\\n', 'm');
const CENSUS_HELPER_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  'while ($true) {',
  '  $request = [Console]::In.ReadLine()',
  '  if ($null -eq $request) { break }',
  `  try { $json = ${WINDOWS_CENSUS_QUERY}; if ($json) { [Console]::Out.WriteLine($json) } } catch { [Console]::Out.WriteLine("!" + $_.Exception.Message) }`,
  `  [Console]::Out.WriteLine("${CENSUS_END_MARKER}")`,
  '  [Console]::Out.Flush()',
  '}'
].join('\n');
const CENSUS_HELPER_FAILURE_LIMIT = 3;
const CENSUS_HELPER_COOLDOWN_MS = 10 * 60_000;

let persistentCensusEnabled = false;
let standaloneFailed = false;
let censusHelper: ChildProcessWithoutNullStreams | null = null;
let censusBuffer = '';
let censusPending: { resolve: (rows: string) => void; reject: (error: Error) => void; timer: NodeJS.Timeout } | null = null;
let censusChain: Promise<unknown> = Promise.resolve();
let censusFailures = 0;
let censusDisabledUntil = 0;

export function enablePersistentProcessCensus(enabled = true): void {
  persistentCensusEnabled = enabled && process.platform === 'win32';
  if (!persistentCensusEnabled) {
    stopCensusHelper();
  }
}

export function stopCensusHelper(): void {
  const child = censusHelper;
  censusHelper = null;
  censusBuffer = '';
  if (censusPending) {
    clearTimeout(censusPending.timer);
    censusPending.reject(new Error('census helper stopped'));
    censusPending = null;
  }
  if (child) {
    try {
      child.stdin.end();
    } catch (_) {}
    try {
      child.kill();
    } catch (_) {}
  }
}

function startCensusHelper(): ChildProcessWithoutNullStreams {
  const exe = standaloneFailed ? null : windowsHelperPath();
  let child: ChildProcessWithoutNullStreams;
  try {
    child = exe
      ? spawn(exe, ['census', String(process.pid), WINDOWS_CENSUS_FILTER], { windowsHide: true })
      : spawn('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', CENSUS_HELPER_SCRIPT
        ], { windowsHide: true });
  } catch (error) {
    if (!exe) throw error;
    standaloneFailed = true;
    return startCensusHelper();
  }
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    if (censusHelper !== child) return;
    censusBuffer += chunk;
    // A command line inside the JSON can itself contain the marker text.
    const markerAt = censusBuffer.search(CENSUS_END_LINE);
    if (markerAt < 0 || !censusPending) {
      return;
    }
    const body = censusBuffer.slice(0, markerAt).trim();
    censusBuffer = censusBuffer.slice(markerAt + CENSUS_END_MARKER.length).replace(/^\r?\n/, '');
    const pending = censusPending;
    censusPending = null;
    clearTimeout(pending.timer);
    if (body.startsWith('!')) {
      pending.reject(new Error(`census helper query failed: ${body.slice(1, 200)}`));
    } else {
      pending.resolve(body);
    }
  });
  child.stderr.resume();
  const onGone = () => {
    if (censusHelper !== child) return;
    if (exe) standaloneFailed = true;
    censusHelper = null;
    censusBuffer = '';
    child.stdin.destroy();
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
    if (censusPending) {
      const pending = censusPending;
      censusPending = null;
      clearTimeout(pending.timer);
      pending.reject(new Error('census helper exited'));
    }
  };
  child.on('exit', onGone);
  child.on('error', onGone);
  // A write into a pipe the helper just closed raises EPIPE asynchronously on
  // the stream; without a listener it would crash the daemon instead of
  // falling back to the one-shot census.
  child.stdin.on('error', onGone);
  child.stdout.on('error', onGone);
  child.stderr.on('error', onGone);
  // Never keep the daemon's event loop alive on the helper's account.
  child.unref();
  (child.stdin as unknown as { unref?: () => void }).unref?.();
  (child.stdout as unknown as { unref?: () => void }).unref?.();
  (child.stderr as unknown as { unref?: () => void }).unref?.();
  return child;
}

function queryCensusHelper(request = 'census', timeoutMs = PS_TIMEOUT_MS): Promise<string> {
  const run = () => new Promise<string>((resolve, reject) => {
    if (request !== 'census' && !standaloneRunning()) {
      reject(new Error('targeted helper unavailable'));
      return;
    }
    if (!censusHelper) {
      censusHelper = startCensusHelper();
    }
    const child = censusHelper;
    const timer = setTimeout(() => {
      if (censusPending) {
        censusPending = null;
        reject(new Error('census helper timed out'));
      }
      // A wedged helper is replaced on the next request.
      if (censusHelper === child) {
        if (standaloneRunning()) standaloneFailed = true;
        stopCensusHelper();
      }
    }, timeoutMs);
    censusPending = { resolve, reject, timer };
    try {
      child.stdin.write(request + '\n');
    } catch (error) {
      clearTimeout(timer);
      censusPending = null;
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
  // One request at a time over the single pipe.
  const next = censusChain.then(run, run);
  censusChain = next.catch(() => {});
  return next;
}

function standaloneRunning(): boolean {
  return Boolean(censusHelper && censusHelper.spawnfile !== 'powershell.exe');
}

// Only use the existing worker. CLI invocations and busy or unavailable
// workers retain the original bounded PowerShell lookup.
export async function tryTargetedProcessQuery(filter: string, timeoutMs: number): Promise<ProcessInfo[] | null> {
  if (!standaloneRunning() || censusPending || /[\r\n]/.test(filter) || filter === 'census') return null;
  try {
    return parseWindowsProcessListJson(await queryCensusHelper(filter, timeoutMs));
  } catch {
    return null;
  }
}

async function getWindowsProcessList(): Promise<ProcessInfo[]> {
  if (persistentCensusEnabled && Date.now() >= censusDisabledUntil) {
    try {
      const rows = parseWindowsProcessListJson(await queryCensusHelper());
      censusFailures = 0;
      return rows;
    } catch (_) {
      if (standaloneRunning()) {
        standaloneFailed = true;
        stopCensusHelper();
      }
      censusFailures += 1;
      if (censusFailures >= CENSUS_HELPER_FAILURE_LIMIT) {
        censusFailures = 0;
        censusDisabledUntil = Date.now() + CENSUS_HELPER_COOLDOWN_MS;
        stopCensusHelper();
      }
    }
  }
  return getWindowsProcessListOneShot();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function extractString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function extractNumberLike(value: unknown): number | null {
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

function parseCreationDate(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 1e12 && value < 1e13) {
    return Math.round(value);
  }
  if (typeof value !== 'string' || !value.trim()) {
    return undefined;
  }
  const text = value.trim();
  const netMatch = text.match(/\/Date\((-?\d+)(?:[+-]\d{4})?\)\//);
  if (netMatch) {
    const millis = Number(netMatch[1]);
    return Number.isFinite(millis) && millis > 0 ? millis : undefined;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

// Both procps and macOS ps emit lstart in local time. Keep the entire argv
// string intact, including spaces in app bundles and long model arguments.
export function parseProcessLine(line: string): ProcessInfo | null {
  const raw = line.trim();
  const match = raw.match(/^(\d+)\s+(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.+)$/);
  if (!match) return null;
  const pid = Number(match[1]);
  const cpuSeconds = parseCpuSeconds(match[3]);
  const created = Date.parse(match[4]);
  const commandLine = match[5];
  let executablePath = commandLine.match(/^(.+?\.app\/Contents\/MacOS\/.+?)(?=\s+-|$)/i)?.[1]
    || commandLine.match(/^(\/\S+)/)?.[1];
  if (process.platform === 'linux' && (!executablePath || !fs.existsSync(executablePath))) {
    try {
      executablePath = fs.readlinkSync('/proc/' + pid + '/exe');
    } catch { /* A protected or exited process may have no accessible executable. */ }
  }
  return {
    pid, ppid: Number(match[2]), raw, executablePath, commandLine, line: commandLine,
    createdAtMs: Number.isFinite(created) ? created : undefined,
    cpuMs: cpuSeconds === null ? undefined : cpuSeconds * 1000
  };
}

function parseCpuSeconds(text: string): number | null {
  const value = String(text || '').trim();
  if (!value) {
    return null;
  }

  // ps prints cumulative CPU time as MM:SS.cc, HH:MM:SS[.cc], or D-HH:MM:SS[.cc]
  // when the process has accumulated a day or more of CPU time.
  let normalized = value;
  const dayMatch = normalized.match(/^(\d+)-(.+)$/);
  if (dayMatch) {
    normalized = `${Number(dayMatch[1]) * 24}:${dayMatch[2]}`;
  }

  const segments = normalized.split(':').map((segment) => {
    const [whole, fraction] = segment.split('.');
    const integer = Number(whole);
    const frac = fraction ? Number(`0.${fraction}`) : 0;
    return Number.isFinite(integer) ? integer + frac : NaN;
  });

  if (segments.some((segment) => Number.isNaN(segment)) || segments.length === 0) {
    return null;
  }

  let seconds = segments.pop() as number;
  let multiplier = 1;
  while (segments.length) {
    multiplier *= 60;
    seconds += (segments.pop() as number) * multiplier;
  }

  return seconds;
}

export async function getCwdForProcess(processInfo: ProcessInfo | undefined): Promise<string | null> {
  if (!processInfo || !processInfo.pid || process.platform === 'win32') {
    return null;
  }

  try {
    if (process.platform === 'linux') return await fs.promises.readlink('/proc/' + processInfo.pid + '/cwd');
    const { stdout } = await execFileAsync('lsof', [
      '-a',
      '-p',
      String(processInfo.pid),
      '-d',
      'cwd',
      '-Fn'
    ], {
      timeout: LSOF_TIMEOUT_MS,
      maxBuffer: 64 * 1024
    }) as { stdout: string };

    const cwdLine = stdout
      .split('\n')
      .find((line) => line.startsWith('n'));

    return cwdLine ? cwdLine.slice(1).trim() : null;
  } catch (_) {
    return null;
  }
}
