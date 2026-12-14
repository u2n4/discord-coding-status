'use strict';

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { renderStatusSummary, sessionToActivityItem } from './commands/status/summary';
import { installWindowsHelper } from './adapters/system/windows-helper';
import { detectSetupTools } from './adapters/system/installed-tools';
import { runMetaCommand } from './commands/meta/command';
import { runMenuCommand } from './commands/menu/command';
import { runConfigCommand } from './commands/config/command';
import { runAdvancedConfigEditor } from './commands/config/editor';
import {
  BOOLEAN_CONFIG_KEYS,
  DEFAULT_ACTIVITY_STYLE,
  DEFAULT_CODEX_AUTH_FILE,
  DEFAULT_CODEX_QUOTA_SOURCE,
  DEFAULT_DETAIL_LEVEL,
  ENV_CONFIG_ALIASES
} from './commands/config/schema';
import {
  defaultDisplayLayout,
  normalizeActivityStyle,
  normalizeCodexQuotaSource,
  normalizeDetailLevel,
  parseDotEnv,
  parseOptionalBoolean,
  readJsonConfigFile
} from './commands/config/settings';
import { runSetupCommand } from './commands/setup/command';
import { buildSetupToolRows } from './commands/setup/tools';
import { runHooksCommand } from './commands/hooks/command';
import { runQuotaCommand } from './commands/quota/command';
import {
  DAEMON_COMMAND_LINE_PATTERN,
  getMacLaunchAgentPath,
  installMacLaunchAgent,
  installWindowsScheduledTask,
  preserveWindowsLaunchers,
  queryWindowsTaskTarget,
  windowsLauncherPaths,
  restartManagedDaemon
} from './adapters/startup/service';
import type { DaemonRefreshResult } from './adapters/startup/types';
import { parsePositionals, getArgString, type CommandArgs } from './commands/args';
import { resolveRuntimeInstallCommand } from './core/runtime/install-command';
import type { SetupHookSummary } from './commands/setup/types';
import {
  detectedHookInstallers,
  findHookInstaller,
  hookInstallers
} from './hook-installers';
import {
  DEFAULT_CLAUDE_CLIENT_ID,
  DEFAULT_CODEX_CLIENT_ID,
  DEFAULT_OPENCODE_CLIENT_ID,
  DEFAULT_PI_CLIENT_ID,
  DEFAULT_GROK_CLIENT_ID,
  DEFAULT_CURSOR_CLIENT_ID,
  DEFAULT_MUSE_CLIENT_ID,
  DEFAULT_ANTIGRAVITY_CLIENT_ID,
  DEFAULT_T3_CLIENT_ID,
  requireToolPresence,
  toolProviders
} from './providers/registry';
import {
  APP_ID,
  APP_TITLE,
  APP_AUTHOR,
  APP_WEBSITE,
  APP_REPOSITORY,
  APP_LICENSE,
  MACOS_LAUNCH_AGENT_ID,
  getWindowsTaskName,
  isDaemonRestartSkipped,
  PI_EXTENSION_TARGET,
  OPENCODE_PLUGIN_TARGET,
  USER_DATA_DIR,
  CONFIG_DIR,
  CONFIG_FILE,
  LEGACY_CONFIG_FILE,
  DEFAULT_STATE_FILE,
  STATE_FILE,
  CONFIG_EDITOR_FIELDS,
  CODEX_HOME,
  CODEX_CLIENT_ID,
  CLAUDE_CLIENT_ID,
  OPENCODE_CLIENT_ID,
  PI_CLIENT_ID,
  GROK_CLIENT_ID,
  CURSOR_CLIENT_ID,
  MUSE_CLIENT_ID,
  ANTIGRAVITY_CLIENT_ID,
  T3_CLIENT_ID,
  DETAIL_LEVEL,
  CODEX_QUOTA_SOURCE,
  CODEX_BIN,
  VERSION,
  dim,
  success,
  warning,
  danger,
  accent,
  compactHomePath,
  getPackageRoot,
  logError
} from './env';
import { cleanupStateSessions, claudeQuotaRequestOptions, debugLog, readStateFile } from './state-store';
import {
  claudeQuotaEngine,
  fetchAllHarnessQuotas,
  getNativeCodexQuotaText,
  getNativeCursorQuotaText,
  getNativeGrokQuotaText,
  getNativeOpencodeQuotaText
} from './quota';
import { readDaemonLock, startDaemon, stopDaemonFromLock } from './daemon';
import {
  installLinuxAutostart,
  linuxAutostartPath,
  linuxDesktopEntry,
  linuxLauncherMatches,
  readLinuxAutostart,
  startLinuxDaemon,
  uninstallLinuxAutostart
} from './adapters/startup/linux';

function getInstallDirectory(): string {
  return path.join(CONFIG_DIR, 'app');
}

function getLogDirectory(): string {
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Logs', APP_ID);
  }
  return path.join(CONFIG_DIR, 'logs');
}

function getRuntimeScriptPath(baseDirectory = getPackageRoot()): string {
  return path.join(baseDirectory, 'dist', 'cli.js');
}

