'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveEffectivePreferredFamily } = require('../dist/core/selection/last-focused');
const { resolveMuseDisplaySession } = require('../dist/core/selection/muse-instance');
const { displayEffortLabel } = require('../dist/core/presence/effort');
const { presenceButtonsFrom } = require('../dist/core/presence/buttons');
const { resolveRuntimeInstallCommand } = require('../dist/core/runtime/install-command');
const { DAEMON_COMMAND_LINE_PATTERN } = require('../dist/adapters/startup/service');
const { buildPresence, formatT3WorkingAgentsState } = require('../dist/presence');
const { filterHookEvents } = require('../dist/env');

test('all foreground, remembered and live combinations select only an available family', () => {
  const families = ['t3', 'claude', 'codex', 'muse', 'grok', 'cursor', 'opencode'];
  const candidates = [null, ...families, 'browser'];
  for (let mask = 0; mask < 2 ** families.length; mask++) {
    const live = families.filter((_, i) => mask & (1 << i));
    for (const current of candidates) for (const remembered of candidates) {
      const winner = resolveEffectivePreferredFamily(current, remembered, live);
      assert.equal(winner, [current, remembered].find(f => live.includes(f)) ?? null);
    }
  }
});

test('Muse cannot borrow another process model when hooks arrive out of order', () => {
  for (const size of [1, 2, 3, 7]) {
    const sessions = Array.from({ length: size }, (_, i) => ({
      session_id: String(i), musePid: i + 1, museCreatedAtMs: 10 + i, updated_at: 100 - i
    }));
    for (const order of [sessions, [...sessions].reverse()]) {
      for (let pid = 1; pid <= size + 1; pid++) {
        const result = resolveMuseDisplaySession({
          sessions: order, isBindingLive: () => true, foregroundMusePid: pid, rememberedSessionId: '0'
        });
        if (pid <= size) assert.equal(result.session.musePid, pid);
        else assert.equal(result.kind, 'app-only');
      }
    }
  }
});

test('agent lines hide below three, omit focus, group repeats, and stay within Discord limits', () => {
  for (let n = 0; n <= 64; n++) {
    const agents = Array.from({ length: n }, (_, i) => ({
      model: i === 0 ? 'focused-only' : 'claude-opus-5-5', instanceId: 'claudeAgent', isFocused: i === 0
    }));
    const state = formatT3WorkingAgentsState(n, agents);
    assert.equal(state, n < 3 ? '' : n + ' agents · ' + (n - 1) + 'x Opus 5.5');
    const many = agents.map((a, i) => ({ ...a, model: 'claude-opus-5-' + i }));
    assert.ok(formatT3WorkingAgentsState(n, many).length <= 128);
    const card = buildPresence({ family: 't3', key: 't3App', state, details: '', projectName: 'private', activity: 'private', startedAt: 1 });
    assert.ok(!JSON.stringify(card).includes('private'));
    assert.ok(!('startTimestamp' in card || 'timestamps' in card));
  }
});

test('lower effort tiers remain hidden and never mask Ultracode', () => {
  for (const raw of ['minimal', 'low', 'medium', 'high', 'ultrathink', 'auto', 'none']) {
    for (const v of [raw, raw.toUpperCase(), '  ' + raw]) {
      assert.equal(displayEffortLabel(v), null);
      for (const sep of ['+', ' · ', ' / ', ' ']) assert.equal(displayEffortLabel(v + sep + 'Ultracode'), 'Ultracode');
    }
  }
});

test('hook filtering is stable and removes only per-tool events', () => {
  const hooks = ['PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'Stop', 'SessionStart', 'SessionEnd'];
  for (let mask = 0; mask < 64; mask++) {
    const selected = hooks.filter((_, i) => mask & (1 << i));
    assert.deepEqual(filterHookEvents(selected, false), selected);
    const expected = selected.filter(h => !h.endsWith('ToolUse'));
    assert.deepEqual(filterHookEvents(filterHookEvents(selected, true), true), expected);
  }
});

test('button normalization is idempotent at Unicode and URL boundaries', () => {
  for (const glyph of ['A', 'ع', '💡', 'a💡']) for (let n = 1; n <= 40; n++) {
    for (const url of ['http://example.org', 'https://example.org/' + 'a'.repeat(492), 'https://example.org/' + 'a'.repeat(493)]) {
      const buttons = presenceButtonsFrom(glyph.repeat(n), url);
      if (!url.startsWith('https:') || url.length > 512) assert.deepEqual(buttons, []);
      else {
        const [{ label, url: normalized }] = buttons;
        assert.ok(label.length <= 32 && !/[\uD800-\uDBFF]$/.test(label));
        assert.deepEqual(presenceButtonsFrom(label, normalized), buttons);
      }
    }
  }
});

test('launcher selection executes native package managers directly and only matches the daemon', () => {
  const pattern = new RegExp(DAEMON_COMMAND_LINE_PATTERN, 'i');
  for (const runtime of ['node', 'bun']) for (const ext of ['', '.exe']) {
    const binary = runtime + ext;
    for (const manager of ['npm.js', 'yarn.cjs', 'pnpm.mjs', 'bun.exe']) {
      const cmd = resolveRuntimeInstallCommand({ packageManagerPath: manager, packageManagerPathExists: true, runtimePath: binary, platform: 'win32' });
      assert.equal(cmd.command, manager === 'bun.exe' ? manager : binary);
      assert.ok(cmd.args.includes('--omit=dev'));
    }
    for (const prefix of ['', 'pwsh -Command ', 'editor.exe ']) for (const command of ['daemon', 'daemon-other', 'setup', 'codex-hook']) {
      const line = prefix + binary + ' "C:\\App Folder\\discord-coding-status\\app\\dist\\cli.js" ' + command;
      assert.equal(pattern.test(line), !prefix && command === 'daemon');
    }
  }
});
