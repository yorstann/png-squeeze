// png-squeeze: squeeze 1280x720 RGBA screenshots into the smallest lossless PNG.
//
// Pass 1 — Approach A: own PNG decoder, form reduction (palette / grey / RGB /
// RGBA + tRNS key), per-row filter screen (fixed, minsum, fewest-pairs weighed
// by zlib), winner re-encoded at zlib level 9.
//
// Pure Node builtins. No clock, no randomness, no network: two runs write the
// same bytes. Budgets by fixed work, never by the wall clock — the grader
// executes the entry twice and the outputs must match byte for byte, so a
// clock cutoff would disqualify it. Fix round (2026-11-28): the first entry
// timed out on the grader's 60 s wall, so the search effort is one fixed tier
// (EFFORT, below) sized to finish with room to spare on a slow CPU.
//
// SPDX-License-Identifier: MIT
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { readdirSync, readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const W = 1280;
const H = 720;

// ---------------------------------------------------------------- PNG writing

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------- PNG reading

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Decode any 8-bit non-interlaced PNG of colour type 0/2/3/4/6 to RGBA.
function decodePng(bytes) {
  if (bytes.length < 8 || bytes[0] !== 137 || bytes[1] !== 80 || bytes[2] !== 78 || bytes[3] !== 71) {
    throw new Error('not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at + 12 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      colourType = data[9];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const bpp = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idat), { maxOutputLength: H * (stride + 1) + 1 });
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------- analysis

function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map((entry) => {
      const word = entry[0];
      const count = entry[1];
      const b = new Uint8Array(Uint32Array.of(word).buffer);
      return { r: b[0], g: b[1], b: b[2], a: b[3], word, count };
    });
  }
  return { opaque, grey, colours };
}

// The single fully-transparent value a tRNS key can stand for, or null.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// ---------------------------------------------------------------- filters

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// Filter every row of `samples` by `choice`: a fixed type 0-4, 'minsum',
// 'pairs' or 'brute'. Returns the filtered stream (filter byte + row, per row).
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(
          trial[t],
          before.length === 0
            ? { level: BRUTE_LEVEL, memLevel: 9 }
            : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before },
        ).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- forms

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0]],
      ['luminance', [0, 'minsum']],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({
    colourType: ct,
    bpp,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    // 'brute' filter screen: measured on the practice set it costs ~1.1 s of
    // CPU for ~+2,900 points over the whole set (it rescues the grey theme
    // in particular) — cheap enough to keep under the 60 s wall.
    filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// Screen every form x filter choice at zlib level 6; keep the smallest.
function screen(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) best = { form, choice, data, bytes };
    }
  }
  return best;
}

// Own DEFLATE encoder (zopfli-lite): LZ77 hash-chain lazy matching, optional
// shortest-path optimal parsing, dynamic Huffman per block, fixed/stored
// fallbacks per block. Pure Node builtins, deterministic (fixed work budgets,
// no clock, no randomness). Writes one zlib stream (0x78 0x9C header + adler32).
//
// SPDX-License-Identifier: MIT

// ---- DEFLATE tables -------------------------------------------------------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_SYM = new Uint16Array(259); // length -> symbol 257..285 (needs 16 bits: 279 mod 256 was the bug)
const LEN_SYM_EXTRA = new Uint8Array(259);
for (let s = 0; s < 29; s++) {
  for (let l = LEN_BASE[s]; l < (s === 28 ? 259 : LEN_BASE[s + 1]); l++) {
    LEN_SYM[l] = 257 + s;
    LEN_SYM_EXTRA[l] = LEN_EXTRA[s];
  }
}
const DIST_SYM = new Uint16Array(32769); // distance -> symbol 0..29
const DIST_SYM_EXTRA = new Uint8Array(32769);
for (let s = 0; s < 30; s++) {
  for (let d = DIST_BASE[s]; d < (s === 29 ? 32769 : DIST_BASE[s + 1]); d++) {
    DIST_SYM[d] = s;
    DIST_SYM_EXTRA[d] = DIST_EXTRA[s];
  }
}
// Length-code boundaries: the lengths where the length symbol changes, plus 258.
const LEN_BOUNDS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
// Fixed Huffman code lengths (RFC 1951 3.2.6).
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LIT_LEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

