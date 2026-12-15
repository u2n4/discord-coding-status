import { selectionSpeed, type SpeedLabel } from './core/presence/effort';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  ACTIVITY_STYLE,
  APP_ID,
  CLAUDE_SETTINGS_FILE,
  DEBUG_ENABLED,
  STATE_FILE,
  STATE_LOCK_TIMEOUT_MS,
  STATE_MAX_AGE_MS,
  asRecord,
  dim,
  execFileSyncString,
  extractString,
  logError
} from './env';
import {
  isTerminalStatus,
  normalizeStatus,
  pickTimedMessage
} from './presence-text';
import {
  extractClaudeEffortFromHookInput,
  extractClaudeModelFromHookInput,
  extractClaudeSessionId,
  isLocalTranscriptPath,
  readClaudeTranscriptMetadata
} from './claude-hooks';
import {
  evaluateClaudeQuotaEligibility,
  type ClaudeQuotaRequestOptions
} from './claude-quota';
import { getArgString } from './commands/args';
import { resolveHomePath } from './commands/config/settings';
import type { ActivityStyle } from './commands/config/types';
import type { HookSessionState, HookStateFile } from './core/hooks/types';

export function log(message: string): void {
  console.log(`${dim(`[${APP_ID}]`)} ${dim(new Date().toISOString())} ${message}`);
}

export function debugLog(message: string): void {
  if (DEBUG_ENABLED) {
    log(`[debug] ${message}`);
  }
}

export function readStateFile(): HookStateFile {
  if (!fs.existsSync(STATE_FILE)) {
    return { version: 1, sessions: {} };
  }

  try {
    const content = fs.readFileSync(STATE_FILE, 'utf8').trim();
    if (!content) {
      return { version: 1, sessions: {} };
    }

    const parsed = JSON.parse(content) as Partial<HookStateFile>;
    if (!parsed || typeof parsed !== 'object' || !parsed.sessions || typeof parsed.sessions !== 'object') {
      return { version: 1, sessions: {} };
    }

    return {
      version: 1,
      sessions: parsed.sessions as Record<string, HookSessionState>
    };
  } catch (error) {
    logError('Failed to read state file', error);
    return { version: 1, sessions: {} };
  }
}

const STATE_RENAME_ATTEMPTS = 10;
const STATE_RENAME_RETRYABLE = new Set(['EPERM', 'EACCES']);