let daemonStopAttempted = false;

// Stops only the daemon PID recorded in its lock (identity-verified) so a
// following task /Run can take the lock.
function stopManagedDaemonFromLock(): void {
  const result = stopDaemonFromLock();
  if (result === 'still-running') {
    if (process.platform === 'linux') throw new Error('Could not verify or stop the previous Linux daemon.');
    console.log(warning('The running daemon did not exit in time; the restarted daemon may refuse to start.'));
  }
}

function startLinuxRuntime(): void {
  startLinuxDaemon(getRuntimeScriptPath(getInstallDirectory()), getLogDirectory(), () => readDaemonLock()?.pid);
}

function refreshManagedDaemon(skipRestart = isDaemonRestartSkipped()): DaemonRefreshResult {
  if (process.platform === 'linux' && !skipRestart) {
    try {
      if (readLinuxAutostart() === null) return { status: 'not-installed' };
      stopManagedDaemonFromLock();
      startLinuxRuntime();
      return { status: 'restarted' };
    } catch (error) {
      return { status: 'failed', error: error instanceof Error ? error.message : String(error) };
    }
  }
  return restartManagedDaemon({
    macosLaunchAgentId: MACOS_LAUNCH_AGENT_ID,
    windowsTaskName: getWindowsTaskName(),
    skipRestart,
    stopDaemon: stopManagedDaemonFromLock
  });
}

function stopRunningDaemonForUpdate(): void {
  if (isDaemonRestartSkipped()) {
    return;
  }

  if (process.platform === 'linux') {
    stopManagedDaemonFromLock();
  } else if (process.platform === 'win32') {
    try {
      execFileSync('schtasks', ['/End', '/TN', getWindowsTaskName()], { stdio: 'ignore' });
    } catch (_) {}

    try {
      execFileSync('powershell.exe', [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        // Only node/bun whose SCRIPT is <...discord-coding-status...>\dist\cli.js and
        // whose first argument is `daemon`. Wildcard matches on the whole command
        // line also killed shells, editors and agents that merely mentioned it.
        `Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='bun.exe'" | Where-Object { $_.CommandLine -match '${DAEMON_COMMAND_LINE_PATTERN}' -and $_.ProcessId -ne ${process.pid} } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`
      ], { stdio: 'ignore' });
    } catch (_) {
      try {
        execFileSync('taskkill', ['/F', '/FI', 'WINDOWTITLE eq discord-coding-status*'], { stdio: 'ignore' });
      } catch (_) {}
    }
  } else if (process.platform === 'darwin') {
    try {
      const plistPath = getMacLaunchAgentPath(MACOS_LAUNCH_AGENT_ID);
      const domain = `gui/${process.getuid ? process.getuid() : ''}`;
      execFileSync('launchctl', ['bootout', domain, plistPath], { stdio: 'ignore' });
    } catch (_) {}
    stopManagedDaemonFromLock();
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function removeDirectoryWithRetry(target: string, maxAttempts = 5): void {
  if (!fs.existsSync(target)) {
    return;
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      return;
    } catch (error) {
      if (attempt === maxAttempts) {
        try {
          const trashDir = `${target}.old-${Date.now()}`;
          fs.renameSync(target, trashDir);
          try {
            fs.rmSync(trashDir, { recursive: true, force: true });
          } catch (_) {}
          return;
        } catch (_) {
          throw error;
        }
      }
      sleepSync(100 * attempt);
    }
  }
}

function replaceDirectorySafe(sourceTemp: string, destination: string): void {
  removeDirectoryWithRetry(destination);

  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      fs.renameSync(sourceTemp, destination);
      return;
    } catch (error) {
      if (attempt === 5) {
        fs.cpSync(sourceTemp, destination, { recursive: true, force: true });
        fs.rmSync(sourceTemp, { recursive: true, force: true });
        return;
      }
      sleepSync(100 * attempt);
    }
  }
}

function copyPathIfExists(source: string, target: string): void {
  if (!fs.existsSync(source)) {
    return;
  }

  fs.cpSync(source, target, {
    recursive: true,
    force: true,
    filter: (entry: string) => {
      const basename = path.basename(entry);
      return !['.git', '.DS_Store', 'coverage', 'states.json', 'states.json.lock'].includes(basename);
    }
  });
}

function readRuntimeDependencyNames(packageRoot: string): string[] {
  const packageFile = path.join(packageRoot, 'package.json');
  const manifest = JSON.parse(fs.readFileSync(packageFile, 'utf8')) as {
    dependencies?: Record<string, string>;
  };
  return Object.keys(manifest.dependencies || {}).sort();
}

function missingRuntimeDependencies(runtimeRoot: string, dependencies: string[]): string[] {
  return dependencies.filter((name) => !fs.existsSync(path.join(runtimeRoot, 'node_modules', name, 'package.json')));
}

