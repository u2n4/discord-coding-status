'use strict';

import { spawn, type ChildProcess } from 'node:child_process';
import { CLAUDE_DESKTOP_MODEL_LABEL_MAX_LENGTH } from '../../core/detection/claude-desktop-model';
import { displayEffortLabel, speedLabel, type SpeedLabel } from '../../core/presence/effort';
import type { ActiveTool } from '../../core/tools/types';

// Persistent Claude Desktop selected-model sampler (Windows only).
//
// ONE hidden PowerShell child queries ONLY the positively bound CURRENT
// Claude foreground window (expectedPid from the daemon, verified each tick
// via GetForegroundWindow + GetWindowThreadProcessId) for the model selector
// button (Button-only FindAll, exact "Model:" prefix via StartsWith, FIRST
// text child only). No conversation, project, or general UI text is ever
// read, copied, or logged; non-matching button Names are discarded in-helper.
// Output protocol on stdout, change-only (no per-tick spam):
//   MODEL|<label>  positively bound model child label (e.g. Opus 5.5)
//   UNBOUND        foreground is not the expected Desktop PID (focus moved)
//   UNAVAILABLE    foreground matches but the selector is missing/ambiguous
// Failures go to stderr (Write-Error) with bounded exits (2 startup, 3
// consecutive native/UIA), so the daemon falls back to app-only instead of
// showing a stale or guessed model.
//
// Lifecycle mirrors the foreground sampler: the daemon closes stdin on normal
// stop (helper observes EOF and exits within a tick); the helper self-exits
// when the parent PID is gone (polled ~1s) so a crashed daemon cannot orphan
// it. No PowerShell process is spawned per tick: the helper persists while
// its Desktop window is foreground and restarts only on window/PID change.
// The 120ms foreground sampler stays unblocked (separate process); model
// polling runs at 500ms with a cached button selector (fast path re-reads
// the cached element; slow Button-only FindAll runs on a cache miss, when the
// focus moves in split view, and every BUTTON_RESCAN_EVERY_TICKS, because a
// second pane opens without the cached button failing).
//
// Split view has one Model button per pane. The pane in use holds the keyboard
// focus: walking up from the focused element, the first ancestor that contains
// exactly one Model button is that pane. Only runtime ids are read on the way.
// Focus outside every pane keeps the last pick.
//
// Managed UIA notes (see core/detection/claude-desktop-model.ts for URLs):
// managed PropertyConditionFlags has no MatchSubstring, so the "Model:"
// prefix is matched client-side after a Button-only query. Native
// MatchSubstring (0x2) would need a native COM interface and is not used.

export const CLAUDE_DESKTOP_MODEL_SAMPLE_MS_DEFAULT = 500;
export const CLAUDE_DESKTOP_MODEL_SAMPLE_MS_MIN = 250;
export const CLAUDE_DESKTOP_MODEL_SAMPLE_MS_MAX = 2000;
const PARENT_CHECK_EVERY_TICKS = 2;
const BUTTON_RESCAN_EVERY_TICKS = 10;
const MAX_CONSECUTIVE_FAILURES = 20;
const LF = String.fromCharCode(10);

// Both take runtime-id chains, element first and window last. Returns the index
// of the one button chain that shares a pane with the focus, or -1 when the
// focus chain first meets several of them, which means it is outside every pane.
export const CLAUDE_DESKTOP_PANE_PICKER = `function Select-WatchPane($watchFocusChain, $watchButtonChains) { foreach ($watchId in $watchFocusChain) { $watchHits=@(); for ($watchI=0; $watchI -lt $watchButtonChains.Count; $watchI++) { if ($watchButtonChains[$watchI].Contains($watchId)) { $watchHits+=$watchI } }; if ($watchHits.Count -eq 1) { return $watchHits[0] }; if ($watchHits.Count -gt 1) { return -1 } }; return -1 }`;
const CLAUDE_DESKTOP_CHAIN_READER = `function Get-WatchChain($watchEl) { $watchIds=New-Object System.Collections.ArrayList; $watchCur=$watchEl; for ($watchI=0; $watchI -lt 64 -and $watchCur -ne $null; $watchI++) { [void]$watchIds.Add([string]::Join('.',$watchCur.GetRuntimeId())); $watchCur=$watchWalker.GetParent($watchCur) }; return ,$watchIds }`;

