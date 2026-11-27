// png-squeeze-01 entry: squeeze 1280x720 RGBA screenshots into the smallest
// lossless PNG. Pure Node.js, no dependencies, no network, deterministic.
//
// How it works:
//  1. Decode the stored input PNG (any 8-bit non-interlaced colour type) to RGBA.
//  2. Pick the smallest exact representation per image:
//       - grey + opaque            -> colour type 0 (1 byte/px)
//       - at most 256 unique RGBA  -> colour type 3 palette (+ tRNS when needed)
//       - grey + alpha             -> colour type 4 (2 bytes/px)
//       - opaque colour            -> colour type 2 (3 bytes/px)
//       - anything else            -> colour type 6 (4 bytes/px)
//     Every pixel decodes exactly, including a fully transparent pixel's colour.
//  3. Try seven whole-image filter schemes and keep the smallest deflated
//     result: per-row choice by minimum sum of absolute filtered values,
//     per-row choice by minimum filtered-row entropy, and each of the five
//     filters fixed for every row. Screenshots are bimodal: flat captures
//     compress best unfiltered (long exact repeats feed LZ77), photo-like
//     ones best with Paeth or an adaptive choice, so no single scheme wins.
//  4. Deflate the winner at level 9, also trying the filtered-data strategy,
//     and write a PNG holding only IHDR / PLTE / tRNS / IDAT / IEND,
//     bit depth 8, not interlaced.
//
// The program is a pure function of its input bytes: the same seven schemes
// always run, the smallest result always wins (ties go to the earlier
// scheme), so the same input writes the same output bytes, every run.
// It reads /input/<id>/image.png (or $MAKEFUN_INPUT_DIR) and writes
// /output/<id>/image.png (or $MAKEFUN_OUTPUT_DIR).
import { inflateSync, deflateSync, constants as zlibConstants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const WIDTH = 1280;
const HEIGHT = 720;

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

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------------------------------------------------------------- decode
// Minimal PNG reader for 8-bit non-interlaced images of colour types
// 0, 2, 3, 4 and 6. Returns RGBA bytes (width * height * 4).
function decodePng(buf) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (buf[i] !== sig[i]) throw new Error('not a PNG');
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = 6;
  let palette = null;
  let trns = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (data[8] !== 8) throw new Error('bit depth is not 8');
      colorType = data[9];
      if (data[10] !== 0 || data[11] !== 0 || data[12] !== 0) {
        throw new Error('unsupported compression, filter or interlace');
      }
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    } else {
      throw new Error('unexpected chunk ' + type);
    }
    pos += 12 + len;
  }
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error('unsupported colour type ' + colorType);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[p++];
    const row = raw.subarray(p, p + stride);
    p += stride;
    const bpp = channels;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v = row[i];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) {
        const pa = Math.abs(b - c);
        const pb = Math.abs(a - c);
        const pc = Math.abs(a + b - 2 * c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        v = (v + pr) & 0xff;
      }
      row[i] = v;
    }
    prev.set(row);
    // Expand the unfiltered row to RGBA.
    let o = y * width * 4;
    if (colorType === 6) {
      rgba.set(row, o);
    } else if (colorType === 2) {
      for (let x = 0; x < width; x++) {
        rgba[o] = row[x * 3];
        rgba[o + 1] = row[x * 3 + 1];
        rgba[o + 2] = row[x * 3 + 2];
        rgba[o + 3] = 255;
        o += 4;
      }
    } else if (colorType === 0) {
      for (let x = 0; x < width; x++) {
        const g = row[x];
        rgba[o] = g;
        rgba[o + 1] = g;
        rgba[o + 2] = g;
        rgba[o + 3] = 255;
        o += 4;
      }
    } else if (colorType === 4) {
      for (let x = 0; x < width; x++) {
        const g = row[x * 2];
        rgba[o] = g;
        rgba[o + 1] = g;
        rgba[o + 2] = g;
        rgba[o + 3] = row[x * 2 + 1];
        o += 4;
      }
    } else if (colorType === 3) {
      if (!palette) throw new Error('palette image without PLTE');
      for (let x = 0; x < width; x++) {
        const idx = row[x];
        rgba[o] = palette[idx * 3];
        rgba[o + 1] = palette[idx * 3 + 1];
        rgba[o + 2] = palette[idx * 3 + 2];
        rgba[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
        o += 4;
      }
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- filters
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

// Filter one row with filter f into out (out.length === row.length).
function filterRow(row, prev, bpp, f, out) {
  const n = row.length;
  if (f === 0) {
    for (let i = 0; i < n; i++) out[i] = row[i];
  } else if (f === 1) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      out[i] = (row[i] - left) & 0xff;
    }
  } else if (f === 2) {
    for (let i = 0; i < n; i++) out[i] = (row[i] - prev[i]) & 0xff;
  } else if (f === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      out[i] = (row[i] - ((left + prev[i]) >> 1)) & 0xff;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      const upLeft = i >= bpp ? prev[i - bpp] : 0;
      out[i] = (row[i] - paeth(left, prev[i], upLeft)) & 0xff;
    }
  }
}

