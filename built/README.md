# NBA Live 2000 (N64): Recompiled, work in progress

Static recompilation of NBA Live 2000 (USA, N64) with N64Recomp.
No game data is included. You need your own ROM:
`NBA Live 2000 (USA) (En,Fr,De,Es).z64`, sha1 `4ba671a132125bcaa6552542b7fc2c7f6dc56a0e`.

## Status

Playable in the browser (WebAssembly + WebGPU): boots, intro, title, menus,
team setup and full games (tested Knicks vs Spurs) with graphics, sound,
keyboard/gamepad input and Controller Pak saves.

| Step | State |
|---|---|
| ROM layout, RefPack overlays, 3,909 functions recompiled | done |
| libultra identified (123 functions), runtime glue, overlay hook | done |
| WebAssembly build of game + N64ModernRuntime | done |
| F3DEX2/RDP renderer (C++ front end, WebGPU back end) | done |
| Audio microcode recompiled (RSPRecomp) + WebAudio output | done |
| Keyboard + Gamepad input | done |
| Controller Pak (real .mpk layout, stored in IndexedDB) | done (saving not yet tested end to end) |
| ROM picker, ROM remembered on the device | done |
| PC-style keyboard controls | done |
| Online play (lockstep, up to 4 players, browser to browser) | done |
| Rumble Pak | not implemented |
| Real-hardware performance testing (e.g. Chromebook) | not done here |

## Playing it

The `web/www` folder (or `nba-live-2000-web.zip`) is a static site. Host it on
any HTTPS static host (GitHub Pages, Netlify, Cloudflare Pages...) or a local
server, open it in Chrome, and pick your own NBA Live 2000 (USA) ROM
(.z64/.n64/.v64). The ROM stays in the browser; it is never uploaded.

- Needs Chrome/Edge with WebGPU and cross-origin isolation (for WebAssembly
  threads). `coi-sw.js` adds the COOP/COEP headers on hosts that can't
  (the page reloads itself once the first time).
- Opening `index.html` directly from disk (file://) does not work.
- Local test server: `node web/serve.mjs web/www 8080` (sends the headers).
- Sound starts after your first key press or click.

Controls & settings (button on the start screen, or the gamepad icon at the top) are saved
in the browser:

- **Presets:** *Classic PC (NBA Live 2000)*: arrows move, A pass, S shoot, D crossover/steal,
  F spin, E pick, Space turbo, Q direct pass, W direct shoot/fake, Tab quick menu, Enter/Esc pause.
  *Modern NBA Live*: WASD move, Shift sprint, J pass, K shoot, L steal/crossover, I spin/post,
  U direct pass, O fake/direct shot, H pick, arrows for menus. On a gamepad it uses A pass, X shoot,
  B steal, Y spin/post, RT sprint, RB direct pass, LT fake, LB pick. *N64 keyboard*: WASD or arrows move, C or Space pass (A), V shoot (B), X = Z, Enter = Start, Q/E = L/R, I/J/K/L = C buttons, T/F/G/H = D-pad. *Simple*: arrows + Z/X/C.
- **Rebinding:** click any key or gamepad button in the list and press the new one.
- **Turbo:** hold or toggle.
- **Slower menu scrolling:** a quick tap moves one menu item. Holding a key moves continuously after a short pause.
- **Widescreen (16:9):** the 3D court and crowd extend to the sides; 2D menus stay 4:3 in the
  middle. The game doesn't draw objects it thinks are off screen, so players can pop in at
  the very edges.

- **Keyboard map:** the settings screen draws a keyboard with each key colored by what it does, updated live.
- **Extra ad boards:** the images listed in `boards/boards.json` (included: `504-games.png`,
  `stevie-g-123.png`) are added to the rotating ad boards along the sideline and scorer's
  table. None of the game's own ads are removed: the boards cycle through the game's 6 ads
  and then the extra ones. Any image works; it is fitted into the board's 80 x 24 space.
  The game is untouched: the renderer builds each board picture from the game's ad strip
  plus the extra images, following the game's own scroll position.

Extra gamepads on the same computer are controllers 2-4.

The book button at the top opens the original N64 instruction manual (archive.org).
Double-click the game or use the fullscreen button for fullscreen (centered, scaled to fit).

Testing shortcut: `node split-rom.mjs "your rom.z64"` splits the ROM into parts under 10 MB in
`www/rom/` (or `rom/` next to `index.html` in the web zip). The page then loads it
automatically, so the Play button is ready right away; add `?autoplay` to the address to
start the game directly. Keep those files private; don't put them on a public site.

URL options: `?scale=N` internal resolution multiplier (default 2),
`?stats` show fps, `?debug=shade|tex|flat` shader debug views.

## Online play

Online play runs in the browser; nothing to install or run. Each player runs the game in
Chrome on their own device, and the browsers connect directly to each other (WebRTC). Only
controller input and chat go over the network; there is no video streaming. Each player
needs their own ROM.

1. Everyone opens the game page and clicks **Online play**.
2. The host clicks **Host a game** and shares the 6-character room code (or the invite link).
3. The others click **Join a game** and type the code. Up to 4 players.
4. The host clicks **Start game**. The room chat works in the lobby and during the game.

The names you enter appear in the game itself instead of "PLAYER 1"–"PLAYER 4" (for example
in User Setup). A small hook in the game's text routine (`func_80019020`, see
`nba.recomp.toml` and `runtime_glue/nba_libultra_extra.cpp`) swaps the text; every player
gets the same names, so the games stay identical.