// Windows transiently refuses to replace a file that a scanner, indexer, or a
// racing hook process still has open (EPERM/EACCES). The rename itself stays
// atomic; only the attempt is retried with backoff, and the last error is
// rethrown so failures are never suppressed.
function renameWithRetrySync(source: string, target: string): void {
  for (let attempt = 1; attempt <= STATE_RENAME_ATTEMPTS; attempt += 1) {
    try {
      fs.renameSync(source, target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (!STATE_RENAME_RETRYABLE.has(code || '') || attempt === STATE_RENAME_ATTEMPTS) {
        throw error;
      }
      sleepSync(25 * attempt);
    }
  }
}

export function writeStateFile(state: HookStateFile): void {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true, mode: 0o700 });

  const tmpPath = `${STATE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  try {
    renameWithRetrySync(tmpPath, STATE_FILE);
  } catch (error) {
    try {
      fs.unlinkSync(tmpPath);
    } catch (_) {
      // Best effort: never mask the original rename failure.
    }
    throw error;
  }
}

export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function withStateLock<T>(operation: () => T): T {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });

  const lockPath = `${STATE_FILE}.lock`;
  const startedAt = Date.now();
  // Unique owner token: the lock is only ever removed by whoever still owns
  // this exact content, so a stale-lock breaker and the original holder can
  // never delete each other's live lock.
  const token = `${process.pid}:${startedAt}:${Math.random().toString(36).slice(2)}\n`;
  let fd: number | null = null;

  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(fd, token);
    } catch (error) {
      if (Date.now() - startedAt > STATE_LOCK_TIMEOUT_MS) {
        try {
          const staleContent = fs.readFileSync(lockPath, 'utf8');
          const stat = fs.statSync(lockPath);
          if (Date.now() - stat.mtimeMs > STATE_LOCK_TIMEOUT_MS) {
            unlinkLockIfContentMatches(lockPath, staleContent);
            continue;
          }
        } catch (_) {
          continue;
        }

        throw error;
      }

      sleepSync(25);
    }
  }

  try {
    return operation();
  } finally {
    if (fd !== null) {
      fs.closeSync(fd);
    }

    // Our lock may have been broken as stale (and re-taken by someone else)
    // while the operation ran; only remove it while it is still ours.
    unlinkLockIfContentMatches(lockPath, token);
  }
}

/**
 * Removes `lockPath` only while its content still equals `expected`. Returns
 * true when the file was removed. Never throws.
 */
export function unlinkLockIfContentMatches(lockPath: string, expected: string): boolean {
  try {
    if (fs.readFileSync(lockPath, 'utf8') !== expected) {
      return false;
    }
    fs.unlinkSync(lockPath);
    return true;
  } catch (_) {
    return false;
  }
}

function liveTranscriptMtimeMs(transcriptPath: unknown): number {
  if (typeof transcriptPath !== 'string' || !transcriptPath.trim()) {
    return 0;
  }
  const filePath = path.resolve(resolveHomePath(transcriptPath.trim()));
  if (!isLocalTranscriptPath(filePath)) {
    return 0;
  }
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() && Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : 0;
  } catch (_) {
    return 0;
  }
}

export function cleanupStateSessions(state: HookStateFile, now = Date.now()): HookStateFile {
  const sessions = Object.fromEntries(
    Object.entries(state.sessions).filter(([, session]) => {
      if (!session || typeof session !== 'object') {
        return false;
      }

      if (isTerminalStatus(session.status)) {
        return false;
      }

      if (!session.updated_at) {
        return false;
      }

      // With skipToolHooks enabled, long-running turns (> 15 min) keep writing
      // to their transcript without firing Pre/PostToolUse hooks; check local
      // transcript mtime so active sessions are not pruned mid-turn.
      const lastActivityMs = now - session.updated_at > STATE_MAX_AGE_MS
        ? Math.max(session.updated_at, liveTranscriptMtimeMs(session.transcript_path))
        : session.updated_at;
      if (now - lastActivityMs > STATE_MAX_AGE_MS) {
        return false;
      }

      return true;
    })
  );

  return { version: 1, sessions };
}

export function readOptionalStdin(): string {
  try {
    if (!process.stdin.isTTY) {
      return fs.readFileSync(0, 'utf8');
    }
  } catch (_) {
    // No readable stdin for manual invocations.
  }

  return '';
}

export function readHookInput(): Record<string, unknown> {
  const stdin = readOptionalStdin().trim();
  if (!stdin) {
    return {};
  }

  try {
    const parsed = JSON.parse(stdin);
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
  } catch (_) {
    return {};
  }
}

export function findStringDeep(value: unknown, keys: string[], depth = 0): string | null {
  if (!value || typeof value !== 'object' || depth > 4) {
    return null;
  }

  const record = value as Record<string, unknown>;
  for (const key of keys) {
    const found = record[key];
    if (typeof found === 'string' && found.trim()) {
      return found.trim();
    }
  }

  for (const nested of Object.values(record)) {
    const found = findStringDeep(nested, keys, depth + 1);
    if (found) {
      return found;
    }
  }

  return null;
}

// The rollout's first line is session_meta; payload.source is "exec" for a
// headless `codex exec` run (also "cli", "vscode", ...), and payload.originator
// names the host ("codex_cli_rs", "Codex Desktop", "T3 Code", ...). That line
// carries the full base instructions, so it is read whole (in chunks, up to a cap).
const CODEX_SESSION_META_MAX_BYTES = 8 * 1024 * 1024;

export function readCodexSessionSource(transcriptPath: string | null): string | null {
  return readCodexSessionMeta(transcriptPath).source;
}

// A Codex turn that T3 Code runs through `codex app-server` is shown as T3
// Code (its thread names model and effort). T3 does not hand the app-server
// its thread environment, so only the rollout's originator identifies it.
export function isT3HostedCodexOriginator(originator: string | null): boolean {
  return typeof originator === 'string' && /^t3(?:[\s_-]?code)?(?:\b|$)/i.test(originator.trim());
}

export function codexHookSurfaceFromSessionMeta(meta: { source: string | null; originator: string | null }): string {
  if (meta.source === 'exec') {
    return 'exec';
  }
  return isT3HostedCodexOriginator(meta.originator) ? 't3' : 'cli';
}

export function readCodexSessionMeta(transcriptPath: string | null): { source: string | null; originator: string | null } {
  const unknown = { source: null, originator: null };
  if (!transcriptPath) {
    return unknown;
  }
  let fd: number | null = null;
  try {
    fd = fs.openSync(path.resolve(resolveHomePath(transcriptPath)), 'r');
    const chunks: Buffer[] = [];
    let total = 0;
    while (total < CODEX_SESSION_META_MAX_BYTES) {
      const size = total === 0 ? 16 * 1024 : 256 * 1024;
      const chunk = Buffer.alloc(Math.min(size, CODEX_SESSION_META_MAX_BYTES - total));
      const read = fs.readSync(fd, chunk, 0, chunk.length, total);
      if (read <= 0) {
        break;
      }
      const piece = chunk.subarray(0, read);
      const newline = piece.indexOf(0x0a);
      chunks.push(newline === -1 ? piece : piece.subarray(0, newline));
      if (newline !== -1) break;
      total += read;
    }
    const head = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
    const first = JSON.parse(head.toString('utf8')) as { type?: unknown; payload?: { source?: unknown; originator?: unknown } };
    if (first?.type !== 'session_meta') {
      return unknown;
    }
    const source = first.payload?.source;
    const originator = first.payload?.originator;
    return {
      source: typeof source === 'string' && source.trim() ? source.trim().toLowerCase() : null,
      originator: typeof originator === 'string' && originator.trim() ? originator.trim() : null
    };
  } catch (_) {
    return unknown;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (_) {}
    }
  }
}

// Read newest first. Keep split lines as bytes until complete, including
// UTF-8 characters straddling chunks. Never trust the partial line at 2 MiB.
function* codexTailLines(fd: number, size: number): Generator<string> {
  const limit = Math.max(0, size - 2 * 1024 * 1024);
  const suffix: Buffer[] = [];
  let end = size;
  while (end > limit) {
    const length = Math.min(end - limit, end === size ? 16 * 1024 : 256 * 1024);
    const chunk = Buffer.alloc(length);
    end -= length;
    if (fs.readSync(fd, chunk, 0, length, end) !== length) return;
    const first = end === 0 ? 0 : chunk.indexOf(0x0a) + 1;
    if (end && !first) {
      suffix.unshift(chunk);
      continue;
    }
    const body = chunk.subarray(first);
    const lines = (suffix.length ? Buffer.concat([body, ...suffix]) : body).toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) yield lines[i];
    suffix.length = 0;
    if (first) suffix.push(chunk.subarray(0, first - 1));
  }
}

interface CodexTurnMetadata {
  model: string | null;
  effort: string | null;
  speed?: SpeedLabel | null;
}

export function readCodexTurnMetadata(transcriptPath: string | null): CodexTurnMetadata {
  const unavailable = { model: null, effort: null };
  if (!transcriptPath) {
    return unavailable;
  }

  let fd: number | null = null;

  try {
    const resolvedPath = path.resolve(resolveHomePath(transcriptPath));
    fd = fs.openSync(resolvedPath, 'r');
    for (const line of codexTailLines(fd, fs.fstatSync(fd).size)) {
      // Only turn_context can supply metadata. An escaped JSON string could
      // still encode that name, so keep the parser as the authority for it.
      if (!line.includes('turn_context') && !line.includes('\\u')) {
        continue;
      }

      try {
        const record = asRecord(JSON.parse(line.trim()));
        if (!record || record.type !== 'turn_context') {
          continue;
        }

        const payload = asRecord(record.payload);
        if (!payload) {
          continue;
        }

        const collab = asRecord(payload.collaboration_mode);
        const collabSettings = asRecord(collab?.settings);
        return {
          model: extractString(payload.model) ?? extractString(collabSettings?.model),
          ...(('service_tier' in payload || 'serviceTier' in payload)
            ? { speed: selectionSpeed({ serviceTier: payload.service_tier ?? payload.serviceTier }) } : {}),
          effort: extractString(
            payload.effort
              ?? payload.reasoning_effort
              ?? payload.reasoningEffort
              ?? payload.model_reasoning_effort
              ?? payload.modelReasoningEffort
              ?? collabSettings?.reasoning_effort
              ?? collabSettings?.effort
          )
        };
      } catch (_) {
        // Ignore incomplete or non-JSON transcript lines while scanning backwards.
      }
    }
  } catch (error) {
    debugLog(`Codex transcript metadata unavailable: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (_) {
        // Best effort cleanup for a local transcript read.
      }
    }
  }

  return unavailable;
}