function installRuntimeDependencies(runtimeRoot: string): void {
  const npmExecPath = process.env.npm_execpath;
  const { command, args } = resolveRuntimeInstallCommand({
    packageManagerPath: npmExecPath,
    packageManagerPathExists: Boolean(npmExecPath && fs.existsSync(npmExecPath)),
    platform: process.platform,
    runtimePath: process.execPath,
    comSpec: process.env.ComSpec
  });

  try {
    execFileSync(command, args, {
      cwd: runtimeRoot,
      stdio: ['ignore', 'ignore', 'pipe']
    });
  } catch (error) {
    const stderr = error && typeof error === 'object' && 'stderr' in error
      ? String((error as { stderr?: Buffer | string }).stderr || '').trim()
      : '';
    throw new Error(`Failed to install runtime dependencies${stderr ? `: ${stderr}` : '.'}`);
  }
}

function copyRuntimeToInstallDir(): string {
  const packageRoot = getPackageRoot();
  const builtScript = getRuntimeScriptPath(packageRoot);
  if (!fs.existsSync(builtScript)) {
    throw new Error('Missing dist build. Run `npm run build` before setup when working from source.');
  }

  daemonStopAttempted = true;
  stopRunningDaemonForUpdate();

  const installDir = getInstallDirectory();
  const tempDir = `${installDir}.tmp-${process.pid}`;
  fs.rmSync(tempDir, { recursive: true, force: true });
  fs.mkdirSync(tempDir, { recursive: true, mode: 0o700 });

  try {
    copyPathIfExists(path.join(packageRoot, 'dist'), path.join(tempDir, 'dist'));
    copyPathIfExists(path.join(packageRoot, 'node_modules'), path.join(tempDir, 'node_modules'));
    copyPathIfExists(path.join(packageRoot, 'package.json'), path.join(tempDir, 'package.json'));
    copyPathIfExists(path.join(packageRoot, 'README.md'), path.join(tempDir, 'README.md'));
    copyPathIfExists(path.join(packageRoot, 'LICENSE'), path.join(tempDir, 'LICENSE'));

    const runtimeDependencies = readRuntimeDependencyNames(tempDir);
    let missingDependencies = missingRuntimeDependencies(tempDir, runtimeDependencies);
    if (missingDependencies.length > 0) {
      installRuntimeDependencies(tempDir);
      missingDependencies = missingRuntimeDependencies(tempDir, runtimeDependencies);
    }
    if (missingDependencies.length > 0) {
      throw new Error(`Missing runtime dependencies: ${missingDependencies.join(', ')}`);
    }

    if (process.platform === 'win32' && !installWindowsHelper(tempDir)) {
      console.log(warning('Using PowerShell for Windows process and foreground detection.'));
    }
    preserveWindowsLaunchers(installDir, tempDir, APP_ID);
    replaceDirectorySafe(tempDir, installDir);
    return getRuntimeScriptPath(installDir);
  } catch (error) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
}

function readSetupConfigEntries(): Record<string, string> {
  const legacy = fs.existsSync(LEGACY_CONFIG_FILE)
    ? parseDotEnv(fs.readFileSync(LEGACY_CONFIG_FILE, 'utf8'))
    : {};

  return {
    ...legacy,
    ...readJsonConfigFile(CONFIG_FILE, logError)
  };
}

function serializeJsonConfig(entries: Record<string, string>): string {
  const filtered = Object.fromEntries(
    Object.entries(entries)
      .filter(([, value]) => value !== '')
      .map(([key, value]) => {
        const booleanValue = BOOLEAN_CONFIG_KEYS.has(key) ? parseOptionalBoolean(value) : null;
        return [ENV_CONFIG_ALIASES[key] || key, booleanValue ?? value];
      })
  );

  return `${JSON.stringify(filtered, null, 2)}\n`;
}

function setConfigIfCustom(
  config: Record<string, string>,
  key: string,
  value: string | null | undefined,
  defaultValue = ''
): void {
  const normalized = String(value || '').trim();
  if (normalized && normalized !== defaultValue) {
    config[key] = normalized;
  }
}

function setConfigIfPresent(config: Record<string, string>, existing: Record<string, string>, key: string): void {
  const value = String(existing[key] || '').trim();
  if (value) {
    config[key] = value;
  }
}

function setConfigBooleanIfCustom(
  config: Record<string, string>,
  entries: Record<string, string>,
  key: string,
  defaultValue: boolean
): void {
  const value = parseOptionalBoolean(entries[key]);
  if (value !== null && value !== defaultValue) {
    config[key] = String(value);
  }
}