// ---- bit writer -----------------------------------------------------------
class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }
  write(val, len) {
    this.acc |= (val & ((1 << len) - 1)) << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  align() {
    if (this.nbits > 0) {
      this.bytes.push(this.acc & 0xff);
      this.acc = 0;
      this.nbits = 0;
    }
  }
  // Exact number of bits written so far (complete bytes + pending bits).
  bitLength() {
    return this.bytes.length * 8 + this.nbits;
  }
  // Append the first srcBits bits of src (LSB-first packed bytes), byte-wise.
  writeBytes(src, srcBits) {
    const full = Math.floor(srcBits / 8);
    const rem = srcBits % 8;
    if (this.nbits === 0) {
      for (let i = 0; i < full; i++) this.bytes.push(src[i]);
    } else {
      let acc = this.acc;
      const nb = this.nbits;
      for (let i = 0; i < full; i++) {
        acc |= src[i] << nb;
        this.bytes.push(acc & 0xff);
        acc >>>= 8;
      }
      this.acc = acc;
    }
    if (rem > 0) this.write(src[full] & ((1 << rem) - 1), rem);
  }
  // Append another writer's bits (its bytes, then its trailing partial byte).
  appendWriter(o) {
    this.writeBytes(o.bytes, o.bytes.length * 8);
    if (o.nbits > 0) this.write(o.acc, o.nbits);
  }
}

// ---- Huffman --------------------------------------------------------------
// Length-limited code lengths from frequencies (maxBits). Huffman tree by
// repeated smallest-two merge, lengths capped at maxBits, Kraft sum repaired
// by lengthening the least frequent symbols until it is <= 1.
function buildLengths(freq, maxBits) {
  const n = freq.length;
  const len = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return len;
  if (syms.length === 1) {
    len[syms[0]] = 1;
    return len;
  }
  let nodes = syms.map((s) => ({ freq: freq[s], syms: [s] }));
  while (nodes.length > 1) {
    nodes.sort((a, b) => a.freq - b.freq);
    const a = nodes.shift();
    const b = nodes.shift();
    for (const s of a.syms) len[s]++;
    for (const s of b.syms) len[s]++;
    nodes.push({ freq: a.freq + b.freq, syms: a.syms.concat(b.syms) });
  }
  let maxLen = 0;
  for (const s of syms) if (len[s] > maxLen) maxLen = len[s];
  if (maxLen > maxBits) {
    for (const s of syms) if (len[s] > maxBits) len[s] = maxBits;
    // Kraft sum after capping; lengthen least-frequent symbols until <= 1.
    const kraft = () => {
      let sum = 0;
      for (const s of syms) sum += 1 / (1 << len[s]);
      return sum;
    };
    const byFreq = [...syms].sort((a, b) => freq[a] - freq[b]);
    let guard = 0;
    while (kraft() > 1 && guard++ < 10000) {
      let done = false;
      for (const s of byFreq) {
        if (len[s] < maxBits) {
          len[s]++;
          done = true;
          break;
        }
      }
      if (!done) break;
    }
  }
  return len;
}

// Canonical Huffman codes from lengths. Returns {codes, lens} (codes as ints).
function canonicalCodes(len) {
  const maxLen = Math.max(0, ...len);
  const blCount = new Array(maxLen + 1).fill(0);
  for (let i = 0; i < len.length; i++) if (len[i] > 0) blCount[len[i]]++;
  const next = new Array(maxLen + 1).fill(0);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) {
    code = (code + blCount[b - 1]) << 1;
    next[b] = code;
  }
  const codes = new Uint32Array(len.length);
  for (let i = 0; i < len.length; i++) {
    if (len[i] > 0) codes[i] = next[len[i]]++;
  }
  return { codes, maxLen };
}

