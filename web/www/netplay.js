// Online play: lockstep over WebSocket.
//
// Every player runs the game on their own device. Each VI frame, every player's controller
// state is sent (tagged with the frame number it applies to, a few frames ahead) through
// the server to everyone else. The game advances frame N only when all inputs for frame N
// are known, and the runtime is fully deterministic in this mode, so all copies of the game
// stay identical: everyone sees the same controller select screen, cutscene skips, replays
// and results. A memory fingerprint is compared every second to catch any desync.

const params = new URLSearchParams(location.search);

export function serverUrl() {
  if (params.get('server')) return params.get('server');
  return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws';
}

export class Lobby {
  constructor(url = serverUrl()) {
    this.url = url;
    this.handlers = {};
    this.rtt = 0;
    this.rtts = [];
  }
  on(t, fn) { (this.handlers[t] ||= []).push(fn); return this; }
  emit(t, m) { for (const fn of this.handlers[t] || []) fn(m); }
  connect() {
    return new Promise((res, rej) => {
      const ws = new WebSocket(this.url);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      const fail = () => rej(new Error('Could not reach the game server (' + this.url + '). Start it with "node server.mjs".'));
      const timer = setTimeout(() => { ws.close(); fail(); }, 6000);
      ws.onopen = () => { clearTimeout(timer); res(); };
      ws.onerror = () => { clearTimeout(timer); fail(); };
      ws.onclose = () => this.emit('disconnect', {});
      ws.onmessage = (e) => {
        if (typeof e.data !== 'string') { this.emit('binary', e.data); return; }
        let m;
        try { m = JSON.parse(e.data); } catch { return; }
        if (m.t === 'pong') {
          this.rtts.push(performance.now() - m.ts);
          if (this.rtts.length > 5) this.rtts.shift();
          this.rtt = Math.min(...this.rtts);
          this.send({ t: 'rtt', rtt: this.rtt });
        }
        this.emit(m.t, m);
      };
      const ping = () => this.send({ t: 'ping', ts: performance.now() });
      this.pinger = setInterval(ping, 1000);
      setTimeout(ping, 50);
    });
  }
  send(obj) { if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(obj)); }
  sendBinary(buf) { if (this.ws && this.ws.readyState === 1) this.ws.send(buf); }
  close() { clearInterval(this.pinger); try { this.ws.close(); } catch {} }
}

// Layout of NetShared in web/nba_main.cpp (uint32 words from nba_net_info()).
const W = { mask: 0, local: 1, delay: 2, cur: 3, have: 4, ring: 8, hashFrame: 8 + 1024, hashLo: 8 + 1025, hashHi: 8 + 1026,
            stall: 8 + 1027, wait: 8 + 1028, fast: 8 + 1029, departed: 8 + 1030, departedLast: 8 + 1031 };

function packInput(s) {
  const q = (v) => Math.max(-80, Math.min(80, Math.round(v * 80))) & 0xFF;
  return ((s.buttons & 0xFFFF) | (q(s.x) << 16) | (q(s.y) << 24)) >>> 0;
}

// Runs during a session: feeds local input in, receives remote input, checks sync.
export class LockstepSession {
  constructor({ lobby, module, input, start, port, onStatus }) {
    this.lobby = lobby;
    this.module = module;
    this.input = input;
    this.port = port;
    this.mask = start.mask;
    this.delay = start.delay;
    this.players = start.players;
    this.onStatus = onStatus || (() => {});
    this.base = module._nba_net_info() >> 2;
    this.u32 = () => this.module.HEAPU32; // re-read: the view can change if memory grows
    this.sent = this.delay;               // frames 1..delay are empty for everyone
    this.myHashes = new Map();
    this.desync = false;
    this.packet = new ArrayBuffer(10);
    this.view = new DataView(this.packet);

    lobby.on('binary', (buf) => this.receive(buf));
    lobby.on('hash', (m) => this.compareHash(m));
    lobby.on('left', (m) => this.playerLeft(m));
    // Pump as often as the browser allows; the game thread waits on us otherwise.
    this.timer = setInterval(() => this.pump(), 2);
    const raf = () => { this.pump(); if (!this.stopped) requestAnimationFrame(raf); };
    requestAnimationFrame(raf);
    this.input.onChange = () => this.pump();
  }

