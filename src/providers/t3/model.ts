'use strict';

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { linuxConfigHome } from '../../core/runtime/xdg';
import { mergeEffortWithUltracode, selectionSpeed, type SpeedLabel } from '../../core/presence/effort';

// T3 Code keeps the thread the user is looking at in ~/.t3/userdata/statev2.sqlite
// (orchestration_v2_projection_threads.payload_json modelSelection + lastVisitedAt)
// and a running turn in orchestration_v2_projection_nodes. Model names for every
// provider it has installed live in ~/.t3/caches/<instance>.json `models`.
// The daemon stats those files and re-reads only when one changes. It never
// reads message text.
//
// A model picked in the composer reaches statev2.sqlite only when a message is
// sent (a provider switch is recorded with the turn), and a new thread has no
// row until then. The composer keeps that pick in the renderer's localStorage
// key `t3code:composer-drafts:v1`, written at once to the LevelDB log under
// <userData>/Local Storage/leveldb. Only the model fields are kept from it.

export const T3_VISIBLE_AGENT_MINIMUM = 3;

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,120}$/;
const WORKING_STATUSES = ['pending', 'preparing', 'queued', 'starting', 'running'] as const;
const EFFORT_SUFFIX = /\s*\((?:minimal|low|medium|high|xhigh|extra high|max|ultra|persistent|thinking)\)\s*$/i;

export interface T3WorkingAgent {
  model: string | null;
  instanceId: string | null;
  isFocused?: boolean;
}

export interface T3PresenceSnapshot {
  model: string | null;
  effort?: string | null;
  speed?: SpeedLabel;
  instanceId: string | null;
  workingAgents: number;
  workingAgentModels?: T3WorkingAgent[];
}

type SqliteModule = { DatabaseSync: new (file: string, options?: { readOnly?: boolean }) => any };
let sqliteModule: SqliteModule | null | undefined;

function loadSqlite(): SqliteModule | null {
  if (sqliteModule === undefined) {
    try {
      const getBuiltin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
      sqliteModule = (typeof getBuiltin === 'function' ? getBuiltin.call(process, 'node:sqlite') as SqliteModule : null) || null;
    } catch (_) {
      sqliteModule = null;
    }
  }
  return sqliteModule;
}

export function getT3HomeDirectory(): string {
  const configured = (process.env.DISCORD_CODING_STATUS_T3_HOME || process.env.T3CODE_HOME || '').trim();
  if (configured) {
    return path.resolve(configured);
  }
  return path.join(os.homedir(), '.t3');
}

export function getT3StateDatabase(): string {
  const override = (process.env.DISCORD_CODING_STATUS_T3_STATE_DB || '').trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(getT3HomeDirectory(), 'userdata', 'statev2.sqlite');
}

export function getT3ModelCacheDirectory(): string {
  return path.join(getT3HomeDirectory(), 'caches');
}

export function getT3ModelManifestFile(): string {
  return path.join(getT3HomeDirectory(), 'userdata', 'model-manifest.json');
}

function fileStamp(filePath: string): string {
  try {
    const stat = fs.statSync(filePath);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch (_) {
    return '';
  }
}

function databaseSignature(filePath: string): string | null {
  const main = fileStamp(filePath);
  if (!main) {
    return null;
  }
  return `${main}|${fileStamp(`${filePath}-wal`)}`;
}

export function cleanT3ModelName(name: string): string | null {
  const text = name.replace(EFFORT_SUFFIX, '').replace(/\s+/g, ' ').trim();
  if (!text || text.length > 80) {
    return null;
  }
  return text;
}

export function rememberT3ModelName(names: Map<string, string>, instanceId: string, slug: unknown, name: unknown): void {
  if (typeof slug !== 'string' || !MODEL_ID.test(slug)) {
    return;
  }
  if (typeof name !== 'string') {
    return;
  }
  const cleaned = cleanT3ModelName(name);
  if (!cleaned) {
    return;
  }
  const instance = instanceId.trim().toLowerCase();
  if (instance) {
    names.set(`${instance}\t${slug}`, cleaned);
  }
  const bare = names.get(slug);
  if (bare === undefined) {
    names.set(slug, cleaned);
  } else if (bare !== cleaned) {
    names.set(slug, '');
  }
}

function addModelList(names: Map<string, string>, instanceId: string, models: unknown): void {
  if (!Array.isArray(models)) {
    return;
  }
  for (const model of models) {
    if (!model || typeof model !== 'object') {
      continue;
    }
    const record = model as { slug?: unknown; name?: unknown };
    rememberT3ModelName(names, instanceId, record.slug, record.name);
  }
}

let nameCache: { signature: string; names: Map<string, string> } | null = null;
let cachedLogDir: string | null = null;
let cachedLogFiles: string[] | null = null;
let cachedLogDirCheckedAt = 0;
const LOG_DIR_RESCAN_MS = 5_000;

export function invalidateT3DraftLogCache(): void {
  cachedLogFiles = null;
  cachedLogDirCheckedAt = 0;
}

export function resetT3ModelCacheForTests(): void {
  nameCache = null;
  snapshotCache = null;
  draftCache = null;
  draftFocus = null;
  logCursors = new Map();
  presenceCache = null;
  sqliteModule = undefined;
  cachedLogDir = null;
  cachedLogFiles = null;
  cachedLogDirCheckedAt = 0;
}

export function readT3ModelNames(): Map<string, string> {
  const home = getT3HomeDirectory();
  const cacheDir = getT3ModelCacheDirectory();
  const manifestFile = getT3ModelManifestFile();
  const pieces = [`manifest:${fileStamp(manifestFile)}`];
  let cacheFiles: string[] = [];
  try {
    cacheFiles = fs.readdirSync(cacheDir)
      .filter((name) => name.endsWith('.json'))
      .sort();
    for (const name of cacheFiles) {
      pieces.push(`${name}:${fileStamp(path.join(cacheDir, name))}`);
    }
  } catch (_) {
    cacheFiles = [];
  }
  const signature = `${home}|${pieces.join(',')}`;
  if (nameCache && nameCache.signature === signature) {
    return nameCache.names;
  }

  const names = new Map<string, string>();
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as {
      manifest?: { providers?: Record<string, { models?: unknown }> };
    };
    const providers = manifest?.manifest?.providers;
    if (providers && typeof providers === 'object') {
      for (const [instanceId, entry] of Object.entries(providers)) {
        addModelList(names, instanceId, entry?.models);
      }
    }
  } catch (_) {
    // A missing manifest still leaves the live cache files.
  }

  for (const name of cacheFiles) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(cacheDir, name), 'utf8')) as {
        instanceId?: unknown;
        models?: unknown;
      };
      const instanceId = typeof parsed?.instanceId === 'string' && parsed.instanceId.trim()
        ? parsed.instanceId
        : name.slice(0, -'.json'.length);
      addModelList(names, instanceId, parsed?.models);
    } catch (_) {
      // One broken cache file does not drop the others.
    }
  }

  nameCache = { signature, names };
  return names;
}

