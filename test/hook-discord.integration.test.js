'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const {
  createTestEnvironment,
  readRpcEvents,
  runCli,
  startDaemon,
  waitFor
} = require('./helpers');

test('multiple active sessions of one tool converge to a single model line', async (t) => {
  const { env, rpcLogFile } = createTestEnvironment(t);
  const daemon = startDaemon(t, env);

  await waitFor(
    () => daemon.output().stdout.includes('for hook updates'),
    'the daemon state watcher to start'
  );

  const base = [
    'hook',
    '--tool', 'codex',
    '--surface', 'cli',
    '--status', 'running'
  ];
  await runCli([...base, '--session-id', 'multi-a', '--cwd', process.cwd(), '--model', 'model-alpha'], env);
  await runCli([...base, '--session-id', 'multi-b', '--cwd', path.join(process.cwd(), 'scripts'), '--model', 'model-beta'], env);

  const activity = await waitFor(
    () => readRpcEvents(rpcLogFile).find(
      (event) => event.method === 'setActivity'
        && event.activity.details === 'Model: model-beta'
    ),
    'the newest session model to reach Discord RPC'
  );
  assert.equal(activity.activity.details, 'Model: model-beta');
  assert.equal(activity.activity.state, undefined);
  assert.doesNotMatch(
    readRpcEvents(rpcLogFile).map((event) => JSON.stringify(event.activity || {})).join('\n'),
    /👥/
  );
  assert.equal(daemon.output().stderr, '');
});

test('hook sessions publish only the model line, never activity or status', async (t) => {
  const { env, rpcLogFile } = createTestEnvironment(t);
  const daemon = startDaemon(t, env);

  await waitFor(
    () => daemon.output().stdout.includes('for hook updates'),
    'the daemon state watcher to start'
  );

  await runCli([
    'hook',
    '--tool', 'pi',
    '--surface', 'cli',
    '--status', 'thinking',
    '--session-id', 'minimal-session',
    '--cwd', process.cwd(),
    '--model', 'deepseek-v4-flash',
    '--effort', 'high',
    '--activity', 'Thinking deeply'
  ], env);

  const activity = await waitFor(
    () => readRpcEvents(rpcLogFile).find(
      (event) => event.method === 'setActivity'
        && event.activity.details === 'Model: deepseek-v4-flash'
    ),
    'the model-only activity to reach Discord RPC'
  );
  assert.equal(activity.activity.details, 'Model: deepseek-v4-flash');
  assert.equal(activity.activity.state, undefined);
  assert.ok(Number.isFinite(Date.parse(activity.activity.startTimestamp)));
  assert.doesNotMatch(JSON.stringify(activity.activity), /Thinking deeply|high|[🧠⚡✨⏳✋🛂💤⏸️🐛👾]/u);
  assert.equal(daemon.output().stderr, '');
});

test('hook changes update and clear Discord Rich Presence without waiting for polling', async (t) => {
  const { env, rpcLogFile } = createTestEnvironment(t);
  const daemon = startDaemon(t, env);

  await waitFor(
    () => daemon.output().stdout.includes('for hook updates'),
    'the daemon state watcher to start'
  );

  const commonArgs = [
    'hook',
    '--tool', 'codex',
    '--surface', 'cli',
    '--status', 'running',
    '--session-id', 'integration-session',
    '--cwd', process.cwd()
  ];

  // No model yet: Discord shows the application name with no extra line.
  await runCli([...commonArgs, '--activity', 'Integration first activity'], env);
  const first = await waitFor(
    () => readRpcEvents(rpcLogFile).find(
      (event) => event.method === 'setActivity'
    ),
    'the first hook activity to reach Discord RPC'
  );
  assert.equal(first.clientId, '1517375602662051900');
  assert.equal(first.activity.details, undefined);
  assert.equal(first.activity.state, undefined);
  assert.ok(Number.isFinite(Date.parse(first.activity.startTimestamp)));

  await runCli([...commonArgs, '--model', 'gpt-integration'], env);
  await waitFor(
    () => readRpcEvents(rpcLogFile).find(
      (event) => event.method === 'setActivity'
        && event.activity.details === 'Model: gpt-integration'
    ),
    'the changed hook model to reach Discord RPC'
  );

  await runCli(['clear', '--session-id', 'integration-session'], env);
  await waitFor(
    () => readRpcEvents(rpcLogFile).find((event) => event.method === 'clearActivity'),
    'the cleared hook session to clear Discord RPC'
  );

  const setActivities = readRpcEvents(rpcLogFile)
    .filter((event) => event.method === 'setActivity');
  assert.ok(setActivities.length >= 2, 'expected a Discord update for both hook states');
  assert.ok(setActivities.every(e => e.activity.startTimestamp === first.activity.startTimestamp));
  assert.equal(daemon.output().stderr, '');
});

