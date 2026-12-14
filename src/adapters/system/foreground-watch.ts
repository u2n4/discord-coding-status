'use strict';

import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { windowsHelperPath } from './windows-helper';
import { createHash } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';

// Both hosts use the same event-driven C# sampler. Only numeric PIDs cross
// this pipe. EOF or a signalled parent handle ends the child.
export const FOREGROUND_WATCH_SAMPLE_MS_DEFAULT = 120;
export const FOREGROUND_WATCH_SAMPLE_MS_MIN = 50;
export const FOREGROUND_WATCH_SAMPLE_MS_MAX = 1000;

export function resolveForegroundSampleMs(): number {
  const text = (process.env.DISCORD_CODING_STATUS_FOREGROUND_SAMPLE_MS ?? '').trim();
  if (!text) {
    return FOREGROUND_WATCH_SAMPLE_MS_DEFAULT;
  }

  const raw = Number(text);
  if (!Number.isFinite(raw)) {
    return FOREGROUND_WATCH_SAMPLE_MS_DEFAULT;
  }

  return normalizeSampleMs(raw);
}

function normalizeSampleMs(raw: number): number {
  const floored = Math.floor(raw);
  if (!Number.isFinite(floored) || floored <= 0) {
    return FOREGROUND_WATCH_SAMPLE_MS_DEFAULT;
  }

  return Math.min(
    FOREGROUND_WATCH_SAMPLE_MS_MAX,
    Math.max(FOREGROUND_WATCH_SAMPLE_MS_MIN, floored)
  );
}

export function isForegroundWatchEnabled(): boolean {
  const raw = (process.env.DISCORD_CODING_STATUS_FOREGROUND_WATCH || '').trim().toLowerCase();
  if (raw === 'off' || raw === '0' || raw === 'false' || raw === 'no') {
    return false;
  }

  return true;
}

// Builds the sampler script. Exported so tests can assert Add-Type-once,
// PID-only output, parent-death/stdin-EOF cleanup, and the absence of any
// title/text capture without spawning PowerShell.
export function foregroundSamplerDllPath(csharpSource: string): string {
  const base = process.env.DISCORD_CODING_STATUS_HELPER_CACHE_DIR
    || path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'discord-coding-status', 'cache');
  const hash = createHash('sha256').update(csharpSource).digest('hex').slice(0, 16);
  return path.join(base, `foreground-sampler-${hash}.dll`);
}