Room codes are matched through the free public PeerJS server (0.peerjs.com), which only
introduces the browsers to each other; PeerJS's free relay is used if a direct connection
isn't possible. If that server can't be reached, use **manual codes** instead: the host
makes an invite code (about 120 characters), the player answers with a reply code, with no
server involved at all. `peerjs.min.js` is PeerJS 1.5.5 (MIT license, `peerjs-LICENSE.txt`).

How it stays in sync: in online mode the runtime is fully deterministic (see
`N64ModernRuntime/ultramodern/src/lockstep.cpp`). Time (`osGetCount`, timers) is virtual and
advances with the game's own work; VI/audio/timer interrupts are generated on game threads
at deterministic points; RSP/RDP tasks run as soon as they are submitted; the audio FIFO
drains by virtual time. Each VI frame the game waits until every player's input for that
frame is known. Inputs are sent a few frames ahead (the *input delay*, chosen from ping or
set by the host), so on a good connection nobody waits. All copies run the same code on
the same inputs, so everyone sees the same controller/team select screen, cutscene skips,
replays and results. Every second the games compare a memory fingerprint; a mismatch
shows **DESYNC**. If a player leaves, their controller goes idle for everyone at the same
frame. Online games start from power-on with a blank Controller Pak kept in memory (not saved).

`server.mjs` is only an optional local web server (`node server.mjs 8080`) for testing on a
computer; it is not needed for online play.

## ROM layout

| Section | ROM | VRAM | Size | Notes |
|---|---|---|---|---|
| boot | 0x1000 | 0x80000400 | 0xC6C0 | libultra + loader; RefPack decompressor at 0x800014B0 |
| main | 0xD6D0 | 0x80011C70 | 0x12C420 | "OVLN" header at 0xD6C0, uncompressed, entry 0x80011CF0 |
| ovlA1 | 0x139AF0 (packed) | 0x8013E090 | 0x4E200 | slot A |
| ovlA2 | 0x157480 (packed) | 0x8013E090 | 0x41920 | slot A |
| ovlB1 | 0x176890 (packed) | 0x8018C290 | 0x1F360 | slot B |
| ovlB2 | 0x183C50 (packed) | 0x8018C290 | 0x150B0 | slot B |

Overlays are EA RefPack (magic `10 FB`). `make_decompressed_rom.py` appends them,
unpacked, at ROM 0x1000000+, and N64Recomp reads that ROM.

Graphics microcode: F3DEX2 2.08 (xbus + fifo), supported by RT64.

## Rebuild

```
python3 make_decompressed_rom.py "NBA Live 2000 (USA).z64"
mkdir -p RecompiledFuncs
N64Recomp nba.recomp.toml
```

`recomp_loop.py` re-runs N64Recomp and adds each function that fails to
`[patches].ignored`, logging it to `failed_funcs.txt`.

## Ignored functions

Now only four fragments of the exception handler. Earlier, before naming:

All of these are low-level libultra code that uses cop0 registers, `cache`
instructions, or the exception vector: the interrupt handler, cache
invalidate/writeback, and the count/compare timer. N64ModernRuntime supplies
its own versions, so each must be renamed to its libultra name (for example
`osInvalDCache`) so calls go to the runtime.

## Runtime notes

- The runtime should load `nbalive2000.decompressed.z64` as its ROM: it's the
  original ROM plus unpacked overlays, so the game's own reads still work.
- `func_800140B0` is the game's OVLN loader. A hook at 0x80014304 calls
  `nba_on_ovln_loaded`, which maps the packed overlay to its decompressed copy
  and calls `unload_overlays` / `load_overlays`.
- The runtime does not register code on DMA. The main code (OVLN at 0xD6C0,
  fixed address 0x80011C70) is registered at startup by the launcher.
- N64ModernRuntime's `osPfs*` functions always return "no pak". The game
  should still boot and play; saving needs a virtual Controller Pak.

## WebAssembly build (`web/`)

`web/build.sh node` builds `web/out/nba_node.js` + `.wasm` (about 4 MB) with
Emscripten. Run headless:

```
node web/out/nba_node.js nbalive2000.decompressed.z64 60
```