  // Send our input for every frame up to (current frame + delay).
  pump() {
    const H = this.u32();
    const cur = Atomics.load(H, this.base + W.cur);
    const target = cur + this.delay;
    if (this.sent >= target) { this.checkHash(H); return; }
    const value = packInput(this.input.readLocal());
    while (this.sent < target) {
      const f = ++this.sent;
      H[this.base + W.ring + this.port * 256 + (f & 255)] = value;
      Atomics.store(H, this.base + W.have + this.port, f);
      this.view.setUint8(0, 1);
      this.view.setUint8(1, this.port);
      this.view.setUint32(2, f, true);
      this.view.setUint32(6, value, true);
      this.lobby.sendBinary(this.packet.slice(0));
    }
    this.checkHash(H);
  }

  receive(buf) {
    const v = new DataView(buf);
    if (v.byteLength < 10 || v.getUint8(0) !== 1) return;
    const port = v.getUint8(1), f = v.getUint32(2, true), value = v.getUint32(6, true);
    if (port > 3 || port === this.port) return;
    const H = this.u32();
    H[this.base + W.ring + port * 256 + (f & 255)] = value;
    Atomics.store(H, this.base + W.have + port, f);
  }

  playerLeft(m) {
    if (!(this.mask & (1 << m.port))) return;
    const H = this.u32();
    // Everyone stops using this player's input after the same frame: the last one relayed.
    H[this.base + W.departedLast + m.port] = Atomics.load(H, this.base + W.have + m.port);
    Atomics.or(H, this.base + W.departed, 1 << m.port);
    this.onStatus(`${m.name} left — their controller is now idle.`);
  }

  checkHash(H) {
    const f = Atomics.load(H, this.base + W.hashFrame);
    if (!f || f === this.lastHashFrame) return;
    this.lastHashFrame = f;
    const h = (H[this.base + W.hashHi] >>> 0).toString(16).padStart(8, '0') + (H[this.base + W.hashLo] >>> 0).toString(16).padStart(8, '0');
    this.myHashes.set(f, h);
    if (this.myHashes.size > 30) this.myHashes.delete(this.myHashes.keys().next().value);
    this.lobby.send({ t: 'hash', f, h });
    const pending = this.pendingHashes || [];
    this.pendingHashes = [];
    for (const m of pending) this.compareHash(m);
  }

  compareHash(m) {
    const mine = this.myHashes.get(m.f);
    if (!mine) { (this.pendingHashes ||= []).push(m); if (this.pendingHashes.length > 60) this.pendingHashes.shift(); return; }
    if (mine !== m.h && !this.desync) {
      this.desync = true;
      this.onStatus('Desync detected: the games no longer match. Restart the online game.');
    }
  }

  // Shown in the overlay: are we waiting on someone?
  waitingMs() { return Atomics.load(this.u32(), this.base + W.wait); }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
  }
}

// ---------------------------------------------------------------------------
// Direct play: browser to browser over WebRTC, no server.
// The host invites each player with a code; the player answers with a reply code.
// The host's browser relays inputs between guests (star), so every guest only needs
// a connection to the host. Same events and methods as Lobby, so LockstepSession
// works on either.
// ---------------------------------------------------------------------------
const RTC = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }] };

