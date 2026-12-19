'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseWindowsProcessListJson } = require('../dist/adapters/system/processes');
const { familyForForegroundProcess } = require('../dist/adapters/system/foreground');
const { isHostOrAiProcess } = require('../dist/adapters/system/process-cache');
const { detectActiveTools } = require('../dist/core/detection/active-tools');
const { rememberFocusedTool, resetLastFocusedFamilyForTests } = require('../dist/core/selection/last-focused');
const { isSkydiveProcess } = require('../dist/core/detection/tool-detection');
const { toolProviders, DEFAULT_SKYDIVE_CLIENT_ID } = require('../dist/providers/registry');
const { resolveDiscordApplications } = require('../dist/providers/discord');
const { buildPresence, enrichToolForPresence, selectNewestTool } = require('../dist/presence');

function windowsRows(visible) {
  return parseWindowsProcessListJson(JSON.stringify([
    { ProcessId: 1001, Name: 'Skydive.exe', SkydiveVisible: visible, ExecutablePath: null, CommandLine: null },
    { ProcessId: 1002, Name: 'ChatGPT.exe', ExecutablePath: 'C:\\WindowsApps\\OpenAI.Codex_1\\app\\ChatGPT.exe' }
  ]));
}

test('Skydive requires the visible app even when UIAccess hides its path and command line', () => {
  assert.equal(isSkydiveProcess('SkydiveHelper.exe'), false);
  assert.equal(isSkydiveProcess('cmd.exe /c Skydive.exe'), false);
  assert.equal(isSkydiveProcess('C:\\Skydive\\ChatGPT.exe'), false);
  assert.ok(isHostOrAiProcess(windowsRows(true)[0]));
  for (const visible of [false, undefined, true]) {
    const tools = detectActiveTools(windowsRows(visible), toolProviders);
    assert.equal(selectNewestTool(tools, 'codex').family, visible ? 'skydive' : 'codex');
  }
});

test('Skydive uses the public icon and never renders task text, effort, model or agent state', async () => {
  const app = resolveDiscordApplications(toolProviders, (_, value) => value).get('skydive');
  assert.equal(app.clientId, DEFAULT_SKYDIVE_CLIENT_ID);
  assert.equal(app.clientId, '1583658799657521195');
  assert.ok(app.imageKey.includes('/app-icons/' + app.clientId + '/'));
  const tool = detectActiveTools(windowsRows(true), toolProviders).find(t => t.family === 'skydive');
  const dirty = { ...tool, state: '3 agents', details: 'private', model: 'secret', effort: 'xhigh' };
  for (const input of [dirty, await enrichToolForPresence(dirty)]) {
    const card = buildPresence(input);
    assert.equal(card.details, undefined);
    assert.equal(card.state, undefined);
    assert.equal(card.smallImageKey, undefined);
  }
});

test('game focus cannot inherit a background Codex child or replace the previous terminal surface', t => {
  resetLastFocusedFamilyForTests();
  t.after(resetLastFocusedFamilyForTests);
  const game = { pid: 55, executablePath: 'C:\\Games\\FortniteClient-Win64-Shipping.exe', line: 'FortniteClient-Win64-Shipping.exe' };
  const child = { pid: 56, ppid: 55, executablePath: 'codex.exe', line: 'codex.exe' };
  const terminal = { ...game, executablePath: 'C:/Windows/terminal.exe', line: 'terminal.exe', createdAtMs: 500 };
  assert.ok(isHostOrAiProcess(terminal));
  assert.equal(familyForForegroundProcess(55, [terminal, { ...child, createdAtMs: 100 }], toolProviders), null);
  assert.equal(familyForForegroundProcess(55, [terminal, { ...child, createdAtMs: 600 }], toolProviders), 'codex');
  const gameFamily = familyForForegroundProcess(game.pid, [game, child], toolProviders);
  assert.equal(gameFamily, null);
  const cli = { family: 'claude', providerId: 'claudeCli', source: 'hook' };
  const desktop = { family: 'claude', providerId: 'claudeApp', source: 'process' };
  const codex = { family: 'codex', providerId: 'codexApp', source: 'process' };
  const overlay = detectActiveTools(windowsRows(true), toolProviders).find(t => t.family === 'skydive');
  function step(foreground, tools) {
    const preferred = rememberFocusedTool(foreground, foreground === 'claude' ? 'cli' : 'app', new Set(tools.map(t => t.family)));
    return selectNewestTool(tools, preferred.family, preferred.surface);
  }
  const apps = [desktop, cli, codex];
  assert.equal(step('claude', apps), cli);
  assert.equal(step(gameFamily, apps), cli);
  assert.equal(step('skydive', [...apps, overlay]), overlay);
  assert.equal(step(gameFamily, [...apps, overlay]), overlay);
  assert.equal(step(gameFamily, apps), cli);
  assert.equal(step(gameFamily, [codex]), codex);
  assert.equal(step(gameFamily, []), null);
});
