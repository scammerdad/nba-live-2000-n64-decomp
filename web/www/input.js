// Keyboard + gamepad input with presets and rebinding.
// Bindings are per action (pass, shoot, ...), stored in localStorage, and translated to the
// N64 controller the game reads.

export const N64 = {
  A: 0x8000, B: 0x4000, Z: 0x2000, START: 0x1000,
  DU: 0x0800, DD: 0x0400, DL: 0x0200, DR: 0x0100,
  L: 0x0020, R: 0x0010, CU: 0x0008, CD: 0x0004, CL: 0x0002, CR: 0x0001,
};

// Actions in the order shown in the controls screen.
export const ACTIONS = [
  { id: 'up', label: 'Move up', stick: [0, 1] },
  { id: 'down', label: 'Move down', stick: [0, -1] },
  { id: 'left', label: 'Move left', stick: [-1, 0] },
  { id: 'right', label: 'Move right', stick: [1, 0] },
  { id: 'pass', label: 'Pass / switch player', n64: N64.A },
  { id: 'shoot', label: 'Shoot / jump / block', n64: N64.B },
  { id: 'turbo', label: 'Turbo', n64: N64.CL },
  { id: 'cross', label: 'Crossover / steal', n64: N64.CD },
  { id: 'spin', label: 'Spin / back down', n64: N64.CU },
  { id: 'pick', label: 'Call pick / hand check', n64: N64.CR },
  { id: 'dpass', label: 'Direct pass / switch', n64: N64.R },
  { id: 'dshoot', label: 'Direct shoot / fake / face up', n64: N64.L },
  { id: 'menu', label: 'Quick menu', n64: N64.Z },
  { id: 'pause', label: 'Pause / start', n64: N64.START },
  { id: 'mup', label: 'Menu up', n64: N64.DU },
  { id: 'mdown', label: 'Menu down', n64: N64.DD },
  { id: 'mleft', label: 'Menu left', n64: N64.DL },
  { id: 'mright', label: 'Menu right', n64: N64.DR },
];

// Gamepad buttons (standard mapping) by index, for display.
export const PAD_NAMES = ['A', 'B', 'X', 'Y', 'LB', 'RB', 'LT', 'RT', 'Back', 'Start', 'L-stick', 'R-stick', 'D-up', 'D-down', 'D-left', 'D-right', 'Home'];

export const PRESETS = {
  classic: {
    name: 'Classic PC (NBA Live 2000)',
    keys: { up: ['ArrowUp'], down: ['ArrowDown'], left: ['ArrowLeft'], right: ['ArrowRight'],
      pass: ['KeyA'], shoot: ['KeyS'], turbo: ['Space'], cross: ['KeyD'], spin: ['KeyF'], pick: ['KeyE'],
      dpass: ['KeyQ'], dshoot: ['KeyW'], menu: ['Tab'], pause: ['Enter', 'Escape'], mup: [], mdown: [], mleft: [], mright: [] },
    pad: { pass: [0], shoot: [2], cross: [1], spin: [3], turbo: [7], dpass: [5], dshoot: [4], menu: [6], pick: [8], pause: [9],
      mup: [12], mdown: [13], mleft: [14], mright: [15] },
  },
  modern: {
    name: 'Modern NBA Live',
    // Left hand moves (WASD) and sprints (Shift); right hand plays (J/K/L/I + U/O).
    keys: { up: ['KeyW'], down: ['KeyS'], left: ['KeyA'], right: ['KeyD'],
      pass: ['KeyJ'], shoot: ['KeyK'], turbo: ['ShiftLeft'], cross: ['KeyL'], spin: ['KeyI'], pick: ['KeyH'],
      dpass: ['KeyU'], dshoot: ['KeyO'], menu: ['Tab'], pause: ['Enter', 'Escape'],
      mup: ['ArrowUp'], mdown: ['ArrowDown'], mleft: ['ArrowLeft'], mright: ['ArrowRight'] },
    // A pass, X shoot, B steal/crossover, Y post/spin, RT sprint, RB icon (direct) pass, LT fake/direct shot, LB call pick.
    pad: { pass: [0], shoot: [2], cross: [1], spin: [3], turbo: [7], dpass: [5], dshoot: [6], pick: [4], menu: [8], pause: [9],
      mup: [12], mdown: [13], mleft: [14], mright: [15] },
  },
  n64keys: {
    name: 'N64 keyboard (WASD/arrows, C V X)',
    // Your N64-style layout, with pass/shoot/guard moved one key right (no Z X C):
    // C or Space = A (pass), V = B (shoot), X = Z, Enter = Start, Q/E = L/R,
    // I J K L = C buttons, T F G H = D-pad. WASD and the arrows both move.
    keys: { up: ['KeyW', 'ArrowUp'], down: ['KeyS', 'ArrowDown'], left: ['KeyA', 'ArrowLeft'], right: ['KeyD', 'ArrowRight'],
      pass: ['KeyC', 'Space'], shoot: ['KeyV'], menu: ['KeyX'], pause: ['Enter'],
      dshoot: ['KeyQ'], dpass: ['KeyE'],
      spin: ['KeyI'], cross: ['KeyK'], turbo: ['KeyJ'], pick: ['KeyL'],
      mup: ['KeyT'], mdown: ['KeyG'], mleft: ['KeyF'], mright: ['KeyH'] },
    pad: { pass: [0], shoot: [2], cross: [1], spin: [3], turbo: [7], dpass: [5], dshoot: [4], menu: [6], pick: [8], pause: [9],
      mup: [12], mdown: [13], mleft: [14], mright: [15] },
  },
  simple: {
    name: 'Simple (arrows + Z X C)',
    keys: { up: ['ArrowUp'], down: ['ArrowDown'], left: ['ArrowLeft'], right: ['ArrowRight'],
      pass: ['KeyZ'], shoot: ['KeyX'], turbo: ['ShiftLeft', 'ShiftRight'], cross: ['KeyC'], spin: ['KeyV'], pick: ['KeyB'],
      dpass: ['KeyA'], dshoot: ['KeyS'], menu: ['Tab'], pause: ['Enter', 'Escape'], mup: [], mdown: [], mleft: [], mright: [] },
    pad: { pass: [0], shoot: [2], cross: [1], spin: [3], turbo: [7], dpass: [5], dshoot: [4], menu: [6], pick: [8], pause: [9],
      mup: [12], mdown: [13], mleft: [14], mright: [15] },
  },
};