export function lookupT3ModelName(instanceId: string | null | undefined, modelId: string): string | null {
  const names = readT3ModelNames();
  const instance = (instanceId || '').trim().toLowerCase();
  const specific = instance ? names.get(`${instance}\t${modelId}`) : undefined;
  if (specific) {
    return specific;
  }
  const bare = names.get(modelId);
  return bare || null;
}

// Compare integer milliseconds so equivalent ISO/epoch times tie exactly.
// Fetch model details only for the winning rank, including every tied row.
function focusSql(filter: string): string {
  return `
    WITH times AS MATERIALIZED (
      SELECT thread_id,
        CASE WHEN json_type(payload_json, '$.lastVisitedAt') = 'text'
          THEN round((julianday(json_extract(payload_json, '$.lastVisitedAt')) - 2440587.5) * 86400000) END AS visit,
        CASE WHEN json_type(payload_json, '$.opens.openedAt') IN ('integer', 'real')
          THEN round(json_extract(payload_json, '$.opens.openedAt')) END AS opened,
        updated_at
      FROM orchestration_v2_projection_threads
      WHERE deleted_at IS NULL AND archived_at IS NULL ${filter}
        AND thread_id NOT LIKE 'thread:delegated-task:%'
        AND json_valid(payload_json)
        AND json_type(payload_json, '$.modelSelection.model') = 'text'
        AND json_extract(payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
    ), ranked AS (
      SELECT thread_id, visit IS NOT NULL OR opened IS NOT NULL AS visited,
        coalesce(max(visit, opened), visit, opened,
          round((julianday(updated_at) - 2440587.5) * 86400000)) AS seen_ms
      FROM times
    ), best AS (
      SELECT visited, seen_ms FROM ranked ORDER BY visited DESC, seen_ms DESC LIMIT 1
    )
    SELECT t.thread_id, b.visited, b.seen_ms,
      json_extract(t.payload_json, '$.modelSelection.model') AS model,
      json_extract(t.payload_json, '$.modelSelection.instanceId') AS instance_id,
      coalesce(json_extract(t.payload_json, '$.modelSelection.options'),
        json_object('serviceTier', json_extract(t.payload_json, '$.modelSelection.serviceTier'),
                    'fastMode', json_type(t.payload_json, '$.modelSelection.fastMode'))) AS options_json,
      json_extract(t.payload_json, '$.modelSelection.effort') AS direct_effort,
      json_extract(t.payload_json, '$.modelSelection.reasoningEffort') AS direct_reasoning_effort,
      json_extract(t.payload_json, '$.modelSelection.ultracode') AS direct_ultracode
    FROM best b JOIN ranked r ON r.visited=b.visited AND r.seen_ms IS b.seen_ms
    JOIN orchestration_v2_projection_threads t ON t.thread_id=r.thread_id
  `;
}

const MODEL_SQL = focusSql('');
const CHANGED_MODEL_SQL = focusSql(`AND thread_id IN (
  SELECT ? UNION ALL SELECT stream_id FROM orchestration_events WHERE sequence > ? AND sequence <= ?
)`);

interface T3FocusRow {
  thread_id: string;
  model: string;
  instance_id: unknown;
  options_json: unknown;
  direct_effort: unknown;
  direct_reasoning_effort: unknown;
  direct_ultracode: unknown;
  visited: number;
  seen_ms: number | null;
}

type Reader = { prepare(sql: string): { get(...args: (number | string)[]): any; all(...args: (number | string)[]): any[] } };

function projectionSequence(db: Reader): number | null {
  try {
    const n = db.prepare(`SELECT last_sequence FROM orchestration_v2_projection_metadata
      WHERE projection_name = 'thread-projections' AND schema_version = 2`).get()?.last_sequence;
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  } catch (_) {
    return null; // Older T3 versions have no event cursor.
  }
}

// If the previous winner was unique and its rank has not fallen, every
// unchanged challenger still loses. Only inspect that winner and changed
// thread IDs. Never use event payloads. On gaps, older schemas or a rank
// drop (including archive/delete), re-establish the maximum from scratch.
function focusRows(db: Reader, previous: T3DatabaseSnapshot | null, sequence: number | null): T3FocusRow[] {
  if (previous?.threadId && previous.visited && previous.sequence !== null && sequence !== null
    && sequence > previous.sequence && sequence - previous.sequence <= 256) {
    try {
      // A WHERE on aggregate_kind can scan the entire (kind, stream, sequence)
      // index. Filter the count inside the bounded primary-key range instead.
      const count = db.prepare(`SELECT count(*) FILTER (WHERE aggregate_kind = 'thread') AS n
        FROM orchestration_events WHERE sequence > ? AND sequence <= ?`).get(previous.sequence, sequence).n;
      if (count === sequence - previous.sequence) {
        const rows = db.prepare(CHANGED_MODEL_SQL).all(previous.threadId, previous.sequence, sequence) as T3FocusRow[];
        const best = rows[0];
        if (best?.visited && best.seen_ms !== null && best.seen_ms >= previous.seenAtMs) return rows;
      }
    } catch (_) {
      // Incompatible event schema. The projection is still authoritative.
    }
  }
  return db.prepare(MODEL_SQL).all() as T3FocusRow[];
}