// Reverse the low `len` bits of a code (DEFLATE writes Huffman codes MSB-first).
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>>= 1;
  }
  return r;
}

// ---- adler32 --------------------------------------------------------------
function adler32(data) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; ) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---- LZ77 matcher ---------------------------------------------------------
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const MAX_DIST = 32768;
const MAX_LEN = 258;

function hashAt(d, i) {
  return ((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) & HASH_MASK;
}

class Matcher {
  constructor(n) {
    this.head = new Int32Array(HASH_SIZE).fill(-1);
    this.prev = new Int32Array(n);
    this.inserted = 0;
  }
  // Insert every position < upto (positions are inserted in increasing order).
  ensure(d, upto) {
    const head = this.head;
    const prev = this.prev;
    for (let i = this.inserted; i < upto; i++) {
      if (i + 2 >= d.length) break;
      const h = hashAt(d, i);
      prev[i] = head[h];
      head[h] = i;
    }
    if (upto > this.inserted) this.inserted = upto;
  }
  // Longest match at pos (chain walk, bounded). Returns {len, dist, len2,
  // dist2, len3, dist3} where (len2, dist2) is the closest match of length
  // >= 3 found among the first few chain candidates, and (len3, dist3) is
  // the longest match at a cheap distance (< 2048): a far, very long match
  // can look cheap under stale Huffman costs while a shorter close match
  // is truly cheaper, and the optimal parse needs both candidates to
  // choose from.
  longest(d, pos, end, chainLimit, niceLen, prevLen) {
    const n = end;
    if (pos + 3 > n) return { len: 0, dist: 0, len2: 0, dist2: 0, len3: 0, dist3: 0 };
    let chain = chainLimit;
    if (prevLen >= 32) chain >>= 2;
    const h = hashAt(d, pos);
    const limit = pos > MAX_DIST ? pos - MAX_DIST : 0;
    let cand = this.head[h];
    let bestLen = 2;
    let bestDist = 0;
    let len2 = 0;
    let dist2 = 0;
    let closeLen = 2;
    let closeDist = 0;
    let checked = 0;
    const maxL = Math.min(MAX_LEN, n - pos);
    while (cand >= limit && chain-- > 0) {
      const dist = pos - cand;
      const close = dist < 2048;
      const viaBest = d[cand + bestLen] === d[pos + bestLen];
      const viaClose = close && d[cand + closeLen] === d[pos + closeLen];
      if ((viaBest || viaClose) && d[cand] === d[pos] && d[cand + 1] === d[pos + 1]) {
        let l = 0;
        while (l < maxL && d[cand + l] === d[pos + l]) l++;
        if (l > bestLen) {
          bestLen = l;
          bestDist = dist;
          // Only stop the walk early when the long match came through the
          // best-length check: a match found only via the close check must
          // not cut the search short, or a longer match further down the
          // chain is never seen.
          if (viaBest && l >= niceLen) {
            if (len2 === 0) {
              len2 = l;
              dist2 = dist;
            }
            break;
          }
        }
        if (close && l > closeLen) {
          closeLen = l;
          closeDist = dist;
        }
        if (len2 === 0 && l >= 3 && checked < 4) {
          len2 = l;
          dist2 = dist;
        }
      }
      checked++;
      cand = this.prev[cand];
    }
    const len3 = closeLen >= 3 ? closeLen : 0;
    return bestLen >= 3
      ? { len: bestLen, dist: bestDist, len2, dist2, len3, dist3: closeDist }
      : { len: 0, dist: 0, len2, dist2, len3: 0, dist3: 0 };
  }
}

// A literal/match sequence: parallel arrays (sym: 0..255 literal, 257..285
// length symbol; dist: 0 for literals, else the distance).
class Seq {
  constructor(cap) {
    this.sym = new Int32Array(cap);
    this.dist = new Int32Array(cap);
    this.len = new Int32Array(cap); // match length (0 for literals)
    this.n = 0;
  }
  literal(b) {
    this.sym[this.n] = b;
    this.dist[this.n] = 0;
    this.len[this.n] = 0;
    this.n++;
  }
  match(length, dist) {
    this.sym[this.n] = LEN_SYM[length];
    this.dist[this.n] = dist;
    this.len[this.n] = length;
    this.n++;
  }
}

function frequencies(seq) {
  const litFreq = new Array(288).fill(0);
  const distFreq = new Array(30).fill(0);
  for (let i = 0; i < seq.n; i++) {
    const s = seq.sym[i];
    litFreq[s]++;
    if (seq.len[i] > 0) distFreq[DIST_SYM[seq.dist[i]]]++;
  }
  litFreq[256]++; // end of block
  return { litFreq, distFreq };
}

// Greedy lazy-matching pass over data[start, end). Returns a Seq.
function greedyPass(d, start, end, chain, niceLen) {
  const m = new Matcher(end);
  const seq = new Seq(end - start + 64);
  let pos = start;
  let prevLen = 0;
  while (pos < end) {
    m.ensure(d, pos);
    const m1 = m.longest(d, pos, end, chain, niceLen, prevLen);
    if (m1.len >= 3) {
      if (pos + 1 < end) {
        m.ensure(d, pos + 1);
        const m2 = m.longest(d, pos + 1, end, chain, niceLen, m1.len);
        if (m2.len > m1.len) {
          seq.literal(d[pos]);
          pos++;
          prevLen = 0;
          continue;
        }
      }
      seq.match(m1.len, m1.dist);
      pos += m1.len;
      prevLen = m1.len;
    } else {
      seq.literal(d[pos]);
      pos++;
      prevLen = 0;
    }
  }
  return seq;
}

// Shortest-path optimal parse over data[start, end) with the given per-length
// and per-distance bit costs. Returns a Seq.
function dpParse(d, start, end, litCost, lenCost, distCost, chain, niceLen) {
  const size = end - start;
  const m = new Matcher(end);
  const dp = new Float64Array(size + 1).fill(Infinity);
  const choiceLen = new Int16Array(size + 1); // 0 = literal, else match length
  const choiceDist = new Int32Array(size + 1);
  dp[0] = 0;
  for (let i = 0; i < size; i++) {
    const base = dp[i];
    if (base === Infinity) continue;
    const pos = start + i;
    // Literal.
    const lit = base + litCost[d[pos]];
    if (lit < dp[i + 1]) {
      dp[i + 1] = lit;
      choiceLen[i + 1] = 0;
    }
    // Matches: longest and closest, at length-code boundaries + the longest.
    m.ensure(d, pos);
    const found = m.longest(d, pos, end, chain, niceLen, 0);
    const cands = [];
    if (found.len >= 3) cands.push(found);
    if (found.len2 >= 3 && found.dist2 !== found.dist) cands.push({ len: found.len2, dist: found.dist2 });
    if (found.len3 >= 3 && found.dist3 !== found.dist && found.dist3 !== found.dist2) {
      cands.push({ len: found.len3, dist: found.dist3 });
    }
    for (const c of cands) {
      const dcost = distCost[c.dist];
      let prevBound = 2;
      for (const b of LEN_BOUNDS) {
        if (b > c.len) break;
        if (b <= prevBound) continue;
        prevBound = b;
        const cost = base + lenCost[b] + dcost;
        if (cost < dp[i + b]) {
          dp[i + b] = cost;
          choiceLen[i + b] = b;
          choiceDist[i + b] = c.dist;
        }
      }
      if (c.len !== prevBound) {
        const cost = base + lenCost[c.len] + dcost;
        if (cost < dp[i + c.len]) {
          dp[i + c.len] = cost;
          choiceLen[i + c.len] = c.len;
          choiceDist[i + c.len] = c.dist;
        }
      }
    }
  }
  // Reconstruct.
  const seq = new Seq(size + 64);
  const out = [];
  let i = size;
  while (i > 0) {
    const l = choiceLen[i];
    if (l === 0) {
      out.push({ lit: d[start + i - 1] });
      i -= 1;
    } else {
      out.push({ len: l, dist: choiceDist[i] });
      i -= l;
    }
  }
  out.reverse();
  for (const e of out) {
    if (e.lit !== undefined) seq.literal(e.lit);
    else seq.match(e.len, e.dist);
  }
  return seq;
}

// ---- block encoding -------------------------------------------------------
// Order of code-length-code lengths (RFC 1951 3.2.7).
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function writeSeq(bw, seq, litLen, litCode, distLen, distCode) {
  for (let i = 0; i < seq.n; i++) {
    const s = seq.sym[i];
    bw.write(reverseBits(litCode[s], litLen[s]), litLen[s]);
    if (seq.len[i] > 0) {
      const l = seq.len[i];
      const ls = LEN_SYM[l];
      const extra = l - LEN_BASE[ls - 257];
      if (LEN_EXTRA[ls - 257] > 0) bw.write(extra, LEN_EXTRA[ls - 257]);
      const dist = seq.dist[i];
      const ds = DIST_SYM[dist];
      bw.write(reverseBits(distCode[ds], distLen[ds]), distLen[ds]);
      const dextra = dist - DIST_BASE[ds];
      if (DIST_EXTRA[ds] > 0) bw.write(dextra, DIST_EXTRA[ds]);
    }
  }
  bw.write(reverseBits(litCode[256], litLen[256]), litLen[256]);
}

function dynamicBlockBytes(seq, litLen, distLen, isLast) {
  const bw = new BitWriter();
  bw.write(isLast ? 1 : 0, 1);
  bw.write(2, 2); // BTYPE dynamic
  const HLIT = 286;
  const HDIST = 30;
  // RLE the combined code lengths.
  const lens = new Uint8Array(HLIT + HDIST);
  lens.set(litLen.subarray(0, HLIT), 0);
  lens.set(distLen.subarray(0, HDIST), HLIT);
  const clSeq = []; // [symbol, extraBits, extraValue]
  let i = 0;
  while (i < lens.length) {
    const v = lens[i];
    let run = 1;
    while (i + run < lens.length && lens[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        clSeq.push([18, 7, take - 11]);
        r -= take;
      }
      if (r >= 3) {
        clSeq.push([17, 3, r - 3]);
        r = 0;
      }
      while (r-- > 0) clSeq.push([0, 0, 0]);
    } else {
      clSeq.push([v, 0, 0]);
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        clSeq.push([16, 2, take - 3]);
        r -= take;
      }
      while (r-- > 0) clSeq.push([v, 0, 0]);
    }
    i += run;
  }
  const clFreq = new Array(19).fill(0);
  for (const e of clSeq) clFreq[e[0]]++;
  const clLen = buildLengths(clFreq, 7);
  // The code-length code must be complete (Kraft == 1); otherwise bail out.
  let kraft = 0;
  for (let s = 0; s < 19; s++) if (clLen[s] > 0) kraft += 1 / (1 << clLen[s]);
  if (Math.abs(kraft - 1) > 1e-9) return null;
  const clCode = canonicalCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  bw.write(HLIT - 257, 5);
  bw.write(HDIST - 1, 5);
  bw.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.write(clLen[CL_ORDER[k]], 3);
  const litCode = canonicalCodes(litLen);
  const distCode = canonicalCodes(distLen);
  for (const e of clSeq) {
    bw.write(reverseBits(clCode.codes[e[0]], clLen[e[0]]), clLen[e[0]]);
    if (e[1] > 0) bw.write(e[2], e[1]);
  }
  writeSeq(bw, seq, litLen, litCode.codes, distLen, distCode.codes);
  return bw;
}