export function buildForegroundSamplerScript(parentPid: number, sampleMs: number): string {
  const flooredParent = Math.floor(parentPid);
  if (!Number.isFinite(parentPid) || !Number.isFinite(flooredParent) || flooredParent <= 0) {
    throw new Error(`Invalid parent PID for foreground sampler: ${String(parentPid)}`);
  }
  const safeParent = flooredParent;
  const safeSample = normalizeSampleMs(sampleMs);

  // The sampling loop runs as compiled C# inside the one PowerShell helper:
  // SetWinEventHook(EVENT_SYSTEM_FOREGROUND) reports a focus change the moment
  // it happens. A 1 s timer catches missed changes. Parent exit or stdin
  // EOF (daemon gone or stopping) exits immediately. If the hook
  // cannot be installed the helper falls back to polling every $watchSample ms.
  // stdout stays PID-only (0 = unknown); failures go to stderr with exit 2/3 so
  // the daemon falls back to the oneshot path. Never name a variable `$pid`
  // (PowerShell automatic variable): script variables use the `$watch*` prefix.
  const csharp = readFileSync(path.join(__dirname, 'foreground-sampler.cs'), 'utf8').replace(/'/g, "''");

  // Compiling the C# (csc) costs ~2.5 s per helper start, so it is compiled once
  // into a DLL named after the source hash and later starts only load it. A
  // concurrent first compile or an unwritable cache falls back to compiling in
  // memory for this run.
  const dllPath = foregroundSamplerDllPath(csharp).replace(/'/g, "''");
  const load = [
    `$watchDll='${dllPath}'`,
    'if (-not (Test-Path -LiteralPath $watchDll)) { try { New-Item -ItemType Directory -Force -Path (Split-Path -Parent $watchDll) | Out-Null; '
      + `Add-Type -TypeDefinition '${csharp}' -OutputAssembly $watchDll -OutputType Library | Out-Null } catch { } }`,
    'if (-not ([System.Management.Automation.PSTypeName]\'Win32.ForegroundSampler\').Type) { try { Add-Type -LiteralPath $watchDll | Out-Null } catch { '
      + `try { Add-Type -TypeDefinition '${csharp}' | Out-Null } catch { Write-Error ("foreground sampler type-load failed: " + $_.Exception.Message); exit 2 } } }`
  ];

  return [
    "$ErrorActionPreference='Stop'",
    ...load,
    `$watchParent=${safeParent}`,
    'if ($watchParent -le 0) { Write-Error ("foreground sampler invalid parent"); exit 2 }',
    `$watchSample=${safeSample}`,
    'exit [Win32.ForegroundSampler]::Run($watchParent, $watchSample)'
  ].join('; ');
}

export interface ForegroundWatcherStats {
  available: boolean;
  backend: 'standalone' | 'powershell' | null;
  pid: number | null;
  startedAt: number | null;
  sampleMs: number;
  changes: number;
  lastPid: number | null;
  restarts: number;
  lastError: string | null;
  uptimeMs: number | null;
  estimatedSamples: number | null;
}

export interface ForegroundWatcherHandle {
  child: ChildProcess;
  pid: number;
  startedAt: number;
  sampleMs: number;
}

let standaloneFailed = false;
let activeChild: ChildProcess | null = null;
let activeHandle: ForegroundWatcherHandle | null = null;
let activeOnPid: ((pid: number | null) => void) | null = null;
let activeOnExit: (() => void) | null = null;
let stdoutBuffer = '';
let stderrBuffer = '';
let stderrCaptured = false;
let seenPid = false;
let changes = 0;
let lastPid: number | null = null;
let restarts = 0;
let lastError: string | null = null;
let startCount = 0;

function resetActiveState(): void {
  activeChild = null;
  activeHandle = null;
  activeOnPid = null;
  activeOnExit = null;
  stdoutBuffer = '';
  stderrBuffer = '';
}

function handleStderrChunk(chunk: string): void {
  if (stderrCaptured) {
    return;
  }
  stderrBuffer += chunk;
  if (stderrBuffer.length > 2048) {
    stderrBuffer = stderrBuffer.slice(-2048);
  }
  const line = stderrBuffer.split('\n').map((entry) => entry.trim()).find(Boolean);
  if (line) {
    lastError = line.slice(0, 512);
    stderrCaptured = true;
  }
}

function handleStdoutChunk(chunk: string): void {
  stdoutBuffer += chunk;
  const lines = stdoutBuffer.split('\n');
  stdoutBuffer = lines.pop() || '';

  for (const line of lines) {
    const text = line.trim();
    if (!text) {
      continue;
    }

    // PID-only protocol: a bare integer per change, 0 for unknown.
    const parsed = Number(text);
    if (!Number.isSafeInteger(parsed) || parsed < 0) continue;
    const pid = parsed || null;
    if (seenPid && pid === lastPid) {
      continue;
    }

    seenPid = true;
    changes += 1;
    lastPid = pid;

    try {
      activeOnPid?.(pid);
    } catch (_) {
      // Listener errors must never kill the sampler loop.
    }
  }
}

export interface StartForegroundWatcherOptions {
  parentPid?: number;
  sampleMs?: number;
}

export function startForegroundWatcher(
  onPid: (pid: number | null) => void,
  onExit?: () => void,
  options: StartForegroundWatcherOptions = {}
): ForegroundWatcherHandle | null {
  const parentPid = options.parentPid ?? process.pid;
  if (!Number.isFinite(parentPid) || Math.floor(parentPid) <= 0) {
    lastError = `foreground sampler invalid parent PID: ${String(parentPid)}`;
    return null;
  }

  if (process.platform !== 'win32') {
    return null;
  }

  // ONE helper: never spawn a second sampler while the current child is alive.
  if (activeChild && activeChild.exitCode === null && activeChild.signalCode === null) {
    return activeHandle;
  }

  const sampleMs = normalizeSampleMs(options.sampleMs ?? resolveForegroundSampleMs());
  const exe = standaloneFailed ? null : windowsHelperPath();
  const spawnOptions = { windowsHide: true, detached: false };
  let child: ChildProcess | undefined;
  try {
    child = exe
      ? spawn(exe, ['foreground', String(Math.floor(parentPid)), String(sampleMs)], spawnOptions)
      : spawn('powershell.exe', [
          '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
          buildForegroundSamplerScript(parentPid, sampleMs)
        ], spawnOptions);
    // Blocked executables can emit an asynchronous error after spawn returns.
    if (!child.pid) child.on('error', () => {});
    child.stdin?.on('error', () => {});
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
      throw new Error('foreground sampler exited before becoming ready');
    }
    process.kill(child.pid, 0);
  } catch (error) {
    child?.stdin?.end();
    lastError = error instanceof Error ? error.message : String(error);
    if (!exe) return null;
    standaloneFailed = true;
    return startForegroundWatcher(onPid, onExit, options);
  }

  startCount += 1;
  if (startCount > 1) {
    restarts += 1;
  }
  lastError = null;

  seenPid = false;
  activeChild = child;
  activeOnPid = onPid;
  activeOnExit = onExit || null;
  stdoutBuffer = '';
  stderrBuffer = '';
  stderrCaptured = false;
  activeHandle = {
    child,
    pid: child.pid,
    startedAt: Date.now(),
    sampleMs
  };

  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    if (activeChild === child) handleStdoutChunk(chunk);
  });
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    if (activeChild === child) handleStderrChunk(chunk);
  });

  const notifyExit = (error?: unknown, exitCode?: number | null): void => {
    if (activeChild !== child) return;
    if (exe) standaloneFailed = true;
    if (error) {
      lastError = error instanceof Error ? error.message : String(error);
    } else if (typeof exitCode === 'number' && exitCode !== 0 && !stderrCaptured) {
      lastError = `foreground sampler exited with code ${exitCode}`;
    }

    const callback = activeOnExit;
    // Clear active state before invoking the callback so a restart from the
    // callback cannot observe a half-dead singleton.
    resetActiveState();
    if (callback) {
      try {
        callback();
      } catch (_) {
        // Exit listeners must never throw.
      }
    }
  };

  child.on('error', (error: unknown) => notifyExit(error));
  child.on('exit', (code: number | null) => notifyExit(undefined, code));

  return activeHandle;
}