function focusSelectionKey(row: T3FocusRow): string {
  return JSON.stringify([row.model, row.instance_id, row.options_json,
    row.direct_effort, row.direct_reasoning_effort, row.direct_ultracode]);
}

const STATUS_LIST = WORKING_STATUSES.map((status) => `'${status}'`).join(',');

// Matches T3's partial covering index `orchestration_v2_projection_runs_recovery_idx`
// (`WHERE status IN ('queued','preparing','starting','running','waiting')`), so
// active-agent discovery is an index lookup (~0.1ms) instead of a full scan of
// `orchestration_v2_projection_nodes` (~50ms on large databases).
const RUNS_AGENTS_FULL_SQL = `
  SELECT
    CASE WHEN r.status = 'running' AND json_valid(r.payload_json) THEN
      CASE WHEN json_type(r.payload_json, '$.modelSelection') = 'object'
           THEN json_extract(r.payload_json, '$.modelSelection') END
    END AS running_selection,
    r.thread_id AS thread_id,
    COALESCE(
      CASE WHEN json_valid(r.payload_json) AND typeof(json_extract(r.payload_json, '$.modelSelection.model')) = 'text'
           THEN json_extract(r.payload_json, '$.modelSelection.model') END,
      CASE WHEN json_valid(t.payload_json) AND typeof(json_extract(t.payload_json, '$.modelSelection.model')) = 'text'
           THEN json_extract(t.payload_json, '$.modelSelection.model') END
    ) AS model,
    COALESCE(
      CASE WHEN json_valid(r.payload_json) AND typeof(json_extract(r.payload_json, '$.modelSelection.instanceId')) = 'text'
           THEN json_extract(r.payload_json, '$.modelSelection.instanceId') END,
      r.provider_instance_id,
      r.provider,
      CASE WHEN json_valid(t.payload_json) AND typeof(json_extract(t.payload_json, '$.modelSelection.instanceId')) = 'text'
           THEN json_extract(t.payload_json, '$.modelSelection.instanceId') END
    ) AS instance_id
  FROM orchestration_v2_projection_runs r
  INNER JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
  WHERE r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
    AND r.status <> 'waiting'
    AND t.deleted_at IS NULL
    AND t.archived_at IS NULL
  ORDER BY
    CASE r.status WHEN 'running' THEN 0 WHEN 'starting' THEN 1 WHEN 'preparing' THEN 2 ELSE 3 END,
    r.ordinal DESC
`;

const RUNS_AGENTS_BASIC_SQL = `
  SELECT DISTINCT
    r.thread_id AS thread_id,
    CASE WHEN json_valid(t.payload_json) AND typeof(json_extract(t.payload_json, '$.modelSelection.model')) = 'text'
         THEN json_extract(t.payload_json, '$.modelSelection.model') END AS model,
    CASE WHEN json_valid(t.payload_json) AND typeof(json_extract(t.payload_json, '$.modelSelection.instanceId')) = 'text'
         THEN json_extract(t.payload_json, '$.modelSelection.instanceId') END AS instance_id
  FROM orchestration_v2_projection_runs r
  INNER JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
  WHERE r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
    AND r.status <> 'waiting'
    AND t.deleted_at IS NULL
    AND t.archived_at IS NULL
`;

const SUBAGENT_RUNS_FULL_SQL = `
  SELECT
    COALESCE(
      CASE WHEN json_valid(s.payload_json) AND typeof(json_extract(s.payload_json, '$.modelSelection.model')) = 'text'
           THEN json_extract(s.payload_json, '$.modelSelection.model') END,
      CASE WHEN json_valid(s.payload_json) AND typeof(json_extract(s.payload_json, '$.model')) = 'text'
           THEN json_extract(s.payload_json, '$.model') END
    ) AS model,
    COALESCE(
      CASE WHEN json_valid(s.payload_json) AND typeof(json_extract(s.payload_json, '$.modelSelection.instanceId')) = 'text'
           THEN json_extract(s.payload_json, '$.modelSelection.instanceId') END,
      s.provider_instance_id,
      s.provider
    ) AS instance_id
  FROM orchestration_v2_projection_subagents s
  WHERE s.status IN (${STATUS_LIST})
    AND (
      s.child_thread_id IS NULL
      OR s.child_thread_id = ''
      OR NOT EXISTS (
        SELECT 1
        FROM orchestration_v2_projection_runs r
        WHERE r.thread_id = s.child_thread_id
          AND r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
          AND r.status <> 'waiting'
      )
    )
`;

const SUBAGENT_RUNS_SQL = `
  SELECT COUNT(*) AS total
  FROM orchestration_v2_projection_subagents s
  WHERE s.status IN (${STATUS_LIST})
    AND (
      s.child_thread_id IS NULL
      OR s.child_thread_id = ''
      OR NOT EXISTS (
        SELECT 1
        FROM orchestration_v2_projection_runs r
        WHERE r.thread_id = s.child_thread_id
          AND r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
          AND r.status <> 'waiting'
      )
    )
`;

const THREAD_AGENTS_LIST_SQL = `
  SELECT DISTINCT
    n.thread_id AS thread_id,
    CASE WHEN json_valid(t.payload_json) AND typeof(json_extract(t.payload_json, '$.modelSelection.model')) = 'text'
         THEN json_extract(t.payload_json, '$.modelSelection.model') END AS model,
    CASE WHEN json_valid(t.payload_json) AND typeof(json_extract(t.payload_json, '$.modelSelection.instanceId')) = 'text'
         THEN json_extract(t.payload_json, '$.modelSelection.instanceId') END AS instance_id
  FROM orchestration_v2_projection_nodes n
  INNER JOIN orchestration_v2_projection_threads t ON t.thread_id = n.thread_id
  WHERE n.kind = 'root_turn'
    AND n.status IN (${STATUS_LIST})
    AND t.deleted_at IS NULL
    AND t.archived_at IS NULL
`;