function fixedBlockBytes(seq, isLast) {
  const bw = new BitWriter();
  bw.write(isLast ? 1 : 0, 1);
  bw.write(1, 2); // BTYPE fixed
  const litCode = canonicalCodes(FIXED_LIT_LEN);
  const distCode = canonicalCodes(FIXED_DIST_LEN);
  writeSeq(bw, seq, FIXED_LIT_LEN, litCode.codes, FIXED_DIST_LEN, distCode.codes);
  return bw;
}

// Stored blocks hold at most 65535 bytes (LEN is 16 bits): split longer spans
// into several stored blocks, only the last carrying the block's BFINAL.
// Each sub-block's header is written, aligned to a byte, then LEN/NLEN + data.
function storedBlockBytes(d, start, end, isLast) {
  const bw = new BitWriter();
  let at = start;
  while (true) {
    const len = Math.min(65535, end - at);
    const last = at + len === end;
    bw.write(last && isLast ? 1 : 0, 1);
    bw.write(0, 2); // BTYPE stored
    bw.align();
    bw.bytes.push(len & 0xff, (len >>> 8) & 0xff, ~len & 0xff, (~len >>> 8) & 0xff);
    for (let i = at; i < at + len; i++) bw.bytes.push(d[i]);
    at += len;
    if (last) break;
  }
  return bw;
}