function compactConfigEntries(entries: Record<string, string>): Record<string, string> {
  const next: Record<string, string> = {};
  const fallbackClientId = String(entries.DISCORD_CLIENT_ID || '').trim();
  const detailLevel = normalizeDetailLevel(
    entries.DISCORD_CODING_STATUS_DETAIL_LEVEL || DEFAULT_DETAIL_LEVEL
  );
  const displayDefaults = defaultDisplayLayout(detailLevel);

  setConfigIfCustom(
    next,
    'DISCORD_CODING_STATUS_CODEX_CLIENT_ID',
    entries.DISCORD_CODING_STATUS_CODEX_CLIENT_ID || DEFAULT_CODEX_CLIENT_ID,
    DEFAULT_CODEX_CLIENT_ID
  );
  setConfigIfCustom(
    next,
    'DISCORD_CODING_STATUS_CLAUDE_CLIENT_ID',
    entries.DISCORD_CODING_STATUS_CLAUDE_CLIENT_ID || DEFAULT_CLAUDE_CLIENT_ID,
    DEFAULT_CLAUDE_CLIENT_ID
  );
  setConfigIfCustom(
    next,
    'DISCORD_CODING_STATUS_OPENCODE_CLIENT_ID',
    entries.DISCORD_CODING_STATUS_OPENCODE_CLIENT_ID || DEFAULT_OPENCODE_CLIENT_ID,
    DEFAULT_OPENCODE_CLIENT_ID
  );
  setConfigIfCustom(
    next,
    'DISCORD_CODING_STATUS_PI_CLIENT_ID',
    entries.DISCORD_CODING_STATUS_PI_CLIENT_ID || DEFAULT_PI_CLIENT_ID,
    DEFAULT_PI_CLIENT_ID
  );
  setConfigIfCustom(
    next,
    'DISCORD_CODING_STATUS_GROK_CLIENT_ID',
    entries.DISCORD_CODING_STATUS_GROK_CLIENT_ID || DEFAULT_GROK_CLIENT_ID,
    DEFAULT_GROK_CLIENT_ID
  );
  setConfigIfCustom(
    next,
    'DISCORD_CODING_STATUS_CURSOR_CLIENT_ID',
    entries.DISCORD_CODING_STATUS_CURSOR_CLIENT_ID || DEFAULT_CURSOR_CLIENT_ID,
    DEFAULT_CURSOR_CLIENT_ID
  );
  setConfigIfCustom(
    next,
    'DISCORD_CODING_STATUS_MUSE_CLIENT_ID',
    entries.DISCORD_CODING_STATUS_MUSE_CLIENT_ID || DEFAULT_MUSE_CLIENT_ID,
    DEFAULT_MUSE_CLIENT_ID
  );
  setConfigIfCustom(
    next,
    'DISCORD_CODING_STATUS_ANTIGRAVITY_CLIENT_ID',
    entries.DISCORD_CODING_STATUS_ANTIGRAVITY_CLIENT_ID || DEFAULT_ANTIGRAVITY_CLIENT_ID,
    DEFAULT_ANTIGRAVITY_CLIENT_ID
  );
  setConfigIfCustom(
    next,
    'DISCORD_CODING_STATUS_T3_CLIENT_ID',
    entries.DISCORD_CODING_STATUS_T3_CLIENT_ID || DEFAULT_T3_CLIENT_ID,
    DEFAULT_T3_CLIENT_ID
  );
  setConfigIfCustom(
    next,
    'DISCORD_CODING_STATUS_DETAIL_LEVEL',
    detailLevel,
    DEFAULT_DETAIL_LEVEL
  );
  setConfigIfCustom(
    next,
    'DISCORD_CODING_STATUS_CODEX_QUOTA_SOURCE',
    normalizeCodexQuotaSource(entries.DISCORD_CODING_STATUS_CODEX_QUOTA_SOURCE || DEFAULT_CODEX_QUOTA_SOURCE),
    DEFAULT_CODEX_QUOTA_SOURCE
  );
  setConfigIfCustom(
    next,
    'DISCORD_CODING_STATUS_ACTIVITY_STYLE',
    normalizeActivityStyle(entries.DISCORD_CODING_STATUS_ACTIVITY_STYLE || DEFAULT_ACTIVITY_STYLE),
    DEFAULT_ACTIVITY_STYLE
  );
  setConfigIfCustom(
    next,
    'DISCORD_CODING_STATUS_STATE_FILE',
    entries.DISCORD_CODING_STATUS_STATE_FILE || DEFAULT_STATE_FILE,
    DEFAULT_STATE_FILE
  );
  setConfigIfCustom(
    next,
    'DISCORD_CODING_STATUS_CODEX_AUTH_FILE',
    entries.DISCORD_CODING_STATUS_CODEX_AUTH_FILE || DEFAULT_CODEX_AUTH_FILE,
    DEFAULT_CODEX_AUTH_FILE
  );

  if (fallbackClientId !== DEFAULT_CODEX_CLIENT_ID && fallbackClientId !== DEFAULT_CLAUDE_CLIENT_ID) {
    setConfigIfCustom(next, 'DISCORD_CLIENT_ID', fallbackClientId);
  }

  for (const key of [
    'DISCORD_CODING_STATUS_CLAUDE_IMAGE_KEY',
    'DISCORD_CODING_STATUS_CODEX_IMAGE_KEY',
    'DISCORD_CODING_STATUS_OPENCODE_IMAGE_KEY',
    'DISCORD_CODING_STATUS_PI_IMAGE_KEY',
    'DISCORD_CODING_STATUS_T3_IMAGE_KEY',
    'DISCORD_LARGE_IMAGE_KEY',
    'DISCORD_SMALL_IMAGE_KEY',
    'DISCORD_CODING_STATUS_BUTTON_LABEL',
    'DISCORD_CODING_STATUS_BUTTON_URL',
    'DISCORD_CODING_STATUS_PLAN_TEXT',
    'DISCORD_CODING_STATUS_LIMITS_TEXT'
  ]) {
    setConfigIfPresent(next, entries, key);
  }

  setConfigIfCustom(
    next,
    'DISCORD_CODING_STATUS_PREFER_CODEX_CLI',
    entries.DISCORD_CODING_STATUS_PREFER_CODEX_CLI,
    'false'
  );
  setConfigBooleanIfCustom(next, entries, 'DISCORD_CODING_STATUS_SKIP_TOOL_HOOKS', false);

  setConfigBooleanIfCustom(next, entries, 'DISCORD_CODING_STATUS_SHOW_ACTIVITY', displayDefaults.activity);
  setConfigBooleanIfCustom(next, entries, 'DISCORD_CODING_STATUS_SHOW_PROJECT', displayDefaults.project);
  setConfigBooleanIfCustom(next, entries, 'DISCORD_CODING_STATUS_SHOW_MODEL', displayDefaults.model);
  setConfigBooleanIfCustom(next, entries, 'DISCORD_CODING_STATUS_SHOW_QUOTA', displayDefaults.quota);
  setConfigBooleanIfCustom(next, entries, 'DISCORD_CODING_STATUS_SHOW_CONTEXT', displayDefaults.context);
  setConfigBooleanIfCustom(next, entries, 'DISCORD_CODING_STATUS_SHOW_PACKAGE', displayDefaults.package);

  return next;
}