const SUBAGENT_NODES_FULL_SQL = `
  SELECT
    COALESCE(
      CASE WHEN json_valid(s.payload_json) AND typeof(json_extract(s.payload_json, '$.modelSelection.model')) = 'text'
           THEN json_extract(s.payload_json, '$.modelSelection.model') END,
      CASE WHEN json_valid(s.payload_json) AND typeof(json_extract(s.payload_json, '$.model')) = 'text'
           THEN json_extract(s.payload_json, '$.model') END
    ) AS model,
    COALESCE(
      CASE WHEN json_valid(s.payload_json) AND typeof(json_extract(s.payload_json, '$.modelSelection.instanceId')) = 'text'
           THEN json_extract(s.payload_json, '$.modelSelection.instanceId') END,
      s.provider_instance_id,
      s.provider
    ) AS instance_id
  FROM orchestration_v2_projection_subagents s
  WHERE s.status IN (${STATUS_LIST})
    AND (
      s.child_thread_id IS NULL
      OR s.child_thread_id = ''
      OR NOT EXISTS (
        SELECT 1
        FROM orchestration_v2_projection_nodes n
        WHERE n.thread_id = s.child_thread_id
          AND n.kind = 'root_turn'
          AND n.status IN (${STATUS_LIST})
      )
    )
`;

// Parent threads actively orchestrating one or more running subagents count as
// working agents even while waiting between turns for their children to finish.
const ORCHESTRATING_PARENT_SQL = `
  SELECT DISTINCT
    s.thread_id AS thread_id,
    CASE WHEN json_valid(t.payload_json) AND typeof(json_extract(t.payload_json, '$.modelSelection.model')) = 'text'
         THEN json_extract(t.payload_json, '$.modelSelection.model') END AS model,
    CASE WHEN json_valid(t.payload_json) AND typeof(json_extract(t.payload_json, '$.modelSelection.instanceId')) = 'text'
         THEN json_extract(t.payload_json, '$.modelSelection.instanceId') END AS instance_id
  FROM orchestration_v2_projection_subagents s
  INNER JOIN orchestration_v2_projection_threads t ON t.thread_id = s.thread_id
  WHERE s.status IN (${STATUS_LIST})
    AND s.thread_id IS NOT NULL
    AND s.thread_id <> ''
    AND t.deleted_at IS NULL
    AND t.archived_at IS NULL
`;

const SUBAGENT_SQL = `
  SELECT COUNT(*) AS total
  FROM orchestration_v2_projection_subagents s
  WHERE s.status IN (${STATUS_LIST})
    AND (
      s.child_thread_id IS NULL
      OR s.child_thread_id = ''
      OR NOT EXISTS (
        SELECT 1
        FROM orchestration_v2_projection_nodes n
        WHERE n.thread_id = s.child_thread_id
          AND n.kind = 'root_turn'
          AND n.status IN (${STATUS_LIST})
      )
    )
`;

interface T3DatabaseSnapshot extends T3PresenceSnapshot {
  runningSelection?: T3Selection;
  sequence: number | null;
  visited: boolean;
  threadId: string | null;
  seenAtMs: number;
}

let snapshotCache: { filePath: string; signature: string; snapshot: T3DatabaseSnapshot } | null = null;

function asModelId(value: unknown): string | null {
  return typeof value === 'string' && MODEL_ID.test(value.trim()) ? value.trim() : null;
}

function asText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function tryCountQuery(db: { prepare: (sql: string) => { get: () => any } }, sql: string): number | null {
  try {
    const row = db.prepare(sql).get() as { total?: unknown } | undefined;
    const total = Number(row?.total || 0);
    return Number.isFinite(total) && total > 0 ? total : 0;
  } catch (_) {
    return null;
  }
}

interface RawThreadAgent {
  runningSelection?: T3Selection;
  threadId: string | null;
  model: string | null;
  instanceId: string | null;
}

function tryAgentsQuery(
  db: { prepare: (sql: string) => { all: () => any[] } },
  sql: string,
  dedupeByThread: boolean
): RawThreadAgent[] | null {
  try {
    const rows = db.prepare(sql).all() as Array<{
      running_selection?: unknown;
      thread_id?: unknown;
      model?: unknown;
      instance_id?: unknown;
    }>;
    const agents: RawThreadAgent[] = [];
    const seenThreads = dedupeByThread ? new Set<string>() : null;
    for (const row of rows) {
      let threadId: string | null = null;
      if (seenThreads) {
        threadId = asText(row?.thread_id);
        if (!threadId || seenThreads.has(threadId)) {
          continue;
        }
        seenThreads.add(threadId);
      }
      const instanceId = asText(row?.instance_id);
      const runningSelection = instanceId && typeof row.running_selection === 'string'
        ? selectionFrom(JSON.parse(row.running_selection), instanceId) : null;
      agents.push({
        ...(runningSelection ? { runningSelection } : {}),
        threadId,
        model: asModelId(row?.model),
        instanceId
      });
    }
    return agents;
  } catch (_) {
    return null;
  }
}

const T3_EFFORT_OPTION_IDS = new Set([
  'effort',
  'reasoningeffort',
  'reasoning_effort',
  'thought_level',
  'thoughtlevel',
  'variant'
]);