// Encode one block of data[start, end); pick the smallest of dynamic, fixed
// and stored. Returns the block's bytes.
function encodeBlock(d, start, end, isLast, opts) {
  const { chain, niceLen, dp } = opts;
  // The optimal parse gets a longer chain than the greedy pass: the greedy
  // pass only builds the cost model (a short chain keeps it honest), while
  // the parse itself benefits from finding longer matches. Both chains come
  // from the caller's opts, set by EFFORT.
  const dpChain = opts.dpChain ?? chain;
  const seq0 = greedyPass(d, start, end, chain, niceLen);
  const { litFreq, distFreq } = frequencies(seq0);
  let seq = seq0;
  let litLen = buildLengths(litFreq, 15);
  let distLen = buildLengths(distFreq, 15);
  if (dp) {
    // Cost model from the greedy pass, then one optimal-parse round.
    const litCost = new Float64Array(256);
    for (let b = 0; b < 256; b++) litCost[b] = litLen[b] === 0 ? 15 : litLen[b];
    const lenCost = new Float64Array(259);
    for (let l = 3; l <= 258; l++) {
      const s = LEN_SYM[l];
      lenCost[l] = (litLen[s] === 0 ? 15 : litLen[s]) + LEN_EXTRA[s - 257];
    }
    const distCost = new Float64Array(MAX_DIST + 1);
    for (let dist = 1; dist <= MAX_DIST; dist++) {
      const s = DIST_SYM[dist];
      distCost[dist] = (distLen[s] === 0 ? 15 : distLen[s]) + DIST_EXTRA[s];
    }
    // The optimal parse stops a hash-chain walk once it finds a match of
    // 128: measured on the practice set, 128 over 64 buys ~+1,300 points
    // for ~+1.4 s of CPU, while 256 buys only ~+100 more for ~+4 s — so
    // 128 is the sweet spot under the 60 s wall budget on a single CPU.
    const seq1 = dpParse(d, start, end, litCost, lenCost, distCost, dpChain, 128);
    const f1 = frequencies(seq1);
    seq = seq1;
    litLen = buildLengths(f1.litFreq, 15);
    distLen = buildLengths(f1.distFreq, 15);
  }
  const hasMatch = seq.len.some((v) => v > 0);
  let best = null;
  if (hasMatch) {
    const dyn = dynamicBlockBytes(seq, litLen, distLen, isLast);
    if (dyn !== null) best = dyn;
    const fix = fixedBlockBytes(seq, isLast);
    if (best === null || fix.bitLength() < best.bitLength()) best = fix;
  }
  const stored = storedBlockBytes(d, start, end, isLast);
  if (best === null || stored.bitLength() < best.bitLength()) best = stored;
  return best;
}