test('Codex hook shows XHigh effort alongside the model and hides lower efforts', async (t) => {
  const { directory, env, rpcLogFile } = createTestEnvironment(t);
  const transcriptPath = path.join(directory, 'codex-session.jsonl');
  fs.writeFileSync(transcriptPath, `${JSON.stringify({
    type: 'turn_context',
    payload: {
      model: 'gpt-5.6-sol',
      effort: 'xhigh'
    }
  })}\n`);
  const daemon = startDaemon(t, env);

  await waitFor(
    () => daemon.output().stdout.includes('for hook updates'),
    'the daemon state watcher to start'
  );

  await runCli(
    ['codex-hook', '--event', 'UserPromptSubmit'],
    env,
    15000,
    JSON.stringify({
      hook_event_name: 'UserPromptSubmit',
      session_id: 'model-session',
      cwd: process.cwd(),
      transcript_path: transcriptPath,
      model: 'gpt-5.6-sol',
      prompt: 'test prompt'
    })
  );

  const activity = await waitFor(
    () => readRpcEvents(rpcLogFile).find(
      (event) => event.method === 'setActivity'
        && event.activity.details === 'Model: GPT-5.6-Sol (XHigh)'
    ),
    'the model with XHigh effort to reach Discord RPC'
  );
  assert.equal(activity.activity.details, 'Model: GPT-5.6-Sol (XHigh)');

  const stateResult = await runCli(['state'], env);
  const state = JSON.parse(stateResult.stdout);
  assert.equal(state.sessions['model-session'].model, 'gpt-5.6-sol');
  assert.equal(state.sessions['model-session'].effort, 'xhigh');
  assert.equal(daemon.output().stderr, '');
});

test('display toggles cannot enable extra blocks', async (t) => {
  const { env, rpcLogFile } = createTestEnvironment(t, {
    DISCORD_CODING_STATUS_SHOW_ACTIVITY: 'true',
    DISCORD_CODING_STATUS_SHOW_PROJECT: 'true',
    DISCORD_CODING_STATUS_SHOW_MODEL: 'true',
    DISCORD_CODING_STATUS_SHOW_QUOTA: 'true',
    DISCORD_CODING_STATUS_SHOW_CONTEXT: 'true',
    DISCORD_CODING_STATUS_SHOW_PACKAGE: 'true'
  });
  const daemon = startDaemon(t, env);

  await waitFor(
    () => daemon.output().stdout.includes('for hook updates'),
    'the daemon state watcher to start'
  );

  await runCli([
    'hook',
    '--tool', 'codex',
    '--surface', 'cli',
    '--status', 'running',
    '--session-id', 'display-layout-session',
    '--cwd', process.cwd(),
    '--activity', 'This activity must be hidden',
    '--project', 'display-project',
    '--package', 'display-package',
    '--model', 'gpt-minimal',
    '--effort', 'high',
    '--context', '42%'
  ], env);

  const event = await waitFor(
    () => readRpcEvents(rpcLogFile).find(
      (candidate) => candidate.method === 'setActivity'
    ),
    'the minimal display to reach Discord RPC'
  );

  assert.equal(event.activity.details, 'Model: gpt-minimal');
  assert.equal(event.activity.state, undefined);
  assert.ok(Number.isFinite(Date.parse(event.activity.startTimestamp)));
  assert.doesNotMatch(
    JSON.stringify(event.activity),
    /This activity must be hidden|display-project|display-package|42%|high/i
  );
  assert.equal(daemon.output().stderr, '');
});

