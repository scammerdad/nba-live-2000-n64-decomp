import { N64Renderer } from './renderer.js';
import { prepareRom } from './rom.js';
import { Input, Controls, ACTIONS, PRESETS, PAD_NAMES, keyName } from './input.js';
import { LockstepSession, DirectHost, DirectGuest } from './netplay.js';

const params = new URLSearchParams(location.search);
const canvas = document.getElementById('screen');
const statusEl = document.getElementById('status');
const picker = document.getElementById('picker');

function setStatus(text, isError = false) {
  statusEl.textContent = text;
  statusEl.className = isError ? 'error' : '';
}

// Remember the ROM on this device (IndexedDB) so it only has to be picked once.
function romDb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('nba-live-2000-rom', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('rom');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function loadStoredRom() {
  try {
    const db = await romDb();
    return await new Promise((res) => { const q = db.transaction('rom').objectStore('rom').get('rom'); q.onsuccess = () => res(q.result || null); q.onerror = () => res(null); });
  } catch { return null; }
}
async function storeRom(bytes) {
  try {
    const db = await romDb();
    await new Promise((res) => { const tx = db.transaction('rom', 'readwrite'); tx.objectStore('rom').put(bytes, 'rom'); tx.oncomplete = res; tx.onerror = res; });
  } catch {}
}
// Testing convenience: if the site has a split ROM (rom/manifest.json + parts under 10 MB,
// made with `node split-rom.mjs`), load it automatically. Never publish these files.
let bundledRomPromise = null;
function loadBundledRom() {
  if (!bundledRomPromise) bundledRomPromise = (async () => {
    let manifest;
    try {
      const r = await fetch('rom/manifest.json', { cache: 'no-cache' });
      if (!r.ok) return null;
      manifest = await r.json();
    } catch { return null; }
    setStatus(`Loading ROM (${manifest.parts.length} parts)…`);
    const parts = await Promise.all(manifest.parts.map(async (name) => {
      const r = await fetch('rom/' + name);
      if (!r.ok) throw new Error('Missing ROM part ' + name);
      return new Uint8Array(await r.arrayBuffer());
    }));
    const out = new Uint8Array(manifest.size);
    let off = 0;
    for (const p of parts) { out.set(p, off); off += p.length; }
    if (off !== manifest.size) throw new Error('ROM parts are incomplete');
    setStatus('');
    return out.buffer;
  })().catch((e) => { setStatus(e.message, true); return null; });
  return bundledRomPromise;
}

async function forgetRom() {
  try { const db = await romDb(); db.transaction('rom', 'readwrite').objectStore('rom').delete('rom'); } catch {}
}

const log = [];
window.nbaLog = log;
function print(t) { log.push(t); if (log.length > 500) log.shift(); if (params.has('verbose')) console.log(t); }

async function boot(fileBytes, online = null) {
  picker.classList.add('hide');
  setStatus('Preparing ROM…');
  const rom = await prepareRom(fileBytes);
  if (!params.get('rom') && !online) storeRom(fileBytes);
  setStatus('Starting…');
  const Module = await createNBA({
    print, printErr: (t) => { print(t); console.warn(t); },
    locateFile: (p) => p,
  });
  window.nbaModule = Module;
  Module.FS.writeFile('/rom.z64', rom);

  // Saves (Controller Pak image) live in /nba_saves, persisted to IndexedDB.
  const FS = Module.FS;
  FS.mkdir('/nba_saves');
  FS.mount(Module.IDBFS || FS.filesystems.IDBFS, {}, '/nba_saves');
  await new Promise((res) => FS.syncfs(true, (err) => { if (err) console.warn('load saves:', err); res(); }));
  let savedGen = 0, syncing = false;
  setInterval(() => {
    const gen = Module._nba_save_generation();
    if (gen !== savedGen && !syncing) {
      syncing = true;
      FS.syncfs(false, (err) => { syncing = false; if (!err) savedGen = gen; else console.warn('save:', err); });
    }
  }, 2000);

  const input = new Input(Module);
  input.slowMenus = settings.slowMenus;
  window.nbaInput = input;
  applyWide();
  loadBoards(Module);

  // Audio: browsers only allow sound after a user gesture.
  const startAudio = async () => {
    if (window.nbaAudioCtx) return;
    const ctx = new AudioContext({ latencyHint: 'interactive' });
    window.nbaAudioCtx = ctx;
    await ctx.audioWorklet.addModule('audio-worklet.js');
    const node = new AudioWorkletNode(ctx, 'nba-audio', { outputChannelCount: [2],
      processorOptions: { buffer: Module.HEAPU8.buffer, ring: Module._nba_audio_info() } });
    node.connect(ctx.destination);
    // Also feed a stream so network guests hear the game.
    window.nbaAudioStream = ctx.createMediaStreamDestination();
    node.connect(window.nbaAudioStream);
    await ctx.resume();
  };
  for (const ev of ['keydown', 'pointerdown', 'gamepadconnected']) window.addEventListener(ev, () => startAudio().catch(console.error), { once: true });
  if (params.has('autoaudio')) startAudio().catch(console.error);
  const renderer = new N64Renderer(canvas, Module, +(params.get('scale') || 2));
  await renderer.init();
  window.nbaRenderer = renderer;
  if (online) {
    // Lockstep: nba <rom> 0 net <player mask> <this port> <input delay> [fast]
    // Player names shown in the game instead of "PLAYER 1".."PLAYER 4" (same on every machine).
    const nb = Module._nba_names_buf();
    for (const p of online.start.players) {
      const clean = String(p.name || '').replace(/[^A-Za-z0-9 .\-_!?']/g, '').trim().slice(0, 12);
      for (let i = 0; i < 16; i++) Module.HEAPU8[nb + p.port * 16 + i] = i < clean.length ? clean.charCodeAt(i) : 0;
    }
    const args = ['/rom.z64', '0', 'net', online.start.mask.toString(16), String(online.port), String(online.start.delay)];
    if (params.has('netfast')) args.push('fast');
    Module.callMain(args);
    window.nbaSession = new LockstepSession({ lobby: online.lobby, module: Module, input, start: online.start, port: online.port, onStatus: toast });
    startOnlineOverlay(online);
  } else if (params.get('script')) {
    // Testing: deterministic run with scripted inputs (frame:port:hexbuttons,...) at full speed.
    Module.callMain(['/rom.z64', '0', 'net', params.get('mask') || '3', '-1', '2', 'fast', params.get('script')]);
  } else {
    Module.callMain(['/rom.z64', '0']);
  }
  document.getElementById('stage').style.display = 'block';
  document.getElementById('fullscreen').classList.remove('hide');
  setStatus('');

  let last = performance.now(), frames = 0, tick = 0;
  // ?renderevery=N (testing on software GPUs): only draw every Nth display refresh unless a capture is pending.
  const renderEvery = +(params.get('renderevery') || 1);
  const loop = () => {
    input.update();
    try {
      tick++;
      if ((tick % renderEvery === 0 || renderer.captureRequest) && renderer.render()) frames++;
    } catch (e) {
      setStatus('Renderer error: ' + e.message, true);
      console.error(e);
      return;
    }
    const now = performance.now();
    if (now - last > 1000) {
      window.nbaFps = frames * 1000 / (now - last);
      if (params.has('stats')) setStatus(`${window.nbaFps.toFixed(1)} fps · ${renderer.stats.draws} draws · ${renderer.stats.vertices} vertices`);
      frames = 0; last = now;
    }
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}

async function bootSafely(bytesPromise, online = null) {
  try {
    await boot(await bytesPromise, online);
  } catch (e) {
    console.error(e);
    picker.classList.remove('hide');
    setStatus(e.message, true);
  }
}

// ---------------------------------------------------------------------------
// Online play UI (lobby before the game starts, overlay during it)
// ---------------------------------------------------------------------------
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

function toast(text) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = text;
  $('toasts').appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

function savedName() { try { return localStorage.getItem('nba-name') || ''; } catch { return ''; } }
function rememberName(n) { try { localStorage.setItem('nba-name', n); } catch {} }

async function romId(bytes) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-1', bytes));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 12);
}

let onlineRom = null; // ArrayBuffer of the ROM to use for online play
let net = null;        // DirectHost or DirectGuest
const show = (id, on) => $(id).classList.toggle('hide', !on);
const onlineMsg = (text) => { $('online-msg').textContent = text || ''; };

function onlineView(view) { // 'needrom' | 'main' | 'host' | 'join'
  show('online-needrom', view === 'needrom');
  show('online-main', view === 'main');
  show('host-room', view === 'host');
  show('join-room', view === 'join');
}

function openOnline() {
  show('online', true);
  $('net-name').value = $('net-name').value || savedName();
  onlineMsg('');
  onlineView(onlineRom ? 'main' : 'needrom');
}

const playerItems = (players, me) => players.map((p) =>
  `<li><span class="avatar p${p.port + 1}">${p.port + 1}</span><span>${esc(p.name)}${p.host ? ' (host)' : ''}${p.port === me ? ' — you' : ''}</span>` +
  `<small>${p.host ? '' : p.rtt ? p.rtt + ' ms' : ''}</small></li>`).join('');

function myName(fallback) {
  const n = $('net-name').value.trim() || fallback;
  rememberName(n);
  return n;
}

function startOnline(m) {
  show('online', false);
  picker.classList.add('hide');
  toast(`Starting: ${m.players.length} players, input delay ${m.delay} frames`);
  bootSafely(Promise.resolve(onlineRom), { lobby: net, port: net instanceof DirectHost ? 0 : net.port, start: m });
}

// Room chat: works in the lobby and during the game.
const chatColors = ['#ff8a80', '#82b1ff', '#ffe57f', '#b9f6ca'];
function addChat(m) {
  const log = $('chat-log');
  const div = document.createElement('div');
  if (!m.from) { div.className = 'sys'; div.textContent = m.text; }
  else { div.className = 'm'; div.innerHTML = `<b style="color:${chatColors[(m.port ?? 0) & 3]}">${esc(m.from)}:</b> ${esc(m.text)}`; }
  log.appendChild(div);
  while (log.children.length > 100) log.firstChild.remove();
  log.scrollTop = log.scrollHeight;
  if (document.getElementById('stage').style.display === 'block' && m.from) toast(`${m.from}: ${m.text}`);
}
$('chat-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('chat-in').value.trim();
  if (!text || !net) return;
  net.send({ t: 'chat', text });
  $('chat-in').value = '';
});
$('chat-in').addEventListener('keydown', (e) => { if (e.key === 'Escape') e.target.blur(); });
const showChat = () => { show('chat', true); };

$('host-btn').addEventListener('click', async () => {
  net = new DirectHost(myName('Host'));
  const render = () => { $('host-players').innerHTML = playerItems(net.players(), 0); };
  net.on('players', render).on('start', startOnline).on('left', (m) => addChat({ from: '', text: `${m.name} left` })).on('chat', addChat);
  setInterval(() => { if (!net.started) render(); }, 1000);
  render();
  onlineView('host');
  showChat();
  $('room-code').textContent = '······';
  try {
    const code = await net.openRoom();
    $('room-code').textContent = code;
    addChat({ from: '', text: `Room ${code} is open. Share the code or invite link.` });
  } catch (e) {
    $('room-code').textContent = '—';
    onlineMsg(e.message);
    $('manual-host').open = true;
  }
});
$('room-copy').addEventListener('click', () => {
  if (!net?.code) return;
  const link = `${location.origin}${location.pathname}?join=${net.code}`;
  navigator.clipboard?.writeText(link).then(() => toast('Invite link copied'), () => toast(link));
});

let pendingPort = -1;
$('invite-btn').addEventListener('click', async () => {
  onlineMsg('');
  $('invite-btn').disabled = true;
  try {
    if (pendingPort >= 0) net.cancel(pendingPort);
    const { port, code } = await net.invite();
    pendingPort = port;
    $('invite-code').value = code;
    $('reply-in').value = '';
    show('invite-box', true);
  } catch (e) { onlineMsg(e.message); }
  $('invite-btn').disabled = false;
});
$('invite-copy').addEventListener('click', () => copyText($('invite-code')));
$('reply-connect').addEventListener('click', async () => {
  onlineMsg('');
  try {
    await net.accept(pendingPort, $('reply-in').value);
    pendingPort = -1;
    show('invite-box', false);
    toast('Connecting…');
  } catch (e) { onlineMsg(e.message); }
});
$('start-btn').addEventListener('click', () => {
  if (net.players().length < 2 && !confirm('Nobody has joined yet. Start anyway?')) return;
  net.start(+$('room-delay').value || 0);
});

function makeGuest() {
  net = new DirectGuest(myName('Player'));
  net.on('connected', () => { onlineMsg(''); $('join-players').innerHTML = '<li class="hint">Connected. Waiting for the host to start…</li>'; showChat(); })
     .on('players', (m) => { $('join-players').innerHTML = playerItems(m.players, net.port); })
     .on('start', startOnline)
     .on('chat', addChat)
     .on('refused', (m) => onlineMsg(m.why))
     .on('left', (m) => addChat({ from: '', text: `${m.name} left` }))
     .on('disconnect', () => { toast('Lost the connection to the host.'); addChat({ from: '', text: 'Disconnected from the host.' }); });
  return net;
}
$('join-btn').addEventListener('click', () => { onlineView('join'); show('reply-box', false); $('join-players').innerHTML = ''; $('room-in').focus(); });
const joinByCode = async () => {
  onlineMsg('');
  $('room-join').disabled = true;
  try { await makeGuest().joinRoom($('room-in').value); }
  catch (e) { onlineMsg(e.message); }
  $('room-join').disabled = false;
};
$('room-join').addEventListener('click', joinByCode);
$('room-in').addEventListener('keydown', (e) => { if (e.key === 'Enter') joinByCode(); });
$('make-reply').addEventListener('click', async () => {
  onlineMsg('');
  try {
    makeGuest();
    $('reply-code').value = await net.join($('invite-in').value);
    show('reply-box', true);
  } catch (e) { onlineMsg(e.message.includes('atob') || e.message.includes('JSON') ? "That code isn't complete — copy it again." : e.message); }
});
$('reply-copy').addEventListener('click', () => copyText($('reply-code')));

function copyText(el) {
  el.select();
  navigator.clipboard?.writeText(el.value).then(() => toast('Copied'), () => document.execCommand('copy'));
}

$('online-btn').addEventListener('click', async () => {
  if (!onlineRom && params.get('rom')) onlineRom = await (await fetch(params.get('rom'))).arrayBuffer(); // testing
  if (!onlineRom) onlineRom = await loadBundledRom();
  if (!onlineRom) onlineRom = await loadStoredRom();
  picker.classList.add('hide');
  openOnline();
  if (params.get('join') && onlineRom) { onlineView('join'); $('room-in').value = params.get('join'); }
});
$('online-rom').addEventListener('change', async (ev) => {
  const f = ev.target.files[0];
  if (!f) return;
  onlineRom = await f.arrayBuffer();
  try { await prepareRom(onlineRom.slice(0)); } catch (e) { onlineRom = null; onlineMsg(e.message); return; }
  storeRom(onlineRom);
  openOnline();
});
$('online-back').addEventListener('click', () => { show('online', false); picker.classList.remove('hide'); });

// Who is on which controller, drawn over the game.
function showRoster(players, extra = '') {
  const el = $('roster');
  if (!players || players.length < 2) { el.classList.add('hide'); return; }
  el.classList.remove('hide');
  el.innerHTML = players.map((p) => `<span class="c${p.port + 1}">P${p.port + 1} ${esc(p.name)}</span>`).join('') +
    (extra ? `<span class="ping">${esc(extra)}</span>` : '');
}

function startOnlineOverlay(online) {
  let players = online.start.players;
  online.lobby.on('left', (m) => { players = players.filter((p) => p.port !== m.port); });
  setInterval(() => {
    const s = window.nbaSession;
    if (!s) return;
    const wait = s.waitingMs();
    let extra = `${Math.round(online.lobby.rtt)} ms · delay ${online.start.delay}`;
    if (wait > 150) extra = 'Waiting for other players…';
    if (s.desync) extra = 'DESYNC';
    showRoster(players, extra);
  }, 250);
}

// ---------------------------------------------------------------------------
// Settings: widescreen, turbo, control presets and rebinding (saved on this device)
// ---------------------------------------------------------------------------
const settings = { controls: new Controls(), wide: false, slowMenus: true, boards: true };
try { const s = JSON.parse(localStorage.getItem('nba-settings') || '{}'); settings.wide = !!s.wide; settings.slowMenus = s.slowMenus !== false; settings.boards = s.boards !== false; } catch {}
const saveSettings = () => { try { localStorage.setItem('nba-settings', JSON.stringify({ wide: settings.wide, slowMenus: settings.slowMenus, boards: settings.boards })); } catch {} };
// Extra ad boards (boards/boards.json lists the images). They join the scorer's-table
// board's rotation; none of the game's own ads are removed.
async function loadBoards(Module) {
  if (!settings.boards) { Module._nba_set_board_count(0); return; }
  let list = ['504-games.png', 'stevie-g-123.png'];
  try { const r = await fetch('boards/boards.json', { cache: 'no-cache' }); if (r.ok) list = await r.json(); } catch {}
  const W = 80, H = 24, base = Module._nba_boards_buf();
  let n = 0;
  for (const name of list.slice(0, 4)) {
    try {
      const img = await createImageBitmap(await (await fetch('boards/' + name)).blob());
      const c = new OffscreenCanvas(W, H);
      const g = c.getContext('2d');
      g.fillStyle = '#fff'; g.fillRect(0, 0, W, H);
      const s = Math.min(W / img.width, H / img.height);
      const dw = Math.round(img.width * s), dh = Math.round(img.height * s);
      // The game's strip is stored upside down: flip to match.
      g.translate(0, H); g.scale(1, -1);
      g.drawImage(img, Math.round((W - dw) / 2), Math.round((H - dh) / 2), dw, dh);
      const px = g.getImageData(0, 0, W, H).data;
      Module.HEAPU8.set(px, base + n * W * H * 4);
      n++;
    } catch (e) { console.warn('board', name, e); }
  }
  Module._nba_set_board_count(n);
}

function applyWide() {
  document.body.classList.toggle('wide', settings.wide);
  window.nbaModule?._nba_set_widescreen?.(settings.wide ? 1 : 0);
}
applyWide();

let listening = null; // { el, kind: 'key'|'pad', action }
function stopListening() {
  if (!listening) return;
  listening.el.classList.remove('listening');
  listening = null;
  const inp = window.nbaInput; if (inp) inp.capture = null;
  $('bind-hint').textContent = 'Click a key or button to change it. Left stick always moves; right stick works as the N64 C buttons.';
}
function controlsChanged() {
  window.nbaInput?.controls.load(); // the running game picks up the change
  renderSettings();
}
// The N64 controller button each action presses, shown next to its name.
const N64_NAMES = { 0x8000: 'A', 0x4000: 'B', 0x2000: 'Z', 0x1000: 'Start', 0x0800: 'D-pad ↑', 0x0400: 'D-pad ↓', 0x0200: 'D-pad ←', 0x0100: 'D-pad →',
  0x0020: 'L', 0x0010: 'R', 0x0008: 'C ↑', 0x0004: 'C ↓', 0x0002: 'C ←', 0x0001: 'C →' };
function n64Name(a) {
  if (a.stick) return 'Stick ' + (a.stick[1] > 0 ? '↑' : a.stick[1] < 0 ? '↓' : a.stick[0] < 0 ? '←' : '→');
  return N64_NAMES[a.n64] || '';
}
// Keyboard picture of the current controls (colored by kind of action).
const KB_ROWS = [
  [['Backquote', '`'], ['Digit1', '1'], ['Digit2', '2'], ['Digit3', '3'], ['Digit4', '4'], ['Digit5', '5'], ['Digit6', '6'], ['Digit7', '7'], ['Digit8', '8'], ['Digit9', '9'], ['Digit0', '0'], ['Minus', '-'], ['Equal', '='], ['Backspace', 'Backspace', 2]],
  [['Tab', 'Tab', 1.5], ['KeyQ', 'Q'], ['KeyW', 'W'], ['KeyE', 'E'], ['KeyR', 'R'], ['KeyT', 'T'], ['KeyY', 'Y'], ['KeyU', 'U'], ['KeyI', 'I'], ['KeyO', 'O'], ['KeyP', 'P'], ['BracketLeft', '['], ['BracketRight', ']'], ['Backslash', '\\', 1.5]],
  [['CapsLock', 'Caps', 1.75], ['KeyA', 'A'], ['KeyS', 'S'], ['KeyD', 'D'], ['KeyF', 'F'], ['KeyG', 'G'], ['KeyH', 'H'], ['KeyJ', 'J'], ['KeyK', 'K'], ['KeyL', 'L'], ['Semicolon', ';'], ['Quote', "'"], ['Enter', 'Enter', 2.25]],
  [['ShiftLeft', 'Shift', 2.25], ['KeyZ', 'Z'], ['KeyX', 'X'], ['KeyC', 'C'], ['KeyV', 'V'], ['KeyB', 'B'], ['KeyN', 'N'], ['KeyM', 'M'], ['Comma', ','], ['Period', '.'], ['Slash', '/'], ['ShiftRight', 'Shift', 2.75]],
  [['ControlLeft', 'Ctrl', 1.5], ['AltLeft', 'Alt', 1.5], ['Space', 'Space', 7], ['AltRight', 'Alt', 1.5], ['ControlRight', 'Ctrl', 1.5]],
];
const KB_ARROWS = [[['Escape', 'Esc']], [['ArrowUp', '↑']], [['ArrowLeft', '←'], ['ArrowDown', '↓'], ['ArrowRight', '→']]];
const KB_SHORT = { up: 'Up', down: 'Down', left: 'Left', right: 'Right', pass: 'Pass', shoot: 'Shoot', turbo: 'Turbo', cross: 'Cross', spin: 'Spin',
  pick: 'Pick', dpass: 'Dir. pass', dshoot: 'Dir. shoot', menu: 'Quick menu', pause: 'Pause', mup: 'Menu ↑', mdown: 'Menu ↓', mleft: 'Menu ←', mright: 'Menu →' };
const KB_GROUP = { up: 'move', down: 'move', left: 'move', right: 'move', pass: 'ball', shoot: 'ball', turbo: 'turbo', cross: 'moves', spin: 'moves',
  pick: 'moves', dpass: 'direct', dshoot: 'direct', menu: 'menu', pause: 'menu', mup: 'menu', mdown: 'menu', mleft: 'menu', mright: 'menu' };
function renderKeyboard() {
  const byKey = new Map();
  for (const [a, codes] of Object.entries(settings.controls.keys)) for (const c of codes || []) byKey.set(c, a);
  const key = ([code, label, w]) => {
    const a = byKey.get(code);
    return `<div class="kb${a ? ' on g-' + KB_GROUP[a] : ''}" style="--w:${w || 1}" title="${a ? esc(ACTIONS.find((x) => x.id === a).label) : ''}"><b>${esc(label)}</b>${a ? `<i>${esc(KB_SHORT[a])}</i>` : ''}</div>`;
  };
  const rows = (rs) => rs.map((r) => `<div class="kb-row">${r.map(key).join('')}</div>`).join('');
  $('kbd-map').innerHTML = `<div class="kb-main">${rows(KB_ROWS)}</div><div class="kb-arrows">${rows(KB_ARROWS)}</div>`;
}

function renderSettings() {
  renderKeyboard();
  const c = settings.controls;
  $('opt-wide').checked = settings.wide;
  $('opt-turbo').value = c.turboToggle ? 'toggle' : 'hold';
  $('opt-slow').checked = settings.slowMenus;
  $('opt-boards').checked = settings.boards;
  $('opt-preset').innerHTML = Object.entries(PRESETS).map(([id, p]) => `<option value="${id}">${esc(p.name)}</option>`).join('') +
    (c.preset === 'custom' ? '<option value="custom">Custom</option>' : '');
  $('opt-preset').value = c.preset;
  $('bindings').tBodies[0].innerHTML = ACTIONS.map((a) => {
    const k = (c.keys[a.id] || []).map(keyName).join(' / ') || '—';
    const p = a.stick ? 'Left stick' : (c.pad[a.id] || []).map((i) => PAD_NAMES[i] || 'Button ' + i).join(' / ') || '—';
    return `<tr><td>${esc(a.label)} <span class="hint">(${n64Name(a)})</span></td><td><button class="bind" data-kind="key" data-action="${a.id}">${esc(k)}</button></td>` +
      `<td>${a.stick ? `<span class="hint">${p}</span>` : `<button class="bind" data-kind="pad" data-action="${a.id}">${esc(p)}</button>`}</td></tr>`;
  }).join('');
}
$('bindings').addEventListener('click', (e) => {
  const b = e.target.closest('.bind');
  if (!b) return;
  stopListening();
  listening = { el: b, kind: b.dataset.kind, action: b.dataset.action };
  b.classList.add('listening');
  b.textContent = b.dataset.kind === 'key' ? 'Press a key…' : 'Press a button…';
  $('bind-hint').textContent = 'Press the new key or gamepad button. Click elsewhere to cancel.';
  if (listening.kind === 'pad') {
    const before = new Set();
    for (const gp of navigator.getGamepads?.() || []) if (gp) gp.buttons.forEach((x, i) => { if (x.pressed) before.add(gp.index + ':' + i); });
    const poll = () => {
      if (!listening || listening.el !== b) return;
      for (const gp of navigator.getGamepads?.() || []) {
        if (!gp) continue;
        for (let i = 0; i < gp.buttons.length; i++) {
          if (gp.buttons[i].pressed && !before.has(gp.index + ':' + i)) {
            settings.controls.bindPad(b.dataset.action, i); stopListening(); controlsChanged(); return;
          }
        }
      }
      requestAnimationFrame(poll);
    };
    requestAnimationFrame(poll);
  }
});
window.addEventListener('keydown', (e) => {
  if (!listening || listening.kind !== 'key') return;
  e.preventDefault(); e.stopImmediatePropagation();
  if (e.code !== 'Escape' || e.shiftKey) settings.controls.bindKey(listening.action, e.code);
  stopListening(); controlsChanged();
}, true);
$('controls').addEventListener('click', (e) => { if (listening && !e.target.closest('.bind')) { stopListening(); renderSettings(); } });
$('opt-preset').addEventListener('change', (e) => { if (PRESETS[e.target.value]) settings.controls.usePreset(e.target.value); controlsChanged(); });
$('opt-turbo').addEventListener('change', (e) => { settings.controls.turboToggle = e.target.value === 'toggle'; settings.controls.save(); controlsChanged(); });
$('opt-wide').addEventListener('change', (e) => { settings.wide = e.target.checked; saveSettings(); applyWide(); });
$('opt-boards').addEventListener('change', (e) => { settings.boards = e.target.checked; saveSettings(); if (window.nbaModule) loadBoards(window.nbaModule); });
$('opt-slow').addEventListener('change', (e) => { settings.slowMenus = e.target.checked; saveSettings(); if (window.nbaInput) window.nbaInput.slowMenus = settings.slowMenus; });
const openSettings = () => { settings.controls.load(); renderSettings(); $('controls').showModal(); };

document.getElementById('romfile').addEventListener('change', (ev) => {
  const f = ev.target.files[0];
  if (f) bootSafely(f.arrayBuffer());
});
const toggleFullscreen = () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.getElementById('stage').requestFullscreen?.({ navigationUI: 'hide' });
};
document.getElementById('fullscreen').addEventListener('click', toggleFullscreen);
canvas.addEventListener('dblclick', toggleFullscreen);
window.addEventListener('keydown', (e) => { if (e.code === 'F11' || (e.code === 'KeyF' && e.altKey)) { e.preventDefault(); toggleFullscreen(); } });
document.getElementById('controls-btn').addEventListener('click', openSettings);
document.getElementById('settings-btn').addEventListener('click', openSettings);
document.getElementById('controls-close').addEventListener('click', () => { stopListening(); document.getElementById('controls').close(); });

if (!crossOriginIsolated) {
  setStatus(window.isSecureContext ? 'This page must be served with cross-origin isolation (COOP/COEP headers).'
    : 'The game only runs from http://localhost or an https address. See README "Online play".', true);
}
if (params.has('online') || params.has('join')) document.getElementById('online-btn').click(); else if (!navigator.gpu) {
  setStatus('WebGPU is not available in this browser. Use a recent Chrome — or join a game hosted on another device.', true);
}

// Testing: ?rom=<url> loads a ROM from the server instead of the file picker.
if (params.get('rom') && !params.has('online')) bootSafely(fetch(params.get('rom')).then(r => r.arrayBuffer()));
else (async () => {
  const bundled = await loadBundledRom();
  if (bundled && (params.has('autoplay') || params.has('autostart'))) { bootSafely(Promise.resolve(bundled)); return null; }
  return bundled ? { rom: bundled, bundled: true } : { rom: await loadStoredRom() };
})().then((found) => {
  if (!found || !found.rom) return;
  const stored = found.rom;
  const play = document.getElementById('play');
  const forget = document.getElementById('forget');
  play.classList.remove('hide');
  if (!found.bundled) forget.classList.remove('hide');
  play.addEventListener('click', () => bootSafely(Promise.resolve(stored)));
  forget.addEventListener('click', () => { forgetRom(); play.classList.add('hide'); forget.classList.add('hide'); });
});
