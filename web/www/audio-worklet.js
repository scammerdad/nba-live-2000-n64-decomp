// Plays the game's audio from a ring buffer in WebAssembly shared memory.
// Ring layout (see web/nba_main.cpp AudioRing): u32 write_pos, read_pos, capacity, sample_rate, heartbeat, pad x3; int16 L/R frames at +32.
class NbaAudio extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const { buffer, ring } = options.processorOptions;
    this.u32 = new Uint32Array(buffer, ring, 8);
    this.i32 = new Int32Array(buffer, ring, 8);
    this.capacity = this.u32[2];
    this.samples = new Int16Array(buffer, ring + 32, this.capacity * 2);
    this.frac = 0;          // fractional position between source frames
    this.lastL = 0; this.lastR = 0;
  }

  process(inputs, outputs) {
    const out = outputs[0];
    const left = out[0], right = out[1] || out[0];
    const srcRate = this.u32[3] || 32000;
    const step = srcRate / sampleRate;
    let read = Atomics.load(this.i32, 1) >>> 0;
    const write = Atomics.load(this.i32, 0) >>> 0;
    let available = (write - read) >>> 0;
    // If the buffer has grown large (we fell behind), skip ahead to keep latency low.
    const maxBuffered = Math.ceil(srcRate * 0.15);
    if (available > maxBuffered) { read = (write - maxBuffered) >>> 0; available = maxBuffered; }
    const cap = this.capacity, s = this.samples;
    for (let i = 0; i < left.length; i++) {
      if (available >= 2) {
        const i0 = read % cap, i1 = (read + 1) % cap;
        const f = this.frac;
        this.lastL = (s[i0 * 2] * (1 - f) + s[i1 * 2] * f) / 32768;
        this.lastR = (s[i0 * 2 + 1] * (1 - f) + s[i1 * 2 + 1] * f) / 32768;
        this.frac += step;
        while (this.frac >= 1 && available >= 2) { this.frac -= 1; read = (read + 1) >>> 0; available--; }
      } else {
        // underrun: fade towards silence
        this.lastL *= 0.995; this.lastR *= 0.995;
      }
      left[i] = this.lastL;
      right[i] = this.lastR;
    }
    Atomics.store(this.i32, 1, read | 0);
    Atomics.add(this.i32, 4, 1); // heartbeat: tells the game the browser is playing audio
    return true;
  }
}
registerProcessor('nba-audio', NbaAudio);
