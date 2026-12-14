'use strict';

// Run after npm run build with Node 22.13+. Uses only synthetic data.
// Optionally provide a second compiled dist directory as a baseline.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-t3-bench-'));
const file = path.join(root, 'state.sqlite');
process.env.DISCORD_CODING_STATUS_T3_HOME = root;
process.env.DISCORD_CODING_STATUS_T3_STATE_DB = file;
process.env.DISCORD_CODING_STATUS_T3_BROWSER_DATA = root;

const readers = { current: require('../dist/providers/t3/model') };
if (process.argv[2]) readers.baseline = require(path.resolve(process.argv[2], 'providers/t3/model'));

function summarize(times) {
  times.sort((a, b) => a - b);
  return Object.fromEntries([50, 95].map(p => ['p' + p, +times[Math.ceil(times.length * p / 100) - 1].toFixed(3)]));
}

const db = new DatabaseSync(file);
try {
  db.exec("PRAGMA journal_mode=MEMORY; PRAGMA synchronous=OFF;" +
    "CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT PRIMARY KEY, payload_json TEXT, updated_at TEXT, archived_at TEXT, deleted_at TEXT);" +
    "CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY, aggregate_kind TEXT, stream_id TEXT);" +
    "CREATE INDEX idx_orch_events_stream_sequence ON orchestration_events(aggregate_kind, stream_id, sequence);" +
    // A long history catches queries whose cost grows with old thread events.
    "WITH RECURSIVE history(i) AS (VALUES(-100000) UNION ALL SELECT i+1 FROM history WHERE i < -1) " +
    "INSERT INTO orchestration_events SELECT i,'thread',CAST(-i % 512 AS TEXT) FROM history;" +
    "CREATE TABLE orchestration_v2_projection_metadata(projection_name TEXT PRIMARY KEY, schema_version INTEGER, last_sequence INTEGER);" +
    "INSERT INTO orchestration_v2_projection_metadata VALUES ('thread-projections',2,0);" +
    "CREATE TABLE orchestration_v2_projection_runs(thread_id TEXT, ordinal INTEGER, status TEXT, payload_json TEXT, provider TEXT, provider_instance_id TEXT);" +
    "CREATE TABLE orchestration_v2_projection_subagents(thread_id TEXT, child_thread_id TEXT, status TEXT, payload_json TEXT, provider TEXT, provider_instance_id TEXT);");
  const epoch = Date.UTC(2026, 0, 1);
  const upsert = db.prepare('INSERT OR REPLACE INTO orchestration_v2_projection_threads VALUES(?,?,?,NULL,NULL)');
  function change(id, visit) {
    const payload = { modelSelection: { model: 'm' + id, instanceId: 'test' }, opens: { openedAt: epoch + visit }, filler: 'x'.repeat(1200) };
    upsert.run(String(id), JSON.stringify(payload), new Date(epoch + visit).toISOString());
  }
  const times = {};
  for (let i = 0; i < 512; i++) change(i, i);
  let focused = 511;
  for (let seq = 1; seq <= 120; seq++) {
    if (seq % 4 === 0) {
      focused = (focused + 29) % 512;
      change(focused, seq + 512);
    }
    db.prepare("INSERT INTO orchestration_events VALUES (?, 'thread', ?)").run(seq, String(focused));
    db.prepare('UPDATE orchestration_v2_projection_metadata SET last_sequence=?').run(seq);
    const stamp = new Date(epoch + seq * 1000);
    fs.utimesSync(file, stamp, stamp);
    const order = Object.entries(readers);
    for (const [name, reader] of seq % 2 ? order : order.reverse()) {
      const start = performance.now();
      const result = reader.readT3Presence();
      const elapsed = performance.now() - start;
      assert.equal(result.model, 'm' + focused);
      if (seq > 20) (times[name] ??= []).push(elapsed);
    }
  }
  for (const [name, samples] of Object.entries(times)) {
    console.log(JSON.stringify({ name, threads: 512, reads: samples.length, unit: 'ms', ...summarize(samples) }));
  }
} finally {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
}
