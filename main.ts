// Lossless PNG recompressor for 8-bit RGBA screenshots.
import fs from 'node:fs';
import path from 'node:path';
import { inflateSync, deflateSync, constants as zc } from 'node:zlib';

const WIDTH = 1280;
const HEIGHT = 720;
const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// PNG's Paeth predictor, expressed with integer distances as specified.
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

// Decode the task's 8-bit, non-interlaced RGBA PNGs and reverse all row filters.
function decodePng(file: Buffer): Uint8Array {
  if (!file.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error('not a PNG');
  let width = 0, height = 0, depth = 0, colour = 0, interlace = 0;
  const idats: Buffer[] = [];
  let pos = 8;
  while (pos + 12 <= file.length) {
    const n = file.readUInt32BE(pos);
    const type = file.toString('ascii', pos + 4, pos + 8);
    const start = pos + 8;
    if (start + n + 4 > file.length) throw new Error('truncated PNG chunk');
    if (type === 'IHDR') {
      width = file.readUInt32BE(start); height = file.readUInt32BE(start + 4);
      depth = file[start + 8]; colour = file[start + 9]; interlace = file[start + 12];
    } else if (type === 'IDAT') idats.push(file.subarray(start, start + n));
    else if (type === 'IEND') break;
    pos = start + n + 4;
  }
  if (width !== WIDTH || height !== HEIGHT || depth !== 8 || colour !== 6 || interlace !== 0)
    throw new Error(`unsupported input PNG (${width}x${height}, depth ${depth}, type ${colour}, interlace ${interlace})`);
  const packed = inflateSync(Buffer.concat(idats));
  const stride = width * 4;
  const pixels = new Uint8Array(stride * height);
  let src = 0;
  for (let y = 0; y < height; y++) {
    const filter = packed[src++];
    const row = y * stride;
    for (let x = 0; x < stride; x++) {
      const raw = packed[src++];
      const left = x >= 4 ? pixels[row + x - 4] : 0;
      const up = y > 0 ? pixels[row - stride + x] : 0;
      const upperLeft = y > 0 && x >= 4 ? pixels[row - stride + x - 4] : 0;
      let predictor = 0;
      if (filter === 1) predictor = left;
      else if (filter === 2) predictor = up;
      else if (filter === 3) predictor = Math.floor((left + up) / 2);
      else if (filter === 4) predictor = paeth(left, up, upperLeft);
      else if (filter !== 0) throw new Error(`unknown PNG filter ${filter}`);
      pixels[row + x] = (raw + predictor) & 255;
    }
  }
  return pixels;
}

type Colour = { key: number; r: number; g: number; b: number; a: number; count: number; first: number };
type Rep = { type: number; bpp: number; raw: Buffer; palette?: Colour[] };

// Count colours only while the palette remains representable; the other tests
// continue for every pixel, even after the 256-colour threshold is crossed.
function analyse(pixels: Uint8Array): { colours: Colour[] | null; allGrey: boolean; opaque: boolean } {
  const map = new Map<number, Colour>();
  let allGrey = true, opaque = true, over = false;
  for (let i = 0, p = 0; i < pixels.length; i += 4, p++) {
    const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2], a = pixels[i + 3];
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) opaque = false;
    if (!over) {
      const key = (((r << 24) | (g << 16) | (b << 8) | a) >>> 0);
      const found = map.get(key);
      if (found) found.count++;
      else if (map.size < 256) map.set(key, { key, r, g, b, a, count: 1, first: p });
      else over = true;
    }
  }
  return { colours: over ? null : [...map.values()], allGrey, opaque };
}

function makePaletteRep(pixels: Uint8Array, colours: Colour[]): Rep {
  const raw = Buffer.alloc(WIDTH * HEIGHT);
  const lookup = new Map<number, number>();
  colours.forEach((c, i) => lookup.set(c.key, i));
  for (let p = 0, i = 0; p < pixels.length; p += 4, i++) {
    const key = (((pixels[p] << 24) | (pixels[p + 1] << 16) | (pixels[p + 2] << 8) | pixels[p + 3]) >>> 0);
    raw[i] = lookup.get(key)!;
  }
  return { type: 3, bpp: 1, raw, palette: colours };
}

function makeChannelRep(pixels: Uint8Array, type: number, bpp: number): Rep {
  const raw = Buffer.alloc(WIDTH * HEIGHT * bpp);
  for (let p = 0, q = 0; p < pixels.length; p += 4) {
    raw[q++] = pixels[p];
    if (type === 2 || type === 6) raw[q++] = pixels[p + 1];
    if (type === 2 || type === 6) raw[q++] = pixels[p + 2];
    if (type === 4 || type === 6) raw[q++] = pixels[p + 3];
  }
  return { type, bpp, raw };
}

