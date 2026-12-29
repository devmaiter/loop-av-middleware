// Panel de Loop: dibuja los botones que manda el servidor y refleja el estado del show.
// El panel solo envía índices de botones; los comandos reales están en la configuración.
'use strict';

const $ = (id) => document.getElementById(id);
const PIN_KEY = 'loop.pin';

function savedPin() {
  try { return localStorage.getItem(PIN_KEY) || ''; } catch { return ''; }
}
function savePin(pin) {
  try { localStorage.setItem(PIN_KEY, pin); } catch { /* navegador sin almacenamiento */ }
}

const socket = io({ auth: { pin: savedPin() } });

// ── Conexión y PIN ─────────────────────────────────────────

let blockedTimer;
/** Flashes que se soltaron sin conexión: se avisan al volver. */
const releasedOffline = new Set();
/** Lo último que dijo el servidor de los estrobos automáticos. */
let automationOn = false;
socket.on('connect', () => {
  clearTimeout(blockedTimer);
  if ($('pin-dialog').open) $('pin-dialog').close();
  setChip($('server-status'), true, 'Conectado');
  // El servidor puede tardar en notar la caída: lo que se soltó mientras tanto se suelta ya.
  for (const index of releasedOffline) socket.emit('flash', index, false);
  releasedOffline.clear();
});
socket.on('disconnect', () => {
  setChip($('server-status'), false, 'Sin conexión');
  // Si la tablet se durmió, Socket.IO alcanza a guardar un toque antes de notar la caída. Solo se conserva soltar un flash.
  const saved = socket.sendBuffer;
  socket.sendBuffer = [];
  for (const { data: [event, index, on] } of saved) {
    if (event === 'flash' && !on) releasedOffline.add(index);
    else toast('Sin conexión: no se mandó');
    if (event === 'automation') $('automation').checked = automationOn;
  }
});
socket.on('connect_error', (err) => {
  clearTimeout(blockedTimer);
  if (err.data?.waitMs) return showBlocked(err.data.waitMs);
  const needsPin = err.message === 'PIN incorrecto';
  setChip($('server-status'), false, needsPin ? 'Falta el PIN' : 'Sin conexión');
  if (needsPin) askPin(savedPin() ? 'PIN incorrecto' : '');
});

/** Demasiados PIN malos: dice cuánto falta y vuelve a probar sola cuando se cumple. */
function showBlocked(waitMs) {
  const minutes = Math.ceil(waitMs / 60_000);
  setChip($('server-status'), false, 'Bloqueada por PIN');
  askPin(`Demasiados PIN equivocados. Espera ${minutes} min y prueba otra vez.`);
  blockedTimer = setTimeout(() => socket.connect(), waitMs + 500);
}

function askPin(error) {
  $('pin-error').textContent = error;
  $('pin-error').hidden = !error;
  $('pin').value = '';
  if (!$('pin-dialog').open) $('pin-dialog').showModal();
}

$('pin-form').addEventListener('submit', () => {
  const pin = $('pin').value.trim();
  savePin(pin);
  socket.auth.pin = pin;
  socket.connect();
});

/**
 * Manda una acción solo si hay conexión. Socket.IO guarda lo que se emite sin conexión y lo manda
 * al volver: en vivo, una escena entraría tarde. Devuelve si se mandó.
 */
function send(event, ...args) {
  if (!socket.connected) {
    toast('Sin conexión: no se mandó');
    return false;
  }
  socket.emit(event, ...args);
  return true;
}

// ── Dibujo de botones según la configuración ───────────────

function button(label, className) {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = label;
  if (className) b.className = className;
  return b;
}

socket.on('layout', (layout) => {
  const scenes = $('scenes');
  scenes.replaceChildren(...layout.scenes.map((name, i) => {
    const b = button(name);
    b.addEventListener('click', () => send('scene', i));
    return b;
  }));

  const flashes = $('flashes');
  flashes.replaceChildren(...layout.flashes.map((name, i) => holdButton(name, i)));

  const tracks = [{ number: 'master', name: 'Master' }, ...layout.tracks];
  $('tracks').replaceChildren(...tracks.map(trackRow));

  $('presets-block').hidden = layout.presets.length === 0;
  $('presets').replaceChildren(...layout.presets.map((name, i) => {
    const b = button(name);
    b.addEventListener('click', () => send('preset', i));
    return b;
  }));
});

/** Flash: se enciende mientras el dedo o el mouse está encima. */
function holdButton(name, index) {
  const b = button(name);
  let pressed = false;
  const set = (on) => {
    if (on === pressed) return;
    if (on && !send('flash', index, true)) return;
    if (!on && socket.connected) send('flash', index, false);
    else if (!on) releasedOffline.add(index); // soltar tarde no hace daño; quedarse prendido sí
    pressed = on;
    b.classList.toggle('pressed', on);
  };
  b.addEventListener('pointerdown', (e) => { b.setPointerCapture(e.pointerId); set(true); });
  for (const end of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    b.addEventListener(end, () => set(false));
  }
  b.addEventListener('contextmenu', (e) => e.preventDefault());
  return b;
}

function trackRow(track) {
  const row = document.createElement('div');
  row.className = 'track';
  row.dataset.track = String(track.number);

  const name = document.createElement('span');
  name.className = 'name';
  name.textContent = track.name;

  const mute = button('Sonando');
  mute.dataset.role = 'mute';
  mute.addEventListener('click', () => send('mute', track.number, !mute.classList.contains('muted')));

  const select = button('Seleccionar');
  select.addEventListener('click', () => send('select', track.number));

  row.append(name, mute, select);
  return row;
}

// ── Estado del show (es el mismo en todas las tablets) ─────

socket.on('state', (state) => {
  automationOn = state.automation;
  $('automation').checked = automationOn;
  setChip($('resolume-status'), state.resolumeOnline, state.resolumeOnline ? 'Resolume' : 'Resolume sin señal');
  const { r, g, b } = state.color;
  $('video-color').style.background = `rgb(${r}, ${g}, ${b})`;

  for (const row of document.querySelectorAll('.track')) {
    const id = row.dataset.track;
    const muted = id === 'master' ? state.masterMuted : state.mutedTracks.includes(Number(id));
    const mute = row.querySelector('[data-role="mute"]');
    mute.classList.toggle('muted', muted);
    mute.textContent = muted ? 'Silenciado' : 'Sonando';
  }
});

socket.on('rejected', (message) => toast(message));

$('automation').addEventListener('change', (e) => {
  // Sin conexión el interruptor vuelve a como estaba: si no, mostraría algo que no pasó.
  if (!send('automation', e.target.checked)) e.target.checked = automationOn;
});
$('release-all').addEventListener('click', () => send('release_all'));

// Limpiar el programador borra lo que está en escena: pide un segundo toque.
let clearTimer;
$('clear-lights').addEventListener('click', (e) => {
  const b = e.currentTarget;
  if (!b.classList.contains('armed')) {
    b.classList.add('armed');
    b.textContent = 'Toca otra vez para limpiar';
    clearTimer = setTimeout(() => disarm(b), 3000);
    return;
  }
  clearTimeout(clearTimer);
  disarm(b);
  if (send('clear_lights')) toast('Programador limpio');
});

function disarm(b) {
  b.classList.remove('armed');
  b.textContent = 'Limpiar programador';
}

// ── Utilidades ─────────────────────────────────────────────

function setChip(el, on, text) {
  el.classList.toggle('on', on);
  el.textContent = text;
}

let toastTimer;
function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2500);
}
