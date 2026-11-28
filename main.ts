// png-squeeze-01-run-20261127: squeeze 1280x720 RGBA screenshots into the smallest
// lossless PNG. Node standard library only (node:zlib for deflate).
//
// Pipeline per instance:
//   1. decode the stored input PNG to RGBA (own decoder; bit depth 8, types 0/2/3/4/6),
//   2. analyse it (opaque? grey? distinct colours?) and build the exact forms that can
//      hold it: palette (colour type 3, transparent entries first) when it has at most
//      256 colours, grey / grey+alpha / RGB / RGBA otherwise, with a tRNS key when one
//      fully transparent value covers every transparent pixel and no opaque pixel uses it,
//   3. for every form, try a set of filter choices (fixed filters, minimum-sum,
//      fewest-distinct-pairs, and a per-row brute force that weighs each filter by the
//      bytes deflate actually writes for that row), screen each with zlib level 6 and
//      keep the smallest,
//   4. write the winner with zlib level 9, in one IDAT, only IHDR / PLTE / tRNS /
//      IDAT / IEND chunks, bit depth 8, no interlace; and when the winner's zlib
//      stream is large, also try a hand-built optimal-parsing deflate (hash-chain
//      matches, dynamic-programming parse, length-limited Huffman with an exact
//      Kraft repair) and keep whichever stream is smaller.
//
// Everything is a pure function of the input bytes: no clock, no randomness, no
// environment reads, so two runs write byte-identical outputs. The work budget is
// fixed by the number of candidates screened, never by elapsed time.
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const W = 1280;
const H = 720;
const N = W * H;

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
const FINAL = Object.freeze({ level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY });
const FINAL_FILTERED = Object.freeze({ level: 9, memLevel: 9, strategy: constants.Z_FILTERED });

// ---------------------------------------------------------------- CRC-32

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------------------------------------------------------------- PNG writer

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0);
    out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2);
    out[at + 7] = type.charCodeAt(3);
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

// ---------------------------------------------------------------- PNG decoder

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Decode a bit-depth-8, non-interlaced PNG of colour type 0/2/3/4/6 to RGBA. */
function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(`${type} CRC mismatch`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], interlace: data[12] };
      if (header.depth !== 8 || !Object.hasOwn(CHANNELS, header.colourType) || header.interlace !== 0) {
        throw new Error('unsupported IHDR');
      }
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error(`unexpected chunk ${type}`);
  }
  if (!ended || idat.length === 0) throw new Error('no IEND or no IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT inflates to the wrong length');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else throw new Error(`bad filter type ${ft}`);
  }
  const rgba = new Uint8Array(N * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < N; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < N; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < N; i++, s += 2, d += 4) {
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
    for (let i = 0, d = 0; i < N; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- analysis

/** What the image holds: whether every pixel is opaque, whether every pixel is grey, and its colours when at most 256. */
function analyse(rgba) {
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, N);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < N; i++, d += 4) {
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
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
        const b = new Uint8Array(Uint32Array.of(c).buffer);
        return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
      });
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value (grey sample or RGB triple) the image may key by
 * tRNS instead of an alpha channel: every pixel opaque or that exact value at alpha 0,
 * and no opaque pixel of the same value. Null when there is none.
 */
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

/** The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA. */
function samplesOf(rgba, ct) {
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(N * ch);
  for (let i = 0, d = 0, s = 0; i < N; i++, d += 4, s += ch) {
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

// ---------------------------------------------------------------- palette

function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

/** First-appearance order: palette entries in the order their colour first shows up scanning the image. */
function paletteOrderAppearance(rgba, colours) {
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, N);
  const first = new Map();
  for (let i = 0; i < N; i++) {
    const c = u32[i];
    if (!first.has(c)) first.set(c, i);
  }
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    return first.get(x.word) - first.get(y.word) || x.word - y.word;
  });
}

