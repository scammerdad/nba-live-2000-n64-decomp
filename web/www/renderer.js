// WebGPU back end: draws frames produced by web/gfx/f3dex2.cpp.
// Frame layout: see web/gfx/gfx_frame.h.

const VERTEX_BYTES = 40;
const DRAW_WORDS = 11;       // DrawCmd: kind, first, count, state, pipeline, tex0, tex1, scissor[4]
const STATE_BYTES = 208;     // State: 13 x vec4
const PIPE_BLEND = 1, PIPE_DEPTH_TEST = 2, PIPE_DEPTH_WRITE = 4, PIPE_DECAL = 8, PIPE_ADD = 16;
const DRAW_DEPTH_CLEAR = 1;

const SHADER = /* wgsl */`
struct State {
  cc: vec4<u32>,
  prim: vec4f,
  env: vec4f,
  fog: vec4f,
  blend: vec4f,
  misc: vec4f,
  flags: vec4<u32>,
  tex_ul_shift: array<vec4f, 2>,
  tex_size: array<vec4f, 2>,
  tex_mode: array<vec4<u32>, 2>,
};
@group(0) @binding(0) var<storage, read> states: array<State>;
@group(1) @binding(0) var tex0: texture_2d<f32>;
@group(1) @binding(1) var tex1: texture_2d<f32>;

struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) color: vec4f,
  @location(1) st: vec2f,
  @location(2) @interpolate(flat) state: u32,
};

@vertex fn vs(@location(0) pos: vec4f, @location(1) color: vec4f, @location(2) st: vec2f,
              @builtin(instance_index) inst: u32) -> VOut {
  var o: VOut;
  o.pos = pos;
  o.color = color;
  o.st = st;
  o.state = inst;
  return o;
}

const ST_TWO_CYCLE = 1u; const ST_ALPHA_TEST = 2u; const ST_FOG_BLEND = 4u; const ST_BILINEAR = 8u;
const ST_TEX0 = 16u; const ST_TEX1 = 32u; const ST_NO_COMBINE = 64u; const ST_COPY = 128u;

fn wrap_coord(c: i32, size: i32, clamp_max: i32, do_clamp: u32, mirror: u32) -> i32 {
  var x = c;
  if (do_clamp != 0u) { x = clamp(x, 0, clamp_max); }
  if (mirror != 0u) {
    let p = size * 2;
    var m = ((x % p) + p) % p;
    if (m >= size) { m = p - 1 - m; }
    return m;
  }
  return ((x % size) + size) % size;
}

fn texel(i: u32, x: i32, y: i32, s: State) -> vec4f {
  let size = vec2i(s.tex_size[i].xy);
  let lim = vec2i(s.tex_size[i].zw);
  let m = s.tex_mode[i];
  let xx = wrap_coord(x, size.x, lim.x, m.x, m.z);
  let yy = wrap_coord(y, size.y, lim.y, m.y, m.w);
  if (i == 0u) { return textureLoad(tex0, vec2i(xx, yy), 0); }
  return textureLoad(tex1, vec2i(xx, yy), 0);
}

fn sample_tile(i: u32, st: vec2f, s: State) -> vec4f {
  let us = s.tex_ul_shift[i];
  let c = st * us.zw - us.xy;
  if ((s.flags.x & ST_BILINEAR) != 0u) {
    // N64 bilinear filtering has no half-texel offset: it blends texel floor(c) with the next
    // one. Games rely on this (e.g. banners drawn in strips load one extra overlap texel);
    // shifting by half a texel made seams between the strips.
    let p = c;
    let b = floor(p);
    let f = p - b;
    let bi = vec2i(b);
    let t00 = texel(i, bi.x, bi.y, s);
    let t10 = texel(i, bi.x + 1, bi.y, s);
    let t01 = texel(i, bi.x, bi.y + 1, s);
    let t11 = texel(i, bi.x + 1, bi.y + 1, s);
    return mix(mix(t00, t10, f.x), mix(t01, t11, f.x), f.y);
  }
  let pi = vec2i(floor(c));
  return texel(i, pi.x, pi.y, s);
}

struct Inputs { comb: vec4f, t0: vec4f, t1: vec4f, prim: vec4f, shade: vec4f, env: vec4f, lod: f32, prim_lod: f32, noise: f32 };

fn color_a(sel: u32, v: Inputs) -> vec3f {
  switch sel { case 0u: { return v.comb.rgb; } case 1u: { return v.t0.rgb; } case 2u: { return v.t1.rgb; }
    case 3u: { return v.prim.rgb; } case 4u: { return v.shade.rgb; } case 5u: { return v.env.rgb; }
    case 6u: { return vec3f(1.0); } case 7u: { return vec3f(v.noise); } default: { return vec3f(0.0); } }
}
fn color_b(sel: u32, v: Inputs) -> vec3f {
  switch sel { case 0u: { return v.comb.rgb; } case 1u: { return v.t0.rgb; } case 2u: { return v.t1.rgb; }
    case 3u: { return v.prim.rgb; } case 4u: { return v.shade.rgb; } case 5u: { return v.env.rgb; }
    default: { return vec3f(0.0); } }
}
fn color_c(sel: u32, v: Inputs) -> vec3f {
  switch sel { case 0u: { return v.comb.rgb; } case 1u: { return v.t0.rgb; } case 2u: { return v.t1.rgb; }
    case 3u: { return v.prim.rgb; } case 4u: { return v.shade.rgb; } case 5u: { return v.env.rgb; }
    case 7u: { return vec3f(v.comb.a); } case 8u: { return vec3f(v.t0.a); } case 9u: { return vec3f(v.t1.a); }
    case 10u: { return vec3f(v.prim.a); } case 11u: { return vec3f(v.shade.a); } case 12u: { return vec3f(v.env.a); }
    case 13u: { return vec3f(v.lod); } case 14u: { return vec3f(v.prim_lod); }
    default: { return vec3f(0.0); } }
}
fn color_d(sel: u32, v: Inputs) -> vec3f {
  switch sel { case 0u: { return v.comb.rgb; } case 1u: { return v.t0.rgb; } case 2u: { return v.t1.rgb; }
    case 3u: { return v.prim.rgb; } case 4u: { return v.shade.rgb; } case 5u: { return v.env.rgb; }
    case 6u: { return vec3f(1.0); } default: { return vec3f(0.0); } }
}
fn alpha_abd(sel: u32, v: Inputs) -> f32 {
  switch sel { case 0u: { return v.comb.a; } case 1u: { return v.t0.a; } case 2u: { return v.t1.a; }
    case 3u: { return v.prim.a; } case 4u: { return v.shade.a; } case 5u: { return v.env.a; }
    case 6u: { return 1.0; } default: { return 0.0; } }
}
fn alpha_c(sel: u32, v: Inputs) -> f32 {
  switch sel { case 0u: { return v.lod; } case 1u: { return v.t0.a; } case 2u: { return v.t1.a; }
    case 3u: { return v.prim.a; } case 4u: { return v.shade.a; } case 5u: { return v.env.a; }
    case 6u: { return v.prim_lod; } default: { return 0.0; } }
}

fn run_cycle(cc: u32, ac: u32, v: Inputs) -> vec4f {
  let a = color_a(cc & 0xFFu, v);
  let b = color_b((cc >> 8u) & 0xFFu, v);
  let c = color_c((cc >> 16u) & 0xFFu, v);
  let d = color_d((cc >> 24u) & 0xFFu, v);
  let aa = alpha_abd(ac & 0xFFu, v);
  let ab = alpha_abd((ac >> 8u) & 0xFFu, v);
  let acc = alpha_c((ac >> 16u) & 0xFFu, v);
  let ad = alpha_abd((ac >> 24u) & 0xFFu, v);
  return clamp(vec4f((a - b) * c + d, (aa - ab) * acc + ad), vec4f(0.0), vec4f(1.0));
}

fn rand(p: vec2f) -> f32 { return fract(sin(dot(p, vec2f(12.9898, 78.233))) * 43758.5453); }

@fragment fn fs(in: VOut) -> @location(0) vec4f {
  let s = states[in.state];
  let fl = s.flags.x;
  if ((fl & ST_NO_COMBINE) != 0u) { return in.color; }
  var t0 = vec4f(0.0);
  var t1 = vec4f(0.0);
  if ((fl & ST_TEX0) != 0u) { t0 = sample_tile(0u, in.st, s); }
  if ((fl & ST_TEX1) != 0u) { t1 = sample_tile(1u, in.st, s); }
  var out: vec4f;
  if ((fl & ST_COPY) != 0u) {
    out = t0;
  } else {
    var v: Inputs;
    v.comb = vec4f(0.0); v.t0 = t0; v.t1 = t1; v.prim = s.prim; v.shade = in.color; v.env = s.env;
    v.lod = 0.0; v.prim_lod = s.misc.x; v.noise = rand(in.pos.xy);
    out = run_cycle(s.cc.x, s.cc.z, v);
    if ((fl & ST_TWO_CYCLE) != 0u) {
      // Second cycle: COMBINED is the first cycle's result; TEXEL0/TEXEL1 swap.
      v.comb = out; v.t0 = t1; v.t1 = t0;
      out = run_cycle(s.cc.y, s.cc.w, v);
    }
    if ((fl & ST_FOG_BLEND) != 0u) { out = vec4f(mix(out.rgb, s.fog.rgb, in.color.a), out.a); }
  }
  if ((fl & ST_ALPHA_TEST) != 0u && out.a < s.misc.z) { discard; }
  /*DEBUG_OUT*/
  return out;
}

// Depth clear: full-screen triangle at far depth, no color output.
@vertex fn vs_clear(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(p[i], 1.0, 1.0);
}
@fragment fn fs_clear() -> @location(0) vec4f { return vec4f(0.0); }
`;

