// Split a ROM into parts under 10 MB so the page can load it automatically (testing).
//   node split-rom.mjs "NBA Live 2000 (USA).z64" [output folder, default: www/rom or ./rom]
// The page looks for rom/manifest.json next to index.html. Keep these files private:
// don't upload them anywhere public.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const [input, outArg] = process.argv.slice(2);
if (!input) { console.log('usage: node split-rom.mjs <rom file> [output folder]'); process.exit(1); }
const here = path.dirname(new URL(import.meta.url).pathname);
const out = outArg || (fs.existsSync(path.join(here, 'www', 'index.html')) ? path.join(here, 'www', 'rom') : path.join(here, 'rom'));
const data = fs.readFileSync(input);
const PART = 9 * 1024 * 1024; // 9 MB
fs.mkdirSync(out, { recursive: true });
for (const f of fs.readdirSync(out)) if (/^part\d+\.bin$/.test(f)) fs.unlinkSync(path.join(out, f));
const parts = [];
for (let i = 0, n = 0; i < data.length; i += PART, n++) {
  const name = `part${String(n).padStart(2, '0')}.bin`;
  fs.writeFileSync(path.join(out, name), data.subarray(i, i + PART));
  parts.push(name);
}
const sha1 = crypto.createHash('sha1').update(data).digest('hex');
fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify({ name: path.basename(input), size: data.length, sha1, parts }, null, 2));
console.log(`Wrote ${parts.length} parts (${(data.length / 1048576).toFixed(1)} MB) to ${out}`);