/** The palette form: {plte, trns, indices}. Transparent entries first so tRNS is short. */
function paletteForm(rgba, colours, order) {
  const entries = order === 'appearance' ? paletteOrderAppearance(rgba, colours) : paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, N);
  const indices = new Uint8Array(N);
  for (let i = 0; i < N; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// ---------------------------------------------------------------- filters

/** Row `cur` (stride samples, bpp a pixel, `prev` the row above or null) filtered by `type` into out. */
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

/** The sum of a filtered row's bytes read as signed (-128 to 127), absolute. */
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** The fewest-distinct-pairs heuristic's cost: distinct pairs of neighbouring bytes. */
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

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

/**
 * The raw data of an image of `samples` (height rows of width x bpp samples), each row
 * behind its filter byte, by `choice`: a filter type (0 to 4) for every row, or
 * 'minsum', 'pairs' or 'brute' (per row: the filter whose trial the deflate of that
 * single row, after the 32 KiB written before it, writes smallest; the lower type on
 * a tie).
 */
function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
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

/** The filter choices each form is screened with. */
const FILTERS = Object.freeze({
  palette: Object.freeze([0, 'minsum', 'brute']),
  paletteByLuminance: Object.freeze([0, 'minsum', 'brute']),
  channels: Object.freeze([0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute']),
});

/** The forms the image can be written in exactly: each {colourType, bpp, samples, plte, trns, filters}. */
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', FILTERS.palette],
      ['luminance', FILTERS.paletteByLuminance],
      ['appearance', FILTERS.paletteByLuminance],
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS.channels });
  return forms;
}

/** The bytes a form's PLTE and tRNS chunks take in its file. */
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/**
 * The screen's best two candidates for an image: each {form, choice, data, zlib
 * (its level-6 stream), bytes (that stream plus its form's PLTE and tRNS chunks)};
 * the first on a tie. The level-6 stream is kept so the final step can compare it
 * against level-9 re-deflates of the same data: zlib's level 9 is not always smaller
 * than its level 6 on a given stream.
 */
function screen(rgba, width, height) {
  const top = [];
  let spare = null;
  const consider = (cand) => {
    top.push(cand);
    top.sort((a, b) => a.bytes - b.bytes);
    if (top.length > 2) {
      const dropped = top.pop();
      if (dropped.data !== spare) spare = dropped.data;
    }
  };
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(
        form.samples,
        width,
        height,
        form.bpp,
        choice,
        spare !== null && spare.length === size ? spare : new Uint8Array(size),
      );
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      consider({ form, choice, data, zlib: new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length), bytes });
    }
  }
  return top;
}

/** The smallest stream of `data` among its level-6 stream and level-9 re-deflates (default and filtered strategies). */
function bestStream(data, l6) {
  let best = l6;
  for (const opts of [FINAL, FINAL_FILTERED]) {
    const s = deflateSync(data, opts);
    if (s.length < best.length) best = s;
  }
  return best;
}

// ---------------------------------------------------------------- optimal-parsing deflate
//
// A zopfli-style single-dynamic-block deflate: hash-chain longest-match search,
// optimal parsing by dynamic programming over a cost model refined from the
// parse's own token frequencies, and a hand-built Huffman code (length-limited
// to 15, with an exact Kraft repair so the code is always a valid complete
// code). It beats zlib's level 9 on large, match-rich streams (the rich-colour
// and transparent-background images) and loses on small ones, so the main loop
// only runs it when the best zlib stream is large, and keeps whichever stream
// is smaller. Pure function of the input bytes: deterministic.

const OPT_DEFLATE_MIN = 40960;

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function optLenSymbol(len) {
  let lo = 0, hi = 28;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (LEN_BASE[m] <= len) lo = m; else hi = m - 1; }
  return lo;
}
function optDistSymbol(d) {
  let lo = 0, hi = 29;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (DIST_BASE[m] <= d) lo = m; else hi = m - 1; }
  return lo;
}

function optAdler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/**
 * Length-limited Huffman code lengths from frequencies. Builds the Huffman
 * tree, caps at maxLen, applies zlib's overflow fix, then repairs the counts
 * so the Kraft sum is exactly 1 (the overflow fix can leave the code
 * over-subscribed when deep subtrees hold more than two leaves), falling back
 * to a balanced complete tree if the repair cannot reach it. Lengths are
 * reassigned so the most frequent symbols stay shortest.
 */
