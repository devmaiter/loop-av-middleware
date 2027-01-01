// Servidor del panel: sirve la página y conecta cada tablet con el show por Socket.IO.
//
// Es la frontera con la red del club, así que aquí se revisa el PIN y el tipo de
// cada dato que llega. El panel solo manda índices de botones; los comandos reales
// los decide el show a partir de la configuración.

import { createHash, timingSafeEqual } from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as path from 'path';
import express from 'express';
import { Server, type Socket } from 'socket.io';
import type { Config } from '../config';
import { log } from '../log';
import { ShowError, type Show } from '../show';
import { PinGuard } from './pinGuard';

type Handler = (...args: unknown[]) => void;

const asBool = (v: unknown): boolean => {
  if (typeof v !== 'boolean') throw new ShowError('Se esperaba verdadero o falso');
  return v;
};
const asIndex = (v: unknown): number => {
  if (!Number.isInteger(v) || (v as number) < 0) throw new ShowError('Se esperaba un número de botón');
  return v as number;
};
const asTrack = (v: unknown): number | 'master' => (v === 'master' ? 'master' : asIndex(v));

const sameText = (a: string, b: string): boolean => {
  const hash = (s: string) => createHash('sha256').update(s).digest();
  return timingSafeEqual(hash(a), hash(b));
};

/**
 * Cliente de Socket.IO para el navegador, servido localmente (el panel no depende de internet).
 * En la entrega viene en panel/vendor; en desarrollo se toma de node_modules.
 */
function socketIoClientFile(panelDir: string): string {
  const bundled = path.join(panelDir, 'vendor', 'socket.io.min.js');
  if (fs.existsSync(bundled)) return bundled;
  return path.join(panelDir, '..', 'node_modules', 'socket.io', 'client-dist', 'socket.io.min.js');
}

const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '::1'];

/** PIN de loop.config.example.json. Es público, así que no protege nada. */
const EXAMPLE_PIN = 'CAMBIAR';

const MIN_PIN = 6;

/** Lo primero que probaría cualquiera: 000000, 123456, 654321. */
const isGuessable = (pin: string): boolean =>
  new Set(pin).size === 1 || '0123456789'.includes(pin) || '9876543210'.includes(pin);

/** Un PIN que protege: propio, de 6 o más caracteres y que no se adivine al primer intento. */
export const hasOwnPin = (pin: string): boolean => {
  const own = pin.trim();
  return own.length >= MIN_PIN && own !== EXAMPLE_PIN && !isGuessable(own);
};
export const isLocalHost = (host: string): boolean => LOCAL_HOSTS.includes(host);

/**
 * Dirección donde escucha el panel. Sin un PIN propio se queda solo en este PC: abrirlo a la red
 * sin clave dejaría a cualquiera del wifi del evento mover luces y video.
 */
export function panelHost(settings: Config['panel']): string {
  if (hasOwnPin(settings.pin) || isLocalHost(settings.host)) return settings.host;
  return '127.0.0.1';
}

/** Solo la página del panel puede conectarse. Un programa que no es navegador no manda origen. */
export function isSameOrigin(origin: string | undefined, host: string | undefined): boolean {
  if (origin === undefined) return true;
  return URL.canParse(origin) && new URL(origin).host === host;
}

/** Rechazo por demasiados PIN malos. El tiempo que falta viaja en `data` para que la tablet lo muestre. */
const blockedError = (waitMs: number): Error =>
  Object.assign(new Error('Demasiados intentos: espera unos minutos'), { data: { waitMs } });

export class PanelServer {
  private readonly http: http.Server;
  private readonly io: Server;
  /** Flashes apretados ahora, con la tablet que los tiene. */
  private readonly held = new Map<Socket, Set<number>>();

