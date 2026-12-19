'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { copyRuntimePath } = require('../dist/adapters/startup/runtime-copy');
const windows = { skip: process.platform !== 'win32', timeout: 25000 };
const source = path.resolve(__dirname, '../dist/adapters/system');
let root, helper, watch, processes, exe;

test('build ships all C# sources and no machine-specific executable', () => {
  for (const file of ['foreground-sampler.cs', 'skydive-window.cs', 'windows-helper.cs']) {
    assert.equal(fs.readFileSync(path.join(source, file), 'utf8'),
      fs.readFileSync(path.resolve(__dirname, '../src/adapters/system', file), 'utf8'));
  }
  assert.equal(fs.readdirSync(source).some(name => /\.(exe|sha256)$/i.test(name)), false);
});

before(() => {
  if (process.platform !== 'win32') return;
  // GitHub's runner uses an 8.3 TEMP alias on a different drive from checkout.
  root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'dcs تجربة '));
  const app = path.join(root, 'app');
  const system = path.join(app, 'dist/adapters/system');
  copyRuntimePath(source, system);
  delete process.env.DISCORD_CODING_STATUS_WINDOWS_HELPER;
  process.env.DISCORD_CODING_STATUS_HELPER_CACHE_DIR = path.join(root, 'cache');
  helper = require(path.join(system, 'windows-helper.js'));
  watch = require(path.join(system, 'foreground-watch.js'));
  processes = require(path.join(system, 'processes.js'));
  assert.equal(helper.windowsHelperPath(), null);
  assert.equal(helper.installWindowsHelper(app), true);
  exe = helper.windowsHelperPath();
  assert.ok(exe && path.dirname(exe) === path.join(root, 'cache'));
});

after(async () => {
  watch?.resetForegroundWatcherForTests();
  processes?.stopCensusHelper();
  if (root) await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
});

test('setup without a Framework compiler keeps the fallback available', windows, () => {
  const sys = process.env.SystemRoot;
  try {
    process.env.SystemRoot = path.join(root, 'missing');
    assert.equal(helper.installWindowsHelper(path.join(root, 'no-compiler')), false);
  } finally {
    process.env.SystemRoot = sys;
  }
});

function childFor(t, args) {
  const child = spawn(exe, args, { windowsHide: true });
  child.stdin.on('error', () => {});
  t.after(() => { if (child.exitCode === null) child.kill(); });
  return child;
}

for (const mode of ['foreground', 'census']) {
  test(mode + ' helper exits on EOF and when the parent is gone', windows, async t => {
    for (const parent of [process.pid, 2147483647]) {
      const child = childFor(t, [mode, String(parent), mode === 'foreground' ? '120' : 'ProcessId=0']);
      const closed = once(child, 'close');
      if (parent === process.pid) {
        if (mode === 'census') child.stdin.write('census\n');
        const [data] = await once(child.stdout, 'data');
        if (mode === 'foreground') assert.match(String(data), /^\d+\r?\n$/);
        child.stdin.end();
      }
      assert.deepEqual(await closed, [0, null]);
    }
  });
}

test('foreground singleton emits its initial PID again after restarting on the same window', windows, async t => {
  t.after(() => watch.resetForegroundWatcherForTests());
  for (let i = 0; i < 2; i++) {
    let signal;
    const ready = new Promise(resolve => { signal = resolve; });
    const handle = watch.startForegroundWatcher(signal);
    assert.ok(handle);
    assert.equal(watch.getForegroundWatcherStats().backend, 'standalone');
    assert.equal(watch.startForegroundWatcher(() => {}).pid, handle.pid);
    const pid = await ready;
    assert.ok(pid === null || Number.isInteger(pid) && pid > 0);
    const closed = once(handle.child, 'close');
    watch.stopForegroundWatcher();
    await closed;
  }
});