function selectionOptions(options: unknown, fallbackRecord?: Record<string, unknown> | null) {
  let parsed = options;
  if (typeof parsed === 'string' && parsed.trim()) {
    try {
      parsed = JSON.parse(parsed);
    } catch (_) {
      parsed = null;
    }
  }
  let effort: string | null = null;
  let hasUltracode = false;
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (!item || typeof item !== 'object') {
        continue;
      }
      const entry = item as { id?: unknown; value?: unknown };
      const id = typeof entry.id === 'string' ? entry.id.trim().toLowerCase() : '';
      if (id === 'ultracode' && (entry.value === true || entry.value === 'true')) {
        hasUltracode = true;
      } else if (T3_EFFORT_OPTION_IDS.has(id) && typeof entry.value === 'string' && entry.value.trim()) {
        effort = entry.value.trim();
      }
    }
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (obj.ultracode === true || obj.ultracode === 'true') {
      hasUltracode = true;
    }
    for (const [rawKey, rawValue] of Object.entries(obj)) {
      if (T3_EFFORT_OPTION_IDS.has(rawKey.trim().toLowerCase()) && typeof rawValue === 'string' && rawValue.trim()) {
        effort = rawValue.trim();
      }
    }
  }
  if (fallbackRecord) {
    if (fallbackRecord.ultracode === true || fallbackRecord.ultracode === 1 || fallbackRecord.ultracode === 'true') {
      hasUltracode = true;
    }
    if (!effort) {
      effort = asText(fallbackRecord.effort) || asText(fallbackRecord.reasoningEffort);
    }
  }
  const speed = selectionSpeed(parsed);
  return { effort: mergeEffortWithUltracode(effort, hasUltracode), speed };
}

export function extractT3OptionEffort(options: unknown, fallbackRecord?: Record<string, unknown> | null): string | null {
  return selectionOptions(options, fallbackRecord).effort;
}

function readSnapshot(db: Reader, previous: T3DatabaseSnapshot | null): T3DatabaseSnapshot {
  const sequence = projectionSequence(db);
  const rows = focusRows(db, previous, sequence);
  const seenRow = rows[0];
  const row = rows.length > 1 && rows.some(r => focusSelectionKey(r) !== focusSelectionKey(seenRow))
    ? undefined : seenRow;
  const model = asModelId(row?.model);
  const instanceId = asText(row?.instance_id);
  const { effort, speed } = model
    ? selectionOptions(row?.options_json, {
      effort: row?.direct_effort,
      reasoningEffort: row?.direct_reasoning_effort,
      ultracode: row?.direct_ultracode
    })
    : { effort: null, speed: null };
  // Matching selections still do not prove which thread owns a draft.
  const focusedThreadId = rows.length === 1 ? asText(row?.thread_id) : null;
  const seenAtMs = typeof seenRow?.seen_ms === 'number' ? Math.round(seenRow.seen_ms) : NaN;
  // Prefer the indexed `runs` table when present; fall back to `nodes` on
  // older schemas or minimal fixtures. A missing subagent table never drops
  // the model or the root-turn count.
  const runAgents = tryAgentsQuery(db, RUNS_AGENTS_FULL_SQL, true)
    ?? tryAgentsQuery(db, RUNS_AGENTS_BASIC_SQL, true);
  const usedRuns = runAgents !== null;
  const threadAgents = runAgents ?? (tryAgentsQuery(db, THREAD_AGENTS_LIST_SQL, true) ?? []);
  const seenThreadIds = new Set(threadAgents.map((entry) => entry.threadId).filter((id): id is string => Boolean(id)));
  const orchestratingParents = tryAgentsQuery(db, ORCHESTRATING_PARENT_SQL, true) ?? [];
  for (const parent of orchestratingParents) {
    if (parent.threadId && !seenThreadIds.has(parent.threadId)) {
      seenThreadIds.add(parent.threadId);
      threadAgents.push(parent);
    }
  }
  let extraAgents = usedRuns
    ? tryAgentsQuery(db, SUBAGENT_RUNS_FULL_SQL, false)
    : tryAgentsQuery(db, SUBAGENT_NODES_FULL_SQL, false);
  if (extraAgents === null) {
    const extraCount = (usedRuns ? tryCountQuery(db, SUBAGENT_RUNS_SQL) : tryCountQuery(db, SUBAGENT_SQL)) ?? 0;
    extraAgents = Array.from({ length: extraCount }, () => ({ threadId: null, model: null, instanceId: null }));
  }
  const workingAgentModels: T3WorkingAgent[] = [...threadAgents, ...extraAgents].map((entry) => ({
    model: entry.model,
    instanceId: entry.instanceId,
    ...(focusedThreadId && entry.threadId === focusedThreadId ? { isFocused: true } : {})
  }));
  return {
    model,
    effort,
    ...(speed ? { speed } : {}),
    instanceId,
    workingAgents: workingAgentModels.length,
    ...(workingAgentModels.length > 0 ? { workingAgentModels } : {}),
    runningSelection: runAgents?.find(agent => agent.threadId === focusedThreadId)?.runningSelection,
    threadId: focusedThreadId,
    sequence,
    visited: Boolean(seenRow?.visited),
    seenAtMs: Number.isFinite(seenAtMs) ? seenAtMs : 0
  };
}

function readT3DatabaseSnapshot(): T3DatabaseSnapshot | null {
  const filePath = getT3StateDatabase();
  const signature = databaseSignature(filePath);
  if (!signature) {
    if (snapshotCache?.filePath === filePath) {
      snapshotCache = null;
    }
    return null;
  }
  if (snapshotCache && snapshotCache.filePath === filePath && snapshotCache.signature === signature) {
    return snapshotCache.snapshot;
  }

  const sqlite = loadSqlite();
  if (!sqlite) {
    return snapshotCache?.filePath === filePath ? snapshotCache.snapshot : null;
  }

  let db: { close: () => void } | null = null;
  try {
    const opened = new sqlite.DatabaseSync(filePath, { readOnly: true });
    db = opened;
    // One short, read-only transaction keeps the cursor and rows consistent.
    opened.exec('BEGIN');
    const snapshot = readSnapshot(opened, snapshotCache?.filePath === filePath ? snapshotCache.snapshot : null);
    opened.exec('COMMIT');
    snapshotCache = { filePath, signature, snapshot };
    return snapshot;
  } catch (_) {
    // Locked or mid-write: keep the last proven snapshot and try again next pass.
    return snapshotCache?.filePath === filePath ? snapshotCache.snapshot : null;
  } finally {
    try {
      db?.close();
    } catch (_) {}
  }
}