export function stopForegroundWatcher(): void {
  const child = activeChild;
  // Suppress the exit callback: a deliberate stop is not a crash and must not
  // schedule a restart.
  activeOnExit = null;

  if (!child) {
    resetActiveState();
    return;
  }

  resetActiveState();

  // EOF normally ends the sampler immediately. Terminate it if it lingers.
  try {
    child.stdin?.end();
  } catch (_) {
    // Best effort stdin close.
  }

  const terminate = setTimeout(() => {
    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
      }
    } catch (_) {
      // Best effort termination.
    }
  }, 400);
  (terminate as unknown as { unref?: () => void }).unref?.();

  const fallback = setTimeout(() => {
    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    } catch (_) {
      // Best effort termination.
    }
  }, 900);
  (fallback as unknown as { unref?: () => void }).unref?.();
}

export function isForegroundWatcherHealthy(): boolean {
  if (!activeChild || !activeHandle) {
    return false;
  }
  if (activeChild.exitCode !== null || activeChild.signalCode !== null) {
    return false;
  }
  try {
    if (typeof activeHandle.pid === 'number' && activeHandle.pid > 0) {
      process.kill(activeHandle.pid, 0);
    }
  } catch (_) {
    return false;
  }
  return true;
}

export function getForegroundWatcherStats(): ForegroundWatcherStats {
  const sampleMs = activeHandle?.sampleMs ?? resolveForegroundSampleMs();
  const startedAt = activeHandle?.startedAt ?? null;
  const uptimeMs = startedAt === null ? null : Math.max(0, Date.now() - startedAt);

  return {
    available: isForegroundWatcherHealthy(),
    backend: activeChild ? (activeChild.spawnfile === 'powershell.exe' ? 'powershell' : 'standalone') : null,
    pid: activeHandle?.pid ?? null,
    startedAt,
    sampleMs,
    changes,
    lastPid,
    restarts,
    lastError,
    uptimeMs,
    estimatedSamples: uptimeMs === null ? null : Math.floor(uptimeMs / sampleMs)
  };
}

export function resetForegroundWatcherForTests(): void {
  try {
    stopForegroundWatcher();
  } catch (_) {
    resetActiveState();
  }

  standaloneFailed = false;
  changes = 0;
  lastPid = null;
  restarts = 0;
  lastError = null;
  startCount = 0;
  stderrBuffer = '';
  stderrCaptured = false;
}