test('normal activity style replaces humorous Codex hook messages', async (t) => {
  const { env } = createTestEnvironment(t, {
    DISCORD_CODING_STATUS_ACTIVITY_STYLE: 'normal'
  });

  await runCli(
    ['codex-hook', '--event', 'PreToolUse'],
    env,
    15000,
    JSON.stringify({
      hook_event_name: 'PreToolUse',
      session_id: 'normal-activity-session',
      cwd: process.cwd(),
      tool_name: 'Bash'
    })
  );

  const stateResult = await runCli(['state'], env);
  const state = JSON.parse(stateResult.stdout);
  assert.equal(state.sessions['normal-activity-session'].activity, 'Using Bash');
});

test('only the most recently updated session is submitted; older tools are cleared', async (t) => {
  const { env, rpcLogFile, stateFile } = createTestEnvironment(t);
  const daemon = startDaemon(t, env);

  await waitFor(
    () => daemon.output().stdout.includes('for hook updates'),
    'the daemon state watcher to start'
  );

  const older = Date.now() - 60_000;
  const newer = Date.now();
  const writeState = (sessions) => {
    fs.writeFileSync(stateFile, JSON.stringify({ version: 1, sessions }));
  };

  writeState({
    'pi-old': {
      tool: 'pi',
      surface: 'cli',
      status: 'running',
      session_id: 'pi-old',
      cwd: process.cwd(),
      updated_at: older,
      started_at: older,
      activity: 'Older pi session',
      model: 'pi-model-old'
    }
  });

  const piActivity = await waitFor(
    () => readRpcEvents(rpcLogFile).find(
      (event) => event.method === 'setActivity'
        && event.clientId === '1538957711503396986'
        && event.activity.details === 'Model: pi-model-old'
    ),
    'the first pi session to reach Discord RPC'
  );
  assert.ok(piActivity);

  writeState({
    'pi-old': {
      tool: 'pi',
      surface: 'cli',
      status: 'running',
      session_id: 'pi-old',
      cwd: process.cwd(),
      updated_at: older,
      started_at: older,
      activity: 'Older pi session',
      model: 'pi-model-old'
    },
    'opencode-new': {
      tool: 'opencode',
      surface: 'cli',
      status: 'running',
      session_id: 'opencode-new',
      cwd: process.cwd(),
      updated_at: newer,
      started_at: newer,
      activity: 'Newer opencode session',
      model: 'opencode-model-new'
    }
  });

  const opencodeActivity = await waitFor(
    () => readRpcEvents(rpcLogFile).find(
      (event) => event.method === 'setActivity'
        && event.clientId === '1538957549364322404'
        && event.activity.details === 'Model: opencode-model-new'
    ),
    'the newest opencode session to reach Discord RPC'
  );
  assert.ok(opencodeActivity);

  const piClear = await waitFor(
    () => readRpcEvents(rpcLogFile).find(
      (event) => event.method === 'clearActivity'
        && event.clientId === '1538957711503396986'
    ),
    'the older pi session to clear Discord RPC'
  );
  assert.ok(piClear);
  assert.equal(daemon.output().stderr, '');
});

test('context and activity text never reach Discord', async (t) => {
  const { env, rpcLogFile } = createTestEnvironment(t, {
    DISCORD_CODING_STATUS_SHOW_MODEL: 'true',
    DISCORD_CODING_STATUS_SHOW_QUOTA: 'true',
    DISCORD_CODING_STATUS_SHOW_CONTEXT: 'true',
    DISCORD_CODING_STATUS_SHOW_PACKAGE: 'true'
  });
  const daemon = startDaemon(t, env);

  await waitFor(
    () => daemon.output().stdout.includes('for hook updates'),
    'the daemon state watcher to start'
  );

  await runCli([
    'hook',
    '--tool', 'codex',
    '--status', 'running',
    '--session-id', 'private-context-session',
    '--cwd', process.cwd(),
    '--activity', 'Context privacy check',
    '--model', 'gpt-private',
    '--context', 'secret prompt text 42%'
  ], env);

  const event = await waitFor(
    () => readRpcEvents(rpcLogFile).find(
      (candidate) => candidate.method === 'setActivity'
    ),
    'the model-only activity to reach Discord RPC'
  );

  assert.equal(event.activity.details, 'Model: gpt-private');
  assert.equal(event.activity.state, undefined);
  assert.doesNotMatch(JSON.stringify(event.activity), /secret prompt text|Context privacy check/);
  assert.equal(daemon.output().stderr, '');
});