function clampSampleMs(sampleMs: number): number {
  const floored = Math.floor(sampleMs);
  if (!Number.isFinite(floored) || floored <= 0) {
    return CLAUDE_DESKTOP_MODEL_SAMPLE_MS_DEFAULT;
  }

  return Math.min(
    CLAUDE_DESKTOP_MODEL_SAMPLE_MS_MAX,
    Math.max(CLAUDE_DESKTOP_MODEL_SAMPLE_MS_MIN, floored)
  );
}

// Builds the sampler script. Exported so tests can assert Button-only scope,
// exact-prefix filtering, first-child-only reads, parent-death/stdin-EOF
// cleanup, and the absence of conversation scraping without spawning
// PowerShell. TS template literals carry the PowerShell: `$watch*` names are
// PowerShell variables (preserved); `${...}` spots are TS-interpolated
// numbers only. The script itself contains no hardcoded PID/HWND/version.
// Some builds expose speed as a separate text child only.
export const CLAUDE_DESKTOP_SPEED_PICKER = String.raw`function Get-WatchSpeed($tail,$button,$condition) {
  if ($tail -match '(?:^|[ ,\u00b7])Ultra[ -]?Fast(?:$|[ ,\u00b7])') { return 'Ultra Fast' }
  if ($tail -match '(?:^|[ ,\u00b7])Fast(?:$|[ ,\u00b7])') { return 'Fast' }
  if ($null -ne $button) {
    $children=$button.FindAll([System.Windows.Automation.TreeScope]::Children,$condition)
    for ($i=1; $i -lt $children.Count; $i++) {
      $name=$children[$i].Current.Name
      if ($name -match '^Ultra[ -]?Fast$') { return 'Ultra Fast' }
      if ($name -eq 'Fast') { return 'Fast' }
    }
  }
  return ''
}`;

