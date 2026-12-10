// NBA Live 2000 web server + online play.
//
//   node server.mjs [port] [folder]
//
// Serves the game page with the headers it needs (cross-origin isolation) and runs
// the WebSocket lobby used for online play at /ws. No npm packages required.
//
// Online play is lockstep: each player runs the game on their own device (each needs
// the ROM) and this server relays controller inputs between them. See the Lobby section.
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = +(process.argv[2] || process.env.PORT || 8080);
let ROOT = process.argv[3] || process.env.WWW || path.join(here, 'www');
if (!fs.existsSync(path.join(ROOT, 'index.html')) && fs.existsSync(path.join(here, 'index.html'))) ROOT = here;

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm',
  '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
};

// HTTPS if a certificate is provided (CERT=cert.pem KEY=key.pem, or cert.pem/key.pem next to this file).
const certFile = process.env.CERT || path.join(here, 'cert.pem'), keyFile = process.env.KEY || path.join(here, 'key.pem');
const useTls = fs.existsSync(certFile) && fs.existsSync(keyFile);
const handler = (req, res) => {
  const url = new URL(req.url, 'http://x');
  let file = path.normalize(path.join(ROOT, decodeURIComponent(url.pathname)));
  if (!file.startsWith(path.normalize(ROOT))) { res.writeHead(403).end(); return; }
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404).end('not found'); return; }
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
};
const server = useTls ? https.createServer({ cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) }, handler) : http.createServer(handler);

// ---------------------------------------------------------------------------
// Minimal WebSocket (RFC 6455) — text frames, ping/pong, close.
// ---------------------------------------------------------------------------
class Socket {
  constructor(sock) {
    this.sock = sock;
    this.buf = Buffer.alloc(0);
    this.frag = null;
    this.open = true;
    this.onmessage = () => {};
    this.onbinary = () => {};
    this.onclose = () => {};
    sock.setNoDelay(true); // send small input packets immediately
    sock.on('data', (d) => { this.buf = Buffer.concat([this.buf, d]); this.parse(); });
    sock.on('close', () => this.closed());
    sock.on('error', () => this.closed());
  }
  closed() { if (this.open) { this.open = false; this.onclose(); } }
  parse() {
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0], b1 = this.buf[1];
      let len = b1 & 0x7f, off = 2;
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (this.buf.length < 10) return; len = Number(this.buf.readBigUInt64BE(2)); off = 10; }
      if (len > 1 << 20) { this.sock.destroy(); return; }
      const masked = b1 & 0x80;
      const need = off + (masked ? 4 : 0) + len;
      if (this.buf.length < need) return;
      let payload = this.buf.subarray(off + (masked ? 4 : 0), need);
      if (masked) {
        const mask = this.buf.subarray(off, off + 4);
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      this.buf = this.buf.subarray(need);
      const op = b0 & 0x0f, fin = b0 & 0x80;
      if (op === 8) { this.send(null, 8); this.sock.end(); this.closed(); return; }
      if (op === 9) { this.send(payload, 10); continue; }
      if (op === 10) continue;
      if (op === 1 || op === 2) { this.frag = [payload]; this.fragOp = op; }
      else if (op === 0 && this.frag) this.frag.push(payload);
      if (fin && this.frag) {
        const data = Buffer.concat(this.frag); this.frag = null;
        if (this.fragOp === 2) this.onbinary(data); else this.onmessage(data.toString('utf8'));
      }
    }
  }
  send(data, op = 1) {
    if (!this.open) return;
    const payload = data == null ? Buffer.alloc(0) : Buffer.isBuffer(data) ? data : Buffer.from(data);
    const len = payload.length;
    const head = len < 126 ? Buffer.from([0x80 | op, len])
      : len < 65536 ? Buffer.from([0x80 | op, 126, len >> 8, len & 255])
      : (() => { const h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(len), 2); return h; })();
    try { this.sock.write(Buffer.concat([head, payload])); } catch {}
  }
  json(obj) { this.send(JSON.stringify(obj)); }
}

// ---------------------------------------------------------------------------
// Lobby + lockstep input relay
// ---------------------------------------------------------------------------
// Online play is lockstep, like N64 netplay in emulators: every player runs the game on
// their own device from the same starting point, and the server forwards each player's
// controller input (tagged with a frame number) to everyone else. The game only advances
// a frame once every player's input for that frame has arrived, so all copies stay identical.
const rooms = new Map();   // code -> room
const clients = new Map(); // id -> client
let nextId = 1;

function makeCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (;;) {
    let c = '';
    for (let i = 0; i < 4; i++) c += A[crypto.randomInt(A.length)];
    if (!rooms.has(c)) return c;
  }
}

function roster(room) {
  return [...room.players.values()].map(p => ({ id: p.id, name: p.name, port: p.port, host: p === room.host, rtt: p.rtt, rom: p.rom }))
    .sort((a, b) => a.port - b.port);
}
function broadcast(room, obj, except) {
  const s = JSON.stringify(obj);
  for (const p of room.players.values()) if (p !== except) p.ws.send(s);
}
function broadcastRoster(room) { broadcast(room, { t: 'players', players: roster(room), started: room.started }); }
function publicRooms() {
  return [...rooms.values()].filter(r => !r.private && !r.started).map(r => ({ code: r.code, name: r.name, players: r.players.size }));
}