function writeSetupConfig(args: Record<string, string | boolean>): void {
  fs.mkdirSync(USER_DATA_DIR, { recursive: true, mode: 0o700 });

  const existing = readSetupConfigEntries();
  const fallbackClientId = getArgString(args, 'client-id')
    || getArgString(args, 'client_id')
    || existing.DISCORD_CLIENT_ID
    || '';
  const codexClientId = getArgString(args, 'codex-client-id')
    || getArgString(args, 'codex_client_id')
    || CODEX_CLIENT_ID;
  const claudeClientId = getArgString(args, 'claude-client-id')
    || getArgString(args, 'claude_client_id')
    || CLAUDE_CLIENT_ID;
  const opencodeClientId = getArgString(args, 'opencode-client-id')
    || getArgString(args, 'opencode_client_id')
    || OPENCODE_CLIENT_ID;
  const piClientId = getArgString(args, 'pi-client-id')
    || getArgString(args, 'pi_client_id')
    || PI_CLIENT_ID;
  const grokClientId = getArgString(args, 'grok-client-id')
    || getArgString(args, 'grok_client_id')
    || GROK_CLIENT_ID;
  const detailLevel = getArgString(args, 'detail-level')
    || getArgString(args, 'detail_level')
    || existing.DISCORD_CODING_STATUS_DETAIL_LEVEL
    || DETAIL_LEVEL;
  const quotaSource = getArgString(args, 'codex-quota-source')
    || getArgString(args, 'codex_quota_source')
    || existing.DISCORD_CODING_STATUS_CODEX_QUOTA_SOURCE
    || CODEX_QUOTA_SOURCE;
  const next = compactConfigEntries({
    ...existing,
    DISCORD_CLIENT_ID: fallbackClientId,
    DISCORD_CODING_STATUS_CODEX_CLIENT_ID: codexClientId,
    DISCORD_CODING_STATUS_CLAUDE_CLIENT_ID: claudeClientId,
    DISCORD_CODING_STATUS_OPENCODE_CLIENT_ID: opencodeClientId,
    DISCORD_CODING_STATUS_PI_CLIENT_ID: piClientId,
    DISCORD_CODING_STATUS_GROK_CLIENT_ID: grokClientId,
    DISCORD_CODING_STATUS_DETAIL_LEVEL: detailLevel,
    DISCORD_CODING_STATUS_CODEX_QUOTA_SOURCE: quotaSource
  });

  fs.writeFileSync(CONFIG_FILE, serializeJsonConfig(next), { mode: 0o600 });
}

function printDaemonRefreshResult(result: DaemonRefreshResult): void {
  if (result.status === 'restarted') {
    console.log(success('Daemon restarted. Config is now active.'));
    return;
  }

  if (result.status === 'skipped') {
    console.log(dim('Daemon restart skipped by --no-restart.'));
    return;
  }

  if (result.status === 'failed') {
    console.log(warning('Config was saved, but the managed daemon could not be restarted. Restart it manually.'));
    debugLog(`Managed daemon restart failed: ${result.error || 'unknown error'}`);
    return;
  }

  if (result.status === 'not-installed') {
    console.log(dim('No managed daemon installation was found. Restart a manually running daemon to apply changes.'));
    return;
  }

  console.log(dim('Automatic daemon restart is unavailable on this platform. Restart the daemon manually.'));
}

function writeConfigEntries(
  entries: Record<string, string>,
  options: { action?: 'save' | 'reset'; skipRestart?: boolean } = {}
): void {
  fs.mkdirSync(USER_DATA_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONFIG_FILE, serializeJsonConfig(compactConfigEntries(entries)), { mode: 0o600 });
  const verb = options.action === 'reset' ? 'Reset' : 'Saved';
  console.log(success(`${verb} config: ${CONFIG_FILE}`));
  const refreshResult = refreshManagedDaemon(options.skipRestart);
  printDaemonRefreshResult(refreshResult);
}

