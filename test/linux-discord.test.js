'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');
const { once } = require('node:events');
const DiscordRPC = require('discord-rpc');
const { discordSocketRoots, useLinuxDiscordSockets } = require('../dist/adapters/system/linux-discord');

test('Discord socket search includes the per-user runtime and tmp fallback', () => {
  const root = path.resolve('test-runtime');
  const list = discordSocketRoots({ XDG_RUNTIME_DIR: root, TMPDIR: 'invalid' }, 1000);
  assert.equal(list[0], root);
  for (const sub of ['app/com.discordapp.Discord', 'app/dev.vencord.Vesktop', 'snap.discord']) {
    assert.ok(list.includes(path.join(root, sub)));
  }
  assert.ok(!list.includes('invalid'));
  if (process.platform === 'linux') assert.ok(list.includes('/tmp') && list.includes('/run/user/1000'));
});

function frame(op, data) {
  const body = Buffer.from(JSON.stringify(data));
  const header = Buffer.alloc(8);
  header.writeUInt32LE(op, 0);
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

for (const sub of ['', 'app/com.discordapp.Discord', 'snap.discord', 'tmp']) {
  test('Linux RPC handshake, activity and shutdown via ' + (sub || 'native socket'), {
    skip: process.platform !== 'linux', timeout: 5000
  }, async t => {
    const dir = fs.mkdtempSync('/tmp/dcs-rpc-');
    const target = path.join(dir, sub);
    const roots = discordSocketRoots({ XDG_RUNTIME_DIR: dir, TMPDIR: path.join(dir, 'tmp') }, process.getuid())
      .filter(root => root.startsWith(dir));
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(dir, 'discord-ipc-0'), 'skip regular file');
    const received = [];
    const server = net.createServer(socket => {
      let bytes = Buffer.alloc(0);
      socket.on('data', chunk => {
        bytes = Buffer.concat([bytes, chunk]);
        while (bytes.length >= 8 && bytes.length >= 8 + bytes.readUInt32LE(4)) {
          const op = bytes.readUInt32LE(0), end = 8 + bytes.readUInt32LE(4);
          const packet = JSON.parse(bytes.toString('utf8', 8, end));
          bytes = bytes.subarray(end);
          received.push({ op, packet });
          if (op === 0) {
            const data = Buffer.concat([frame(3, 'ping'), frame(1, { cmd: 'DISPATCH', evt: 'READY', data: {} })]);
            socket.write(data.subarray(0, 5));
            setImmediate(() => socket.write(data.subarray(5)));
          }
          if (op === 1) socket.write(frame(1, { cmd: packet.cmd, nonce: packet.nonce, data: {} }));
          if (op === 2) socket.end();
        }
      });
    });
    const client = new DiscordRPC.Client({ transport: 'ipc' });
    t.after(() => {
      client.transport.socket?.destroy();
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    server.listen(path.join(target, 'discord-ipc-3'));
    await once(server, 'listening');
    useLinuxDiscordSockets(client, roots);
    await client.login({ clientId: '1234' });
    await client.setActivity({ details: 'تجربة' });
    await client.clearActivity();
    await client.destroy();
    assert.deepEqual(received.map(r => r.op), [0, 4, 1, 1, 2]);
    assert.equal(received[0].packet.client_id, '1234');
    assert.equal(received[2].packet.args.activity.details, 'تجربة');
  });
}