function leave(c) {
  const room = c.room;
  if (!room) return;
  c.room = null;
  room.players.delete(c.id);
  if (room.players.size === 0) { rooms.delete(room.code); return; }
  if (room.host === c) room.host = room.players.values().next().value; // someone else can start / manage
  // Everyone already got all of this player's input (same ordered connection), so they all
  // agree on the last frame it sent and continue with an empty controller after that.
  broadcast(room, { t: 'left', id: c.id, port: c.port, name: c.name });
  broadcastRoster(room);
}

function onUpgrade(req, sock) {
  const key = req.headers['sec-websocket-key'];
  if (!key || new URL(req.url, 'http://x').pathname !== '/ws') { sock.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
             `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const ws = new Socket(sock);
  const c = { id: nextId++, ws, name: 'Player', room: null, port: -1, rtt: 0, rom: '' };
  clients.set(c.id, c);
  ws.json({ t: 'hello', id: c.id });
  ws.onclose = () => { leave(c); clients.delete(c.id); };
  // Binary = input packets: relay to everyone else in the room, untouched and in order.
  ws.onbinary = (buf) => {
    const room = c.room;
    if (!room || !room.started) return;
    for (const p of room.players.values()) if (p !== c) p.ws.send(buf, 2);
  };
  ws.onmessage = (text) => {
    let m;
    try { m = JSON.parse(text); } catch { return; }
    const room = c.room;
    switch (m.t) {
      case 'ping': ws.json({ t: 'pong', ts: m.ts }); break;
      case 'rtt': c.rtt = Math.round(+m.rtt || 0); if (room && !room.started) broadcastRoster(room); break;
      case 'list': ws.json({ t: 'rooms', rooms: publicRooms() }); break;
      case 'host': {
        leave(c);
        c.name = String(m.name || 'Host').slice(0, 20);
        c.rom = String(m.rom || '');
        const r = { code: makeCode(), name: String(m.room || `${c.name}'s game`).slice(0, 40), host: c, players: new Map(), private: !!m.private, started: false };
        c.port = 0; c.room = r; r.players.set(c.id, c);
        rooms.set(r.code, r);
        ws.json({ t: 'joined', code: r.code, port: 0, name: r.name, host: true });
        broadcastRoster(r);
        break;
      }
      case 'join': {
        const r = rooms.get(String(m.code || '').toUpperCase().trim());
        if (!r) { ws.json({ t: 'error', msg: 'No game with that code.' }); break; }
        if (r.started) { ws.json({ t: 'error', msg: 'That game has already started.' }); break; }
        const used = new Set([...r.players.values()].map(p => p.port));
        let port = -1;
        for (let p = 0; p <= 3; p++) if (!used.has(p)) { port = p; break; }
        if (port < 0) { ws.json({ t: 'error', msg: 'That game is full (4 players).' }); break; }
        leave(c);
        c.name = String(m.name || `Player ${port + 1}`).slice(0, 20);
        c.rom = String(m.rom || '');
        c.port = port; c.room = r; r.players.set(c.id, c);
        ws.json({ t: 'joined', code: r.code, port, name: r.name, host: false });
        broadcastRoster(r);
        break;
      }
      case 'start': {
        if (!room || room.host !== c || room.started) break;
        room.started = true;
        let mask = 0;
        for (const p of room.players.values()) mask |= 1 << p.port;
        const maxRtt = Math.max(0, ...[...room.players.values()].map(p => p.rtt || 0));
        // Input delay: enough frames to cover the slowest player's one-way trip plus a margin.
        const delay = m.delay > 0 ? Math.min(12, m.delay | 0) : Math.min(10, Math.max(2, Math.ceil((maxRtt / 2 + 12) / 16.7)));
        broadcast(room, { t: 'start', mask, delay, players: roster(room) });
        break;
      }
      case 'hash': // desync check: compare memory fingerprints
        if (room) broadcast(room, { t: 'hash', port: c.port, f: m.f, h: m.h }, c);
        break;
      case 'chat':
        if (room) broadcast(room, { t: 'chat', from: c.name, text: String(m.text || '').slice(0, 200) });
        break;
      case 'leave': leave(c); break;
    }
  };
}

server.on('upgrade', onUpgrade);
server.listen(PORT, () => {
  console.log(`NBA Live 2000 is up. Open one of these in Chrome:`);
  const proto = useTls ? 'https' : 'http';
  console.log(`  ${proto}://localhost:${PORT}/`);
  for (const list of Object.values(os.networkInterfaces()))
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) console.log(`  ${proto}://${a.address}:${PORT}/   (other devices on your network)`);
  console.log('Each player needs Chrome and their own copy of the ROM. Browsers only run the game from');
  console.log('localhost or https, so other devices need an https address — see README "Online play".');
});
