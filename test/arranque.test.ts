// Corre el programa de verdad y lee las direcciones que anuncia al arrancar.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as dgram from 'node:dgram';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import * as readline from 'node:readline';

async function freeTcpPort(): Promise<number> {
  const server = net.createServer().listen(0);
  await once(server, 'listening');
  const { port } = server.address() as net.AddressInfo;
  server.close();
  return port;
}

async function freeUdpPort(): Promise<number> {
  const socket = dgram.createSocket('udp4');
  socket.bind(0);
  await once(socket, 'listening');
  const { port } = socket.address();
  socket.close();
  return port;
}

/** Arranca Loop con ese panel.host y devuelve las direcciones de la línea "Panel:". */
async function announced(host: string): Promise<{ urls: string[]; port: number }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-'));
  const file = path.join(dir, 'loop.config.json');
  const port = await freeTcpPort();
  fs.writeFileSync(
    file,
    JSON.stringify({
      panel: { host, port, pin: '482913' },
      onyx: { ip: '127.0.0.1' },
      reaper: { localPort: await freeUdpPort() },
      resolume: { oscPort: await freeUdpPort(), artnetPort: await freeUdpPort() },
    }),
  );
  const child = spawn(process.execPath, ['--require', 'ts-node/register/transpile-only', 'src/main.ts'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, LOOP_CONFIG: file },
    stdio: ['ignore', 'pipe', 'inherit'],
    timeout: 20000,
  });
  try {
    for await (const line of readline.createInterface({ input: child.stdout! })) {
      const found = line.split('Panel: ')[1];
      if (found) return { urls: found.match(/http:\/\/\S+/g) ?? [], port };
    }
    throw new Error('Loop no anunció el panel');
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('con panel.host en una IP solo anuncia esa dirección', async () => {
  const { urls, port } = await announced('127.0.0.2');
  assert.deepEqual(urls, [`http://127.0.0.2:${port}`]);
});

test('una dirección IPv6 fija se anuncia entre corchetes', async () => {
  const { urls, port } = await announced('::ffff:127.0.0.2');
  assert.deepEqual(urls, [`http://[::ffff:127.0.0.2]:${port}`]);
});

test('escuchando en todas las redes sigue anunciando localhost', async () => {
  for (const host of ['0.0.0.0', '::', '0:0:0:0:0:0:0:0', '::ffff:0.0.0.0', '::ffff:0:0']) {
    const { urls, port } = await announced(host);
    assert.equal(urls[0], `http://localhost:${port}`, host);
  }
});