test('real process rows preserve numeric fields, Unicode, quotes and marker text across requests', windows, async t => {
  const marker = 'تبديل 🚀 <<dcs-census-end>> "quoted" \\path\tline\nend';
  const fixture = spawn(process.execPath, ['-e', 'process.stdin.resume()', marker], { windowsHide: true });
  t.after(() => {
    fixture.stdin.end();
    processes.enablePersistentProcessCensus(false);
  });
  await once(fixture, 'spawn');
  processes.enablePersistentProcessCensus(true);
  const snapshots = await Promise.all([processes.getProcessList(), processes.getProcessList()]);
  const filter = 'ProcessId=' + fixture.pid;
  const result = await processes.tryTargetedProcessQuery(filter, 2000);
  assert.ok(result && result.length === 1, 'standalone worker must answer targeted queries');
  const row = result[0];
  assert.equal(row.pid, fixture.pid);
  assert.equal(row.ppid, process.pid);
  assert.ok(row.commandLine.includes('تبديل 🚀 <<dcs-census-end>>'));
  assert.ok(row.commandLine.includes('path\tline\nend'));
  assert.ok(row.createdAtMs > Date.now() - 60000 && row.createdAtMs <= Date.now());
  for (const snapshot of snapshots) {
    const record = snapshot.find(p => p.pid === fixture.pid);
    assert.ok(record);
    assert.equal(record.createdAtMs, row.createdAtMs);
    assert.ok(record.commandLine === row.commandLine);
    assert.ok(record.cpuMs <= row.cpuMs);
  }
  assert.deepEqual(await processes.tryTargetedProcessQuery('ProcessId=2147483647', 2000), []);
  assert.equal(await processes.tryTargetedProcessQuery(filter + '\ncensus', 2000), null);
  const children = await processes.tryTargetedProcessQuery('ParentProcessId=' + process.pid, 2000);
  assert.ok(children.some(p => p.pid === fixture.pid));
});

test('opt-out retains PowerShell and rejects stale cached binaries', windows, async t => {
  process.env.DISCORD_CODING_STATUS_WINDOWS_HELPER = '0';
  assert.equal(helper.windowsHelperPath(), null);
  const handle = watch.startForegroundWatcher(() => {});
  const closed = once(handle.child, 'close');
  t.after(async () => {
    delete process.env.DISCORD_CODING_STATUS_WINDOWS_HELPER;
    watch.resetForegroundWatcherForTests();
    processes.enablePersistentProcessCensus(false);
    await closed;
  });
  assert.equal(watch.getForegroundWatcherStats().backend, 'powershell');
  assert.match(String((await once(handle.child.stdout, 'data'))[0]), /^\d+\r?\n/);
  processes.enablePersistentProcessCensus(true);
  assert.ok((await processes.getProcessList()).some(row => row.pid === process.pid));
  assert.equal(await processes.tryTargetedProcessQuery('ProcessId=' + process.pid, 2000), null);
  delete process.env.DISCORD_CODING_STATUS_WINDOWS_HELPER;
  assert.equal(helper.windowsHelperPath(), exe);
  // A corrupt copy in a separate staged install must never be launched.
  const staged = path.join(root, 'second');
  copyRuntimePath(path.join(root, 'app'), path.join(staged, 'app'));
  fs.mkdirSync(path.join(staged, 'cache'));
  fs.writeFileSync(path.join(staged, 'cache', path.basename(exe)), 'bad file');
  assert.equal(require(path.join(staged, 'app/dist/adapters/system/windows-helper.js')).windowsHelperPath(), null);
});


test('the installed Windows launcher runs from a path with spaces and Arabic characters', windows, async () => {
  const { writeWindowsLauncher, writeWindowsHiddenLauncher } = require('../dist/adapters/startup/service');
  const installDirectory = path.join(root, 'مجلد التثبيت');
  const logDirectory = path.join(root, 'سجل');
  const script = path.join(root, 'تجربة.js');
  fs.writeFileSync(script, "process.stdout.write('ready:' + process.argv[2]);\n");
  const cmd = writeWindowsLauncher(script, { installDirectory, logDirectory });
  const vbs = writeWindowsHiddenLauncher(cmd, { installDirectory, appId: 'fixture' });
  const child = spawn('cscript.exe', ['//nologo', '//B', vbs], { windowsHide: true });
  assert.deepEqual(await once(child, 'close'), [0, null]);
  const output = path.join(logDirectory, 'discord-coding-status.log');
  for (let i = 0; i < 100; i++) {
    if (fs.existsSync(output) && fs.readFileSync(output, 'utf8') === 'ready:daemon') return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail('The Unicode launcher did not run the fixture');
});