It prints frames, graphics/audio tasks and per-frame draw counts every second.
Current result: steady 60 fps, about 900-1,500 triangles per frame (the
attract-mode demo), 60 audio tasks per second, 60+ seconds without errors.

`web/nba_main.cpp` replaces librecomp's `recomp.cpp` (which depends on the mod
system and its native JIT). Renderer, audio and input are headless stubs for now.

### Fixes needed to get here

- `patches/N64ModernRuntime-web.patch`: a browser `WindowHandle`;
  `osYieldThread` implemented (it was `assert(false)`); optional message tracing.
- `patches/N64Recomp-mips-div.patch`: division by zero follows the VR4300
  (no trap). The game divides by zero on early frames; on hardware that's harmless.
- Two functions split wrongly by splat (0x80001080, 0x80001204) merged.
- Idle-thread loops (0x80000954, 0x800009CC) hand control to the runtime.
- Interrupt preemption emulation: `trace_mode = true` puts a check at every
  function entry (`include/trace.h`). Every 2,048 calls it delivers pending
  timer/VI/RSP events and switches to any higher-priority thread they woke.
  The game busy-waits in several places and relies on interrupts to break in.
- C++ exceptions (`-fwasm-exceptions`): the runtime uses them to end threads.
- The main code is registered at startup (the runtime doesn't track DMAs).

## Renderer (web/gfx, web/www/renderer.js)

- `web/gfx/f3dex2.cpp` walks F3DEX2 display lists: matrices (incl.
  gSPForceMatrix), lighting, fog, culling, TMEM loads (LOADBLOCK/LOADTILE/
  LOADTLUT with odd-row swizzle and split 32-bit layout), all texture formats,
  texture/fill rectangles, depth clears, render modes. Output: triangles, draw
  commands and render states in shared memory (`gfx_frame.h`).
- `web/www/renderer.js` draws them with WebGPU. One WGSL shader implements the
  N64 color combiner (1 and 2 cycle) generically, plus wrap/clamp/mirror and
  bilinear filtering per tile.
- The framebuffer size comes from VI registers (the game renders 512x434).
- A frame is everything drawn into one framebuffer; it is shown when the game moves on
  to the next framebuffer or the VI starts displaying it (not on every VI, which could
  show half-drawn menus).
- Texture cache: decoded textures are keyed by content and by the raw TMEM bytes, so a
  reload of known data skips decoding. Textures whose wrap mask is wider than the data
  in TMEM are decoded only as far as the data goes. (Before this, such loads pulled in
  unrelated TMEM bytes, looked new every frame, filled the cache every ~25 frames and
  caused white/wrong textures on menus, pause screens and recaps, and slowdowns in
  replays and crowded scenes.) The cache is only emptied between frames, frames carry a
  cache generation, and the browser never draws a frame with stale texture ids.
- Render state is rebuilt only when a display-list command changed it, and the WebGPU
  pass only rebinds what differs from the previous draw.

## Audio

The game's audio microcode (Nintendo aspMain at ROM 0xB6E0, 0xC60 bytes, jump
table at 0xD100) is recompiled by RSPRecomp (`rsp/aspMain.toml`). Samples go
to a ring buffer read by an AudioWorklet (`web/www/audio-worklet.js`).
`osAiGetStatus` / `osAiSetNextBuffer` emulate the AI FIFO so the game paces
itself like on hardware; when the browser isn't playing audio yet, a clock in
the launcher drains the buffer in real time.

## Build

```
python3 make_decompressed_rom.py "NBA Live 2000 (USA).z64"
N64Recomp nba.recomp.toml           # with patches/N64Recomp-mips-div.patch applied
web/build.sh web                     # Emscripten; N64ModernRuntime with patches/N64ModernRuntime-web.patch
```
`web/build.sh node` builds a headless Node version for testing
(`node web/out/nba_node.js nbalive2000.decompressed.z64 30`).

## Known issues / next steps

- Rumble Pak not implemented; the game asks for it but works without.
- Controller Pak saving is implemented but not yet tested through the game's
  save menus.
- Draws to off-screen color images (render-to-texture effects) are skipped.
- Not yet tested on real GPUs; performance tuning may be needed on low-end
  devices (try `?scale=1`).
- Keyboard: the PC layout's crossover/spin/pick keys go to C-down/C-up/C-right; the
  N64 manual scan available was unclear about which C button does which.
- Online play needs every player to have the same ROM (the page only accepts the USA ROM).

Code from the ROM is never redistributed: the generated C (`RecompiledFuncs/`)
and the decompressed ROM are built locally from your own dump.

## Function boundary fixes

splat split two boot functions after their stack setup (0x80001080 and
0x80001204), which produced C that returns with a corrupted stack pointer.
`fix_split_functions.py` finds functions that fall through into the next one;
after review, only those two were real splits and were merged by hand.