  constructor(
    private readonly settings: Config['panel'],
    private readonly show: Show,
    panelDir: string,
    guard = new PinGuard(),
  ) {
    const app = express();
    const clientFile = socketIoClientFile(panelDir);
    app.get('/vendor/socket.io.min.js', (_req, res) => res.sendFile(clientFile));
    app.use(express.static(panelDir));

    this.http = http.createServer(app);
    // A un WebSocket no se le aplica CORS, así que el origen se revisa a mano.
    this.io = new Server(this.http, {
      serveClient: false,
      // Una tablet que pierde el wifi no avisa: se nota por los latidos. Cortos, para soltar pronto sus flashes.
      pingInterval: 3000,
      pingTimeout: 5000,
      allowRequest: (req, done) => done(null, isSameOrigin(req.headers.origin, req.headers.host)),
    });
    this.io.use((socket, next) => {
      if (!settings.pin) return next();
      const who = socket.handshake.address;
      if (guard.isBlocked(who)) return next(blockedError(guard.waitMs(who)));
      const pin = String(socket.handshake.auth?.pin ?? '');
      if (sameText(pin, settings.pin)) {
        guard.success(who);
        return next();
      }
      // La página recién abierta llega sin PIN: hay que pedirlo, pero no es un intento.
      if (pin !== '' && guard.fail(who)) {
        log.warn(`Panel: ${who} bloqueado por PIN equivocado varias veces`);
        return next(blockedError(guard.waitMs(who)));
      }
      next(new Error('PIN incorrecto'));
    });
    this.io.on('connection', (socket) => this.onConnection(socket));
    show.on('change', (state) => this.io.emit('state', state));
  }

  listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.http.once('error', reject);
      this.http.listen(this.settings.port, panelHost(this.settings), () => resolve());
    });
  }

  /** Si quedó abierto en todas las redes. Se mira la dirección ya abierta, porque se puede escribir de muchas formas. */
  listensEverywhere(): boolean {
    const { address } = this.http.address() as AddressInfo;
    return ['0.0.0.0', '::', '::ffff:0.0.0.0'].includes(address);
  }

  close(): void {
    this.io.close();
  }

  private onConnection(socket: Socket): void {
    const who = socket.handshake.address;
    log.info(`Panel conectado desde ${who}`);
    socket.emit('layout', this.show.layout);
    socket.emit('state', this.show.current);

    const show = this.show;
    this.dropPrevious(socket);
    const flashes = new Set<number>();
    this.held.set(socket, flashes);
    const actions: Record<string, Handler> = {
      automation: (on) => show.setAutomation(asBool(on)),
      scene: (i) => show.runScene(asIndex(i)),
      flash: (i, pressed) => {
        const index = asIndex(i);
        const down = asBool(pressed);
        if (!down) flashes.delete(index);
        // Si otra tablet todavía lo sostiene, sigue prendido.
        if (down || !this.isHeld(index)) show.flash(index, down);
        if (down) flashes.add(index);
      },
      release_all: () => show.releaseAll(),
      clear_lights: () => show.clearLights(),
      mute: (track, muted) => show.setMute(asTrack(track), asBool(muted)),
      select: (track) => show.select(asTrack(track)),
      preset: (i) => show.loadPreset(asIndex(i)),
    };

    for (const [event, action] of Object.entries(actions)) {
      socket.on(event, (...args: unknown[]) => {
        try {
          action(...args);
          if (event !== 'flash') log.info(`Panel ${who}: ${event} ${args.join(' ')}`.trim());
        } catch (err) {
          if (err instanceof ShowError) {
            log.warn(`Panel ${who}: ${event} rechazado: ${err.message}`);
            socket.emit('rejected', err.message);
            return;
          }
          // Un error inesperado no puede tumbar el show en vivo: se anota y el panel sigue.
          log.error(`Panel ${who}: ${event} falló: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
          socket.emit('rejected', 'Error interno: revisa el log de Loop');
        }
      });
    }
    socket.on('disconnect', () => {
      log.info(`Panel desconectado: ${who}`);
      this.held.delete(socket);
      this.releaseFlashes(who, flashes);
    });
  }

  /** La misma tablet volvió antes de notarse su caída: se cierra la conexión muerta, y con ella se sueltan sus flashes. */
  private dropPrevious(socket: Socket): void {
    const id = socket.handshake.auth?.id;
    if (typeof id !== 'string' || !id) return;
    for (const other of [...this.held.keys()]) {
      if (other.handshake.auth?.id === id) other.disconnect(true);
    }
  }

  /** Si alguna tablet conectada tiene apretado ese flash. */
  private isHeld(index: number): boolean {
    return [...this.held.values()].some((flashes) => flashes.has(index));
  }

  /** Suelta lo que la tablet dejó apretado, salvo lo que otra tablet todavía sostiene. */
  private releaseFlashes(who: string, flashes: Set<number>): void {
    for (const index of flashes) {
      if (this.isHeld(index)) continue;
      try {
        this.show.flash(index, false);
        log.warn(`Panel ${who}: flash ${index} soltado al desconectarse`);
      } catch (err) {
        log.error(`Panel ${who}: no se pudo soltar el flash ${index}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
}