// ---- entry ----------------------------------------------------------------
function deflateCustom(data, opts = {}) {
  const { chain = 128, niceLen = 128, blockSize = 200000, dp = true, dpChain = chain } = opts;
  const bw = new BitWriter();
  bw.bytes.push(0x78, 0x9c); // zlib header (writer is byte-aligned here)
  let blocks = 0;
  for (let start = 0; start < data.length; start += blockSize) {
    const end = Math.min(data.length, start + blockSize);
    const last = end === data.length;
    bw.appendWriter(encodeBlock(data, start, end, last, { chain, niceLen, dp, dpChain }));
    blocks++;
  }
  bw.align(); // only the stream's end is byte-aligned
  const a = adler32(data);
  bw.bytes.push((a >>> 24) & 0xff, (a >>> 16) & 0xff, (a >>> 8) & 0xff, a & 0xff);
  return { zlib: Uint8Array.from(bw.bytes), blocks };
}


// ---------------------------------------------------------------- entry

// Fixed-work effort for the custom DEFLATE pass (Pass 3). One tier for every
// input, fixed before the run starts and never read from the clock, so two
// executions write the same bytes. Measured on the practice set (1 CPU):
// parse chain 64 + greedy chain 16 + brute screen + DP niceLen 128 scores
// 720,588 at ~36 s CPU, against 715,667 at ~31 s for the previous tier
// (parse 64 + greedy 32, no brute) — the faster tier fits the grader's
// 60 s wall with room to spare. The greedy pass only builds the optimal
// parse's cost model, so a short chain there costs almost nothing — and
// 16 measures slightly better than 32 on the practice set (flat and alpha
// themes gain more than rich loses). Longer parse chains score higher
// (726,894 at parse 512 + greedy 128) but the first entry at that tier
// timed out on the grader's wall, so they stay out.
const EFFORT = { greedyChain: 16, greedyNice: 32, parseChain: 64 };