export function buildClaudeDesktopModelSamplerScript(
  expectedPid: number,
  parentPid: number,
  sampleMs: number = CLAUDE_DESKTOP_MODEL_SAMPLE_MS_DEFAULT
): string {
  const flooredExpected = Math.floor(expectedPid);
  if (!Number.isFinite(expectedPid) || !Number.isFinite(flooredExpected) || flooredExpected <= 0) {
    throw new Error(`Invalid expected PID for Claude Desktop model sampler: ${String(expectedPid)}`);
  }

  const flooredParent = Math.floor(parentPid);
  if (!Number.isFinite(parentPid) || !Number.isFinite(flooredParent) || flooredParent <= 0) {
    throw new Error(`Invalid parent PID for Claude Desktop model sampler: ${String(parentPid)}`);
  }

  const safeExpected = flooredExpected;
  const safeParent = flooredParent;
  const safeSample = clampSampleMs(sampleMs);

  // NOTE: never name a variable `$pid` (PowerShell automatic variable); every
  // sampler variable uses the `$watch*` prefix. Exactly one Write-Output
  // exists and it emits only the validated state line (MODEL|<label> /
  // UNBOUND / UNAVAILABLE). No button Names, labels, or UI dumps are logged.
  return [
    `$ErrorActionPreference='Stop'`,
    `try { Add-Type -AssemblyName UIAutomationClient } catch { Write-Error ("claude desktop model uia load failed: " + $_.Exception.Message); exit 2 }`,
    `try { Add-Type -Namespace Win32 -Name ClaudeDesktopModelSampler -MemberDefinition '[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr hWnd, out uint lpdwProcessId);' | Out-Null } catch { Write-Error ("claude desktop model type-load failed: " + $_.Exception.Message); exit 2 }`,
    CLAUDE_DESKTOP_SPEED_PICKER,
    `$watchParent=${safeParent}`,
    `if ($watchParent -le 0) { Write-Error ("claude desktop model invalid parent"); exit 2 }`,
    `$watchExpected=${safeExpected}`,
    `if ($watchExpected -le 0) { Write-Error ("claude desktop model invalid expected pid"); exit 2 }`,
    `$watchSample=${safeSample}`,
    `$watchLast='__INIT__'`,
    `$watchTicks=0`,
    `$watchFail=0`,
    `$watchButton=$null`,
    `$watchSplit=$false`,
    `$watchFocusId=''`,
    `$watchWalker=[System.Windows.Automation.TreeWalker]::ControlViewWalker`,
    CLAUDE_DESKTOP_PANE_PICKER,
    CLAUDE_DESKTOP_CHAIN_READER,
    `$watchStdin=$null`,
    `$watchAsync=$null`,
    `$watchBuf=$null`,
    `try { $watchStdin=[Console]::OpenStandardInput(); $watchBuf=New-Object byte[] 16; $watchAsync=$watchStdin.BeginRead($watchBuf,0,$watchBuf.Length,$null,$null) } catch { $watchStdin=$null; $watchAsync=$null }`,
    `while ($true) {`,
    ` if ($watchAsync -ne $null) { try { if ($watchAsync.AsyncWaitHandle.WaitOne(0)) { try { $null=$watchStdin.EndRead($watchAsync) } catch {} exit 0 } } catch { exit 0 } }`,
    ` $watchTicks++; if (($watchTicks % ${PARENT_CHECK_EVERY_TICKS}) -eq 0) { try { $watchParentProc=Get-Process -Id $watchParent -ErrorAction Stop; if ($null -eq $watchParentProc) { exit 0 } } catch { exit 0 } }`,
    ` $watchFg=0; $watchHwnd=[IntPtr]::Zero`,
    ` try { $watchHwnd=[Win32.ClaudeDesktopModelSampler]::GetForegroundWindow(); if ($watchHwnd -ne $null -and $watchHwnd -ne [IntPtr]::Zero) { $watchOwner=[uint32]0; $watchTid=[Win32.ClaudeDesktopModelSampler]::GetWindowThreadProcessId($watchHwnd,[ref]$watchOwner); if ($watchTid -ne 0 -and $watchOwner -ne 0) { $watchFg=[int]$watchOwner; $watchFail=0 } else { $watchFail++; $watchFg=0 } } else { $watchFail=0; $watchFg=0; $watchHwnd=[IntPtr]::Zero } } catch { $watchFail++; $watchFg=0; $watchHwnd=[IntPtr]::Zero; if ($watchFail -ge ${MAX_CONSECUTIVE_FAILURES}) { Write-Error ("claude desktop model native api failed: " + $_.Exception.Message); exit 3 } }`,
    ` if ($watchFail -ge ${MAX_CONSECUTIVE_FAILURES}) { Write-Error ("claude desktop model native api failed consecutively"); exit 3 }`,
    ` $watchState='UNAVAILABLE'`,
    ` if ($watchFg -ne $watchExpected) { $watchButton=$null; $watchSplit=$false; $watchFocusId=''; $watchState='UNBOUND' } else {`,
    ` try { $watchRoot=[System.Windows.Automation.AutomationElement]::FromHandle($watchHwnd); if ($watchRoot -ne $null -and $watchRoot.Current.ProcessId -eq $watchExpected) {`,
    ` $watchFound=$null`,
    ` if ($watchButton -ne $null) { try { $watchCachedName=$watchButton.Current.Name; if ($watchCachedName -ne $null -and $watchCachedName.Trim().StartsWith('Model:')) { $watchFound=$watchButton } else { $watchButton=$null } } catch { $watchButton=$null } }`,
    ` $watchNowFocus=$null; $watchNowId=''`,
    ` if ($watchSplit -or $watchFound -eq $null) { try { $watchNowFocus=[System.Windows.Automation.AutomationElement]::FocusedElement; if ($watchNowFocus -ne $null -and $watchNowFocus.Current.ProcessId -eq $watchExpected) { $watchNowId=[string]::Join('.',$watchNowFocus.GetRuntimeId()) } else { $watchNowFocus=$null } } catch { $watchNowFocus=$null; $watchNowId='' } }`,
    ` if ($watchFound -eq $null -or ($watchTicks % ${BUTTON_RESCAN_EVERY_TICKS}) -eq 0 -or ($watchSplit -and $watchNowId -ne $watchFocusId)) { $watchCond=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button); $watchButtons=$watchRoot.FindAll([System.Windows.Automation.TreeScope]::Descendants, $watchCond); $watchMatches=New-Object System.Collections.ArrayList; foreach ($watchB in $watchButtons) { try { $watchN=$watchB.Current.Name } catch { continue }; if ($watchN -ne $null -and $watchN.Trim().StartsWith('Model:')) { [void]$watchMatches.Add($watchB) } }; $watchSplit=$watchMatches.Count -gt 1; $watchFocusId=$watchNowId; if ($watchMatches.Count -eq 1) { $watchFound=$watchMatches[0]; $watchButton=$watchFound } elseif ($watchMatches.Count -eq 0) { $watchFound=$null; $watchButton=$null } elseif ($watchNowFocus -ne $null) { $watchPane=-1; try { $watchChains=New-Object System.Collections.ArrayList; foreach ($watchB in $watchMatches) { [void]$watchChains.Add((Get-WatchChain $watchB)) }; $watchPane=Select-WatchPane (Get-WatchChain $watchNowFocus) $watchChains } catch { $watchPane=-1 }; if ($watchPane -ge 0) { $watchFound=$watchMatches[$watchPane]; $watchButton=$watchFound } } }`,
    ` if ($watchFound -ne $null) { try { $watchChildCond=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Text); $watchChild=$watchFound.FindFirst([System.Windows.Automation.TreeScope]::Children, $watchChildCond); if ($watchChild -ne $null) { $watchLabel=$watchChild.Current.Name; if ($watchLabel -ne $null) { $watchLabel=$watchLabel.Trim(); if ($watchLabel -ne '' -and $watchLabel.Length -le ${CLAUDE_DESKTOP_MODEL_LABEL_MAX_LENGTH}) { $watchEffort=''; $watchSpeed=''; try { $watchFull=$watchFound.Current.Name; if ($watchFull -ne $null) { $watchBody=$watchFull.Trim().Substring(6).Trim(); if ($watchBody.StartsWith($watchLabel,[System.StringComparison]::OrdinalIgnoreCase)) { $watchTail=$watchBody.Substring($watchLabel.Length).Trim(); $watchUltra=$watchTail -match '(?i)(?:^|[^A-Za-z0-9])(?:Ultracode|Ultra\\s+Code)(?:$|[^A-Za-z0-9])'; $watchBase=if ($watchTail -match '(?i)(?:^|[^A-Za-z0-9])(?:Extra(?:\\s+High)?|XHigh|X-High)(?:$|[^A-Za-z0-9])') { 'XHigh' } elseif ($watchTail -match '(?i)(?:^|[^A-Za-z0-9])Max(?:\\s+Effort)?(?:$|[^A-Za-z0-9])') { 'Max' } else { '' }; $watchEffort=if ($watchUltra -and $watchBase -ne '') { $watchBase+'+Ultracode' } elseif ($watchUltra) { 'Ultracode' } else { $watchBase }; $watchSpeed=Get-WatchSpeed $watchTail $watchFound $watchChildCond } } } catch {}; $watchState=if ($watchSpeed -ne '') { 'MODEL|'+$watchLabel+'|'+$watchEffort+'|'+$watchSpeed } elseif ($watchEffort -ne '') { 'MODEL|'+$watchLabel+'|'+$watchEffort } else { 'MODEL|'+$watchLabel } } } } } catch { $watchState='UNAVAILABLE' } }`,
    ` }; $watchFail=0 } catch { $watchFail++; if ($watchFail -ge ${MAX_CONSECUTIVE_FAILURES}) { Write-Error ("claude desktop model uia failed: " + $_.Exception.Message); exit 3 } }`,
    ` }`,
    ` if ($watchState -ne $watchLast) { $watchLast=$watchState; Write-Output $watchState }`,
    ` Start-Sleep -Milliseconds $watchSample`,
    `}`
  ].join('; ');
}

