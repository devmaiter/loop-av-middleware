import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import type { AddressInfo } from 'net';
import * as path from 'path';
import * as vm from 'vm';
import { io as connect, type Socket } from 'socket.io-client';
import { defaults } from '../src/config';
import { PanelServer } from '../src/panel/server';
import { Show } from '../src/show';

const panelDir = path.join(__dirname, '..', 'panel');
const closers: (() => void)[] = [];
after(() => closers.forEach((close) => close()));

/** Lo mínimo de un elemento de la página para que panel.js corra en Node. */
class FakeElement {
  children: FakeElement[] = [];
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  textContent = '';
  hidden = false;
  checked = false;
  open = false;
  private classes = new Set<string>();
  private listeners = new Map<string, ((e: unknown) => void)[]>();
  classList = {
    add: (c: string) => void this.classes.add(c),
    remove: (c: string) => void this.classes.delete(c),
    contains: (c: string) => this.classes.has(c),
    toggle: (c: string, on: boolean) => void (on ? this.classes.add(c) : this.classes.delete(c)),
  };
  append(...items: FakeElement[]) { this.children.push(...items); }
  replaceChildren(...items: FakeElement[]) { this.children = items; }
  addEventListener(name: string, fn: (e: unknown) => void) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), fn]);
  }
  setPointerCapture() {}
  querySelector() { return new FakeElement(); }
  fire(name: string) {
    const event = { target: this, currentTarget: this, pointerId: 1, preventDefault() {} };
    for (const fn of this.listeners.get(name) ?? []) fn(event);
  }
}

async function until(what: string, ready: () => boolean) {
  const limit = Date.now() + 5000;
  while (!ready()) {
    if (Date.now() > limit) throw new Error(`No pasó: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** El panel.js de verdad contra el servidor de verdad; solo la página es de mentira. */
async function openPanel() {
  const sent: string[] = [];
  const show = new Show(
    defaults,
    {
      command: (t) => sent.push(t),
      setLevel: (c, l) => sent.push(`SQL ${c},${l}`),
      releaseAll: () => sent.push('RQL 0'),
      clear: () => sent.push('CLRCLR'),
    },
    { setMute: (t, m) => sent.push(`mute ${t} ${m}`), select: (t) => sent.push(`select ${t}`) },
    { loadPreset: (n) => sent.push(`preset ${n}`) },
  );
  const server = new PanelServer({ host: '127.0.0.1', port: 0, pin: '482913' }, show, panelDir);
  closers.push(() => server.close());
  await server.listen();
  const { port } = (server as unknown as { http: { address(): AddressInfo } }).http.address();

  const elements = new Map<string, FakeElement>();
  const $ = (id: string) => {
    if (!elements.has(id)) elements.set(id, new FakeElement());
    return elements.get(id)!;
  };
  let socket!: Socket;
  let auth: { id?: string } = {};
  const storage = { getItem: () => '482913', setItem() {}, removeItem() {} };
  vm.runInNewContext(readFileSync(path.join(panelDir, 'panel.js'), 'utf8'), {
    document: { getElementById: $, createElement: () => new FakeElement(), querySelectorAll: () => [] },
    localStorage: storage,
    sessionStorage: storage,
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms).unref(),
    clearTimeout,
    io: (options: { auth: { id?: string } }) => {
      auth = options.auth;
      socket = connect(`http://127.0.0.1:${port}`, { ...options, transports: ['websocket'], reconnectionDelay: 50, forceNew: true });
      closers.push(() => socket.close());
      return socket;
    },
  });
  await until('entrar al panel', () => $('scenes').children.length > 0);

  return {
    $, sent, url: `http://127.0.0.1:${port}`, auth,
    async drop() {
      // Se corta la conexión y no vuelve hasta que la prueba lo pida.
      socket.io.reconnection(false);
      socket.io.engine.close();
      await until('quedar sin conexión', () => !socket.connected);
    },
    async wakeUp(tap: () => void) {
      // La tablet despierta con el latido vencido: Socket.IO todavía dice que está conectado.
      socket.io.reconnection(false);
      (socket.io.engine as unknown as { _pingTimeoutTime: number })._pingTimeoutTime = 1;
      assert.equal(socket.connected, true);
      tap();
      await until('quedar sin conexión', () => !socket.connected);
    },
    async back() {
      socket.connect();
      await until('volver a conectarse', () => socket.connected);
      // Una acción con respuesta conocida: cuando llega, ya habría llegado todo lo que estuviera guardado antes.
      sent.push('-- volvió');
      $('release-all').fire('click');
      await until('que el servidor atienda', () => sent.at(-1) === 'RQL 0');
    },
  };
}