const liveCodexTurnCache = new Map<string, { mtimeMs: number; size: number; metadata: CodexTurnMetadata }>();
const LIVE_CODEX_TURN_CACHE_LIMIT = 16;

/**
 * The newest `turn_context` of a Codex rollout written after `sinceMs`, for
 * the daemon. UserPromptSubmit fires before Codex records the new turn's
 * context, so with the per-tool hooks skipped the hook value would lag a whole
 * turn behind a `/model` or effort change. Null when nothing newer exists.
 */
export function readLiveCodexTurnMetadata(
  transcriptPath: string | null | undefined,
  sinceMs: number
): CodexTurnMetadata | null {
  if (typeof transcriptPath !== 'string' || !transcriptPath.trim()) {
    return null;
  }
  const filePath = path.resolve(resolveHomePath(transcriptPath.trim()));
  if (!isLocalTranscriptPath(filePath)) {
    return null;
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch (_) {
    liveCodexTurnCache.delete(filePath);
    return null;
  }
  if (!stat.isFile() || !(stat.mtimeMs > sinceMs)) {
    return null;
  }
  const cached = liveCodexTurnCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.metadata;
  }
  const metadata = readCodexTurnMetadata(filePath);
  if (liveCodexTurnCache.size >= LIVE_CODEX_TURN_CACHE_LIMIT && !liveCodexTurnCache.has(filePath)) {
    const oldest = liveCodexTurnCache.keys().next().value;
    if (oldest !== undefined) {
      liveCodexTurnCache.delete(oldest);
    }
  }
  liveCodexTurnCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, metadata });
  return metadata;
}