// ---------------------------------------------------------------------------
// Composer drafts (the model picked before a message is sent)

const DRAFTS_KEY_SUFFIX = Buffer.from('\u0000\u0001t3code:composer-drafts:v1', 'latin1');
const LOG_BLOCK_SIZE = 32768;
const LOG_HEADER_SIZE = 7;
const MAX_LOG_BYTES = 16 * 1024 * 1024;

export interface T3Selection {
  model: string;
  effort?: string | null;
  speed?: SpeedLabel;
  instanceId: string;
}

export interface T3DraftEntry {
  // Thread id of a new, unsent thread; null for a draft on an existing thread.
  newThreadId: string | null;
  selection: T3Selection | null;
}

export interface T3Drafts {
  signature: string;
  stampMs: number;
  // null: the logs hold no value for the key (compacted away or never written).
  entries: Map<string, T3DraftEntry> | null;
}

let draftCache: T3Drafts | null = null;
let draftFocus: { key: string; atMs: number } | null = null;
let presenceCache: { key: string; snapshot: T3PresenceSnapshot } | null = null;

export function getT3BrowserDataDirectory(): string {
  const override = (process.env.DISCORD_CODING_STATUS_T3_BROWSER_DATA || '').trim();
  if (override) {
    return path.resolve(override);
  }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 't3code-v2');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 't3code-v2');
  }
  return path.join(linuxConfigHome(), 't3code-v2');
}

export function getT3LocalStorageDirectory(): string {
  return path.join(getT3BrowserDataDirectory(), 'Local Storage', 'leveldb');
}

// LevelDB write-ahead log: 32 KiB blocks of records (masked crc32c u32, length
// u16, type u8). `base` is the file offset of buf[0], so a scan can resume at
// the end of the last complete record. A torn or corrupt tail stops the scan.
const CRC32C_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let crc = index;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 1 ? (crc >>> 1) ^ 0x82f63b78 : crc >>> 1;
    }
    table[index] = crc >>> 0;
  }
  return table;
})();

function maskedCrc32c(type: number, data: Buffer): number {
  let crc = 0xffffffff;
  crc = CRC32C_TABLE[(crc ^ type) & 0xff] ^ (crc >>> 8);
  for (let index = 0; index < data.length; index += 1) {
    crc = CRC32C_TABLE[(crc ^ data[index]) & 0xff] ^ (crc >>> 8);
  }
  crc = (crc ^ 0xffffffff) >>> 0;
  return ((((crc >>> 15) | (crc << 17)) >>> 0) + 0xa282ead8) >>> 0;
}

function scanLevelDbLog(buf: Buffer, base: number): { records: Buffer[]; consumed: number } {
  const records: Buffer[] = [];
  let pending: Buffer[] | null = null;
  let offset = 0;
  let consumed = 0;
  while (offset + LOG_HEADER_SIZE <= buf.length) {
    const left = LOG_BLOCK_SIZE - ((base + offset) % LOG_BLOCK_SIZE);
    if (left < LOG_HEADER_SIZE) {
      // Block trailer padding.
      offset += left;
      if (!pending) {
        consumed = Math.min(offset, buf.length);
      }
      continue;
    }
    const length = buf.readUInt16LE(offset + 4);
    const type = buf[offset + 6];
    const start = offset + LOG_HEADER_SIZE;
    const end = start + length;
    if (type < 1 || type > 4 || end > buf.length || length > left - LOG_HEADER_SIZE) {
      break;
    }
    const fragment = buf.subarray(start, end);
    if (buf.readUInt32LE(offset) !== maskedCrc32c(type, fragment)) {
      break;
    }
    if (type === 1) {
      records.push(fragment);
      pending = null;
    } else if (type === 2) {
      pending = [fragment];
    } else if (type === 3) {
      pending?.push(fragment);
    } else if (pending) {
      pending.push(fragment);
      records.push(Buffer.concat(pending));
      pending = null;
    }
    offset = end;
    if (!pending) {
      consumed = offset;
    }
  }
  return { records, consumed };
}

export function readLevelDbLogRecords(buf: Buffer): Buffer[] {
  return scanLevelDbLog(buf, 0).records;
}

function readVarint(buf: Buffer, offset: number): [number, number] | null {
  let value = 0;
  let shift = 0;
  for (let index = offset; index < buf.length && shift <= 28; index += 1) {
    const byte = buf[index];
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) {
      return [value, index + 1];
    }
    shift += 7;
  }
  return null;
}

function isDraftsKey(key: Buffer): boolean {
  return key[0] === 0x5f && key.length > DRAFTS_KEY_SUFFIX.length
    && key.subarray(key.length - DRAFTS_KEY_SUFFIX.length).equals(DRAFTS_KEY_SUFFIX);
}

// The drafts-key operation in one write batch: a string (put), null (delete),
// or undefined when the batch does not touch the key or is malformed. A batch
// counts only when every entry parses and the count matches its header.
function draftOperation(batch: Buffer): string | null | undefined {
  if (batch.length < 12) {
    return undefined;
  }
  const count = batch.readUInt32LE(8);
  let result: string | null | undefined;
  let seen = 0;
  let offset = 12;
  while (offset < batch.length) {
    const tag = batch[offset];
    const keyLength = readVarint(batch, offset + 1);
    if (!keyLength || (tag !== 0 && tag !== 1)) {
      return undefined;
    }
    const keyEnd = keyLength[1] + keyLength[0];
    if (keyEnd > batch.length) {
      return undefined;
    }
    const matches = isDraftsKey(batch.subarray(keyLength[1], keyEnd));
    offset = keyEnd;
    seen += 1;
    if (tag === 0) {
      if (matches) {
        result = null;
      }
      continue;
    }
    const valueLength = readVarint(batch, offset);
    if (!valueLength) {
      return undefined;
    }
    const valueEnd = valueLength[1] + valueLength[0];
    if (valueEnd > batch.length) {
      return undefined;
    }
    if (matches) {
      // Chromium stores the string as Latin-1 (prefix 1) or UTF-16LE (prefix 0).
      const value = batch.subarray(valueLength[1], valueEnd);
      result = value[0] === 1
        ? value.subarray(1).toString('latin1')
        : value[0] === 0 ? value.subarray(1).toString('utf16le') : undefined;
    }
    offset = valueEnd;
  }
  return seen === count ? result : undefined;
}