function installStartup(scriptPath: string, startNow: boolean): string {
  if (process.platform === 'darwin') {
    return installMacLaunchAgent(scriptPath, startNow, {
      launchAgentId: MACOS_LAUNCH_AGENT_ID,
      logDirectory: getLogDirectory()
    });
  }

  if (process.platform === 'win32') {
    return installWindowsScheduledTask(scriptPath, startNow, {
      taskName: getWindowsTaskName(),
      installDirectory: getInstallDirectory(),
      logDirectory: getLogDirectory(),
      appId: APP_ID
    });
  }

  if (process.platform === 'linux') {
    const file = installLinuxAutostart(scriptPath);
    if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      console.log(warning('Automatic startup requires an XDG desktop session with Discord running as this user.'));
    }
    if (startNow) startLinuxRuntime();
    return file;
  }
  throw new Error('Setup supports Linux desktops, macOS and Windows.');
}

function uninstallStartup(purge: boolean): void {
  // Check ownership before removing hooks or stopping any process.
  if (process.platform === 'linux') readLinuxAutostart();
  for (const installer of hookInstallers) {
    if (installer.status().managedCount > 0) installer.uninstall();
  }
  if (process.platform === 'darwin') {
    const plistPath = getMacLaunchAgentPath(MACOS_LAUNCH_AGENT_ID);
    const domain = `gui/${process.getuid ? process.getuid() : ''}`;
    try {
      execFileSync('launchctl', ['bootout', domain, plistPath], { stdio: 'ignore' });
    } catch (_) {
      // It may already be unloaded.
    }
    fs.rmSync(plistPath, { force: true });
  } else if (process.platform === 'win32') {
    try {
      execFileSync('schtasks', ['/Delete', '/TN', getWindowsTaskName(), '/F'], { stdio: 'ignore' });
    } catch (_) {
      // A missing task is harmless. A task we can still see must not lose its launcher.
      let present = false;
      try {
        execFileSync('schtasks', ['/Query', '/TN', getWindowsTaskName()], { stdio: 'ignore' });
        present = true;
      } catch { /* absent */ }
      if (present) throw new Error('Could not remove the Windows task. Retry uninstall as an administrator.');
    }
  } else if (process.platform !== 'linux') {
    throw new Error('Uninstall supports Linux desktops, macOS and Windows.');
  }

  stopManagedDaemonFromLock();
  if (process.platform === 'linux') uninstallLinuxAutostart();
  fs.rmSync(getInstallDirectory(), { recursive: true, force: true });
  if (purge) {
    if (process.platform === 'darwin') fs.rmSync(getLogDirectory(), { recursive: true, force: true });
    fs.rmSync(CONFIG_DIR, { recursive: true, force: true });
    fs.rmSync(USER_DATA_DIR, { recursive: true, force: true });
  }
}