function optHuffmanLengths(freqs, maxLen) {
  const n = freqs.length;
  const lengths = new Array(n).fill(0);
  const syms = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  const heap = syms.map((s) => ({ w: freqs[s], sym: s, left: null, right: null }));
  const cmp = (a, b) => a.w - b.w || (a.sym ?? 1e9) - (b.sym ?? 1e9);
  heap.sort(cmp);
  const pop = () => heap.shift();
  const push = (node) => {
    let lo = 0, hi = heap.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (cmp(node, heap[m]) < 0) hi = m; else lo = m + 1; }
    heap.splice(lo, 0, node);
  };
  while (heap.length > 1) {
    const a = pop(), b = pop();
    push({ w: a.w + b.w, sym: null, left: a, right: b });
  }
  const assign = (node, depth) => {
    if (node.sym !== null) { lengths[node.sym] = depth; return; }
    assign(node.left, depth + 1);
    assign(node.right, depth + 1);
  };
  assign(heap[0], 0);
  const blen = new Array(maxLen + 1).fill(0);
  let overflow = 0;
  for (let i = 0; i < n; i++) {
    if (lengths[i] > maxLen) { lengths[i] = maxLen; overflow++; }
    if (lengths[i] > 0) blen[lengths[i]]++;
  }
  while (overflow > 0) {
    let m = maxLen - 1;
    while (blen[m] === 0) m--;
    blen[m]--; blen[m + 1] += 2; blen[maxLen]--; overflow -= 2;
  }
  // Exact Kraft repair in integer units of 2^-maxLen; a complete code has
  // KraftInt == 2^maxLen. Lengthening l -> l+1 removes 2^(maxLen-1-l) units;
  // shortening m -> m-1 adds 2^(maxLen-m) units.
  const kraftTarget = 2 ** maxLen;
  const kraftInt = () => {
    let s = 0;
    for (let l = 1; l <= maxLen; l++) s += blen[l] * 2 ** (maxLen - l);
    return s;
  };
  let k = kraftInt();
  while (k > kraftTarget) {
    let l = maxLen - 1;
    while (l > 0 && blen[l] === 0) l--;
    if (l === 0) break;
    blen[l]--; blen[l + 1]++;
    k -= 2 ** (maxLen - 1 - l);
  }
  while (k < kraftTarget) {
    const need = kraftTarget - k;
    let m = maxLen;
    while (m > 1 && (blen[m] === 0 || 2 ** (maxLen - m) > need)) m--;
    if (m <= 1) break;
    blen[m]--; blen[m - 1]++;
    k += 2 ** (maxLen - m);
  }
  if (k !== kraftTarget) {
    // Balanced complete tree over the used symbols (valid by construction).
    const m = syms.length;
    const d = Math.floor(Math.log2(m));
    const r = m - 2 ** d;
    blen.fill(0);
    blen[d] = 2 ** d - r;
    blen[d + 1] = 2 * r;
  }
  const order = syms.slice().sort((a, b) => freqs[b] - freqs[a] || lengths[a] - lengths[b]);
  const newLen = new Array(n).fill(0);
  let idx = 0;
  for (let l = 1; l <= maxLen; l++) {
    for (let c = 0; c < blen[l]; c++) newLen[order[idx++]] = l;
  }
  return newLen;
}

function optCanonicalCodes(lengths) {
  const maxLen = Math.max(...lengths);
  const blCount = new Array(maxLen + 1).fill(0);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const codes = new Array(lengths.length).fill(0);
  const next = new Array(maxLen + 1).fill(0);
  let code = 0;
  for (let l = 1; l <= maxLen; l++) {
    code = (code + blCount[l - 1]) << 1;
    next[l] = code;
  }
  for (let i = 0; i < lengths.length; i++) {
    const l = lengths[i];
    if (l > 0) { codes[i] = next[l]; next[l]++; }
  }
  return { codes, maxLen };
}

class OptBitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  write(code, len) {
    this.acc |= code << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  // Huffman codes are written most-significant bit first.
  writeRev(code, len) {
    let rev = 0;
    for (let i = 0; i < len; i++) { rev = (rev << 1) | ((code >> i) & 1); }
    this.write(rev, len);
  }
  finish() {
    if (this.nbits > 0) this.bytes.push(this.acc & 0xff);
    return new Uint8Array(this.bytes);
  }
}

const OPT_HASH_BITS = 15;
const OPT_HASH_SIZE = 1 << OPT_HASH_BITS;
const OPT_HASH_MASK = OPT_HASH_SIZE - 1;
const OPT_MAX_MATCH = 258;

/** Longest match (and its distance) at every position, by hash chains. */
function optFindMatches(data) {
  const n = data.length;
  const head = new Int32Array(OPT_HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const bestLen = new Uint16Array(n);
  const bestDist = new Int32Array(n);
  const hashAt = (i) => ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & OPT_HASH_MASK;
  for (let i = 0; i < n; i++) {
    if (i + 3 > n) { bestLen[i] = 0; bestDist[i] = 0; continue; }
    const h = hashAt(i);
    let cand = head[h];
    let best = 0;
    let bestD = 0;
    let chain = 0;
    const maxLen = Math.min(OPT_MAX_MATCH, n - i);
    while (cand >= 0 && chain < 64) {
      const d = i - cand;
      if (d > 32768) break;
      if (data[cand + best] === data[i + best]) {
        let len = 0;
        while (len < maxLen && data[cand + len] === data[i + len]) len++;
        if (len > best) {
          best = len;
          bestD = d;
          if (len >= maxLen) break;
        }
      }
      cand = prev[cand];
      chain++;
    }
    bestLen[i] = best;
    bestDist[i] = bestD;
    prev[i] = head[h];
    head[h] = i;
  }
  return { bestLen, bestDist };
}

/** Optimal parsing: cheapest literal/match walk over the match table. */
function optParse(data, bestLen, bestDist, litLen, lenLen, distLen) {
  const n = data.length;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const choice = new Int16Array(n + 1);
  const choiceDist = new Int32Array(n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    if (c === Infinity) continue;
    const lc = c + litLen[data[i]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; choice[i + 1] = 0; }
    const L = bestLen[i];
    if (L >= 3) {
      const d = bestDist[i];
      const ds = optDistSymbol(d);
      const dc = distLen[ds] + DIST_EXTRA[ds];
      const from = Math.max(3, L - 7);
      for (let len = L; len >= from; len--) {
        const ls = optLenSymbol(len);
        const mc = c + lenLen[257 + ls] + LEN_EXTRA[ls] + dc;
        if (mc < cost[i + len]) { cost[i + len] = mc; choice[i + len] = len; choiceDist[i + len] = d; }
      }
      if (from > 3) {
        const ls = optLenSymbol(3);
        const mc = c + lenLen[257 + ls] + LEN_EXTRA[ls] + dc;
        if (mc < cost[i + 3]) { cost[i + 3] = mc; choice[i + 3] = 3; choiceDist[i + 3] = d; }
      }
    }
  }
  const tokens = [];
  let i = n;
  while (i > 0) {
    const len = choice[i];
    if (len === 0) { tokens.push({ lit: data[i - 1] }); i--; }
    else { tokens.push({ len, dist: choiceDist[i] }); i -= len; }
  }
  tokens.reverse();
  return tokens;
}

function optTokenFrequencies(tokens) {
  const litFreq = new Array(288).fill(0);
  const distFreq = new Array(30).fill(0);
  for (const t of tokens) {
    if (t.lit !== undefined) litFreq[t.lit]++;
    else {
      litFreq[257 + optLenSymbol(t.len)]++;
      distFreq[optDistSymbol(t.dist)]++;
    }
  }
  litFreq[256] = 1;
  return { litFreq, distFreq };
}

const OPT_CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** Emit the tokens as one dynamic-Huffman deflate block. */
function optEmitBlock(bw, tokens, litLengths, distLengths) {
  const { codes: litCodes } = optCanonicalCodes(litLengths);
  const { codes: distCodes } = optCanonicalCodes(distLengths);
  let hlit = 288;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  const seq = litLengths.slice(0, hlit).concat(distLengths.slice(0, hdist));
  const clItems = [];
  for (let i = 0; i < seq.length;) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); clItems.push([18, 7, take - 11]); r -= take; }
      if (r >= 3) { clItems.push([17, 3, r - 3]); r = 0; }
      while (r > 0) { clItems.push([0, 0, 0]); r--; }
    } else {
      clItems.push([v, 0, 0]);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); clItems.push([16, 2, take - 3]); r -= take; }
      while (r > 0) { clItems.push([v, 0, 0]); r--; }
    }
    i += run;
  }
  const clFreq = new Array(19).fill(0);
  for (const [s] of clItems) clFreq[s]++;
  const clLengths = optHuffmanLengths(clFreq, 7);
  const { codes: clCodes } = optCanonicalCodes(clLengths);
  let hclen = 19;
  while (hclen > 4 && clLengths[OPT_CL_ORDER[hclen - 1]] === 0) hclen--;

  bw.write(1, 1);
  bw.write(2, 2);
  bw.write(hlit - 257, 5);
  bw.write(hdist - 1, 5);
  bw.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.write(clLengths[OPT_CL_ORDER[k]], 3);
  for (const [s, eb, ev] of clItems) {
    bw.writeRev(clCodes[s], clLengths[s]);
    if (eb > 0) bw.write(ev, eb);
  }
  for (const t of tokens) {
    if (t.lit !== undefined) {
      bw.writeRev(litCodes[t.lit], litLengths[t.lit]);
    } else {
      const ls = optLenSymbol(t.len);
      bw.writeRev(litCodes[257 + ls], litLengths[257 + ls]);
      if (LEN_EXTRA[ls] > 0) bw.write(t.len - LEN_BASE[ls], LEN_EXTRA[ls]);
      const ds = optDistSymbol(t.dist);
      bw.writeRev(distCodes[ds], distLengths[ds]);
      if (DIST_EXTRA[ds] > 0) bw.write(t.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.writeRev(litCodes[256], litLengths[256]);
}

/** The optimal-parsing deflate of `data` as a zlib stream (0x78DA + Adler-32). */
function optDeflate(data) {
  const { bestLen, bestDist } = optFindMatches(data);
  let litLen = new Array(288).fill(8);
  let distLen = new Array(30).fill(8);
  let tokens = null;
  for (let iter = 0; iter < 3; iter++) {
    tokens = optParse(data, bestLen, bestDist, litLen, litLen, distLen);
    const { litFreq, distFreq } = optTokenFrequencies(tokens);
    litLen = optHuffmanLengths(litFreq, 15);
    distLen = optHuffmanLengths(distFreq, 15);
  }
  const bw = new OptBitWriter();
  optEmitBlock(bw, tokens, litLen, distLen);
  const body = bw.finish();
  const out = new Uint8Array(body.length + 6);
  out[0] = 0x78; out[1] = 0xda;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(2 + body.length, optAdler32(data));
  return out;
}

/** The PNG of an image of `form` whose IDAT holds the zlib stream `idat`. */
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- main

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const { width, height, rgba } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (width !== W || height !== H) throw new Error(`${id}: not ${W}x${H}`);
  // Re-deflate the screen's best two candidates at level 9 (default and filtered
  // strategies) as well as keeping their level-6 streams, and write the smallest
  // whole file (stream plus that form's PLTE/tRNS chunks). Then, when the best
  // zlib stream is large, try the optimal-parsing deflate on the same data and
  // keep whichever stream is smaller.
  let winner = null;
  for (const cand of screen(rgba, width, height)) {
    const stream = bestStream(cand.data, cand.zlib);
    const bytes = stream.length + chunkBytes(cand.form);
    if (winner === null || bytes < winner.bytes) winner = { form: cand.form, stream, bytes, data: cand.data };
  }
  if (winner.stream.length > OPT_DEFLATE_MIN) {
    const opt = optDeflate(winner.data);
    if (opt.length < winner.stream.length) {
      winner = { form: winner.form, stream: opt, bytes: opt.length + chunkBytes(winner.form), data: winner.data };
    }
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), pngOfForm(width, height, winner.form, winner.stream));
}