// Per log file: where the scan stopped and the drafts value seen so far, so an
// append reads only the new bytes. Cache only the extracted model fields.
// A delete (empty map) overrides older logs. No key (undefined) does not.
interface LogCursor {
  offset: number;
  value: T3Drafts['entries'] | undefined;
  size: number;
  mtimeMs: number;
}

let logCursors = new Map<string, LogCursor>();

function advanceLogCursor(file: string, { size, mtimeMs }: fs.Stats, previous: LogCursor | undefined): LogCursor {
  if (previous?.size === size && previous.mtimeMs === mtimeMs) return previous;
  const cursor: LogCursor = previous && previous.size < size
    ? { ...previous, size, mtimeMs }
    : { offset: 0, size, mtimeMs, value: undefined };
  if (size <= cursor.offset) {
    return cursor;
  }
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(size - cursor.offset);
    const read = fs.readSync(fd, buf, 0, buf.length, cursor.offset);
    if (read !== buf.length) throw new Error('Incomplete LevelDB read');
    const { records, consumed } = scanLevelDbLog(buf, cursor.offset);
    let latest: string | null | undefined;
    for (const batch of records) {
      const operation = draftOperation(batch);
      if (operation !== undefined) {
        latest = operation;
      }
    }
    if (latest !== undefined) cursor.value = latest === null ? new Map() : parseDrafts(latest);
    cursor.offset += consumed;
  } finally {
    fs.closeSync(fd);
  }
  return cursor;
}


function selectionFrom(value: unknown, fallbackInstance: string): T3Selection | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const record = value as Record<string, unknown>;
  const model = asModelId(record.model);
  if (!model) {
    return null;
  }
  const { effort, speed } = selectionOptions(record.options ?? record, record);
  return {
    model,
    ...(effort ? { effort } : {}),
    ...(speed ? { speed } : {}),
    instanceId: asText(record.instanceId) || fallbackInstance
  };
}

function objectOrEmpty(value: unknown): Record<string, any> {
  return value && typeof value === 'object' ? value as Record<string, any> : {};
}

// Keeps only the model fields; the prompt text in the same value is dropped here.
function parseDrafts(text: string): Map<string, T3DraftEntry> | null {
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch (_) {
    return null;
  }
  const state = parsed?.state;
  if (!state || typeof state !== 'object') {
    return null;
  }
  const drafts = objectOrEmpty(state.draftsByThreadKey);
  const newThreads = objectOrEmpty(state.draftThreadsByThreadKey);
  const sticky = objectOrEmpty(state.stickyModelSelectionByProvider);
  const stickyProvider = asText(state.stickyActiveProvider);
  const entries = new Map<string, T3DraftEntry>();
  for (const [key, raw] of Object.entries(drafts)) {
    if (!raw || typeof raw !== 'object') {
      continue;
    }
    const newThread = newThreads[key];
    if (newThread && newThread.promotedTo) {
      // Already sent: the thread row in the database is the truth now.
      continue;
    }
    const provider = asText(raw.activeProvider) || (newThread ? stickyProvider : null);
    const byProvider = objectOrEmpty(raw.modelSelectionByProvider);
    const selection = provider
      ? selectionFrom(byProvider[provider], provider) || (newThread ? selectionFrom(sticky[provider], provider) : null)
      : null;
    entries.set(key, { newThreadId: newThread ? asText(newThread.threadId) || key : null, selection });
  }
  return entries;
}

function listDraftLogFiles(directory: string, allowCache: boolean): string[] {
  const now = Date.now();
  if (allowCache && cachedLogDir === directory && cachedLogFiles && cachedLogFiles.length > 0 && now - cachedLogDirCheckedAt < LOG_DIR_RESCAN_MS) {
    return cachedLogFiles;
  }
  let logs: string[] = [];
  try {
    logs = fs.readdirSync(directory)
      .filter((name) => /^\d+\.log$/.test(name))
      .sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10));
  } catch (_) {
    logs = [];
  }
  cachedLogDir = directory;
  cachedLogFiles = logs;
  cachedLogDirCheckedAt = now;
  return logs;
}

// Stat-only fingerprint of T3's SQLite DB + active LevelDB write-ahead log.
// On Windows NTFS, non-fsynced writes to open WAL/log handles do not trigger
// fs.watch, while statSync sees the updated size/mtime immediately (~0.04ms).
export function getT3WatchStamp(): string {
  const dbSig = databaseSignature(getT3StateDatabase()) || '';
  const directory = getT3LocalStorageDirectory();
  let logs = listDraftLogFiles(directory, true);
  let logSig = '';
  if (logs.length > 0) {
    const latest = logs[logs.length - 1];
    logSig = fileStamp(path.join(directory, latest));
    if (!logSig) {
      // Log rotated out: rescan directory immediately.
      logs = listDraftLogFiles(directory, false);
      if (logs.length > 0) {
        const nextLatest = logs[logs.length - 1];
        logSig = `${nextLatest}:${fileStamp(path.join(directory, nextLatest))}`;
      }
    } else {
      logSig = `${latest}:${logSig}`;
    }
  }
  return `${dbSig}|${logSig}`;
}

