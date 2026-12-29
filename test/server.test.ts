import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'net';
import * as path from 'path';
import { io as connect, type Socket } from 'socket.io-client';
import { defaults } from '../src/config';
import { PanelServer } from '../src/panel/server';
import { Show, type Lights } from '../src/show';

const panelDir = path.join(__dirname, '..', 'panel');
const servers: PanelServer[] = [];
const clients: Socket[] = [];

after(() => {
  for (const c of clients) c.close();
  for (const s of servers) s.close();
});

/** Levanta un panel en un puerto libre con un show que anota lo que manda a las luces. */
async function setup(pin: string, lights: Partial<Lights> = {}) {
  const sent: string[] = [];
  const show = new Show(
    defaults,
    {
      command: (t) => sent.push(t),
      setLevel: (c, l) => sent.push(`SQL ${c},${l}`),
      releaseAll: () => sent.push('RQL 0'),
      clear: () => sent.push('CLRCLR'),
      ...lights,
    },
    { setMute: () => {}, select: () => {} },
    { loadPreset: () => {} },
  );
  const server = new PanelServer({ host: '127.0.0.1', port: 0, pin }, show, panelDir);
  servers.push(server);
  await server.listen();
  // El puerto 0 lo elige el sistema: se lee del servidor http interno.
  const { port } = (server as unknown as { http: { address(): AddressInfo } }).http.address();
  return { url: `http://127.0.0.1:${port}`, sent };
}

function client(url: string, pin?: string, origin?: string): Socket {
  const socket = connect(url, {
    auth: pin === undefined ? {} : { pin },
    transports: ['websocket'],
    reconnection: false,
    extraHeaders: origin ? { origin } : undefined,
  });
  clients.push(socket);
  return socket;
}

/** Espera el primer evento con ese nombre, o falla a los 2 segundos. */
function next<T = unknown>(socket: Socket, event: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`No llegó "${event}"`)), 2000);
    socket.once(event, (value: T) => {
      clearTimeout(timer);
      resolve(value);
    });
  });
}

test('con el PIN correcto entra y recibe la distribución del panel', async () => {
  const { url } = await setup('482913');
  const layout = await next<{ scenes: unknown[] }>(client(url, '482913'), 'layout');
  assert.ok(Array.isArray(layout.scenes));
});

test('con un PIN malo la conexión se rechaza', async () => {
  const { url } = await setup('482913');
  const err = await next<Error>(client(url, '000000'), 'connect_error');
  assert.equal(err.message, 'PIN incorrecto');
});

test('al quinto PIN malo avisa que está bloqueada y cuánto falta', async () => {
  const { url } = await setup('482913');
  type Blocked = Error & { data?: { waitMs: number } };
  for (let i = 0; i < 4; i++) {
    const err = await next<Blocked>(client(url, '000000'), 'connect_error');
    assert.equal(err.message, 'PIN incorrecto');
  }
  for (const pin of ['000000', '482913']) {
    const err = await next<Blocked>(client(url, pin), 'connect_error');
    assert.match(err.message, /Demasiados intentos/);
    assert.ok(err.data && err.data.waitMs > 290_000 && err.data.waitMs <= 300_000);
  }
});

test('abrir la página sin escribir el PIN no gasta intentos', async () => {
  const { url } = await setup('482913');
  for (let i = 0; i < 6; i++) {
    const err = await next<Error>(client(url, ''), 'connect_error');
    assert.equal(err.message, 'PIN incorrecto');
  }
  await next(client(url, '482913'), 'layout');
});

test('sin PIN configurado entra cualquiera', async () => {
  const { url } = await setup('');
  await next(client(url), 'layout');
});

test('otra página web abierta en el mismo PC no puede manejar el panel', async () => {
  const { url } = await setup('');
  await next(client(url, undefined, 'http://otra-pagina.example'), 'connect_error');
  await next(client(url, undefined, 'null'), 'connect_error');
  await next(client(url, undefined, url), 'layout');
});

test('una escena con texto en vez de número se rechaza y no llega a las luces', async () => {
  const { url, sent } = await setup('482913');
  const socket = client(url, '482913');
  await next(socket, 'layout');
  socket.emit('scene', 'GQL 1');
  const reason = await next<string>(socket, 'rejected');
  assert.match(reason, /número de botón/);
  assert.deepEqual(sent, []);
});

test('un flash sin datos se rechaza y el panel sigue funcionando', async () => {
  const { url, sent } = await setup('482913');
  const socket = client(url, '482913');
  await next(socket, 'layout');
  socket.emit('flash', undefined, undefined);
  await next(socket, 'rejected');
  socket.emit('scene', 0);
  socket.emit('release_all');
  await waitFor(() => sent.includes('RQL 0'));
  assert.equal(sent[0], defaults.scenes[0].command);
});

test('un error inesperado del show se avisa y no tumba el servidor', async () => {
  const { url, sent } = await setup('482913', {
    command: () => {
      throw new TypeError('se cayó el socket de Onyx');
    },
  });
  const socket = client(url, '482913');
  await next(socket, 'layout');
  const quiet = silenceConsoleError();
  socket.emit('scene', 0);
  const reason = await next<string>(socket, 'rejected');
  quiet.restore();
  assert.match(reason, /Error interno/);
  assert.ok(quiet.lines.some((l) => l.includes('se cayó el socket de Onyx')), 'el error queda en el log');
  socket.emit('release_all');
  await waitFor(() => sent.includes('RQL 0'));
});

test('un flash apretado se suelta cuando la tablet se desconecta', async () => {
  const { url, sent } = await setup('482913');
  const socket = client(url, '482913');
  await next(socket, 'layout');
  socket.emit('flash', 0, true);
  await waitFor(() => sent.length === 1);
  socket.disconnect();
  await waitFor(() => sent.length === 2);
  assert.equal(sent[1], `SQL ${defaults.flashes[0].cuelist},0`);
});

test('el flash sigue prendido mientras otra tablet lo sostenga', async () => {
  const { url, sent } = await setup('482913');
  const first = client(url, '482913');
  await next(first, 'layout');
  const second = client(url, '482913');
  await next(second, 'layout');
  first.emit('flash', 0, true);
  second.emit('flash', 0, true);
  await waitFor(() => sent.length === 2);
  first.disconnect();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(sent.length, 2);
  second.disconnect();
  await waitFor(() => sent.includes(`SQL ${defaults.flashes[0].cuelist},0`));
});

function waitFor(check: () => boolean, ms = 2000): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (check()) return resolve();
      if (Date.now() - start > ms) return reject(new Error('Tiempo agotado'));
      setTimeout(tick, 10);
    };
    tick();
  });
}

function silenceConsoleError() {
  const original = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => lines.push(args.join(' '));
  return { lines, restore: () => (console.error = original) };
}

test('soltar un flash no apaga el que otra tablet sostiene', async () => {
  const { url, sent } = await setup('482913');
  const a = client(url, '482913');
  const b = client(url, '482913');
  await Promise.all([next(a, 'state'), next(b, 'state')]);
  const reached = (n: number) => new Promise<void>((resolve, reject) => {
    const limit = Date.now() + 2000;
    const look = () => (sent.length >= n ? resolve() : Date.now() > limit ? reject(new Error('No llegó')) : setTimeout(look, 5));
    look();
  });
  b.emit('flash', 0, true);
  await reached(1);
  a.emit('flash', 0, false);
  a.emit('release_all'); // marca que lo anterior ya se atendió
  await reached(2);
  assert.equal(sent[1], 'RQL 0');
  b.emit('flash', 0, false);
  await reached(3);
  assert.match(sent[2], /,0$/);
});