export type ClaudeDesktopModelEvent =
  | { kind: 'model'; model: string; effort?: string | null; speed?: SpeedLabel }
  | { kind: 'unbound' }
  | { kind: 'unavailable' };

export interface ClaudeDesktopModelWatcherStats {
  available: boolean;
  pid: number | null;
  expectedPid: number | null;
  startedAt: number | null;
  sampleMs: number;
  changes: number;
  lastModel: string | null;
  lastState: string | null;
  restarts: number;
  lastError: string | null;
  uptimeMs: number | null;
}

export interface ClaudeDesktopModelWatcherHandle {
  child: ChildProcess;
  pid: number;
  expectedPid: number;
  startedAt: number;
  sampleMs: number;
}

let activeChild: ChildProcess | null = null;
let activeHandle: ClaudeDesktopModelWatcherHandle | null = null;
let activeOnEvent: ((event: ClaudeDesktopModelEvent) => void) | null = null;
let activeOnExit: (() => void) | null = null;
let stdoutBuffer = '';
let stderrBuffer = '';
let stderrCaptured = false;
let changes = 0;
let lastModel: string | null = null;
let lastState: string | null = null;
let restarts = 0;
let lastError: string | null = null;
let startCount = 0;

function resetActiveState(): void {
  activeChild = null;
  activeHandle = null;
  activeOnEvent = null;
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
  const line = stderrBuffer.split(LF).map((entry) => entry.trim()).find(Boolean);
  if (line) {
    lastError = line.slice(0, 512);
    stderrCaptured = true;
  }
}