async function printStartupStatus(args: Record<string, string | boolean> = {}): Promise<void> {
  const isJson = Boolean(args.json || args['json']);

  let installed = false;
  let target = '';
  let launcherTarget = '';
  let missingTargets: string[] = [];

  if (process.platform === 'darwin') {
    const plistPath = getMacLaunchAgentPath(MACOS_LAUNCH_AGENT_ID);
    installed = fs.existsSync(plistPath);
    target = plistPath;
    launcherTarget = getRuntimeScriptPath(getInstallDirectory());
    if (installed) {
      if (!fs.existsSync(launcherTarget)) missingTargets.push(launcherTarget);
      try {
        const argv = JSON.parse(execFileSync('/usr/bin/plutil', ['-extract', 'ProgramArguments', 'json', '-o', '-', plistPath], {
          encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore']
        }));
        if (argv[1] !== launcherTarget || argv[2] !== 'daemon') missingTargets.push(plistPath);
        fs.accessSync(argv[0], fs.constants.X_OK);
      } catch { missingTargets.push(plistPath); }
    }
  } else if (process.platform === 'linux') {
    target = linuxAutostartPath();
    launcherTarget = getRuntimeScriptPath(getInstallDirectory());
    try {
      const entry = readLinuxAutostart();
      installed = entry !== null;
      if (entry && !linuxLauncherMatches(entry, launcherTarget)) missingTargets.push(target);
    } catch {
      installed = true;
      missingTargets.push(target);
    }
    if (installed && !fs.existsSync(launcherTarget)) missingTargets.push(launcherTarget);
  } else if (process.platform === 'win32') {
    try {
      execFileSync('schtasks', ['/Query', '/TN', getWindowsTaskName()], { stdio: 'ignore' });
      installed = true;
    } catch (_) {
      installed = false;
    }
    target = getWindowsTaskName();
    if (installed) {
      const launchers = windowsLauncherPaths(getInstallDirectory(), APP_ID);
      launcherTarget = queryWindowsTaskTarget(getWindowsTaskName()) || launchers.hiddenPath;
      const candidates = launcherTarget === launchers.hiddenPath
        ? [launchers.hiddenPath, launchers.commandPath]
        : [launcherTarget, launchers.hiddenPath, launchers.commandPath];
      missingTargets = [...new Set(candidates)].filter((candidate) => !fs.existsSync(candidate));
    }
  }

  if (isJson) {
    console.log(JSON.stringify({
      platform: process.platform === 'darwin' ? 'macos' : (process.platform === 'win32' ? 'windows' : process.platform),
      installed,
      healthy: installed && missingTargets.length === 0,
      launcherTarget,
      missingTargets,
      target,
      configFile: CONFIG_FILE,
      stateFile: STATE_FILE,
      codexClientId: CODEX_CLIENT_ID,
      claudeClientId: CLAUDE_CLIENT_ID,
      opencodeClientId: OPENCODE_CLIENT_ID,
      piClientId: PI_CLIENT_ID,
      grokClientId: GROK_CLIENT_ID,
      installDirectory: getInstallDirectory()
    }, null, 2));
    return;
  }

  const detections = detectSetupTools({
    executableOverrides: { codexCli: [CODEX_BIN] },
    pathOverrides: { codexHome: CODEX_HOME }
  }, toolProviders);

  const hookResults: Record<string, SetupHookSummary | null> = {};
  for (const installer of hookInstallers) {
    const status = installer.status();
    hookResults[installer.capability] = status.managedCount > 0
      ? { installed: status.managedCount, file: status.target }
      : null;
  }

  const tools = buildSetupToolRows({
    detections,
    providers: toolProviders,
    hookResults,
    opencodePluginInstalled: fs.existsSync(OPENCODE_PLUGIN_TARGET),
    piExtensionInstalled: fs.existsSync(PI_EXTENSION_TARGET),
    args: {}
  });

  const state = cleanupStateSessions(readStateFile(), Date.now());
  const sessions = Object.values(state.sessions).sort((a, b) => b.updated_at - a.updated_at);
  const activities = sessions.map((s) => sessionToActivityItem(s));

  const rawQuotas = await fetchAllHarnessQuotas();
  const quotas = rawQuotas.map((q) => ({
    tool: q.tool,
    status: q.status === 'active' ? success('✔ Active') : dim('· Unavailable'),
    detail: q.status === 'active' ? q.text : dim(q.text)
  }));

  console.log(renderStatusSummary({
    appTitle: APP_TITLE,
    version: VERSION,
    author: APP_AUTHOR,
    system: [
      {
        name: 'Startup',
        status: !installed
          ? warning('✖ Not installed')
          : (missingTargets.length > 0 ? danger('✖ Broken') : success('✔ Active')),
        target: accent(compactHomePath(
          missingTargets.length > 0
            ? `missing launcher ${missingTargets[0]} (run setup to repair)`
            : (target || 'not configured')
        ))
      },
      {
        name: 'Config',
        status: fs.existsSync(CONFIG_FILE) ? success('✔ Loaded') : dim('· Default'),
        target: accent(compactHomePath(CONFIG_FILE))
      },
      {
        name: 'State store',
        status: success('✔ Active'),
        target: accent(compactHomePath(STATE_FILE))
      }
    ],
    tools,
    quotas,
    activities
  }));
}