// Short codes. A data-channel-only SDP has just a few parts that matter: the ICE username
// and password, the DTLS certificate fingerprint and the network candidates. Those go into
// a small binary blob (base64url); the other side rebuilds a standard SDP from it.
// Typical code: 80-140 characters.
const b64 = (bytes) => { let s = ''; for (const x of bytes) s += String.fromCharCode(x); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const unb64 = (str) => { const c = str.trim().replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/'); const bin = atob(c + '==='.slice((c.length + 3) % 4)); return Uint8Array.from(bin, (ch) => ch.charCodeAt(0)); };

function parseSdp(sdp) {
  const get = (k) => (sdp.match(new RegExp('^a=' + k + ':(.*)$', 'm')) || [])[1]?.trim();
  const fp = get('fingerprint').split(' ')[1].split(':').map((h) => parseInt(h, 16));
  const cands = [];
  for (const m of sdp.matchAll(/^a=candidate:\S+ 1 udp \d+ (\S+) (\d+) typ (host|srflx)/gm)) cands.push({ addr: m[1], port: +m[2], type: m[3] });
  return { ufrag: get('ice-ufrag'), pwd: get('ice-pwd'), fp, cands };
}

// kind: 0 = invite (offer), 1 = reply (answer). slot = controller port. name = short player name.
async function packCode(kind, slot, name, sdp) {
  const s = parseSdp(sdp);
  const enc = new TextEncoder();
  const out = [];
  const str = (v) => { const b = enc.encode(v).slice(0, 63); out.push(b.length, ...b); };
  out.push((kind << 7) | (slot & 3));
  str(name || '');
  str(s.ufrag); str(s.pwd);
  out.push(...s.fp);
  // Prefer one LAN candidate and one internet (srflx) candidate per address family.
  const pick = [];
  for (const c of s.cands) {
    if (pick.length >= 4) break;
    if (pick.some((p) => p.addr === c.addr && p.port === c.port)) continue;
    pick.push(c);
  }
  out.push(pick.length);
  for (const c of pick) {
    const port = [c.port >> 8, c.port & 255];
    const srflx = c.type === 'srflx' ? 0x80 : 0;
    let m;
    if ((m = c.addr.match(/^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})\.local$/i))) {
      const hex = m.slice(1).join('');
      out.push(srflx | 1, ...port, ...hex.match(/../g).map((h) => parseInt(h, 16)));
    } else if ((m = c.addr.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/))) {
      out.push(srflx | 2, ...port, +m[1], +m[2], +m[3], +m[4]);
    } else {
      out.push(srflx | 3, ...port); str(c.addr);
    }
  }
  return b64(out);
}