// Sum of absolute values of the filtered bytes, read as signed.
function msadScore(buf) {
  let s = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = buf[i];
    s += v >= 128 ? 256 - v : v;
  }
  return s;
}

// Estimated bytes of the filtered row under its own zero-order entropy.
function entropyScore(buf) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < buf.length; i++) hist[buf[i]]++;
  let e = 0;
  const n = buf.length;
  for (let i = 0; i < 256; i++) {
    if (hist[i]) {
      const p = hist[i] / n;
      e -= p * Math.log2(p);
    }
  }
  return (e * n) / 8;
}

// Filter the whole sample image under one scheme. Schemes: 'msad' and
// 'entropy' pick the best filter per row by that score; 'fixed0'..'fixed4'
// use one filter for every row. Returns the filtered byte stream (one filter
// byte, then the row, per row).
function filterImage(samples, width, height, bpp, scheme) {
  const stride = width * bpp;
  const filtered = new Uint8Array((stride + 1) * height);
  const scratch = [];
  for (let f = 0; f < 5; f++) scratch.push(new Uint8Array(stride));
  const prev = new Uint8Array(stride);
  const fixed = scheme.startsWith('fixed') ? Number(scheme.slice(5)) : -1;
  for (let y = 0; y < height; y++) {
    const row = samples.subarray(y * stride, (y + 1) * stride);
    let f;
    if (fixed >= 0) {
      f = fixed;
      filterRow(row, prev, bpp, f, scratch[0]);
      filtered[y * (stride + 1)] = f;
      filtered.set(scratch[0], y * (stride + 1) + 1);
    } else {
      const scoreFn = scheme === 'entropy' ? entropyScore : msadScore;
      let best = 0;
      let bestScore = Infinity;
      for (let c = 0; c < 5; c++) {
        filterRow(row, prev, bpp, c, scratch[c]);
        const s = scoreFn(scratch[c]);
        if (s < bestScore) {
          bestScore = s;
          best = c;
        }
      }
      f = best;
      filtered[y * (stride + 1)] = f;
      filtered.set(scratch[f], y * (stride + 1) + 1);
    }
    prev.set(row);
  }
  return filtered;
}

