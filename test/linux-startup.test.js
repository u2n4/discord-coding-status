'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { desktopExecArg, installLinuxAutostart, linuxAutostartPath, linuxConfigHome,
  linuxDesktopEntry, linuxLauncherMatches, uninstallLinuxAutostart } = require('../dist/adapters/startup/linux');

test('XDG launcher quotes paths as individual Exec arguments and rejects extra lines', () => {
  const entry = linuxDesktopEntry('/tmp/A B/تجربة/100%/cli.js', '/opt/Node JS/node');
  assert.ok(entry.includes('Exec="/opt/Node JS/node" "/tmp/A B/تجربة/100%%/cli.js" daemon\n'));
  for (const ch of ['$', '"', String.fromCharCode(96), '\\']) {
    const expected = ch === '\\' ? '\\'.repeat(4) : '\\'.repeat(2) + ch;
    assert.equal(desktopExecArg(ch), '"' + expected + '"');
  }
  for (const bad of ['bad\nExec=other', '\r', '\t', '\0']) assert.throws(() => desktopExecArg(bad));
  assert.throws(() => linuxDesktopEntry('/app/cli.js', '/bad=node'));
  const script = '/some dir/تجربة/cli.js';
  assert.equal(linuxLauncherMatches(linuxDesktopEntry(script), script), true);
  assert.equal(linuxLauncherMatches(linuxDesktopEntry(script, '/no/such/node'), script), false);
});

test('XDG startup preserves unmanaged entries, supports repeat installs and ignores relative config roots', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-xdg-'));
  const previous = process.env.XDG_CONFIG_HOME;
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  process.env.XDG_CONFIG_HOME = 'relative';
  assert.equal(linuxConfigHome(), path.join(os.homedir(), '.config'));
  process.env.XDG_CONFIG_HOME = dir;
  const file = linuxAutostartPath();
  assert.equal(file, path.join(dir, 'autostart', 'discord-coding-status.desktop'));
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, '[Desktop Entry]\nName=Other\n');
  assert.throws(() => installLinuxAutostart('/app/cli.js'), /unmanaged/);
  assert.throws(() => uninstallLinuxAutostart(), /unmanaged/);
  assert.equal(fs.readFileSync(file, 'utf8'), '[Desktop Entry]\nName=Other\n');
  fs.unlinkSync(file);
  if (process.platform === 'linux') {
    const other = path.join(dir, 'other');
    fs.writeFileSync(other, 'keep');
    fs.symlinkSync(other, file);
    assert.throws(() => installLinuxAutostart('/app/cli.js'), /unmanaged/);
    assert.throws(() => uninstallLinuxAutostart(), /unmanaged/);
    fs.unlinkSync(file);
    assert.equal(fs.readFileSync(other, 'utf8'), 'keep');
  }
  for (const script of ['/a/cli.js', '/a/cli.js', '/b/cli.js']) {
    assert.equal(installLinuxAutostart(script), file);
    assert.equal(fs.readFileSync(file, 'utf8'), linuxDesktopEntry(script));
  }
  uninstallLinuxAutostart();
  uninstallLinuxAutostart();
  assert.equal(fs.existsSync(file), false);
});

test('Linux discovery finds installed T3 Code and the process snapshot includes a valid parent', async () => {
  const { detectSetupTools } = require('../dist/adapters/system/installed-tools');
  const { t3DesktopProvider } = require('../dist/providers/t3/provider');
  const [result] = detectSetupTools({
    platform: 'linux',
    executeFile: (file, args) => file === 'which' && args[0] === 't3-code' ? '/usr/bin/t3-code\n' : ''
  }, [t3DesktopProvider]);
  assert.equal(result.detail, '/usr/bin/t3-code');
  if (process.platform === 'win32') return;
  const { getProcessList } = require('../dist/adapters/system/processes');
  const self = (await getProcessList()).find(p => p.pid === process.pid);
  assert.equal(self?.ppid, process.ppid);
  assert.ok(self.commandLine.includes('linux-startup.test.js'));
  assert.ok(self.createdAtMs > 0 && self.createdAtMs <= Date.now());
  assert.ok(self.cpuMs >= 0);
  assert.ok(fs.existsSync(self.executablePath));
});


test('Unix snapshots preserve macOS bundle paths, CPU, parent and long arguments', () => {
  const { parseProcessLine } = require('../dist/adapters/system/processes');
  const { isT3CodeProcess, isT3NightlyProcess } = require('../dist/core/detection/tool-detection');
  const bundle = '/Applications/T3 Code (Nightly).app/Contents/MacOS/T3 Code (Nightly)';
  const argv = bundle + ' --data=' + 'x'.repeat(256) + ' --model alpha';
  const info = parseProcessLine('   581   94  12:01.12 Mon Jan  5 03:06:07 2026 ' + argv);
  assert.equal(info.executablePath, bundle);
  assert.equal(info.commandLine, argv);
  assert.equal(info.cpuMs, 721120);
  assert.equal(info.ppid, 94);
  assert.equal(info.createdAtMs, new Date(2026, 0, 5, 3, 6, 7).getTime());
  for (const executablePath of [bundle, '/opt/T3 Code (Nightly)', '/opt/T3 Code (Nightly).AppImage']) {
    assert.ok(isT3CodeProcess({ executablePath }));
    assert.ok(isT3NightlyProcess({ executablePath }));
  }
});