async function unpackCode(code) {
  let bytes;
  try { bytes = unb64(code); } catch { throw new Error("That code isn't complete. Copy it again."); }
  let i = 0;
  const dec = new TextDecoder();
  const need = (n) => { if (i + n > bytes.length) throw new Error("That code isn't complete. Copy it again."); };
  const str = () => { need(1); const n = bytes[i++]; need(n); const v = dec.decode(bytes.subarray(i, i + n)); i += n; return v; };
  need(1);
  const head = bytes[i++];
  const kind = head >> 7, slot = head & 3;
  const name = str(), ufrag = str(), pwd = str();
  need(33);
  const fp = [...bytes.subarray(i, i + 32)].map((x) => x.toString(16).padStart(2, '0').toUpperCase()).join(':'); i += 32;
  const n = bytes[i++];
  const cands = [];
  for (let k = 0; k < n; k++) {
    need(3);
    const typ = bytes[i++], port = (bytes[i] << 8) | bytes[i + 1]; i += 2;
    let addr;
    if ((typ & 3) === 1) { need(16); const h = [...bytes.subarray(i, i + 16)].map((x) => x.toString(16).padStart(2, '0')).join(''); i += 16;
      addr = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}.local`; }
    else if ((typ & 3) === 2) { need(4); addr = [...bytes.subarray(i, i + 4)].join('.'); i += 4; }
    else addr = str();
    const srflx = typ & 0x80;
    cands.push(`a=candidate:${k + 1} 1 udp ${srflx ? 1686052607 - k : 2122260223 - k} ${addr} ${port} typ ${srflx ? 'srflx raddr 0.0.0.0 rport 0' : 'host'} generation 0`);
  }
  const sdp = ['v=0', `o=- ${Date.now()} 2 IN IP4 127.0.0.1`, 's=-', 't=0 0', 'a=group:BUNDLE 0', 'a=msid-semantic: WMS',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0', ...cands,
    `a=ice-ufrag:${ufrag}`, `a=ice-pwd:${pwd}`, `a=fingerprint:sha-256 ${fp}`,
    `a=setup:${kind === 0 ? 'actpass' : 'active'}`, 'a=mid:0', 'a=sctp-port:5000', 'a=max-message-size:262144', ''].join('\r\n');
  return { kind, slot, name, sdp };
}
function gathered(pc) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((res) => {
    const check = () => { if (pc.iceGatheringState === 'complete') res(); };
    pc.addEventListener('icegatheringstatechange', check);
    setTimeout(res, 3000); // use the candidates found so far
  });
}

class Emitter {
  constructor() { this.handlers = {}; }
  on(t, fn) { (this.handlers[t] ||= []).push(fn); return this; }
  emit(t, m) { for (const fn of this.handlers[t] || []) fn(m); }
}

// Data from PeerJS "raw" connections can arrive as ArrayBuffer, typed array or Blob.
async function asData(d) {
  if (typeof d === 'string' || d instanceof ArrayBuffer) return d;
  if (ArrayBuffer.isView(d)) return d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength);
  if (d instanceof Blob) return d.arrayBuffer();
  return d;
}

const ROOM_PREFIX = 'nbalive2000-room-';
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newRoomCode = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => CODE_CHARS[b % 32]).join('');
const PEER_OPTS = { debug: 0 }; // PeerJS public server (0.peerjs.com) + its STUN/TURN servers
const peerLib = () => { if (!window.Peer) throw new Error('Online play library failed to load.'); return window.Peer; };

// The host. Players connect to it either with the 6-character room code (matched through the
// free PeerJS server) or with manual invite/reply codes (no server at all). The host passes
// inputs, chat and sync checks between the other players.
export class DirectHost extends Emitter {
  constructor(name) {
    super();
    this.name = name;
    this.peers = new Map(); // port -> { link, name, rtt, rtts, open }
    this.rtt = 0;
    this.started = false;
    this.pinger = setInterval(() => this.ping(), 1000);
  }

  // Room code via PeerJS. Resolves with the code.
  openRoom() {
    const Peer = peerLib();
    return new Promise((resolve, reject) => {
      const tryCode = (attempt) => {
        const code = newRoomCode();
        const peer = new Peer(ROOM_PREFIX + code, PEER_OPTS);
        peer.on('open', () => { this.peer = peer; this.code = code; resolve(code); });
        peer.on('error', (e) => {
          if (e.type === 'unavailable-id' && attempt < 5) { peer.destroy(); tryCode(attempt + 1); return; }
          if (!this.peer) reject(new Error("Couldn't reach the free matchmaking server. Use manual codes instead."));
          else console.warn('peerjs', e);
        });
        peer.on('disconnected', () => { try { peer.reconnect(); } catch {} }); // keep the code alive for late joiners
        peer.on('connection', (conn) => this.incoming(conn));
      };
      tryCode(0);
    });
  }

  incoming(conn) {
    const port = this.freePort();
    if (port < 0 || this.started) { conn.on('open', () => { conn.send(JSON.stringify({ t: 'refused', why: port < 0 ? 'The game is full.' : 'The game already started.' })); setTimeout(() => conn.close(), 500); }); return; }
    const name = String(conn.metadata?.name || `Player ${port + 1}`).slice(0, 20);
    const link = { send: (d) => conn.send(d), close: () => conn.close() };
    const peer = this.addPeer(port, link, name);
    conn.on('open', () => { link.send(JSON.stringify({ t: 'welcome', port, host: this.name })); this.linkOpen(port); });
    conn.on('data', async (d) => this.fromGuest(port, await asData(d)));
    conn.on('close', () => this.drop(port));
    conn.on('error', () => this.drop(port));
    return peer;
  }

  players() {
    const list = [{ port: 0, name: this.name, host: true, rtt: 0 }];
    for (const [port, p] of this.peers) if (p.open) list.push({ port, name: p.name, host: false, rtt: Math.round(p.rtt) });
    return list.sort((a, b) => a.port - b.port);
  }
  freePort() { for (let p = 1; p <= 3; p++) if (!this.peers.has(p)) return p; return -1; }
  addPeer(port, link, name) {
    const peer = { link, name, rtt: 0, rtts: [], open: false };
    this.peers.set(port, peer);
    return peer;
  }
  linkOpen(port) {
    const p = this.peers.get(port);
    if (!p) return;
    p.open = true;
    this.emit('chat', { from: '', text: `${p.name} joined as controller ${port + 1}` });
    this.relay({ t: 'chat', from: '', text: `${p.name} joined as controller ${port + 1}` }, port);
    this.roster();
  }

  // Manual codes (no server): invite -> reply.
  async invite() {
    const port = this.freePort();
    if (port < 0) throw new Error('The game is full (4 players).');
    const pc = new RTCPeerConnection(RTC);
    const ch = pc.createDataChannel('net', { ordered: true });
    ch.binaryType = 'arraybuffer';
    const peer = this.addPeer(port, { send: (d) => ch.send(d), close: () => { try { pc.close(); } catch {} } }, `Player ${port + 1}`);
    peer.pc = pc;
    ch.onopen = () => this.linkOpen(port);
    ch.onclose = () => this.drop(port);
    ch.onmessage = (e) => this.fromGuest(port, e.data);
    pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed' || pc.connectionState === 'closed') this.drop(port); };
    await pc.setLocalDescription(await pc.createOffer());
    await gathered(pc);
    return { port, code: await packCode(0, port, this.name, pc.localDescription.sdp) };
  }

  async accept(port, replyCode) {
    const peer = this.peers.get(port);
    if (!peer || !peer.pc) throw new Error('Make an invite code first.');
    const m = await unpackCode(replyCode);
    if (m.kind !== 1) throw new Error("That's an invite code. Paste the reply code from the other player.");
    if (m.slot !== port) throw new Error('That reply is for a different invite.');
    peer.name = String(m.name || peer.name).slice(0, 20);
    await peer.pc.setRemoteDescription({ type: 'answer', sdp: m.sdp });
  }

  cancel(port) { const p = this.peers.get(port); if (p && !p.open) { p.link.close(); this.peers.delete(port); } }

  fromGuest(port, data) {
    const peer = this.peers.get(port);
    if (!peer) return;
    if (typeof data !== 'string') { // input: use it and pass it on to the other guests
      this.emit('binary', data);
      for (const [p, q] of this.peers) if (p !== port && q.open) q.link.send(data);
      return;
    }
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (m.t === 'ping') peer.link.send(JSON.stringify({ t: 'pong', ts: m.ts }));
    else if (m.t === 'pong') { peer.rtts.push(performance.now() - m.ts); if (peer.rtts.length > 5) peer.rtts.shift(); peer.rtt = Math.min(...peer.rtts); }
    else if (m.t === 'hash') { const msg = { t: 'hash', port, f: m.f, h: m.h }; this.emit('hash', msg); this.relay(msg, port); }
    else if (m.t === 'chat') { const msg = { t: 'chat', from: peer.name, port, text: String(m.text || '').slice(0, 200) }; this.emit('chat', msg); this.relay(msg, port); }
  }

  relay(obj, except) {
    const s = JSON.stringify(obj);
    for (const [p, q] of this.peers) if (p !== except && q.open) q.link.send(s);
  }
  send(obj) {
    if (obj.t === 'hash') this.relay({ ...obj, port: 0 });
    else if (obj.t === 'chat') { const msg = { t: 'chat', from: this.name, port: 0, text: String(obj.text || '').slice(0, 200) }; this.emit('chat', msg); this.relay(msg); }
  }
  sendBinary(buf) { for (const q of this.peers.values()) if (q.open) q.link.send(buf); }
  ping() {
    for (const q of this.peers.values()) if (q.open) q.link.send(JSON.stringify({ t: 'ping', ts: performance.now() }));
    this.rtt = Math.max(0, ...[...this.peers.values()].filter((q) => q.open).map((q) => q.rtt));
  }
  roster() { const players = this.players(); this.relay({ t: 'players', players }); this.emit('players', { players }); }

  drop(port) {
    const peer = this.peers.get(port);
    if (!peer) return;
    this.peers.delete(port);
    try { peer.link.close(); } catch {}
    if (!peer.open) return;
    const msg = { t: 'left', port, name: peer.name };
    // Everything this guest sent was already relayed in order, so all players agree on
    // the last frame of input from it.
    this.emit('left', msg);
    this.relay(msg);
    this.roster();
  }

  start(delay) {
    const players = this.players();
    let mask = 0;
    for (const p of players) mask |= 1 << p.port;
    const d = delay > 0 ? Math.min(12, delay) : Math.min(10, Math.max(2, Math.ceil((this.rtt / 2 + 12) / 16.7)));
    const msg = { t: 'start', mask, delay: d, players };
    this.started = true;
    for (const [p, q] of [...this.peers]) if (!q.open) this.cancel(p);
    this.relay(msg);
    this.emit('start', msg);
  }
}

export class DirectGuest extends Emitter {
  constructor(name) { super(); this.name = name; this.rtt = 0; this.rtts = []; this.port = -1; }

  // Join with a 6-character room code (via the PeerJS server).
  joinRoom(code) {
    const Peer = peerLib();
    const clean = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (clean.length !== 6) return Promise.reject(new Error('Room codes have 6 characters.'));
    return new Promise((resolve, reject) => {
      const peer = new Peer(PEER_OPTS);
      this.peer = peer;
      let done = false;
      const fail = (msg) => { if (!done) { done = true; reject(new Error(msg)); } };
      const timer = setTimeout(() => fail("Couldn't connect. Check the code, or use manual codes."), 15000);
      peer.on('error', (e) => fail(e.type === 'peer-unavailable' ? 'No game with that code.' : "Couldn't reach the free matchmaking server. Use manual codes instead."));
      peer.on('open', () => {
        const conn = peer.connect(ROOM_PREFIX + clean, { reliable: true, serialization: 'raw', metadata: { name: this.name } });
        this.link = { send: (d) => conn.send(d), ready: () => conn.open };
        conn.on('open', () => { clearTimeout(timer); done = true; this.opened(); resolve(); });
        conn.on('data', async (d) => this.fromHost(await asData(d)));
        conn.on('close', () => this.emit('disconnect', {}));
        conn.on('error', () => this.emit('disconnect', {}));
      });
    });
  }

  // Manual codes: paste the host's invite, get a reply code to send back.
  async join(inviteCode) {
    const m = await unpackCode(inviteCode);
    if (m.kind !== 0) throw new Error("That's a reply code. Paste the invite code from the host.");
    this.port = m.slot;
    this.hostName = m.name || 'the host';
    const pc = new RTCPeerConnection(RTC);
    this.pc = pc;
    pc.ondatachannel = (e) => {
      const ch = e.channel;
      ch.binaryType = 'arraybuffer';
      this.link = { send: (d) => ch.send(d), ready: () => ch.readyState === 'open' };
      ch.onopen = () => this.opened();
      ch.onclose = () => this.emit('disconnect', {});
      ch.onmessage = (ev) => this.fromHost(ev.data);
    };
    pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') this.emit('disconnect', {}); };
    await pc.setRemoteDescription({ type: 'offer', sdp: m.sdp });
    await pc.setLocalDescription(await pc.createAnswer());
    await gathered(pc);
    return packCode(1, m.slot, this.name, pc.localDescription.sdp);
  }

  opened() {
    this.emit('connected', {});
    this.pinger = setInterval(() => this.sendJson({ t: 'ping', ts: performance.now() }), 1000);
  }
  fromHost(data) {
    if (typeof data !== 'string') { this.emit('binary', data); return; }
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (m.t === 'ping') this.sendJson({ t: 'pong', ts: m.ts });
    else if (m.t === 'pong') { this.rtts.push(performance.now() - m.ts); if (this.rtts.length > 5) this.rtts.shift(); this.rtt = Math.min(...this.rtts); }
    else if (m.t === 'welcome') { this.port = m.port; this.hostName = m.host; this.emit('welcome', m); }
    else if (m.t === 'refused') this.emit('refused', m);
    else this.emit(m.t, m);
  }
  sendJson(obj) { if (this.link && this.link.ready()) this.link.send(JSON.stringify(obj)); }
  send(obj) {
    if (obj.t === 'chat') this.emit('chat', { from: this.name, port: this.port, text: String(obj.text || '').slice(0, 200) });
    this.sendJson(obj);
  }
  sendBinary(buf) { if (this.link && this.link.ready()) this.link.send(buf); }
}