export class N64Renderer {
  constructor(canvas, module, scale = 2) {
    this.canvas = canvas;
    this.module = module;
    this.scale = scale;
    this.textures = new Map();   // id -> { gen, view }
    this.bindGroups = new Map();
    this.pipelines = new Map();
    this.lastFrameNumber = -1;
    this.stats = { frames: 0, draws: 0, vertices: 0 };
  }

  async init() {
    if (!navigator.gpu) throw new Error('WebGPU is not available in this browser');
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error('No WebGPU adapter');
    this.adapter = adapter; // keep alive
    this.device = await adapter.requestDevice();
    this.format = navigator.gpu.getPreferredCanvasFormat();
    // ?nocanvas: render offscreen only (headless testing; canvas presentation breaks readback there)
    this.noCanvas = new URLSearchParams(location.search).has('nocanvas');
    this.context = this.noCanvas ? null : this.canvas.getContext('webgpu');
    if (this.context) this.context.configure({ device: this.device, format: this.format, alphaMode: 'opaque', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST });
    let code = SHADER;
    const dbg = new URLSearchParams(location.search).get('debug');
    if (dbg === 'shade') code = code.replace('/*DEBUG_OUT*/', 'return in.color;');
    if (dbg === 'tex') code = code.replace('/*DEBUG_OUT*/', 'return vec4f(t0.rgb, 1.0);');
    if (dbg === 'flat') code = code.replace('/*DEBUG_OUT*/', 'return vec4f(fract(f32(in.state) * 0.37), fract(f32(in.state) * 0.71), 0.5, 1.0);');
    this.shader = this.device.createShaderModule({ code });
    const info = this.shader.getCompilationInfo ? await this.shader.getCompilationInfo() : null;
    if (info) for (const m of info.messages) if (m.type === 'error') throw new Error('WGSL: ' + m.message + ' line ' + m.lineNum);

    this.stateLayout = this.device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT | GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } }] });
    this.texLayout = this.device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } }] });
    this.layout = this.device.createPipelineLayout({ bindGroupLayouts: [this.stateLayout, this.texLayout] });
    this.clearLayout = this.device.createPipelineLayout({ bindGroupLayouts: [] });

    const dummy = this.device.createTexture({ size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    this.device.queue.writeTexture({ texture: dummy }, new Uint8Array([255, 255, 255, 255]), { bytesPerRow: 4 }, [1, 1]);
    this.dummyView = dummy.createView();

    this.vertexBuffer = null; this.vertexCapacity = 0;
    this.stateBuffer = null; this.stateCapacity = 0;

    this.infoPtr = this.module._nba_gfx_info();
  }

  pipeline(key) {
    let p = this.pipelines.get(key);
    if (p) return p;
    const depth = {
      format: 'depth24plus',
      depthWriteEnabled: !!(key & PIPE_DEPTH_WRITE),
      depthCompare: (key & PIPE_DEPTH_TEST) ? 'less-equal' : 'always',
    };
    if (key & PIPE_DECAL) { depth.depthBias = -4; depth.depthBiasSlopeScale = -1; }
    let blend;
    if (key & PIPE_BLEND) blend = { color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } };
    else if (key & PIPE_ADD) blend = { color: { srcFactor: 'src-alpha', dstFactor: 'one' }, alpha: { srcFactor: 'one', dstFactor: 'one' } };
    p = this.device.createRenderPipeline({
      layout: this.layout,
      vertex: { module: this.shader, entryPoint: 'vs', buffers: [{ arrayStride: VERTEX_BYTES, attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x4' },
        { shaderLocation: 1, offset: 16, format: 'float32x4' },
        { shaderLocation: 2, offset: 32, format: 'float32x2' }] }] },
      fragment: { module: this.shader, entryPoint: 'fs', targets: [{ format: this.format, blend }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: depth,
    });
    this.pipelines.set(key, p);
    return p;
  }

  clearPipeline() {
    if (!this._clearPipe) {
      this._clearPipe = this.device.createRenderPipeline({
        layout: this.clearLayout,
        vertex: { module: this.shader, entryPoint: 'vs_clear' },
        fragment: { module: this.shader, entryPoint: 'fs_clear', targets: [{ format: this.format, writeMask: 0 }] },
        primitive: { topology: 'triangle-list' },
        depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'always' },
      });
    }
    return this._clearPipe;
  }

  textureView(id) {
    if (!id) return this.dummyView;
    const u32 = this.module.HEAPU32;
    const base = (this.texTable + id * 16) >>> 2;
    const data = u32[base], w = u32[base + 1], h = u32[base + 2], gen = u32[base + 3];
    let t = this.textures.get(id);
    if (t && t.gen === gen) return t.view;
    if (!data || !w || !h) return this.dummyView;
    if (t) t.texture.destroy();
    const texture = this.device.createTexture({ size: [w, h], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    const pixels = new Uint8Array(this.module.HEAPU8.subarray(data, data + w * h * 4)); // copy out of shared memory
    this.device.queue.writeTexture({ texture }, pixels, { bytesPerRow: w * 4 }, [w, h]);
    t = { gen, texture, view: texture.createView() };
    this.textures.set(id, t);
    return t.view; // bind group keys include the generation, so old ones are simply never used again
  }

  texBindGroup(id0, id1) {
    const u32 = this.module.HEAPU32;
    const g0 = id0 ? u32[((this.texTable + id0 * 16) >>> 2) + 3] : 0;
    const g1 = id1 ? u32[((this.texTable + id1 * 16) >>> 2) + 3] : 0;
    const key = ((id0 * 4096 + (g0 & 4095)) * 16384 + id1) * 4096 + (g1 & 4095); // exact up to 2^53
    let bg = this.bindGroups.get(key);
    if (bg) return bg;
    bg = this.device.createBindGroup({ layout: this.texLayout, entries: [
      { binding: 0, resource: this.textureView(id0) }, { binding: 1, resource: this.textureView(id1) }] });
    if (this.bindGroups.size > 4096) this.bindGroups.clear();
    this.bindGroups.set(key, bg);
    return bg;
  }

  // Resolves with { width, height, pixels } for the next rendered frame.
  capture() { return new Promise(res => { this.captureRequest = res; }); }

  ensureTargets(w, h) {
    if (this.canvas.width === w && this.canvas.height === h && this.depth) return;
    this.canvas.width = w; this.canvas.height = h;
    if (this.depth) this.depth.destroy();
    if (this.color) this.color.destroy();
    this.depth = this.device.createTexture({ size: [w, h], format: 'depth24plus', usage: GPUTextureUsage.RENDER_ATTACHMENT });
    // Offscreen color target: copied to the canvas each frame, and readable for screenshots.
    this.color = this.device.createTexture({ size: [w, h], format: this.format,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  }

  // Draw the newest frame, if there is one. Returns true if something was drawn.
  render() {
    // Backpressure: never queue more than 2 frames on the GPU (keeps latency low on slow GPUs).
    if ((this.inFlight || 0) >= 2) return false;
    const m = this.module;
    const u32 = m.HEAPU32, i32 = m.HEAP32;
    const info = this.infoPtr >>> 2;
    // SharedInfo: frames[3], latest, reading, tex_table, tex_capacity, published, tex_epoch
    this.texTable = u32[info + 5];
    const latest = Atomics.load(i32, info + 3);
    if (latest < 0 || latest > 2) return false;
    Atomics.store(i32, info + 4, latest); // mark as reading
    const fp = u32[info + latest] >>> 2;
    const frameNumber = u32[fp + 5];
    if (frameNumber === this.lastFrameNumber && !this.captureRequest) return false;
    // The texture cache was emptied after this frame was built: its texture ids now point at
    // other images. Skip it (the next frame comes right after) rather than draw wrong textures.
    const epoch = u32[fp + 10];
    if (epoch !== Atomics.load(u32, info + 8)) return false; // SharedInfo.tex_epoch
    if (epoch !== this.texEpoch) { // new cache generation: drop GPU copies of the old textures
      for (const t of this.textures.values()) t.texture.destroy();
      this.textures.clear();
      this.bindGroups.clear();
      this.texEpoch = epoch;
    }
    this.lastFrameNumber = frameNumber;
    const vcount = u32[fp + 0], dcount = u32[fp + 1], scount = u32[fp + 2];
    const fbw = u32[fp + 3], fbh = u32[fp + 4];
    if (!fbw || !fbh || fbw > 1024 || fbh > 1024) return false; // no valid image yet
    const vptr = u32[fp + 6], dptr = u32[fp + 7], sptr = u32[fp + 8], clear = u32[fp + 9];
    const outW = fbw * this.scale, outH = fbh * this.scale;
    this.ensureTargets(outW, outH);
    const dev = this.device;

    // Upload vertices and states (copy out of shared memory first).
    const vbytes = Math.max(vcount * VERTEX_BYTES, 16);
    if (vbytes > this.vertexCapacity) {
      if (this.vertexBuffer) this.vertexBuffer.destroy();
      this.vertexCapacity = Math.max(vbytes, 1 << 20);
      this.vertexBuffer = dev.createBuffer({ size: this.vertexCapacity, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    }
    if (vcount) dev.queue.writeBuffer(this.vertexBuffer, 0, new Uint8Array(m.HEAPU8.subarray(vptr, vptr + vcount * VERTEX_BYTES)));
    const sbytes = Math.max(scount * STATE_BYTES, STATE_BYTES);
    if (sbytes > this.stateCapacity) {
      if (this.stateBuffer) this.stateBuffer.destroy();
      this.stateCapacity = Math.max(sbytes, 256 * STATE_BYTES);
      this.stateBuffer = dev.createBuffer({ size: this.stateCapacity, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      this.stateBindGroup = dev.createBindGroup({ layout: this.stateLayout, entries: [{ binding: 0, resource: { buffer: this.stateBuffer } }] });
    }
    if (scount) dev.queue.writeBuffer(this.stateBuffer, 0, new Uint8Array(m.HEAPU8.subarray(sptr, sptr + scount * STATE_BYTES)));

    const draws = new Uint32Array(u32.subarray(dptr >>> 2, (dptr >>> 2) + dcount * DRAW_WORDS));
    const cc = clear >>> 0;
    const enc = dev.createCommandEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: this.color.createView(), loadOp: 'clear', storeOp: 'store',
        clearValue: { r: (cc & 255) / 255, g: ((cc >>> 8) & 255) / 255, b: ((cc >>> 16) & 255) / 255, a: 1 } }],
      depthStencilAttachment: { view: this.depth.createView(), depthLoadOp: 'clear', depthClearValue: 1.0, depthStoreOp: 'store' },
    });
    const sx = this.scale;
    let drawn = 0;
    let curPipe = -1, curTex0 = -1, curTex1 = -1, bound = false;
    for (let i = 0; i < dcount; i++) {
      const o = i * DRAW_WORDS;
      const kind = draws[o], first = draws[o + 1], count = draws[o + 2], state = draws[o + 3], pipe = draws[o + 4];
      if (kind === DRAW_DEPTH_CLEAR) {
        pass.setScissorRect(0, 0, outW, outH);
        pass.setPipeline(this.clearPipeline());
        pass.draw(3);
        curPipe = -1; curTex0 = curTex1 = -1; bound = false;
        continue;
      }
      if (!count) continue;
      let x0 = Math.min(draws[o + 7] * sx, outW), y0 = Math.min(draws[o + 8] * sx, outH);
      let x1 = Math.min(draws[o + 9] * sx, outW), y1 = Math.min(draws[o + 10] * sx, outH);
      if (x1 <= x0 || y1 <= y0) continue;
      pass.setScissorRect(x0, y0, x1 - x0, y1 - y0);
      // Only change GPU state that actually differs from the previous draw.
      if (pipe !== curPipe) { pass.setPipeline(this.pipeline(pipe)); curPipe = pipe; }
      if (!bound) { pass.setBindGroup(0, this.stateBindGroup); pass.setVertexBuffer(0, this.vertexBuffer); bound = true; }
      const t0 = draws[o + 5], t1 = draws[o + 6];
      if (t0 !== curTex0 || t1 !== curTex1) { pass.setBindGroup(1, this.texBindGroup(t0, t1)); curTex0 = t0; curTex1 = t1; }
      pass.draw(count, 1, first, state);
      drawn++;
    }
    pass.end();
    if (this.context) enc.copyTextureToTexture({ texture: this.color }, { texture: this.context.getCurrentTexture() }, [outW, outH]);
    let readback = null, bpr = 0;
    if (this.captureRequest) {
      bpr = Math.ceil(outW * 4 / 256) * 256;
      readback = dev.createBuffer({ size: bpr * outH, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      enc.copyTextureToBuffer({ texture: this.color }, { buffer: readback, bytesPerRow: bpr }, [outW, outH]);
    }
    dev.queue.submit([enc.finish()]);
    this.inFlight = (this.inFlight || 0) + 1;
    const done = () => { this.inFlight = Math.max(0, this.inFlight - 1); };
    dev.queue.onSubmittedWorkDone().then(done, done);
    if (readback) {
      const req = this.captureRequest; this.captureRequest = null;
      const bgra = this.format.startsWith('bgra');
      readback.mapAsync(GPUMapMode.READ).then(() => {
        const src = new Uint8Array(readback.getMappedRange());
        const px = new Uint8ClampedArray(outW * outH * 4);
        for (let y = 0; y < outH; y++) for (let x = 0; x < outW; x++) {
          const s = y * bpr + x * 4, d = (y * outW + x) * 4;
          px[d] = src[s + (bgra ? 2 : 0)]; px[d + 1] = src[s + 1]; px[d + 2] = src[s + (bgra ? 0 : 2)]; px[d + 3] = 255;
        }
        readback.unmap(); readback.destroy();
        req({ width: outW, height: outH, pixels: px });
      }, (e) => { console.error('capture failed', e); req(null); });
    }
    this.stats.frames++;
    this.stats.draws = drawn;
    this.stats.vertices = vcount;
    return true;
  }
}
