'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const { createTestEnvironment } = require('./helpers');
const { readCodexTurnMetadata, readCodexSessionMeta } = require('../dist/state-store');

test('Codex metadata survives every read boundary, split Unicode, damaged suffixes and escaped JSON', (t) => {
  const { directory } = createTestEnvironment(t);
  const file = path.join(directory, 'rollout.jsonl');
  const cap = 2 * 1024 * 1024;
  const expected = { model: 'a🧪b', effort: 'xhigh' };
  const turn = JSON.stringify({ type: 'turn_context', payload: expected }).replace('turn_context', 'turn_\\u0063ontext');
  const suffix = '\r\n{"type":"event_msg"}\n{"type":"turn_context","payload":';
  const older = '{"type":"turn_context","payload":{"model":"stale"}}\n';
  const meta = { originator: 'T3 Code', source: 'vscode' };
  const header = JSON.stringify({ type: 'session_meta', payload: meta });
  for (let size = 16 * 1024; size < cap; size += 256 * 1024) {
    for (const delta of [-1, 0, 1]) {
      const bytes = size + delta;
      const tail = 'x'.repeat(bytes - Buffer.byteLength(turn.slice(turn.indexOf('🧪')) + suffix) + 2);
      fs.writeFileSync(file, older + turn + suffix + tail);
      assert.deepEqual(readCodexTurnMetadata(file), expected, 'split UTF-8 at ' + bytes);
      fs.writeFileSync(file, header.padEnd(bytes) + '\n' + turn);
      assert.deepEqual(readCodexSessionMeta(file), meta, 'header ending at ' + bytes);
    }
  }
  for (const delta of [-1, 0, 1]) {
    const body = turn + ' '.repeat(cap + delta - Buffer.byteLength(turn));
    fs.writeFileSync(file, body);
    assert.deepEqual(readCodexTurnMetadata(file), delta > 0 ? { model: null, effort: null } : expected);
  }
});

// Observe only the isolated process. A provider hook must remain silent
// (except Antigravity's protocol acknowledgement), even on an early exit.
function hookProbe(t) {
  const { directory, env, stateFile } = createTestEnvironment(t);
  const probe = path.join(directory, 'probe.cjs');
  const report = path.join(directory, 'report.json');
  const transcript = path.join(directory, 'transcript.jsonl');
  fs.writeFileSync(probe, [
    "const fs = require('node:fs');",
    'const open = fs.openSync;',
    'let opens = 0;',
    'fs.openSync = function (file, ...args) {',
    '  if (file === process.env.PROBE_FILE) opens++;',
    '  return open.call(this, file, ...args);',
    '};',
    "process.on('exit', () => fs.writeFileSync(process.env.PROBE_REPORT, JSON.stringify({",
    '  opens, modules: Object.keys(require.cache).map(file => require("node:path").basename(file))',
    '})));'
  ].join('\n'));
  const run = (command, input, flags = [], vars = {}) => {
    const result = spawnSync(process.execPath, [
      '--require', probe, path.resolve(__dirname, '../dist/cli.js'), command, '--event', 'UserPromptSubmit', ...flags
    ], {
      cwd: directory, encoding: 'utf8', timeout: 15000,
      env: { ...env, PROBE_FILE: transcript, PROBE_REPORT: report, ...vars },
      input: JSON.stringify({ session_id: 'fixture', transcript_path: transcript, ...input })
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, command === 'antigravity-hook' ? '{}\n' : '');
    const { opens, modules } = JSON.parse(fs.readFileSync(report, 'utf8'));
    for (const name of ['daemon.js', 'cli-main.js', 'quota.js', 'hook-installers.js']) {
      assert.equal(modules.includes(name), false, name + ' loaded for ' + command);
    }
    const session = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')).sessions.fixture : undefined;
    return { opens, modules, session };
  };
  return { run, transcript };
}

test('both T3 markers short-circuit every provider before state, configuration and transcript reads', (t) => {
  const { run } = hookProbe(t);
  for (const marker of ['T3CODE_THREAD_ID', 'T3_ACP_MCP_ENDPOINT']) {
    for (const provider of ['codex', 'claude', 'grok', 'muse', 'antigravity']) {
      const { opens, modules, session } = run(provider + '-hook', {}, [], { [marker]: 'hosted' });
      assert.equal(opens, 0);
      assert.equal(modules.includes('env.js'), false);
      assert.equal(modules.includes('state-store.js'), false);
      assert.equal(session, undefined);
    }
  }
});

test('Codex and Claude use flags before input before transcript, independently for model and effort', (t) => {
  const { run, transcript } = hookProbe(t);
  fs.writeFileSync(transcript, [
    '{"type":"session_meta","payload":{"source":"cli"}}',
    '{"type":"turn_context","payload":{"model":"fallback","effort":"high"}}',
    '{"type":"api-request","params":{"effort":"high"}}',
    '{"type":"assistant","message":{"model":"fallback"}}'
  ].join('\n'));
  for (const provider of ['claude', 'codex']) {
    for (const model of [undefined, 'input', 'flag']) {
      for (const effort of [undefined, 'max', 'xhigh']) {
        const input = { model: model && 'input', effort: effort && 'max' };
        const flags = [];
        if (model === 'flag') flags.push('--model', model);
        if (effort === 'xhigh') flags.push('--reasoning-effort', effort);
        const { opens, session } = run(provider + '-hook', input, flags);
        assert.equal(session.model, model || 'fallback');
        assert.equal(session.effort, effort || 'high');
        assert.equal(opens, Number(provider === 'codex') + Number(!model || !effort));
      }
    }
  }
  for (const model of ['default', '<synthetic>', 'input']) {
    const { session } = run('claude-hook', { model, effort: 'max' }, ['--model', 'DEFAULT']);
    assert.equal(session.model, model === 'input' ? model : 'fallback');
  }
});

test('T3 and headless Codex rollouts stop at session_meta without a second transcript read', (t) => {
  const { run, transcript } = hookProbe(t);
  for (const payload of [{ source: 'exec' }, { source: 'vscode', originator: 'T3 Code' }]) {
    fs.writeFileSync(transcript, JSON.stringify({ type: 'session_meta', payload }) + '\n');
    const { opens, session } = run('codex-hook', {});
    assert.equal(opens, 1);
    assert.equal(session, undefined);
  }
});