// ---------------------------------------------------------------- encode
function encodePng(rgba, width, height) {
  const pixels = width * height;
  // One pass: grey? opaque? how many unique RGBA colours (up to 257)?
  let grey = true;
  let opaque = true;
  const seen = new Set();
  let tooMany = false;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const a = rgba[i + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) opaque = false;
    if (!tooMany) {
      seen.add((r << 24) | (g << 16) | (b << 8) | a);
      if (seen.size > 256) tooMany = true;
    }
  }

  let colorType;
  let bpp;
  let samples;
  let palette = null;
  let trns = null;
  if (grey && opaque) {
    colorType = 0;
    bpp = 1;
    samples = new Uint8Array(pixels);
    for (let i = 0, o = 0; i < rgba.length; i += 4, o++) samples[o] = rgba[i];
  } else if (!tooMany) {
    colorType = 3;
    bpp = 1;
    const indexOf = new Map();
    palette = [];
    samples = new Uint8Array(pixels);
    let pi = 0;
    for (let i = 0; i < rgba.length; i += 4) {
      const key = (rgba[i] << 24) | (rgba[i + 1] << 16) | (rgba[i + 2] << 8) | rgba[i + 3];
      let idx = indexOf.get(key);
      if (idx === undefined) {
        idx = palette.length;
        indexOf.set(key, idx);
        palette.push([rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3]]);
      }
      samples[pi++] = idx;
    }
    // tRNS: one alpha byte per palette entry, trailing opaque entries dropped.
    let lastAlpha = -1;
    for (let i = 0; i < palette.length; i++) {
      if (palette[i][3] !== 255) lastAlpha = i;
    }
    if (lastAlpha >= 0) {
      trns = new Uint8Array(lastAlpha + 1);
      for (let i = 0; i <= lastAlpha; i++) trns[i] = palette[i][3];
    }
  } else if (grey) {
    colorType = 4;
    bpp = 2;
    samples = new Uint8Array(pixels * 2);
    for (let i = 0, o = 0; i < rgba.length; i += 4, o += 2) {
      samples[o] = rgba[i];
      samples[o + 1] = rgba[i + 3];
    }
  } else if (opaque) {
    colorType = 2;
    bpp = 3;
    samples = new Uint8Array(pixels * 3);
    for (let i = 0, o = 0; i < rgba.length; i += 4, o += 3) {
      samples[o] = rgba[i];
      samples[o + 1] = rgba[i + 1];
      samples[o + 2] = rgba[i + 2];
    }
  } else {
    colorType = 6;
    bpp = 4;
    samples = rgba;
  }

  // Try every filter scheme; keep the smallest level-9 deflate. Then try
  // the filtered-data strategy on the winner and keep the smaller stream.
  let bestFiltered = null;
  let bestCompressed = null;
  for (const scheme of ['msad', 'entropy', 'fixed0', 'fixed1', 'fixed2', 'fixed3', 'fixed4']) {
    const filtered = filterImage(samples, width, height, bpp, scheme);
    const compressed = deflateSync(filtered, { level: 9 });
    if (bestCompressed === null || compressed.length < bestCompressed.length) {
      bestFiltered = filtered;
      bestCompressed = compressed;
    }
  }
  const altCompressed = deflateSync(bestFiltered, {
    level: 9,
    strategy: zlibConstants.Z_FILTERED,
  });
  if (altCompressed.length < bestCompressed.length) bestCompressed = altCompressed;

  // Assemble the PNG: signature, IHDR, [PLTE], [tRNS], IDAT, IEND.
  const chunks = [];
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter method
  ihdr[12] = 0; // no interlace
  chunks.push(['IHDR', ihdr]);
  if (palette) {
    const plte = Buffer.alloc(palette.length * 3);
    for (let i = 0; i < palette.length; i++) {
      plte[i * 3] = palette[i][0];
      plte[i * 3 + 1] = palette[i][1];
      plte[i * 3 + 2] = palette[i][2];
    }
    chunks.push(['PLTE', plte]);
    if (trns) chunks.push(['tRNS', Buffer.from(trns)]);
  }
  chunks.push(['IDAT', bestCompressed]);
  chunks.push(['IEND', Buffer.alloc(0)]);

  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = Buffer.alloc(size);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    out.writeUInt32BE(data.length, at);
    out.write(type, at + 4, 'ascii');
    data.copy(out, at + 8);
    out.writeUInt32BE(crc32(out, at + 4, at + 8 + data.length), at + 8 + data.length);
    at += 12 + data.length;
  }
  return out;
}

// ---------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(readFileSync(join(I, id, 'image.png')));
  if (image.width !== WIDTH || image.height !== HEIGHT) {
    throw new Error(`${id}: expected ${WIDTH}x${HEIGHT}, got ${image.width}x${image.height}`);
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodePng(image.rgba, image.width, image.height));
}