export function safeCommandSummary(command: string | null): string | null {
  if (!command) {
    return null;
  }

  const tokens = command
    .trim()
    .split(/\s+/)
    .map((token) => token.replace(/^["']|["']$/g, ''))
    .filter(Boolean);

  if (!tokens.length) {
    return null;
  }

  const executable = path.basename(tokens[0]);
  if (!/^[\w.+-]+$/.test(executable)) {
    return null;
  }

  const safeArgs = tokens
    .slice(1, 3)
    .filter((token) => /^[\w:@+-]+$/.test(token) && !/[=]/.test(token));

  return [executable, ...safeArgs].join(' ');
}

export function pickHookActivity(key: string, messages: string[]): string {
  return pickTimedMessage(`hook:${key}`, messages);
}

export function conventionalCodexHookActivity(
  event: string,
  toolName: string | null,
  command: string | null,
  style: Exclude<ActivityStyle, 'fun'>
): string | null {
  const normalized = event.trim().toLowerCase();

  if (style === 'minimal') {
    if (normalized === 'permissionrequest' || normalized === 'permission_request') {
      return 'Waiting';
    }
    if (normalized === 'stop') {
      return 'Idle';
    }
    if (normalized === 'sessionstart' || normalized === 'session_start') {
      return 'Starting';
    }
    return 'Working';
  }

  if (normalized === 'permissionrequest' || normalized === 'permission_request') {
    return style === 'technical' ? 'Permission requested' : 'Waiting for approval';
  }

  if (normalized === 'stop') {
    return style === 'technical' ? 'Codex idle' : 'Waiting for input';
  }

  if (normalized === 'pretooluse' || normalized === 'pre_tool_use') {
    if (style === 'technical') {
      return command ? `Running ${command}` : (toolName ? `Running ${toolName}` : 'Tool running');
    }
    return toolName ? `Using ${toolName}` : 'Running a command';
  }

  if (normalized === 'posttooluse' || normalized === 'post_tool_use') {
    if (style === 'technical') {
      return toolName ? `Finished ${toolName}` : 'Tool finished';
    }
    return 'Command completed';
  }

  if (normalized === 'userpromptsubmit' || normalized === 'user_prompt_submit') {
    return style === 'technical' ? 'Prompt submitted' : 'Processing prompt';
  }

  if (normalized === 'sessionstart' || normalized === 'session_start') {
    return style === 'technical' ? 'Session started' : 'Starting Codex session';
  }

  return null;
}

export function activityFromCodexHook(event: string, input: Record<string, unknown>): string | null {
  const normalized = event.trim().toLowerCase();
  const toolName = findStringDeep(input, ['tool_name', 'toolName', 'tool']);
  const command = safeCommandSummary(findStringDeep(input, ['command', 'cmd']));

  if (ACTIVITY_STYLE !== 'fun') {
    return conventionalCodexHookActivity(event, toolName, command, ACTIVITY_STYLE);
  }

  if (normalized === 'permissionrequest' || normalized === 'permission_request') {
    return pickHookActivity('permission', [
      'Waiting for the sacred yes',
      'Permission checkpoint in progress',
      'Holding the risky command politely',
      'Approval pending, hands visible',
      'Standing outside sudo with respect'
    ]);
  }

  if (normalized === 'stop') {
    return pickHookActivity('stop', [
      'Waiting for the next plot twist',
      'Your move, captain',
      'Standing by with a clean diff',
      'Prompt ball is on your side',
      'Ready when the keyboard is'
    ]);
  }

  if (normalized === 'pretooluse' || normalized === 'pre_tool_use') {
    if (command) {
      return pickHookActivity(`pre-command:${command}`, [
        `Running ${command}`,
        `Letting ${command} cook`,
        `Giving ${command} the keyboard`,
        `Convincing ${command} to behave`,
        `Escorting ${command} through reality`
      ]);
    }

    return toolName
      ? pickHookActivity(`pre-tool:${toolName}`, [
        `Running ${toolName}`,
        `Letting ${toolName} earn its keep`,
        `Putting ${toolName} to work`,
        `Asking ${toolName} politely`,
        `Sending ${toolName} into the codebase`
      ])
      : pickHookActivity('pre-tool', [
        'Running a tool',
        'Doing tool-shaped work',
        'Consulting the toolbox',
        'Making the machine useful',
        'Executing the next tiny plan'
      ]);
  }

  if (normalized === 'posttooluse' || normalized === 'post_tool_use') {
    return toolName
      ? pickHookActivity(`post-tool:${toolName}`, [
        `Finished ${toolName}`,
        `${toolName} returned receipts`,
        `${toolName} survived the assignment`,
        `${toolName} handed back the clipboard`,
        `${toolName} did the thing`
      ])
      : pickHookActivity('post-tool', [
        'Finished tool work',
        'Tool returned receipts',
        'One tiny plan completed',
        'The tool did the thing',
        'Back from the tool trip'
      ]);
  }

  if (normalized === 'userpromptsubmit' || normalized === 'user_prompt_submit') {
    return pickHookActivity('prompt', [
      'Processing a fresh prompt',
      'Reading the new plot twist',
      'Turning words into work',
      'Parsing ambition',
      'Loading context with intent'
    ]);
  }

  if (normalized === 'sessionstart' || normalized === 'session_start') {
    return pickHookActivity('session-start', [
      'Codex session started',
      'Opening a clean context window',
      'New session, fresh confidence',
      'Booting the coding cockpit',
      'Starting the next diff arc'
    ]);
  }

  return null;
}

export function findCodexAncestorPid(startPid = process.ppid): number {
  let currentPid = startPid;

  for (let depth = 0; depth < 8; depth += 1) {
    try {
      const output = process.platform === 'win32' ? '' : execFileSyncString('ps', ['-p', String(currentPid), '-o', 'ppid=,comm=,args=']);
      const line = output.trim();
      const match = line.match(/^(\d+)\s+(.+)$/);
      if (!match) {
        return currentPid;
      }

      const parentPid = Number(match[1]);
      const commandText = match[2].toLowerCase();

      if (/(^|[\s/])codex($|[\s/.-])/.test(commandText) || commandText.includes('/codex.app/')) {
        return currentPid;
      }

      if (!parentPid || parentPid === currentPid) {
        return currentPid;
      }

      currentPid = parentPid;
    } catch (_) {
      return currentPid;
    }
  }

  return currentPid;
}

export function isGrokProcessAncestry(startPid = process.ppid): boolean {
  if (
    Boolean(
      process.env.GROK_EVENT ||
      process.env.GROK_SESSION_ID ||
      process.env.GROK_MESSAGE ||
      process.env.GROK_DIR ||
      process.env.GROK_BIN
    )
  ) {
    return true;
  }

  let currentPid = startPid;

  for (let depth = 0; depth < 8; depth += 1) {
    try {
      const output = process.platform === 'win32' ? '' : execFileSyncString('ps', ['-p', String(currentPid), '-o', 'ppid=,comm=,args=']);
      const line = output.trim();
      const match = line.match(/^(\d+)\s+(.+)$/);
      if (!match) {
        return false;
      }

      const parentPid = Number(match[1]);
      const commandText = match[2].toLowerCase();

      if (/(?:^|[\s/])grok(?:[/.][^\s]*)?(?:\s|$)/.test(commandText)) {
        return true;
      }

      if (!parentPid || parentPid === currentPid) {
        return false;
      }

      currentPid = parentPid;
    } catch (_) {
      return false;
    }
  }

  return false;
}

export function buildSessionId(state: Pick<HookSessionState, 'tool' | 'surface' | 'cwd'>): string {
  return `${state.tool}:${state.surface}:${state.cwd}`;
}

export function coerceStateTimestamp(value: unknown, fallback?: number): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const now = Date.now();
    return value <= now + 60_000 ? Math.round(value) : fallback;
  }

  return fallback;
}

export function coerceHookSessionState(value: unknown): HookSessionState | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const input = value as Partial<HookSessionState>;
  const tool = String(input.tool || '').trim().toLowerCase();
  const surface = String(input.surface || 'cli').trim().toLowerCase();
  const status = normalizeStatus(input.status);
  const cwd = path.resolve(String(input.cwd || process.cwd()));
  const session_id = String(input.session_id || buildSessionId({ tool, surface, cwd })).trim();
  const now = Date.now();
  const updated_at = coerceStateTimestamp(input.updated_at, now) || now;
  const started_at = coerceStateTimestamp(input.started_at);

  if (!tool || !surface || !session_id) {
    return null;
  }

  return {
    tool,
    surface,
    status,
    session_id,
    cwd,
    updated_at,
    started_at,
    project: typeof input.project === 'string' ? input.project : undefined,
    package: typeof input.package === 'string' ? input.package : undefined,
    title: typeof input.title === 'string' ? input.title : undefined,
    activity: typeof input.activity === 'string' ? input.activity : undefined,
    model: typeof input.model === 'string' ? input.model : undefined,
    effort: typeof input.effort === 'string' ? input.effort : undefined,
    context: typeof input.context === 'string' ? input.context : undefined,
    musePid: typeof input.musePid === 'number' && Number.isInteger(input.musePid) && input.musePid > 0 ? input.musePid : undefined,
    museCreatedAtMs: typeof input.museCreatedAtMs === 'number' && Number.isFinite(input.museCreatedAtMs) && input.museCreatedAtMs > 0 ? input.museCreatedAtMs : undefined,
    claude_quota_eligible: typeof input.claude_quota_eligible === 'boolean'
      ? input.claude_quota_eligible
      : undefined,
    claude_entrypoint: normalizeClaudeEntrypoint(input.claude_entrypoint)
  };
}

