import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { once, type EventEmitter } from 'node:events';

export function discordSocketRoots(env: NodeJS.ProcessEnv, uid: number): string[] {
  const roots = new Set<string>();
  const runtime = env.XDG_RUNTIME_DIR;
  for (const dir of [runtime, '/run/user/' + uid]) {
    if (!dir || !path.isAbsolute(dir)) continue;
    roots.add(dir);
    for (const suffix of ['app/com.discordapp.Discord', 'app/com.discordapp.DiscordCanary',
      'app/com.discordapp.DiscordPTB', 'app/dev.vencord.Vesktop', 'snap.discord', 'snap.discord-canary', 'snap.discord-ptb']) {
      roots.add(path.join(dir, suffix));
    }
  }
  for (const tmp of [env.TMPDIR, env.TMP, env.TEMP, '/tmp']) {
    if (tmp && path.isAbsolute(tmp)) roots.add(tmp);
  }
  return [...roots];
}

async function connectSocket(roots: string[], uid: number): Promise<net.Socket> {
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    for (let i = 0; i < 10; i++) {
      const file = path.join(root, 'discord-ipc-' + i);
      let socket: net.Socket | undefined;
      try {
        const stat = fs.statSync(file, { throwIfNoEntry: false });
        if (!stat?.isSocket() || stat.uid !== uid) continue;
        socket = net.createConnection(file);
        await once(socket, 'connect', { signal: AbortSignal.timeout(500) });
        return socket;
      } catch {
        socket?.destroy(); // A closed Discord instance can leave a stale socket.
      }
    }
  }
  throw new Error('No Discord IPC socket available for this user');
}

interface IpcTransport extends EventEmitter {
  socket: net.Socket | null;
  connect(): Promise<void>;
  send(data: unknown, op?: number): void;
}

// discord-rpc 4.x only searches one directory. Keep its request handling,
// outbound framing and close logic. Scope discovery to this client so the
// daemon never has to change XDG_RUNTIME_DIR for other libraries or tools.
export function useLinuxDiscordSockets(client: { transport?: IpcTransport; clientId: string },
  roots?: string[], uid = process.getuid?.()): void {
  const ipc = client.transport;
  if (!ipc || uid === undefined) return;
  ipc.connect = async () => {
    const socket = await connectSocket(roots ?? discordSocketRoots(process.env, uid), uid);
    ipc.socket = socket;
    socket.on('error', () => socket.destroy());
    socket.once('close', () => ipc.emit('close'));
    let pending = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 8) {
        const op = pending.readUInt32LE(0);
        const size = pending.readUInt32LE(4);
        if (size > 1024 * 1024) { socket.destroy(); return; }
        if (pending.length < 8 + size) return;
        const body = pending.toString('utf8', 8, 8 + size);
        pending = pending.subarray(8 + size);
        if (op === 2) { socket.destroy(); return; }
        let data: unknown;
        try { data = JSON.parse(body); } catch { socket.destroy(); return; }
        if (op === 3) ipc.send(data, 4); // ping -> pong
        if (op === 1 && data && typeof data === 'object') ipc.emit('message', data);
      }
    });
    ipc.emit('open');
    ipc.send({ v: 1, client_id: client.clientId }, 0);
  };
}