const STORE = 'nba-controls-v1';

export function keyName(code) {
  if (!code) return '';
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  if (code.startsWith('Arrow')) return { ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→' }[code];
  if (code.startsWith('Numpad')) return 'Num ' + code.slice(6);
  return { ShiftLeft: 'L-Shift', ShiftRight: 'R-Shift', ControlLeft: 'L-Ctrl', ControlRight: 'R-Ctrl', AltLeft: 'L-Alt', AltRight: 'R-Alt',
    Escape: 'Esc', Space: 'Space', Enter: 'Enter', Tab: 'Tab', Backspace: 'Backspace' }[code] || code;
}

export class Controls {
  constructor() {
    this.load();
  }
  load() {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(STORE) || 'null'); } catch {}
    this.preset = saved && PRESETS[saved.preset] ? saved.preset : (saved ? 'custom' : 'classic');
    const base = PRESETS[saved?.basedOn || saved?.preset] || PRESETS.classic;
    this.basedOn = saved?.basedOn || (PRESETS[this.preset] ? this.preset : 'classic');
    this.keys = structuredClone(saved?.keys || base.keys);
    this.pad = structuredClone(saved?.pad || base.pad);
    this.turboToggle = !!saved?.turboToggle;
    this.rebuild();
  }
  save() {
    try { localStorage.setItem(STORE, JSON.stringify({ preset: this.preset, basedOn: this.basedOn, keys: this.keys, pad: this.pad, turboToggle: this.turboToggle })); } catch {}
    this.rebuild();
  }
  usePreset(id) {
    const p = PRESETS[id];
    if (!p) return;
    this.preset = id; this.basedOn = id;
    this.keys = structuredClone(p.keys);
    this.pad = structuredClone(p.pad);
    this.save();
  }
  bindKey(action, code) {
    for (const a of Object.keys(this.keys)) this.keys[a] = (this.keys[a] || []).filter((c) => c !== code); // one action per key
    this.keys[action] = [code];
    this.preset = 'custom';
    this.save();
  }
  bindPad(action, button) {
    for (const a of Object.keys(this.pad)) this.pad[a] = (this.pad[a] || []).filter((b) => b !== button);
    this.pad[action] = [button];
    this.preset = 'custom';
    this.save();
  }
  rebuild() {
    this.keyToAction = new Map();
    for (const [a, codes] of Object.entries(this.keys)) for (const c of codes || []) this.keyToAction.set(c, a);
  }
}

const ACTION_BY_ID = Object.fromEntries(ACTIONS.map((a) => [a.id, a]));