export function normalizeClaudeEntrypoint(value: unknown): string | undefined {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return /^[a-z0-9_-]{1,40}$/.test(text) ? text : undefined;
}

export function sessionFromArgs(args: Record<string, string | boolean>): HookSessionState | null {
  const json = getArgString(args, 'json');
  if (json) {
    try {
      return coerceHookSessionState(JSON.parse(json));
    } catch (error) {
      logError('Invalid hook JSON', error);
      return null;
    }
  }

  return coerceHookSessionState({
    tool: getArgString(args, 'tool'),
    surface: getArgString(args, 'surface') || 'cli',
    status: getArgString(args, 'status') || 'active',
    session_id: getArgString(args, 'session-id') || getArgString(args, 'session_id') || undefined,
    cwd: getArgString(args, 'cwd') || process.cwd(),
    project: getArgString(args, 'project') || undefined,
    package: getArgString(args, 'package') || undefined,
    title: getArgString(args, 'title') || undefined,
    activity: getArgString(args, 'activity') || undefined,
    model: getArgString(args, 'model') || undefined,
    effort: getArgString(args, 'effort')
      || getArgString(args, 'reasoning-effort')
      || getArgString(args, 'model-reasoning-effort')
      || undefined,
    context: getArgString(args, 'context') || undefined
  });
}

