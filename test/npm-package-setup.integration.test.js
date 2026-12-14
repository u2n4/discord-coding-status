'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const test = require('node:test');
const { version: EXPECTED_VERSION } = require('../package.json');

const ROOT = path.resolve(__dirname, '..');
const windows = process.platform === 'win32';
function npm(tool, args, options) {
  if (!windows) return execFileSync(tool, args, options);
  const dir = process.env.npm_execpath ? path.dirname(process.env.npm_execpath)
    : path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin');
  return execFileSync(process.execPath, [path.join(dir, tool + '-cli.js'), ...args], options);
}

test('setup from a packed npm install creates a self-contained runtime', {
  skip: !['win32', 'darwin', 'linux'].includes(process.platform),
  timeout: 240000
}, (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-coding-status-pack-'));
  const home = path.join(directory, 'home تجربة');
  const consumer = path.join(directory, 'consumer');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(consumer, { recursive: true });
  fs.writeFileSync(path.join(consumer, 'package.json'), '{"private":true}\n');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const packed = JSON.parse(npm('npm', [
    'pack',
    '--ignore-scripts',
    '--json',
    '--pack-destination', directory
  ], {
    cwd: ROOT,
    encoding: 'utf8'
  }));
  const tarball = path.join(directory, packed[0].filename);

  npm('npm', [
    'install',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    tarball
  ], {
    cwd: consumer,
    stdio: 'pipe'
  });

  const packageRoot = path.join(consumer, 'node_modules', '@u2n4', 'discord-coding-status');
  const packageCli = path.join(packageRoot, 'dist', 'cli.js');
  assert.equal(
    fs.existsSync(path.join(packageRoot, 'node_modules')),
    false,
    'fixture must use npm\'s hoisted dependency layout'
  );

  const linux = process.platform === 'linux';
  const config = path.join(home, 'config space');
  const state = path.join(home, 'discord-coding-status', 'states.json');
  const task = 'DCS-Test-' + process.pid;
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: config,
    XDG_CACHE_HOME: path.join(home, '.cache'), APPDATA: home, LOCALAPPDATA: home,
    CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    DISCORD_CODING_STATUS_GROK_HOOKS_DIR: path.join(home, 'grok-hooks'),
    DISCORD_CODING_STATUS_MUSE_SETTINGS_FILE: path.join(home, 'muse-settings.json'),
    DISCORD_CODING_STATUS_ANTIGRAVITY_HOOKS_FILE: path.join(home, 'antigravity', 'hooks.json'),
    DISCORD_CODING_STATUS_TASK_NAME: task,
    NODE_OPTIONS: '--require="' + path.join(__dirname, 'fixtures', 'mock-discord-rpc.cjs').replace(/\\/g, '/') + '"',
    FORCE_COLOR: '0', DISCORD_CODING_STATUS_PROCESS_DETECTION: 'off',
    DISCORD_CODING_STATUS_SKIP_DAEMON_RESTART: linux ? '0' : '1',
    DISCORD_CODING_STATUS_STATE_FILE: state, DISCORD_CODING_STATUS_CONFIG_DIR: '',
    npm_config_cache: path.join(directory, 'cache')
  };
  const runtimeRoot = windows ? path.join(home, 'discord-coding-status', 'app') : linux
    ? path.join(config, 'discord-coding-status', 'app')
    : path.join(home, 'Library', 'Application Support', 'discord-coding-status', 'app');
  const launcher = windows ? path.join(runtimeRoot, 'discord-coding-status.vbs') : linux
    ? path.join(config, 'autostart', 'discord-coding-status.desktop')
    : path.join(home, 'Library', 'LaunchAgents', 'io.github.discord-coding-status.daemon.plist');
  const lock = state + '.daemon.lock';
  const runtimeCli = path.join(runtimeRoot, 'dist', 'cli.js');
  const opts = { cwd: consumer, env, encoding: 'utf8', timeout: 45000, stdio: 'pipe' };
  const cli = (...args) => execFileSync(process.execPath, [packageCli, ...args], opts).trim();
  const flags = ['codex', 'grok', 'muse', 'antigravity'].map(name => '--no-' + name + '-hooks');
  flags.push('--claude-hooks');
  const settings = path.join(env.CLAUDE_CONFIG_DIR, 'settings.json');
  fs.mkdirSync(env.CLAUDE_CONFIG_DIR);
  const original = { permissions: { allow: ['Read'] } };
  fs.writeFileSync(settings, JSON.stringify(original));
  if (windows) {
    env.MOCK_SCHTASKS_LOG = path.join(home, 'tasks.log');
    env.MOCK_SCHTASKS_STATE = path.join(home, 'registered');
    env.NODE_OPTIONS += ' --require="' + path.join(__dirname, 'fixtures', 'mock-schtasks-lifecycle.cjs').replace(/\\/g, '/') + '"';
  } else if (!linux) {
    // Validate the real plist but never boot out the developer's LaunchAgent.
    const bin = path.join(directory, 'bin');
    fs.mkdirSync(bin);
    env.MAC_CALLS = path.join(directory, 'launchctl.log');
    fs.writeFileSync(path.join(bin, 'launchctl'), [
      '#!/bin/sh', 'echo "$1" >> "$MAC_CALLS"',
      'if [ "$1" = bootstrap ] && [ ! -f "$MAC_CALLS.tried" ]; then touch "$MAC_CALLS.tried"; exit 5; fi', 'exit 0'
    ].join('\n'), { mode: 0o755 });
    env.PATH = bin + ':' + env.PATH;
  }
  try {
    const plan = JSON.parse(cli('setup', '--dry-run', ...flags));
    assert.equal(plan.startup, windows ? task : launcher);
    assert.equal(fs.existsSync(launcher), false);
    // A hoisted npm install already has the dependencies. Setup should
    // work without another registry request or copying unrelated packages.
    const unrelated = path.join(consumer, 'node_modules', 'unrelated');
    fs.mkdirSync(unrelated);
    fs.writeFileSync(path.join(unrelated, 'private.txt'), 'must stay in consumer');
    env.npm_config_offline = 'true';
    cli('setup', '--no-start', ...flags);
    delete env.npm_config_offline;
    assert.equal(fs.existsSync(path.join(runtimeRoot, 'node_modules', 'unrelated')), false);
    assert.ok(fs.existsSync(path.join(runtimeRoot, 'node_modules', 'picocolors', 'package.json')));
    assert.ok(fs.existsSync(path.join(runtimeRoot, 'node_modules', 'discord-rpc', 'package.json')));
    assert.equal(execFileSync(process.execPath, [runtimeCli, '--version'], opts).trim(), EXPECTED_VERSION);
    assert.equal(fs.existsSync(lock), false);
    // Check the installed copy with a fresh user's settings, independent of the developer's config.
    const readButtons = () => {
      const clean = { ...env };
      for (const key of ['BUTTON_LABEL', 'BUTTON_URL', 'HIDE_BUTTON']) delete clean['DISCORD_CODING_STATUS_' + key];
      return JSON.parse(execFileSync(process.execPath, ['-e', `
        const { buildPresence } = require(process.argv[1]);
        console.log(JSON.stringify(['t3', 'codex', 'pi'].map(family =>
          buildPresence({ key: family, family, details: '', state: '' }).buttons || [])));
      `, path.join(runtimeRoot, 'dist', 'presence.js')], { ...opts, env: clean }));
    };
    const defaults = [{ label: 'Get it on GitHub', url: 'https://github.com/u2n4/discord-coding-status' }];
    assert.deepEqual(readButtons(), [defaults, defaults, defaults]);
    const configJson = JSON.parse(fs.readFileSync(plan.configFile, 'utf8'));
    fs.writeFileSync(plan.configFile, JSON.stringify({ ...configJson, hideButton: true, buttonLabel: 'Other', buttonUrl: 'https://example.com/' }));
    const actual = windows ? path.join(runtimeRoot, 'run-daemon.cmd') : launcher;
    assert.ok(fs.readFileSync(actual, 'utf8').includes(runtimeCli));
    assert.match(fs.readFileSync(settings, 'utf8'), /--managed-by=discord-coding-status/);
    if (!windows) assert.equal(fs.statSync(plan.configFile).mode & 0o077, 0);
    if (process.platform === 'darwin') {
      execFileSync('/usr/bin/plutil', ['-lint', launcher], opts);
      assert.match(fs.readFileSync(launcher, 'utf8'), /SuccessfulExit/);
    }
    // Reinstall using the public npx command with this release candidate as its source.
    // npm 10 treats a bare absolute path on Unix as a shell command.
    // Keep the spec relative to the consumer. A file URL can encode the
    // Windows runner's short TEMP path (RUNNER~1) as a literal RUNNER%7E1.
    const source = 'file:../' + packed[0].filename;
    // A cold npx download has its own budget. Keep local CLI actions bounded to 45s.
    npm('npx', ['-y', '--ignore-scripts', '--no-prefer-offline', '--prefer-online', source, 'setup', ...flags],
      { ...opts, timeout: 150000 });
    assert.deepEqual(readButtons(), [defaults, defaults, defaults], 'updates keep the fixed project link');
    const status = JSON.parse(cli('status', '--json'));
    if (process.platform === 'darwin') {
      assert.match(fs.readFileSync(env.MAC_CALLS, 'utf8'), /bootout\nenable\nbootstrap\nbootstrap/);
    }
    assert.equal(status.healthy, true);
    assert.equal(status.target, windows ? task : launcher);
    if (linux) {
      const first = JSON.parse(fs.readFileSync(lock, 'utf8')).pid;
      assert.ok(first > 1);
      const argv = fs.readFileSync('/proc/' + first + '/cmdline', 'utf8').split('\0');
      assert.deepEqual(argv.slice(1, 3), [runtimeCli, 'daemon']);
      assert.match(cli('config', '--reset'), /Daemon restarted/);
      const second = JSON.parse(fs.readFileSync(lock, 'utf8')).pid;
      assert.notEqual(first, second);
      cli('setup', ...flags);
      assert.notEqual(JSON.parse(fs.readFileSync(lock, 'utf8')).pid, second);
    }
    cli('uninstall');
    assert.deepEqual(JSON.parse(fs.readFileSync(settings, 'utf8')).permissions, original.permissions);
    assert.doesNotMatch(fs.readFileSync(settings, 'utf8'), /--managed-by=discord-coding-status/);
    assert.equal(fs.existsSync(lock), false);
    assert.equal(fs.existsSync(runtimeRoot), false);
    assert.equal(fs.existsSync(launcher), false);
    assert.equal(JSON.parse(cli('status', '--json')).installed, false);
    assert.ok(fs.existsSync(plan.configFile));
    if (linux) {
      fs.writeFileSync(launcher, '[Desktop Entry]\nName=Unmanaged');
      assert.equal(JSON.parse(cli('status', '--json')).healthy, false);
      assert.throws(() => cli('setup', ...flags), /unmanaged/);
      assert.throws(() => cli('uninstall'), /unmanaged/);
      assert.equal(fs.readFileSync(launcher, 'utf8'), '[Desktop Entry]\nName=Unmanaged');
      fs.unlinkSync(launcher);
    }
    cli('uninstall', '--purge');
    assert.equal(fs.existsSync(plan.configFile), false);
  } finally {
    if (linux && fs.existsSync(lock)) cli('uninstall');
  }
});