export class Input {
  constructor(module = null) {
    this.module = module;
    this.controls = new Controls();
    this.down = new Set();         // actions held on the keyboard
    this.forced = 0;               // buttons pressed programmatically (testing)
    this.reservedPorts = new Set();
    this.padPorts = new Set();
    this.turboLatched = false;
    this.slowMenus = true;
    this.pressedAt = new Map();    // stick action -> time the key went down
    this.capture = null;           // rebinding: function(code) that takes the next key
    window.addEventListener('keydown', (e) => {
      if (this.capture) { e.preventDefault(); const f = this.capture; this.capture = null; f(e.code); return; }
      if (e.target && /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
      if (document.querySelector('dialog[open]')) return;
      const a = this.controls.keyToAction.get(e.code);
      if (!a) return;
      e.preventDefault();
      if (a === 'turbo' && this.controls.turboToggle && !e.repeat) this.turboLatched = !this.turboLatched;
      if (!this.down.has(a)) this.pressedAt.set(a, performance.now());
      this.down.add(a);
      if (this.onChange) this.onChange();
    });
    window.addEventListener('keyup', (e) => {
      const a = this.controls.keyToAction.get(e.code);
      if (a) { this.down.delete(a); if (this.onChange) this.onChange(); }
    });
    window.addEventListener('blur', () => this.down.clear());
  }

  pads() {
    return [...(navigator.getGamepads ? navigator.getGamepads() : [])].filter((p) => p && p.connected);
  }

  readPad(gp) {
    let buttons = 0, x = 0, y = 0;
    const pressed = (i) => gp.buttons[i] && (gp.buttons[i].pressed || gp.buttons[i].value > 0.5);
    for (const [a, list] of Object.entries(this.controls.pad)) {
      const act = ACTION_BY_ID[a];
      if (!act) continue;
      for (const i of list || []) if (pressed(i)) {
        if (act.n64) buttons |= act.n64;
        if (act.stick) { x += act.stick[0]; y += act.stick[1]; }
      }
    }
    const ax = gp.axes[0] || 0, ay = gp.axes[1] || 0;
    if (Math.hypot(ax, ay) > 0.15) { x = ax; y = -ay; }
    // Right stick = C buttons (as on the N64 pad).
    const rx = gp.axes[2] || 0, ry = gp.axes[3] || 0;
    if (rx > 0.5) buttons |= N64.CR;
    if (rx < -0.5) buttons |= N64.CL;
    if (ry > 0.5) buttons |= N64.CD;
    if (ry < -0.5) buttons |= N64.CU;
    return { buttons, x, y };
  }

  // Player 1: keyboard + first gamepad.
  readLocal() {
    let buttons = this.forced, x = 0, y = 0;
    for (const a of this.down) {
      const act = ACTION_BY_ID[a];
      if (!act) continue;
      if (act.n64 && !(a === 'turbo' && this.controls.turboToggle)) buttons |= act.n64;
      if (act.n64 && /^m(up|down|left|right)$/.test(a)) this.pressedAt.has(a) || this.pressedAt.set(a, performance.now());
      if (act.stick) {
        // Slower menus: a key press pushes the stick briefly (one menu step), lets go, and
        // only holds it continuously once the key has been down a moment. The game's own
        // menu auto-repeat is very fast, so plain holding skipped several items per tap.
        const held = performance.now() - (this.pressedAt.get(a) || 0);
        if (!this.slowMenus || held < 70 || held > 280) { x += act.stick[0]; y += act.stick[1]; }
      }
      if (act.n64 && this.slowMenus && /^m(up|down|left|right)$/.test(a)) {
        const held = performance.now() - (this.pressedAt.get(a) || 0);
        if (held >= 70 && held <= 280) buttons &= ~act.n64;
      }
    }
    if (this.controls.turboToggle && this.turboLatched) buttons |= N64.CL;
    const len = Math.hypot(x, y);
    if (len > 1) { x /= len; y /= len; }
    const pads = this.pads();
    if (pads[0]) {
      const g = this.readPad(pads[0]);
      buttons |= g.buttons;
      if (g.x || g.y) { x = g.x; y = g.y; }
    }
    return { buttons, x, y };
  }

  update() {
    if (!this.module) return;
    const p1 = this.readLocal();
    this.module._nba_set_input(0, p1.buttons, p1.x, p1.y);
    // Extra local gamepads -> controllers 2-4.
    const pads = this.pads();
    const used = new Set();
    let port = 1;
    for (let i = 1; i < pads.length && port < 4; i++) {
      while (port < 4 && this.reservedPorts.has(port)) port++;
      if (port >= 4) break;
      const g = this.readPad(pads[i]);
      this.module._nba_set_input(port, g.buttons, g.x, g.y);
      used.add(port);
      port++;
    }
    for (const p of this.padPorts) if (!used.has(p) && !this.reservedPorts.has(p)) this.module._nba_set_connected(p, 0);
    this.padPorts = used;
  }
}