export function codexHookSessionFromArgs(args: Record<string, string | boolean>): HookSessionState | null {
  const input = readHookInput();
  const transcriptPath = findStringDeep(input, ['transcript_path', 'transcriptPath']);
  const surface = getArgString(args, 'surface') || codexHookSurfaceFromSessionMeta(readCodexSessionMeta(transcriptPath));
  // Headless runs have no screen and T3 owns its embedded agents' presence.
  // Avoid scanning up to 2 MiB of transcript for a session we cannot display.
  if (surface === 'exec' || surface === 't3') return null;

  const model = getArgString(args, 'model') || findStringDeep(input, ['model', 'modelName', 'model_name']);
  const effort = getArgString(args, 'effort')
    || getArgString(args, 'reasoning-effort')
    || findStringDeep(input, ['effort', 'reasoning_effort', 'reasoningEffort', 'model_reasoning_effort', 'modelReasoningEffort']);
  const turnMetadata = model && effort ? null : readCodexTurnMetadata(transcriptPath);
  const event = getArgString(args, 'event') || findStringDeep(input, ['event', 'hook_event', 'hookEvent']) || 'unknown';
  const status = getArgString(args, 'status') || statusFromCodexHookEvent(event);
  const cwd = path.resolve(
    getArgString(args, 'cwd')
      || findStringDeep(input, ['cwd', 'current_working_directory', 'working_directory', 'workspace'])
      || process.cwd()
  );
  const sessionId = getArgString(args, 'session-id')
    || getArgString(args, 'session_id')
    || findStringDeep(input, ['session_id', 'sessionId', 'conversation_id', 'conversationId', 'thread_id', 'threadId'])
    || `codex:cli:${cwd}:${findCodexAncestorPid()}`;

  return {
    tool: 'codex',
    surface,
    status,
    session_id: sessionId,
    cwd,
    updated_at: Date.now(),
    project: getArgString(args, 'project') || undefined,
    package: getArgString(args, 'package') || undefined,
    title: getArgString(args, 'title') || undefined,
    activity: getArgString(args, 'activity') || activityFromCodexHook(event, input) || undefined,
    model: model || turnMetadata?.model || undefined,
    effort: effort || turnMetadata?.effort || undefined,
    context: getArgString(args, 'context') || findStringDeep(input, ['context', 'context_used', 'contextUsed']) || undefined,
    transcript_path: transcriptPath || undefined
  };
}

