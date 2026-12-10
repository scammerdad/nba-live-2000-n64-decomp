// Prepare the ROM the recompiled game expects: the original NBA Live 2000 (USA)
// ROM with its four RefPack-compressed code overlays appended, unpacked, from
// 0x1000000 onward (same as make_decompressed_rom.py).

export const EXPECTED_SHA1 = '4ba671a132125bcaa6552542b7fc2c7f6dc56a0e';
const OVERLAYS = [0x139AF0, 0x157480, 0x176890, 0x183C50];

export function refpackDecompress(src) {
  const flags = (src[0] << 8) | src[1];
  if (src[1] !== 0xFB) throw new Error('not RefPack data');
  let pos = 2;
  const sizeLen = (flags & 0x8000) ? 4 : 3;
  if (flags & 0x0100) pos += sizeLen;
  let outSize = 0;
  for (let i = 0; i < sizeLen; i++) outSize = outSize * 256 + src[pos + i];
  pos += sizeLen;
  const out = new Uint8Array(outSize);
  let o = 0;
  for (;;) {
    const b0 = src[pos];
    let plain, length = 0, offset = 0;
    if (b0 < 0x80) {
      const b1 = src[pos + 1]; pos += 2;
      plain = b0 & 3; length = ((b0 & 0x1C) >> 2) + 3; offset = ((b0 & 0x60) << 3) + b1 + 1;
    } else if (b0 < 0xC0) {
      const b1 = src[pos + 1], b2 = src[pos + 2]; pos += 3;
      plain = b1 >> 6; length = (b0 & 0x3F) + 4; offset = ((b1 & 0x3F) << 8) + b2 + 1;
    } else if (b0 < 0xE0) {
      const b1 = src[pos + 1], b2 = src[pos + 2], b3 = src[pos + 3]; pos += 4;
      plain = b0 & 3; length = ((b0 & 0x0C) << 6) + b3 + 5; offset = ((b0 & 0x10) << 12) + (b1 << 8) + b2 + 1;
    } else if (b0 < 0xFC) {
      pos += 1; plain = ((b0 & 0x1F) << 2) + 4;
      out.set(src.subarray(pos, pos + plain), o); o += plain; pos += plain;
      continue;
    } else {
      pos += 1; plain = b0 & 3;
      out.set(src.subarray(pos, pos + plain), o); o += plain;
      break;
    }
    out.set(src.subarray(pos, pos + plain), o); o += plain; pos += plain;
    for (let i = 0; i < length; i++, o++) out[o] = out[o - offset];
  }
  if (o !== outSize) throw new Error('RefPack size mismatch');
  return out;
}

function toBigEndian(rom) {
  const b = new Uint8Array(rom);
  const m = (b[0] << 24 | b[1] << 16 | b[2] << 8 | b[3]) >>> 0;
  if (m === 0x80371240) return b;                 // .z64
  const out = new Uint8Array(b.length);
  if (m === 0x37804012) {                         // .v64: byte-swapped 16-bit
    for (let i = 0; i < b.length; i += 2) { out[i] = b[i + 1]; out[i + 1] = b[i]; }
    return out;
  }
  if (m === 0x40123780) {                         // .n64: little-endian 32-bit
    for (let i = 0; i < b.length; i += 4) { out[i] = b[i + 3]; out[i + 1] = b[i + 2]; out[i + 2] = b[i + 1]; out[i + 3] = b[i]; }
    return out;
  }
  throw new Error('This is not an N64 ROM');
}

async function sha1(bytes) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-1', bytes));
  return [...d].map(x => x.toString(16).padStart(2, '0')).join('');
}

export async function prepareRom(fileBytes) {
  const rom = toBigEndian(fileBytes);
  const hash = await sha1(rom);
  if (hash !== EXPECTED_SHA1) {
    const name = new TextDecoder().decode(rom.subarray(0x20, 0x34)).trim();
    throw new Error(`Wrong ROM (${name || 'unknown'}). This port needs NBA Live 2000 (USA).`);
  }
  const parts = [rom];
  let size = rom.length;
  for (const off of OVERLAYS) {
    const dv = new DataView(rom.buffer, rom.byteOffset + off);
    if (dv.getUint32(0) !== 0x4F564C4E) throw new Error('Overlay header not found');
    const total = dv.getUint32(4);
    const data = refpackDecompress(rom.subarray(off + 0x10, off + total));
    const padded = new Uint8Array((data.length + 15) & ~15);
    padded.set(data);
    parts.push(padded);
    size += padded.length;
  }
  const out = new Uint8Array(size);
  let p = 0;
  for (const part of parts) { out.set(part, p); p += part.length; }
  return out;
}