export function readT3Drafts(): T3Drafts {
  const directory = getT3LocalStorageDirectory();
  const logs = listDraftLogFiles(directory, false);
  let stampMs = 0;
  const pieces: string[] = [];
  const stats = new Map<string, fs.Stats>();
  for (const name of logs) {
    try {
      const stat = fs.statSync(path.join(directory, name));
      stampMs = Math.max(stampMs, stat.mtimeMs);
      stats.set(name, stat);
      pieces.push(`${name}:${stat.mtimeMs}:${stat.size}`);
    } catch (_) {}
  }
  const signature = `${directory}|${pieces.join(',')}`;
  if (draftCache && draftCache.signature === signature) {
    return draftCache;
  }

  let value: T3Drafts['entries'] | undefined;
  let failed = false;
  const cursors = new Map<string, LogCursor>();
  for (const name of logs) {
    const file = path.join(directory, name);
    const stat = stats.get(name);
    if (!stat || stat.size > MAX_LOG_BYTES) {
      continue;
    }
    const previous = logCursors.get(file);
    try {
      const cursor = advanceLogCursor(file, stat, previous);
      cursors.set(file, cursor);
      if (cursor.value !== undefined) {
        value = cursor.value;
      }
    } catch (_) {
      // Unreadable for now: keep what was proven and retry on the next pass.
      failed = true;
      if (previous) {
        cursors.set(file, previous);
        if (previous.value !== undefined) {
          value = previous.value;
        }
      }
    }
  }
  logCursors = cursors;
  const entries = value ?? null;
  const drafts: T3Drafts = { signature: failed ? '' : signature, stampMs, entries };
  noteDraftChange(draftCache, drafts);
  draftCache = drafts;
  return drafts;
}

function selectionKey(selection: T3Selection | null): string {
  return selection ? `${selection.instanceId}\t${selection.model}\t${selection.effort || ''}\t${selection.speed || ''}` : '';
}

// The draft whose model just changed, or that just appeared, is the one on
// screen. Several changing at once proves nothing, so the focus stays put.
function noteDraftChange(previous: T3Drafts | null, next: T3Drafts): void {
  if (!next.entries) {
    return;
  }
  if (draftFocus && !next.entries.get(draftFocus.key)?.selection) {
    draftFocus = null;
  }
  if (!previous?.entries) {
    return;
  }
  const changed: string[] = [];
  for (const [key, entry] of next.entries) {
    if (!entry.selection) {
      continue;
    }
    const before = previous.entries.get(key);
    if (!before || selectionKey(before.selection) !== selectionKey(entry.selection)) {
      changed.push(key);
    }
  }
  if (changed.length === 1) {
    draftFocus = { key: changed[0], atMs: next.stampMs };
  }
}

// Existing threads are keyed `<environmentId>:<threadId>`.
function draftForThread(entries: Map<string, T3DraftEntry>, threadId: string): T3DraftEntry | null {
  for (const [key, entry] of entries) {
    if (entry.newThreadId === null && (key === threadId || key.endsWith(`:${threadId}`))) {
      return entry;
    }
  }
  return null;
}

// Streamed text and other WAL writes usually leave the visible card alone.
// The reader reuses the snapshot until its selection or agent list changes.
export function t3PresenceChanged(): boolean {
  const previous = presenceCache?.snapshot ?? null;
  return readT3Presence() !== previous;
}

export function readT3Presence(): T3PresenceSnapshot | null {
  const database = readT3DatabaseSnapshot();
  const drafts = readT3Drafts();
  let selection: T3Selection | null = null;
  let source = 'db';

  const focused = draftFocus ? drafts.entries?.get(draftFocus.key) : undefined;
  if (draftFocus && focused?.selection && (!database || draftFocus.atMs > database.seenAtMs)) {
    // A pick made after the database's last visit is the screen the user is on.
    selection = focused.selection;
    source = `focus:${draftFocus.key}`;
  } else if (database?.threadId && drafts.entries) {
    // An unsent pick on the thread on screen is what its next turn will use.
    const pending = draftForThread(drafts.entries, database.threadId);
    if (pending?.selection) {
      selection = pending.selection;
      source = 'pending';
    }
  }

  // A new composer can update sticky defaults without a visit. While the
  // last visited thread is replying, prefer its actual run over that draft.
  // A different existing thread still has its own focus evidence.
  if (database?.runningSelection && (source === 'db' || source === 'pending' || focused?.newThreadId ||
    (database.threadId && drafts.entries && focused === draftForThread(drafts.entries, database.threadId)))) {
    if (focused?.newThreadId) draftFocus = null;
    selection = database.runningSelection;
    source = 'running';
  }

  if (!database && !selection) {
    presenceCache = null;
    return null;
  }

  const model = selection ? selection.model : database?.model ?? null;
  const effort = selection ? (selection.effort ?? null) : (database?.effort ?? null);
  const speed = selection ? selection.speed : database?.speed;
  const instanceId = selection ? selection.instanceId : database?.instanceId ?? null;
  const workingAgents = database?.workingAgents ?? 0;
  const workingAgentModels = database?.workingAgentModels;
  const agentsKey = workingAgentModels?.map((agent) => `${agent.isFocused ? '*' : ''}${agent.instanceId || ''}:${agent.model || ''}`).join(',') || '';
  const cacheKey = `${source}\t${model}\t${effort || ''}\t${speed || ''}\t${instanceId}\t${workingAgents}\t${agentsKey}`;
  if (presenceCache && presenceCache.key === cacheKey) {
    return presenceCache.snapshot;
  }
  const snapshot: T3PresenceSnapshot = {
    model,
    ...(effort ? { effort } : {}),
    ...(speed ? { speed } : {}),
    instanceId,
    workingAgents,
    ...(workingAgentModels && workingAgentModels.length > 0 ? { workingAgentModels } : {})
  };
  presenceCache = { key: cacheKey, snapshot };
  return snapshot;
}