export function statusFromClaudeHookEvent(event: string): string {
  const normalized = event.trim().toLowerCase().replace(/_/g, '');

  if (normalized === 'sessionend') {
    return 'stopped';
  }

  if (normalized === 'notification') {
    return 'waiting_input';
  }

  return statusFromCodexHookEvent(event);
}

export function activityFromClaudeHook(event: string, input: Record<string, unknown>): string | null {
  const activity = activityFromCodexHook(event, input);
  return activity ? activity.replace(/Codex/g, 'Claude Code') : null;
}

export function claudeHookSessionFromArgs(args: Record<string, string | boolean>): HookSessionState {
  const input = readHookInput();
  const transcriptPath = findStringDeep(input, ['transcript_path', 'transcriptPath']);
  const event = getArgString(args, 'event')
    || findStringDeep(input, ['hook_event_name', 'hook_event', 'hookEvent', 'event'])
    || 'unknown';
  const cwd = path.resolve(
    getArgString(args, 'cwd')
      || findStringDeep(input, ['cwd', 'current_working_directory', 'working_directory', 'workspace'])
      || process.cwd()
  );
  const sessionId = getArgString(args, 'session-id')
    || getArgString(args, 'session_id')
    || extractClaudeSessionId(input)
    || findStringDeep(input, ['conversation_id', 'conversationId', 'thread_id', 'threadId'])
    || `claude:cli:${cwd}:${process.ppid}`;
  // "default" is Claude Code's "use the account default" setting, not a model.
  const usableModel = (value: string | null) =>
    value && value.trim() && value.trim().toLowerCase() !== 'default' ? value : undefined;
  const hookModel = usableModel(getArgString(args, 'model')) || usableModel(extractClaudeModelFromHookInput(input));
  const hookEffort = getArgString(args, 'effort')
    || getArgString(args, 'reasoning-effort')
    || extractClaudeEffortFromHookInput(input);
  const transcriptMeta = hookModel && hookEffort ? null : readClaudeTranscriptMetadata(transcriptPath);
  const model = hookModel || usableModel(transcriptMeta?.model ?? null);
  const effort = hookEffort || transcriptMeta?.effort || undefined;
  const quotaRequestOptions = claudeQuotaRequestOptions();
  const eligibility = evaluateClaudeQuotaEligibility(
    quotaRequestOptions.environment || process.env,
    quotaRequestOptions.mode
  );

  return {
    tool: 'claude',
    surface: getArgString(args, 'surface') || 'cli',
    status: getArgString(args, 'status') || statusFromClaudeHookEvent(event),
    session_id: sessionId,
    cwd,
    updated_at: Date.now(),
    project: getArgString(args, 'project') || undefined,
    package: getArgString(args, 'package') || undefined,
    title: getArgString(args, 'title') || undefined,
    activity: getArgString(args, 'activity') || activityFromClaudeHook(event, input) || undefined,
    model,
    effort,
    context: getArgString(args, 'context') || undefined,
    claude_quota_eligible: eligibility.eligible,
    claude_entrypoint: normalizeClaudeEntrypoint(process.env.CLAUDE_CODE_ENTRYPOINT),
    transcript_path: transcriptPath || undefined
  };
}