test('con conexión, el botón de escena sigue mandando', async () => {
  const { $, sent } = await openPanel();
  $('scenes').children[0].fire('click');
  await until('la escena', () => sent.length > 0);
});

test('lo que se toca sin conexión no se manda al volver, y el panel lo avisa', async () => {
  const { $, sent, drop, back } = await openPanel();
  await drop();

  $('scenes').children[0].fire('click');
  assert.equal($('toast').textContent, 'Sin conexión: no se mandó');
  const flash = $('flashes').children[0];
  flash.fire('pointerdown');
  assert.equal(flash.classList.contains('pressed'), false);
  flash.fire('pointerup');
  $('clear-lights').fire('click');
  $('clear-lights').fire('click');
  assert.equal($('toast').textContent, 'Sin conexión: no se mandó');

  await back();
  assert.deepEqual(sent, ['-- volvió', 'RQL 0']);
});

test('sin conexión, el interruptor de estrobos vuelve a como estaba', async () => {
  const { $, drop } = await openPanel();
  await drop();
  const before = $('automation').checked;
  $('automation').checked = !before;
  $('automation').fire('change');
  assert.equal($('automation').checked, before);
});

test('un flash que se suelta sin conexión no queda pegado ni en el panel ni en las luces', async () => {
  const { $, sent, drop, back } = await openPanel();
  const flash = $('flashes').children[0];
  flash.fire('pointerdown');
  await until('el flash', () => sent.length === 1);
  await drop();
  await until('que el servidor lo suelte', () => sent.length === 2);
  flash.fire('pointerup');
  assert.equal(flash.classList.contains('pressed'), false);
  await back();
  assert.match(sent[1], /,0$/);
  assert.deepEqual(sent.slice(2), ['-- volvió', 'RQL 0']);
});

test('un toque al despertar la tablet no se manda al volver, y el panel lo avisa', async () => {
  const { $, sent, wakeUp, back } = await openPanel();
  await wakeUp(() => $('scenes').children[0].fire('click'));
  assert.equal($('toast').textContent, 'Sin conexión: no se mandó');
  await back();
  assert.deepEqual(sent, ['-- volvió', 'RQL 0']);
});

test('un flash que se suelta al despertar la tablet se apaga', async () => {
  const { $, sent, wakeUp, back } = await openPanel();
  const flash = $('flashes').children[0];
  flash.fire('pointerdown');
  await until('el flash', () => sent.length === 1);
  await wakeUp(() => flash.fire('pointerup'));
  await until('que el servidor lo suelte', () => sent.length === 2);
  assert.match(sent[1], /,0$/);
  await back();
  assert.deepEqual(sent.slice(2), ['-- volvió', 'RQL 0']);
});

test('el interruptor de estrobos tocado al despertar la tablet vuelve a como estaba', async () => {
  const { $, wakeUp } = await openPanel();
  const before = $('automation').checked;
  await wakeUp(() => {
    $('automation').checked = !before;
    $('automation').fire('change');
  });
  assert.equal($('automation').checked, before);
});

test('si la tablet vuelve antes de que el servidor note la caída, el flash se suelta ya', async () => {
  const { $, sent, url, auth } = await openPanel();
  $('flashes').children[0].fire('pointerdown');
  await until('el flash', () => sent.length === 1);
  // La conexión vieja sigue abierta para el servidor cuando la misma tablet entra otra vez.
  const again = connect(url, { auth, transports: ['websocket'], reconnection: false, forceNew: true });
  closers.push(() => again.close());
  const start = Date.now();
  await until('que se suelte', () => sent.length === 2);
  assert.match(sent[1], /,0$/);
  assert.ok(Date.now() - start < 2000);
});