function emitEvent(event: ClaudeDesktopModelEvent, stateKey: string): void {
  if (stateKey === lastState && changes > 0) {
    return;
  }
  changes += 1;
  lastState = stateKey;
  if (event.kind === 'model') {
    lastModel = event.model;
  }
  try {
    activeOnEvent?.(event);
  } catch (_) {
    // Listener errors must never kill the sampler loop.
  }
}

function handleStdoutChunk(chunk: string): void {
  stdoutBuffer += chunk;
  const lines = stdoutBuffer.split(LF);
  stdoutBuffer = lines.pop() || '';

  for (const rawLine of lines) {
    const text = rawLine.trim();
    if (!text) {
      continue;
    }

    if (text.startsWith('MODEL|')) {
      const payload = text.slice('MODEL|'.length);
      const separator = payload.indexOf('|');
      const label = (separator === -1 ? payload : payload.slice(0, separator)).trim();
      const [rawEffort, rawSpeed] = separator === -1 ? [] : payload.slice(separator + 1).split('|');
      const speed = speedLabel(rawSpeed);
      const effort = rawEffort ? displayEffortLabel(rawEffort) : null;
      if (!label || label.length > CLAUDE_DESKTOP_MODEL_LABEL_MAX_LENGTH) {
        emitEvent({ kind: 'unavailable' }, 'UNAVAILABLE');
        continue;
      }
      const key = `MODEL|${label}|${effort ?? ''}|${speed ?? ''}`;
      emitEvent({ kind: 'model', model: label, ...(effort ? { effort } : {}), ...(speed ? { speed } : {}) }, key);
      continue;
    }

    if (text === 'UNBOUND') {
      emitEvent({ kind: 'unbound' }, 'UNBOUND');
      continue;
    }

    if (text === 'UNAVAILABLE') {
      emitEvent({ kind: 'unavailable' }, 'UNAVAILABLE');
      continue;
    }

    // Unknown lines are ignored (fail closed, never crash on helper skew).
  }
}

export interface StartClaudeDesktopModelWatcherOptions {
  expectedPid: number;
  parentPid?: number;
  sampleMs?: number;
}