// Build one PNG-filtered scanline stream. Each heuristic evaluates all five
// PNG filters independently per row, then emits only that row's winner.
function filterRows(raw: Buffer, bpp: number, mode: 'msad' | 'entropy' | 'paeth'): Buffer {
  const stride = WIDTH * bpp;
  const out = Buffer.alloc((stride + 1) * HEIGHT);
  const temp = Buffer.allocUnsafe(stride);
  const best = Buffer.allocUnsafe(stride);
  const hist = new Uint16Array(256);
  for (let y = 0; y < HEIGHT; y++) {
    const row = y * stride, prev = row - stride;
    const dest = y * (stride + 1);
    let bestType = 0, bestScore = Infinity;
    const first = mode === 'paeth' ? 4 : 0, last = mode === 'paeth' ? 4 : 4;
    for (let f = first; f <= last; f++) {
      let score = 0;
      if (mode === 'entropy') hist.fill(0);
      for (let x = 0; x < stride; x++) {
        const a = x >= bpp ? raw[row + x - bpp] : 0;
        const b = y ? raw[prev + x] : 0;
        const c = y && x >= bpp ? raw[prev + x - bpp] : 0;
        let pred = 0;
        if (f === 1) pred = a;
        else if (f === 2) pred = b;
        else if (f === 3) pred = (a + b) >>> 1;
        else if (f === 4) pred = paeth(a, b, c);
        const v = (raw[row + x] - pred) & 255;
        temp[x] = v;
        if (mode === 'msad') score += v < 128 ? v : 256 - v;
        else if (mode === 'entropy') hist[v]++;
      }
      if (mode === 'entropy') {
        for (let k = 0; k < 256; k++) {
          const n = hist[k];
          if (n) score += n * Math.log2(n);
        }
      }
      if (score < bestScore) {
        bestScore = score; bestType = f;
        best.set(temp);
      }
    }
    out[dest] = bestType;
    out.set(best, dest + 1);
  }
  return out;
}

const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  crcTable[n] = c >>> 0;
}
function crc32(type: Buffer, data: Buffer): number {
  let c = 0xffffffff;
  for (const buf of [type, data]) for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(name: string, data: Buffer): Buffer {
  const type = Buffer.from(name, 'ascii');
  const out = Buffer.allocUnsafe(data.length + 12);
  out.writeUInt32BE(data.length, 0); type.copy(out, 4); data.copy(out, 8);
  out.writeUInt32BE(crc32(type, data), data.length + 8);
  return out;
}
function makePng(rep: Rep, compressed: Buffer): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(WIDTH, 0); ihdr.writeUInt32BE(HEIGHT, 4);
  ihdr[8] = 8; ihdr[9] = rep.type;
  const parts = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr)];
  if (rep.type === 3) {
    const pal = rep.palette!;
    const plte = Buffer.alloc(pal.length * 3);
    for (let i = 0; i < pal.length; i++) { plte[3 * i] = pal[i].r; plte[3 * i + 1] = pal[i].g; plte[3 * i + 2] = pal[i].b; }
    parts.push(chunk('PLTE', plte));
    let last = pal.length - 1;
    while (last >= 0 && pal[last].a === 255) last--;
    if (last >= 0) {
      const trns = Buffer.alloc(last + 1);
      for (let i = 0; i <= last; i++) trns[i] = pal[i].a;
      parts.push(chunk('tRNS', trns));
    }
  }
  parts.push(chunk('IDAT', compressed), chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

function compressImage(pixels: Uint8Array): Buffer {
  const info = analyse(pixels);
  const reps: Rep[] = [];
  if (info.colours) {
    const freq = [...info.colours].sort((a, b) => b.count - a.count || a.first - b.first);
    reps.push(makePaletteRep(pixels, freq));
    reps.push(makePaletteRep(pixels, info.colours));
  }
  if (info.allGrey && info.opaque) reps.push(makeChannelRep(pixels, 0, 1));
  else if (info.allGrey) reps.push(makeChannelRep(pixels, 4, 2));
  else if (info.opaque) reps.push(makeChannelRep(pixels, 2, 3));
  else reps.push(makeChannelRep(pixels, 6, 4));

  let bestPng: Buffer | null = null;
  let bestFiltered: Buffer | null = null;
  let bestRep: Rep | null = null;
  for (let ri = 0; ri < reps.length; ri++) {
    const rep = reps[ri];
    const modes: Array<'msad' | 'entropy' | 'paeth'> = ri === 0 ? ['msad', 'entropy', 'paeth'] : ['msad', 'entropy'];
    for (const mode of modes) {
      const filtered = filterRows(rep.raw, rep.bpp, mode);
      const compressed = deflateSync(filtered, { level: 9 });
      const png = makePng(rep, compressed);
      if (!bestPng || png.length < bestPng.length) {
        bestPng = png; bestFiltered = filtered; bestRep = rep;
      }
    }
  }
  // Test Z_FILTERED only for the size winner, as specified by the search budget.
  const filteredRetry = deflateSync(bestFiltered!, { level: 9, strategy: zc.Z_FILTERED });
  const retryPng = makePng(bestRep!, filteredRetry);
  if (retryPng.length < bestPng!.length) bestPng = retryPng;
  return bestPng!;
}

const ids = fs.readdirSync(INPUT, { withFileTypes: true })
  .filter(e => e.isDirectory()).map(e => e.name).sort();
for (const id of ids) {
  const inputFile = path.join(INPUT, id, 'image.png');
  const outputDir = path.join(OUTPUT, id);
  fs.mkdirSync(outputDir, { recursive: true });
  const pixels = decodePng(fs.readFileSync(inputFile));
  const result = compressImage(pixels);
  fs.writeFileSync(path.join(outputDir, 'image.png'), result);
}