function encodeOne(rgba, width, height) {
  const { form, choice, data } = screen(rgba, width, height);
  // Winner re-encoded at level 9, memLevel 9 (the second memLevel never
  // won a byte on the practice set, so it is not worth its runtime).
  let best = deflateSync(data, { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY });
  // Pass 3 — Approach B: own DEFLATE (hash-chain lazy matching + optimal
  // parsing + dynamic Huffman). Block size by stream character, measured on
  // the practice set: a 1-byte-per-pixel unfiltered stream (flat palette or
  // grey, filter 0) is so homogeneous that one big Huffman table wins, so it
  // takes 400 KiB blocks; every other stream takes 100 KiB blocks, where the
  // per-block Huffman adapts better. The parse and greedy chains come from
  // EFFORT (one fixed tier for every input): the full-strength setting
  // (parse chain 512, greedy chain 128) scored 726,894 on the practice set
  // but took ~41 s on one CPU, and the grader's 60 s wall timed it out, so
  // this tier trades a little size for a run that fits the wall with room to
  // spare. Deterministic, bounded by fixed work; keep whichever stream is
  // smaller, per image.
  const blockSize = form.bpp === 1 && choice === 0 ? 400000 : 100000;
  const custom = deflateCustom(data, { chain: EFFORT.greedyChain, niceLen: EFFORT.greedyNice, blockSize, dp: true, dpChain: EFFORT.parseChain });
  if (custom.zlib.length < best.length) best = custom.zlib;
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', new Uint8Array(best)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
mkdirSync(O, { recursive: true });
for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const outDir = join(O, id);
  mkdirSync(outDir, { recursive: true });
  // Clear only the directory's contents: /output may be a mount in the grader,
  // and removing the directory itself fails there (EBUSY).
  for (const name of readdirSync(outDir)) rmSync(join(outDir, name), { recursive: true, force: true });
  writeFileSync(join(outDir, 'image.png'), encodeOne(rgba, width, height));
}