export async function runCli(command: string, args: CommandArgs): Promise<void> {
  const positionals = parsePositionals(process.argv.slice(3));

  // A bare invocation on a real terminal opens the menu. Everything else —
  // `--help`, any named command, and any non-TTY run such as CI or a pipe —
  // falls through to the command chain below unchanged.
  if (await runMenuCommand(command, {
    appTitle: APP_TITLE,
    version: VERSION,
    subtitle: 'Local Discord Rich Presence for Codex, Claude Code, Grok, and more.',
    isInteractive: () => Boolean(process.stdin.isTTY && process.stdout.isTTY),
    run: (argv: readonly string[]) => new Promise<{ code: number | null }>((resolve) => {
      const child = spawn(process.execPath, [process.argv[1], ...argv], { stdio: 'inherit' });
      child.on('error', (error) => {
        logError(`Failed to run \`${argv.join(' ')}\``, error);
        resolve({ code: 1 });
      });
      child.on('exit', (code) => resolve({ code }));
    })
  })) {
    process.exit(process.exitCode || 0);
  }

  if (runMetaCommand(command, {
    appTitle: APP_TITLE,
    version: VERSION,
    author: APP_AUTHOR,
    website: APP_WEBSITE,
    repository: APP_REPOSITORY,
    license: APP_LICENSE,
    codexClientId: CODEX_CLIENT_ID,
    claudeClientId: CLAUDE_CLIENT_ID,
    opencodeClientId: OPENCODE_CLIENT_ID,
    piClientId: PI_CLIENT_ID,
    grokClientId: GROK_CLIENT_ID,
    cursorClientId: CURSOR_CLIENT_ID,
    museClientId: MUSE_CLIENT_ID,
    antigravityClientId: ANTIGRAVITY_CLIENT_ID,
    t3ClientId: T3_CLIENT_ID,
    configFile: CONFIG_FILE,
    stateFile: STATE_FILE
  })) {
    process.exit(process.exitCode || 0);
  }

  if (await runConfigCommand(command, args, {
    appTitle: APP_TITLE,
    configFile: CONFIG_FILE,
    readExistingConfig: readSetupConfigEntries,
    writeConfig: writeConfigEntries,
    serializeConfig: serializeJsonConfig,
    compactEntries: compactConfigEntries,
    runEditor: (existing) => runAdvancedConfigEditor(existing, CONFIG_EDITOR_FIELDS, CONFIG_FILE)
  })) {
    process.exit(process.exitCode || 0);
  }

  if (process.platform === 'linux' && !args['dry-run'] && !args.dry_run && (command === 'setup' || command === 'install')) {
    // Validate prior ownership and paths before changing config or stopping the running app.
    readLinuxAutostart();
    linuxDesktopEntry(getRuntimeScriptPath(getInstallDirectory()));
  }

  // Setup stops the managed daemon before copying the runtime and
  // re-registering the startup task. If any step after the stop fails
  // (npm install, schtasks/UAC, hooks), restart the previous daemon so a
  // failed setup never leaves the runtime stopped. Best effort only: the
  // original error still propagates. Respects --no-start and the
  // DISCORD_CODING_STATUS_SKIP_DAEMON_RESTART seam.

  // The catch below restarts the daemon when setup fails after stopping it.
  try {
  if (await runSetupCommand(command, args, {
    appTitle: APP_TITLE,
    version: VERSION,
    author: APP_AUTHOR,
    configFile: CONFIG_FILE,
    stateFile: STATE_FILE,
    installDirectory: getInstallDirectory(),
    codexClientId: CODEX_CLIENT_ID,
    claudeClientId: CLAUDE_CLIENT_ID,
    opencodeClientId: OPENCODE_CLIENT_ID,
    piClientId: PI_CLIENT_ID,
    grokClientId: GROK_CLIENT_ID,
    providers: toolProviders,
    getDetections: () => detectSetupTools({
      executableOverrides: { codexCli: [CODEX_BIN] },
      pathOverrides: { codexHome: CODEX_HOME }
    }, toolProviders),
    printStatus: printStartupStatus,
    uninstallStartup,
    writeSetupConfig,
    copyRuntime: copyRuntimeToInstallDir,
    installStartup,
    installers: hookInstallers,
    isOpencodePluginInstalled: () => fs.existsSync(OPENCODE_PLUGIN_TARGET),
    isPiExtensionInstalled: () => fs.existsSync(PI_EXTENSION_TARGET),
    compactPath: compactHomePath,
    defaultStartupPath: process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'LaunchAgents', `${MACOS_LAUNCH_AGENT_ID}.plist`)
      : process.platform === 'linux' ? linuxAutostartPath() : getWindowsTaskName()
  })) {
    process.exit(process.exitCode || 0);
  }

  } catch (error) {
    if ((command === 'setup' || command === 'install') && daemonStopAttempted && !args['no-start'] && !args.no_start) {
      try {
        refreshManagedDaemon();
      } catch (_) {
        // Best effort: the original setup error is what matters.
      }
    }
    throw error;
  }

  if (runHooksCommand(command, positionals, {
    appTitle: APP_TITLE,
    getRuntimeScriptPath: copyRuntimeToInstallDir,
    installers: hookInstallers,
    detectedInstallers: () => detectedHookInstallers(detectSetupTools({
      executableOverrides: { codexCli: [CODEX_BIN] },
      pathOverrides: { codexHome: CODEX_HOME }
    }, toolProviders)),
    findInstaller: (harness) => findHookInstaller(harness),
    restartDaemon: () => refreshManagedDaemon()
  })) {
    process.exit(process.exitCode || 0);
  }

  if (await runQuotaCommand(command, args, {
    getClaudeQuota: async () => {
      const result = await claudeQuotaEngine.getQuota(claudeQuotaRequestOptions());
      return {
        status: result.status,
        diagnostic: result.diagnostic || undefined,
        quota: result.quota ? { text: result.quota.text } : undefined
      };
    },
    getCodexQuota: (source) => {
      const normalizedSource = normalizeCodexQuotaSource(source || CODEX_QUOTA_SOURCE);
      return getNativeCodexQuotaText({ ...requireToolPresence('codexCli') }, normalizedSource);
    },
    getGrokQuota: () => getNativeGrokQuotaText(requireToolPresence('grokCli')),
    getOpencodeQuota: () => getNativeOpencodeQuotaText(requireToolPresence('opencodeCli')),
    getCursorQuota: () => getNativeCursorQuotaText(requireToolPresence('cursorCli')),
    defaultCodexSource: CODEX_QUOTA_SOURCE
  })) {
    process.exit(process.exitCode || 0);
  }

  if (command && command !== 'daemon') {
    console.error(danger(`Unknown command: ${command}`));
    console.error(dim('Run `discord-coding-status --help` for usage.'));
    process.exit(1);
  }

  startDaemon();
}
