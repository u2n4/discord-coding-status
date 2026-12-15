'use strict';

import * as fs from 'node:fs';
import * as path from 'node:path';
import { cursorStateDbPath } from './quota';
import { mergeEffortWithUltracode, type SpeedLabel, selectionSpeed } from '../../core/presence/effort';

// Cursor keeps its settings in User/globalStorage/state.vscdb (SQLite). The
// applicationUser blob holds both the Agent chat pick
// (aiSettings.modelConfig.composer.modelName) and the list the picker renders
// (availableDefaultModels2: serverModelName -> inputboxShortModelName), so the
// pick is shown exactly as Cursor's input box writes it ("Auto",
// "Claude Opus 5.5"). Read with node:sqlite, re-read only when the database
// or its WAL changes.

const APPLICATION_USER_KEY = 'src.vs.platform.reactivestorage.browser.reactiveStorageServiceImpl.persistentStorage.applicationUser';

export interface CursorModel {
  model: string;
  effort?: string | null;
  speed?: SpeedLabel;
  filePath: string;
  mtimeMs: number;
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

export function getCursorStateDatabase(): string {
  const override = String(process.env.DISCORD_CODING_STATUS_CURSOR_STATE_DB || '').trim();
  if (override) {
    return path.resolve(override);
  }
  return cursorStateDbPath();
}

export interface CursorParsedSelection {
  model: string;
  effort: string | null;
  speed?: SpeedLabel;
}

export function parseCursorApplicationUserSelection(json: unknown): CursorParsedSelection | null {
  const user = json as {
    aiSettings?: {
      modelConfig?: {
        composer?: {
          modelName?: unknown;
          selectedModels?: Array<{
            modelId?: unknown;
            parameters?: Array<{ id?: unknown; value?: unknown }>;
          }>;
        };
      };
    };
    availableDefaultModels2?: Array<{ serverModelName?: unknown; name?: unknown; inputboxShortModelName?: unknown }>;
  } | null;
  const composer = user?.aiSettings?.modelConfig?.composer;
  const picked = composer?.modelName;
  if (typeof picked !== 'string' || !picked.trim()) {
    return null;
  }
  const id = picked.trim();
  const entry = (Array.isArray(user?.availableDefaultModels2) ? user!.availableDefaultModels2! : [])
    .find((model) => model?.serverModelName === id || model?.name === id);
  const label = typeof entry?.inputboxShortModelName === 'string' ? entry.inputboxShortModelName.trim() : '';
  const model = label && label.length <= 80 ? label : (id === 'default' ? 'Auto' : id);

  // Effort lives in `composer.selectedModels[i].parameters` as `{ id: "effort", value }`.
  // `maxMode` is Cursor's 1M-context toggle (independent of effort) and is never read here.
  let effort: string | null = null;
  let hasUltracode = false;
  const selectedModels = Array.isArray(composer?.selectedModels) ? composer.selectedModels : [];
  const selected = selectedModels.find((candidate) => candidate?.modelId === id) || selectedModels[0];
  const parameters = Array.isArray(selected?.parameters) ? selected.parameters : [];
  for (const param of parameters) {
    const paramId = typeof param?.id === 'string' ? param.id.trim().toLowerCase() : '';
    if (paramId === 'ultracode' && (param?.value === true || param?.value === 'true')) {
      hasUltracode = true;
    } else if ((paramId === 'effort' || paramId === 'reasoningeffort' || paramId === 'reasoning_effort')
      && typeof param?.value === 'string' && param.value.trim()) {
      effort = param.value.trim();
    }
  }
  if (!hasUltracode && /(?:^|-)ultracode(?:$|-fast$)/i.test(id)) {
    hasUltracode = true;
  }
  if (!effort && /(?:^|-)xhigh(?:$|-fast$)/i.test(id)) {
    effort = 'xhigh';
  }
  const speed = selected?.modelId === id ? selectionSpeed(parameters) : null;
  return { model, effort: mergeEffortWithUltracode(effort, hasUltracode), ...(speed ? { speed } : {}) };
}

export function parseCursorApplicationUser(json: unknown): string | null {
  return parseCursorApplicationUserSelection(json)?.model || null;
}

let cache: { filePath: string; signature: string; selection: CursorParsedSelection | null } | null = null;

function fileSignature(filePath: string): string | null {
  try {
    const main = fs.statSync(filePath);
    let wal = '';
    try {
      const walStat = fs.statSync(`${filePath}-wal`);
      wal = `${walStat.mtimeMs}:${walStat.size}`;
    } catch (_) {}
    return `${main.mtimeMs}:${main.size}|${wal}`;
  } catch (_) {
    return null;
  }
}

export function readCursorModel(): CursorModel | null {
  const filePath = getCursorStateDatabase();
  const signature = fileSignature(filePath);
  if (!signature) {
    cache = null;
    return null;
  }
  if (!cache || cache.filePath !== filePath || cache.signature !== signature) {
    const sqlite = loadSqlite();
    if (!sqlite) {
      return null;
    }
    let db: any = null;
    try {
      db = new sqlite.DatabaseSync(filePath, { readOnly: true });
      const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get(APPLICATION_USER_KEY) as { value?: unknown } | undefined;
      const text = typeof row?.value === 'string' ? row.value : row?.value ? Buffer.from(row.value as Uint8Array).toString('utf8') : '';
      cache = { filePath, signature, selection: text ? parseCursorApplicationUserSelection(JSON.parse(text)) : null };
    } catch (_) {
      // Locked or mid-write: nothing is cached, so the next pass reads again.
      return null;
    } finally {
      try {
        db?.close();
      } catch (_) {}
    }
  }
  return cache.selection
    ? {
      model: cache.selection.model,
      effort: cache.selection.effort,
      ...(cache.selection.speed ? { speed: cache.selection.speed } : {}),
      filePath,
      mtimeMs: Date.now()
    }
    : null;
}