export function statusFromCodexHookEvent(event: string): string {
  const normalized = event.trim().toLowerCase();

  if (normalized === 'permissionrequest' || normalized === 'permission_request') {
    return 'waiting_approval';
  }

  if (normalized === 'stop') {
    return 'waiting_input';
  }

  if (normalized === 'sessionstart' || normalized === 'session_start') {
    return 'running';
  }

  if (
    normalized === 'userpromptsubmit' ||
    normalized === 'user_prompt_submit' ||
    normalized === 'pretooluse' ||
    normalized === 'pre_tool_use' ||
    normalized === 'posttooluse' ||
    normalized === 'post_tool_use'
  ) {
    return 'running';
  }

  return 'active';
}

export function isSameLogicalSession(left: HookSessionState, right: HookSessionState): boolean {
  if (left.tool === 'muse' || right.tool === 'muse') {
    return left.session_id === right.session_id;
  }
  return (
    left.tool === right.tool &&
    left.surface === right.surface &&
    path.resolve(left.cwd) === path.resolve(right.cwd)
  );
}

export function findReusableSessionId(state: HookStateFile, session: HookSessionState): string | null {
  if (state.sessions[session.session_id]) {
    return session.session_id;
  }

  const matches = Object.entries(state.sessions)
    .filter(([, existing]) => isSameLogicalSession(existing, session));

  return matches.length === 1 ? matches[0][0] : null;
}

export function upsertHookState(session: HookSessionState): void {
  withStateLock(() => {
    const now = Date.now();
    const state = cleanupStateSessions(readStateFile(), now);
    const reusableSessionId = findReusableSessionId(state, session);

    if (isTerminalStatus(session.status)) {
      delete state.sessions[session.session_id];
      if (reusableSessionId) {
        delete state.sessions[reusableSessionId];
      }
    } else {
      const reusableSession = reusableSessionId ? state.sessions[reusableSessionId] : null;
      const startedAt = coerceStateTimestamp(
        session.started_at,
        coerceStateTimestamp(reusableSession?.started_at, coerceStateTimestamp(reusableSession?.updated_at, now))
      ) || now;

      if (reusableSessionId && reusableSessionId !== session.session_id) {
        delete state.sessions[reusableSessionId];
      }

      state.sessions[session.session_id] = {
        ...reusableSession,
        ...session,
        model: session.model || reusableSession?.model,
        effort: session.effort || reusableSession?.effort,
        started_at: startedAt
      };
    }

    writeStateFile(state);
  });
}

export function clearHookState(sessionId?: string): void {
  withStateLock(() => {
    const state = readStateFile();
    if (sessionId) {
      delete state.sessions[sessionId];
    } else {
      state.sessions = {};
    }

    writeStateFile(cleanupStateSessions(state, Date.now()));
  });
}

export function readClaudeSettings(): Record<string, unknown> {
  if (!fs.existsSync(CLAUDE_SETTINGS_FILE)) {
    return {};
  }

  const parsed = JSON.parse(fs.readFileSync(CLAUDE_SETTINGS_FILE, 'utf8')) as unknown;
  return asRecord(parsed) || {};
}

export function claudeQuotaRequestOptions(): ClaudeQuotaRequestOptions {
  try {
    const settings = readClaudeSettings();
    const configuredEnvironment = asRecord(settings.env) || {};
    const environment: Record<string, string | undefined> = { ...process.env };
    for (const [key, value] of Object.entries(configuredEnvironment)) {
      if (
        typeof value === 'string'
        && value.trim()
        && !String(environment[key] || '').trim()
      ) {
        environment[key] = value;
      }
    }

    return {
      mode: extractString(settings.apiKeyHelper) ? 'api-key' : 'auto',
      environment
    };
  } catch (_) {
    return {
      mode: 'custom-provider',
      environment: process.env
    };
  }
}