export function startClaudeDesktopModelWatcher(
  onEvent: (event: ClaudeDesktopModelEvent) => void,
  onExit?: () => void,
  options?: StartClaudeDesktopModelWatcherOptions
): ClaudeDesktopModelWatcherHandle | null {
  const expectedPid = options?.expectedPid;
  if (!Number.isFinite(expectedPid as number) || Math.floor(expectedPid as number) <= 0) {
    lastError = `claude desktop model watcher invalid expected PID: ${String(expectedPid)}`;
    return null;
  }
  const parentPid = options?.parentPid ?? process.pid;
  if (!Number.isFinite(parentPid) || Math.floor(parentPid) <= 0) {
    lastError = `claude desktop model watcher invalid parent PID: ${String(parentPid)}`;
    return null;
  }

  if (process.platform !== 'win32') {
    return null;
  }

  const safeExpected = Math.floor(expectedPid as number);

  // ONE helper: reuse while healthy for the same PID; restart (stop + spawn)
  // when the bound window changed. The old child self-exits via stdin EOF and
  // parent checks, so a brief overlap on window switch cannot orphan.
  if (activeChild && activeChild.exitCode === null && activeChild.signalCode === null) {
    if (activeHandle && activeHandle.expectedPid === safeExpected) {
      return activeHandle;
    }
    try {
      stopClaudeDesktopModelWatcher();
    } catch (_) {
      resetActiveState();
    }
  }

  const sampleMs = clampSampleMs(options?.sampleMs ?? CLAUDE_DESKTOP_MODEL_SAMPLE_MS_DEFAULT);
  let script: string;
  try {
    script = buildClaudeDesktopModelSamplerScript(safeExpected, parentPid, sampleMs);
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error);
    return null;
  }

  let child: ChildProcess;
  try {
    child = spawn('powershell.exe', [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      script
    ], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: false
    });
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error);
    return null;
  }

  if (!child.pid) {
    lastError = 'claude desktop model sampler spawned without a PID';
    try {
      child.kill();
    } catch (_) {
      // Best effort cleanup for a failed spawn.
    }
    return null;
  }

  if (child.exitCode !== null || child.signalCode !== null) {
    lastError = 'claude desktop model sampler exited before becoming ready';
    return null;
  }
  try {
    process.kill(child.pid, 0);
  } catch (_) {
    lastError = 'claude desktop model sampler PID is not alive after spawn';
    return null;
  }

  startCount += 1;
  if (startCount > 1) {
    restarts += 1;
  }
  lastError = null;

  activeChild = child;
  activeOnEvent = onEvent;
  activeOnExit = onExit || null;
  stdoutBuffer = '';
  stderrBuffer = '';
  stderrCaptured = false;
  activeHandle = {
    child,
    pid: child.pid,
    expectedPid: safeExpected,
    startedAt: Date.now(),
    sampleMs
  };

  try {
    child.stdin?.on('error', () => {});
  } catch (_) {
    // stdin error listeners are best effort.
  }

  try {
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string | Buffer) => {
      handleStdoutChunk(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    });
  } catch (_) {
    // stdout listeners are best effort.
  }

  try {
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string | Buffer) => {
      handleStderrChunk(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    });
  } catch (_) {
    // stderr listeners are best effort.
  }

  const notifyExit = (error?: unknown, exitCode?: number | null): void => {
    if (error) {
      lastError = error instanceof Error ? error.message : String(error);
    } else if (typeof exitCode === 'number' && exitCode !== 0 && !stderrCaptured) {
      lastError = `claude desktop model sampler exited with code ${exitCode}`;
    }

    const callback = activeOnExit;
    const wasActive = activeChild === child;
    if (wasActive) {
      resetActiveState();
    }

    if (wasActive && callback) {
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

export function stopClaudeDesktopModelWatcher(): void {
  const child = activeChild;
  activeOnExit = null;

  if (!child) {
    resetActiveState();
    return;
  }

  resetActiveState();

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

export function isClaudeDesktopModelWatcherHealthy(): boolean {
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

export function getClaudeDesktopModelWatcherStats(): ClaudeDesktopModelWatcherStats {
  const sampleMs = activeHandle?.sampleMs ?? CLAUDE_DESKTOP_MODEL_SAMPLE_MS_DEFAULT;
  const startedAt = activeHandle?.startedAt ?? null;
  const uptimeMs = startedAt === null ? null : Math.max(0, Date.now() - startedAt);

  return {
    available: isClaudeDesktopModelWatcherHealthy(),
    pid: activeHandle?.pid ?? null,
    expectedPid: activeHandle?.expectedPid ?? null,
    startedAt,
    sampleMs,
    changes,
    lastModel,
    lastState,
    restarts,
    lastError,
    uptimeMs
  };
}

export function resetClaudeDesktopModelWatcherForTests(): void {
  try {
    stopClaudeDesktopModelWatcher();
  } catch (_) {
    resetActiveState();
  }

  changes = 0;
  lastModel = null;
  lastState = null;
  restarts = 0;
  lastError = null;
  startCount = 0;
  stderrBuffer = '';
  stderrCaptured = false;
  clearVerifiedClaudeDesktopModel();
}

export interface VerifiedClaudeDesktopModel {
  pid: number;
  model: string;
  effort?: string | null;
  speed?: SpeedLabel;
  updatedAt: number;
  /** Last time the Desktop window was seen focused (or the model re-read). */
  observedAt: number;
}

/**
 * How long a verified Desktop model may be retained without a fresh Desktop
 * observation (focus or helper event). Past this age the label is dropped and
 * Claude falls back to app-only / its own CLI model.
 */
export const CLAUDE_DESKTOP_MODEL_RETENTION_MS = 10 * 60_000;

let verifiedDesktopModel: VerifiedClaudeDesktopModel | null = null;

export function getVerifiedClaudeDesktopModel(): VerifiedClaudeDesktopModel | null {
  return verifiedDesktopModel ? { ...verifiedDesktopModel } : null;
}

export function setVerifiedClaudeDesktopModel(
  pid: number,
  model: string,
  nowOrEffort: number | string | null = Date.now(),
  maybeNow?: number,
  speed?: SpeedLabel
): void {
  if (!Number.isFinite(pid) || Math.floor(pid) <= 0) {
    return;
  }
  if (typeof model !== 'string') {
    return;
  }
  const label = model.trim();
  if (!label || label.length > CLAUDE_DESKTOP_MODEL_LABEL_MAX_LENGTH) {
    return;
  }
  const effort = typeof nowOrEffort === 'string' ? displayEffortLabel(nowOrEffort) : null;
  const now = typeof nowOrEffort === 'number' ? nowOrEffort : (maybeNow ?? Date.now());
  verifiedDesktopModel = {
    pid: Math.floor(pid),
    model: label,
    ...(effort ? { effort } : {}),
    ...(speed ? { speed } : {}),
    updatedAt: now,
    observedAt: now
  };
}

/** Refreshes the observation time while the bound Desktop PID is focused. */
export function touchVerifiedClaudeDesktopModel(pid: number, now = Date.now()): void {
  if (verifiedDesktopModel && verifiedDesktopModel.pid === Math.floor(pid)) {
    verifiedDesktopModel = { ...verifiedDesktopModel, observedAt: now };
  }
}

export function isVerifiedClaudeDesktopModelFresh(
  entry: VerifiedClaudeDesktopModel | null,
  now = Date.now()
): boolean {
  if (!entry || !Number.isFinite(entry.observedAt)) {
    return false;
  }
  const age = now - entry.observedAt;
  return age >= 0 && age <= CLAUDE_DESKTOP_MODEL_RETENTION_MS;
}

export function clearVerifiedClaudeDesktopModel(): void {
  verifiedDesktopModel = null;
}

export function resetClaudeDesktopModelCacheForTests(): void {
  verifiedDesktopModel = null;
}

/**
 * - `model` / `app-only`: the Claude Desktop window IS the foreground, so the
 *   Claude family entry is shown as the Desktop surface (a background CLI hook
 *   never supplies the label while Desktop is focused).
 * - `retained`: Desktop is NOT focused (Discord/browser/unknown foreground).
 *   The Desktop label is kept only for the Desktop tool itself, or for a
 *   Claude entry with no newer hook evidence than the last Desktop
 *   observation. A Claude Code hook tool with newer activity keeps its own
 *   model (never relabelled).
 */
export type ClaudeDesktopDisplayOverride =
  | { kind: 'model'; model: string; effort?: string | null; speed?: SpeedLabel }
  | { kind: 'app-only' }
  | { kind: 'retained'; model: string; effort?: string | null; speed?: SpeedLabel; observedAt: number }
  | null;

export const CLAUDE_DESKTOP_PROVIDER_ID = 'claudeApp';

function truncateDesktopDetails(value: string): string {
  // Mirrors presence-text truncation (128, ellipsis) for already-trimmed
  // single-line UI labels; adapters cannot import top-level presence-text.
  const text = value.trim();
  if (text.length <= 128) {
    return text;
  }
  return text.slice(0, 125) + '...';
}

function retainedOverrideApplies(tool: ActiveTool, observedAt: number): boolean {
  if (tool.providerId === CLAUDE_DESKTOP_PROVIDER_ID) {
    return true;
  }
  if (tool.source !== 'hook') {
    // Process-only Claude Code carries no activity timestamp (re-stamped each
    // poll), so it is no evidence against the last Desktop observation.
    return true;
  }
  const hookAt = typeof tool.updatedAt === 'number' && Number.isFinite(tool.updatedAt) ? tool.updatedAt : 0;
  return hookAt <= observedAt;
}

export function applyClaudeDesktopDisplayOverride(
  tools: readonly ActiveTool[],
  override: ClaudeDesktopDisplayOverride
): ActiveTool[] {
  if (!Array.isArray(tools)) {
    return [];
  }
  if (!override) {
    return [...tools];
  }

  let touched = false;
  const next = tools.map((tool) => {
    if (!tool || tool.family !== 'claude') {
      return tool;
    }
    if (override.kind === 'retained' && !retainedOverrideApplies(tool, override.observedAt)) {
      return tool;
    }
    touched = true;
    const desktop = { ...tool, providerId: CLAUDE_DESKTOP_PROVIDER_ID };
    if (override.kind === 'app-only') {
      return { ...desktop, details: '', state: '', model: null };
    }
    const label = override.model.trim();
    if (!label) {
      return { ...desktop, details: '', state: '', model: null };
    }
    const visibleEffort = displayEffortLabel(override.effort);
    const tags = [visibleEffort, speedLabel(override.speed)].filter(Boolean).join(' · ');
    const suffix = tags && !label.endsWith(` (${tags})`) ? ` (${tags})` : '';
    return {
      ...desktop,
      details: truncateDesktopDetails(`Model: ${label}${suffix}`),
      state: '',
      model: label,
      ...(visibleEffort ? { effort: visibleEffort } : {})
    };
  });

  return touched ? next : [...tools];
}

/**
 * Restart policy for the persistent PowerShell helpers (UIA model sampler and
 * foreground sampler): exponential backoff 1s, 2s, 4s ... capped at 60s,
 * reset after a healthy run, and an optional give-up after N consecutive
 * failures for the same target key (e.g. Desktop PID) until the key changes.
 */
export const HELPER_RESTART_BASE_MS = 1000;
export const HELPER_RESTART_CAP_MS = 60_000;
export const HELPER_HEALTHY_RUN_MS = 30_000;

export function helperRestartDelayMs(consecutiveFailures: number): number {
  const failures = Math.max(1, Math.floor(Number.isFinite(consecutiveFailures) ? consecutiveFailures : 1));
  return Math.min(HELPER_RESTART_CAP_MS, HELPER_RESTART_BASE_MS * 2 ** Math.min(failures - 1, 16));
}

export class HelperRestartBackoff {
  failures = 0;
  key: number | null = null;
  startedAt = 0;
  nextStartAt = 0;

  constructor(private readonly giveUpAfter = Number.POSITIVE_INFINITY) {}

  /** Records a helper start for `key`; a new key clears failure history. */
  noteStart(key: number | null, now = Date.now()): void {
    if (key !== this.key) {
      this.failures = 0;
      this.nextStartAt = 0;
      this.key = key;
    }
    this.startedAt = now;
  }

  /** Records an unexpected exit; returns the delay before the next start, or null when given up. */
  noteExit(now = Date.now()): number | null {
    if (this.startedAt > 0 && now - this.startedAt >= HELPER_HEALTHY_RUN_MS) {
      this.failures = 0;
    }
    this.failures += 1;
    this.startedAt = 0;
    if (this.failures >= this.giveUpAfter) {
      this.nextStartAt = Number.POSITIVE_INFINITY;
      return null;
    }
    const delay = helperRestartDelayMs(this.failures);
    this.nextStartAt = now + delay;
    return delay;
  }

  /** Records an intentional stop (focus left): a long enough run counts as healthy. */
  noteStop(now = Date.now()): void {
    if (this.startedAt > 0 && now - this.startedAt >= HELPER_HEALTHY_RUN_MS) {
      this.failures = 0;
    }
    this.startedAt = 0;
  }

  canStart(key: number | null, now = Date.now()): boolean {
    if (key !== this.key) {
      return true;
    }
    return now >= this.nextStartAt;
  }

  isGivenUp(key: number | null): boolean {
    return key === this.key && this.nextStartAt === Number.POSITIVE_INFINITY;
  }

  reset(): void {
    this.failures = 0;
    this.key = null;
    this.startedAt = 0;
    this.nextStartAt = 0;
  }
}
