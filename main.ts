import { readFileSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { inflateSync, deflateSync } from "node:zlib";

type ColourType = 0 | 2 | 3 | 4 | 6;
type Strategy = 0 | 1 | 2 | 3 | 4 | "minsum" | "pairs" | "brute";

interface Image {
  width: number;
  height: number;
  rgba: Uint8Array;
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: Map<number, number> | null;
  transparentKey: number | null;
}

interface Form {
  name: string;
  colourType: ColourType;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
}

interface Screened {
  form: Form;
  raw: Uint8Array;
  strategy: Strategy;
  weight: number;
}

interface Tokens {
  values: Uint16Array;
  distances: Uint16Array;
  count: number;
  litFreq: Uint32Array;
  distFreq: Uint32Array;
  extraBits: number;
}

interface Repeat {
  symbol: number;
  value: number;
  bits: number;
}

interface BlockPlan {
  tokens: Tokens;
  ll: Uint8Array;
  dd: Uint8Array;
  cl: Uint8Array;
  repeats: Repeat[];
  nLit: number;
  nDist: number;
  nCL: number;
  dynamic: boolean;
  bits: number;
}

interface DecodeTable {
  table: Uint32Array;
  bits: number;
  mask: number;
}

interface Seed {
  values: Uint16Array;
  distances: Uint16Array;
  positions: Uint32Array;
  count: number;
  blockEnds: number[];
}

interface BlockRange {
  first: number;
  last: number;
  start: number;
  end: number;
  seedPlan: BlockPlan;
}

interface Matches {
  bestLen: Uint16Array;
  bestDist: Uint16Array;
  offsets: Uint32Array;
  records: Uint32Array;
  maximum: number;
}

interface ParseCosts {
  ll: Uint16Array;
  dd: Uint16Array;
}

interface LengthGroup {
  low: number;
  high: number;
  cost: number;
}

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const EMPTY = new Uint8Array(0);
const BLOCK_SIZE = 524288;
const SPLIT_STEP = 65536;
const OUTPUT_LIMIT = 4 * 1024 * 1024;
const COST_SCALE = 64;
const COST_INFINITY = 0x3fffffff;
const HASH_BITS = 17;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const CRC_TABLE = new Uint32Array(256);

for (let i = 0; i < 256; i++) {
  let c = i;
  for (let j = 0; j < 8; j++) c = (c >>> 1) ^ ((c & 1) ? 0xedb88320 : 0);
  CRC_TABLE[i] = c >>> 0;
}

function fail(message: string): never {
  throw new Error(message);
}

function crc32(data: Uint8Array, start = 0, end = data.length): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) {
    c = CRC_TABLE[(c ^ data[i]) & 255] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let start = 0; start < data.length; start += 5552) {
    const end = Math.min(start + 5552, data.length);
    for (let i = start; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, "ascii");
  out.set(data, 8);
  out.writeUInt32BE(crc32(out, 4, data.length + 8), data.length + 8);
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function unfilter(
  input: Uint8Array,
  width: number,
  height: number,
  bpp: number,
): Uint8Array {
  const stride = width * bpp;
  const out = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const source = y * (stride + 1);
    const target = y * stride;
    const type = input[source];
    if (type > 4) fail(`invalid PNG row filter ${type}`);
    if (type === 0) {
      out.set(input.subarray(source + 1, source + 1 + stride), target);
      continue;
    }
    for (let x = 0; x < stride; x++) {
      const left = x >= bpp ? out[target + x - bpp] : 0;
      const up = y > 0 ? out[target + x - stride] : 0;
      const upperLeft = y > 0 && x >= bpp ? out[target + x - stride - bpp] : 0;
      const predictor = type === 1 ? left : type === 2 ? up :
        type === 3 ? (left + up) >>> 1 : paeth(left, up, upperLeft);
      out[target + x] = input[source + 1 + x] + predictor;
    }
  }
  return out;
}

function decodePNG(data: Buffer): Image {
  if (data.length < 8) fail("truncated PNG signature");
  for (let i = 0; i < 8; i++) {
    if (data[i] !== SIGNATURE[i]) fail("invalid PNG signature");
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let colourType: ColourType = 6;
  let bpp = 4;
  let seenHeader = false;
  let seenData = false;
  let dataClosed = false;
  let ended = false;
  let palette: Uint8Array | null = null;
  let transparency: Uint8Array | null = null;
  const parts: Buffer[] = [];
  let compressedLength = 0;

  while (offset < data.length) {
    if (data.length - offset < 12) fail("truncated PNG chunk");
    const length = data.readUInt32BE(offset);
    if (length > 0x7fffffff || length > data.length - offset - 12) {
      fail("invalid PNG chunk length");
    }
    const begin = offset + 8;
    const end = begin + length;
    const next = end + 4;
    for (let i = offset + 4; i < offset + 8; i++) {
      const c = data[i];
      if (!((c >= 65 && c <= 90) || (c >= 97 && c <= 122))) {
        fail("invalid PNG chunk name");
      }
    }
    if (data[offset + 6] & 32) fail("invalid PNG chunk reserved bit");
    const type = data.toString("ascii", offset + 4, offset + 8);
    if (crc32(data, offset + 4, end) !== data.readUInt32BE(end)) {
      fail(`CRC mismatch in ${type}`);
    }
    if (!seenHeader && type !== "IHDR") fail("IHDR must be the first chunk");
    if (seenData && type !== "IDAT") dataClosed = true;
    const payload = data.subarray(begin, end);

    if (type === "IHDR") {
      if (seenHeader || offset !== 8 || length !== 13) fail("invalid IHDR");
      width = payload.readUInt32BE(0);
      height = payload.readUInt32BE(4);
      const ct = payload[9];
      if (ct !== 0 && ct !== 2 && ct !== 3 && ct !== 4 && ct !== 6) {
        fail(`unsupported PNG colour type ${ct}`);
      }
      if (payload[8] !== 8 || payload[10] !== 0 ||
          payload[11] !== 0 || payload[12] !== 0) {
        fail("PNG must be depth 8, standard compression/filtering, non-interlaced");
      }
      const pixels = width * height;
      if (width === 0 || height === 0 || width > 0x7fffffff ||
          height > 0x7fffffff || !Number.isSafeInteger(pixels) ||
          pixels > 16777216) {
        fail("invalid or unsupported PNG dimensions");
      }
      // The contract fixes every instance at 1280x720; reject anything else
      // before inflation or downstream allocation.
      if (width !== 1280 || height !== 720) {
        fail(`PNG is ${width}x${height}, not 1280x720`);
      }
      colourType = ct;
      bpp = ct === 0 || ct === 3 ? 1 : ct === 2 ? 3 : ct === 4 ? 2 : 4;
      seenHeader = true;
    } else if (type === "PLTE") {
      // PNG permits a suggested palette for truecolour types 2 and 6; it is
      // ignored when expanding them to RGBA. Types 0 and 4 take no palette.
      if (palette !== null || transparency !== null || seenData ||
          colourType === 0 || colourType === 4 ||
          length === 0 || length > 768 || length % 3 !== 0) {
        fail("invalid PLTE");
      }
      palette = payload;
    } else if (type === "tRNS") {
      if (transparency !== null || seenData) fail("invalid tRNS order");
      if (colourType === 0) {
        if (length !== 2 || payload[0] !== 0) fail("invalid greyscale tRNS");
      } else if (colourType === 2) {
        if (length !== 6 || payload[0] || payload[2] || payload[4]) {
          fail("invalid truecolour tRNS");
        }
      } else if (colourType === 3) {
        if (palette === null || length === 0 || length > palette.length / 3) {
          fail("invalid palette tRNS");
        }
      } else {
        fail("tRNS is forbidden for an alpha colour type");
      }
      transparency = payload;
    } else if (type === "IDAT") {
      if (dataClosed) fail("IDAT chunks must be consecutive");
      if (colourType === 3 && palette === null) fail("indexed PNG lacks PLTE");
      parts.push(payload);
      compressedLength += length;
      seenData = true;
    } else if (type === "IEND") {
      if (length !== 0 || !seenData) fail("invalid IEND");
      ended = true;
      offset = next;
      break;
    } else if ((data[offset + 4] & 32) === 0) {
      fail(`unsupported critical PNG chunk ${type}`);
    }
    offset = next;
  }

  if (!seenHeader || !ended || offset !== data.length || compressedLength === 0) {
    fail("incomplete PNG or data after IEND");
  }
  const expected = height * (width * bpp + 1);
  const compressed = Buffer.concat(parts, compressedLength);
  const inflated = inflateSync(compressed, { maxOutputLength: expected, info: true });
  if (inflated.buffer.length !== expected) fail("incorrect inflated PNG size");
  if (inflated.engine.bytesWritten !== compressed.length) {
    fail("trailing data in PNG zlib stream");
  }
  const samples = unfilter(inflated.buffer, width, height, bpp);
  if (colourType === 6) return { width, height, rgba: samples };

  const pixels = width * height;
  const rgba = new Uint8Array(pixels * 4);
  const greyKey = colourType === 0 && transparency !== null ? transparency[1] : -1;
  const rgbKey = colourType === 2 && transparency !== null
    ? (transparency[1] << 16) | (transparency[3] << 8) | transparency[5] : -1;
  for (let i = 0; i < pixels; i++) {
    const target = i * 4;
    if (colourType === 0) {
      const g = samples[i];
      rgba[target] = rgba[target + 1] = rgba[target + 2] = g;
      rgba[target + 3] = g === greyKey ? 0 : 255;
    } else if (colourType === 2) {
      const source = i * 3;
      const r = samples[source], g = samples[source + 1], b = samples[source + 2];
      rgba[target] = r;
      rgba[target + 1] = g;
      rgba[target + 2] = b;
      rgba[target + 3] = ((r << 16) | (g << 8) | b) === rgbKey ? 0 : 255;
    } else if (colourType === 4) {
      const g = samples[i * 2];
      rgba[target] = rgba[target + 1] = rgba[target + 2] = g;
      rgba[target + 3] = samples[i * 2 + 1];
    } else {
      const index = samples[i];
      if (palette === null || index >= palette.length / 3) {
        fail("palette index outside PLTE");
      }
      rgba[target] = palette[index * 3];
      rgba[target + 1] = palette[index * 3 + 1];
      rgba[target + 2] = palette[index * 3 + 2];
      rgba[target + 3] = transparency !== null && index < transparency.length
        ? transparency[index] : 255;
    }
  }
  return { width, height, rgba };
}

function rgbaWord(data: Uint8Array, i: number): number {
  return (data[i] | (data[i + 1] << 8) |
    (data[i + 2] << 16) | (data[i + 3] << 24)) >>> 0;
}

function analyse(rgba: Uint8Array): Analysis {
  let opaque = true;
  let grey = true;
  let colours: Map<number, number> | null = new Map();
  let keyRGB = -1;
  let keyPossible = true;
  // This bitset detects opaque collisions even when the key appears much later.
  const opaqueRGB = new Uint32Array(1 << 19);
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2], a = rgba[i + 3];
    const rgb = (r << 16) | (g << 8) | b;
    if (r !== g || r !== b) grey = false;
    if (a === 255) {
      opaqueRGB[rgb >>> 5] |= 1 << (rgb & 31);
    } else {
      opaque = false;
      if (a !== 0) keyPossible = false;
      else if (keyRGB === -1) keyRGB = rgb;
      else if (keyRGB !== rgb) keyPossible = false;
    }
    if (colours !== null) {
      const word = (r | (g << 8) | (b << 16) | (a << 24)) >>> 0;
      const count = colours.get(word);
      if (count !== undefined) colours.set(word, count + 1);
      else if (colours.size < 256) colours.set(word, 1);
      else {
        colours = null;
      }
    }
  }
  let transparentKey: number | null = null;
  if (!opaque && keyPossible && keyRGB >= 0 &&
      (opaqueRGB[keyRGB >>> 5] & (1 << (keyRGB & 31))) === 0) {
    transparentKey = grey ? keyRGB & 255 : keyRGB;
  }
  return { opaque, grey, colours, transparentKey };
}

function luminance(word: number): number {
  return 299 * (word & 255) + 587 * ((word >>> 8) & 255) +
    114 * ((word >>> 16) & 255);
}

function paletteForm(
  image: Image,
  entries: { word: number; count: number }[],
  name: string,
): Form {
  const plte = new Uint8Array(entries.length * 3);
  const alphas = new Uint8Array(entries.length);
  const indices = new Map<number, number>();
  let alphaLength = 0;
  for (let i = 0; i < entries.length; i++) {
    const word = entries[i].word;
    plte[i * 3] = word & 255;
    plte[i * 3 + 1] = (word >>> 8) & 255;
    plte[i * 3 + 2] = (word >>> 16) & 255;
    alphas[i] = word >>> 24;
    if (alphas[i] !== 255) alphaLength = i + 1;
    indices.set(word, i);
  }
  const samples = new Uint8Array(image.width * image.height);
  for (let i = 0; i < samples.length; i++) {
    const index = indices.get(rgbaWord(image.rgba, i * 4));
    if (index === undefined) fail("internal palette mapping failure");
    samples[i] = index;
  }
  return {
    name, colourType: 3, bpp: 1, samples, plte,
    trns: alphaLength ? alphas.slice(0, alphaLength) : null,
  };
}

function channelForm(image: Image, a: Analysis): Form {
  const keyed = a.transparentKey !== null;
  const colourType: ColourType = a.grey
    ? (a.opaque || keyed ? 0 : 4) : (a.opaque || keyed ? 2 : 6);
  const bpp = colourType === 0 ? 1 : colourType === 4 ? 2 : colourType === 2 ? 3 : 4;
  const samples = colourType === 6 ? image.rgba :
    new Uint8Array(image.width * image.height * bpp);
  if (colourType !== 6) {
    for (let i = 0, j = 0; i < image.rgba.length; i += 4) {
      samples[j++] = image.rgba[i];
      if (colourType === 2) {
        samples[j++] = image.rgba[i + 1];
        samples[j++] = image.rgba[i + 2];
      } else if (colourType === 4) {
        samples[j++] = image.rgba[i + 3];
      }
    }
  }
  let trns: Uint8Array | null = null;
  if (a.transparentKey !== null) {
    const key = a.transparentKey;
    trns = colourType === 0 ? Uint8Array.of(0, key) :
      Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 255, 0, key & 255);
  }
  return { name: "channel", colourType, bpp, samples, plte: null, trns };
}

function makeForms(image: Image, a: Analysis): Form[] {
  const forms: Form[] = [];
  if (a.colours !== null) {
    const entries = Array.from(a.colours, ([word, count]) => ({ word, count }));
    const byCount = entries.slice().sort((x, y) =>
      (x.word >>> 24) - (y.word >>> 24) || y.count - x.count || x.word - y.word);
    const byLuma = entries.slice().sort((x, y) =>
      (x.word >>> 24) - (y.word >>> 24) ||
      luminance(x.word) - luminance(y.word) || x.word - y.word);
    forms.push(paletteForm(image, byCount, "palette-count"));
    forms.push(paletteForm(image, byLuma, "palette-luminance"));
  }
  // Every image gets its channel form, even one with at most 256 colours:
  // a palette is usually far smaller, but it is not guaranteed to beat a
  // filtered RGB/RGBA stream, so the screen must see both.
  forms.push(channelForm(image, a));
  return forms;
}

function filterRow(
  type: number,
  cur: Uint8Array,
  prev: Uint8Array,
  bpp: number,
  out: Uint8Array,
): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - prev[i];
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + prev[i]) >>> 1);
    }
  } else if (type === 4) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - paeth(
        i >= bpp ? cur[i - bpp] : 0,
        prev[i],
        i >= bpp ? prev[i - bpp] : 0,
      );
    }
  } else {
    fail("invalid output filter");
  }
}

function overhead(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) +
    (form.trns === null ? 0 : 12 + form.trns.length);
}

function screenWeight(raw: Uint8Array, form: Form): number {
  return deflateSync(raw, { level: 6, memLevel: 8 }).length + overhead(form);
}

function fixedFiltered(form: Form, width: number, height: number, type: number): Uint8Array {
  const stride = width * form.bpp;
  const out = new Uint8Array((stride + 1) * height);
  const zero = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const sampleOffset = y * stride;
    const target = y * (stride + 1);
    const cur = form.samples.subarray(sampleOffset, sampleOffset + stride);
    const prev = y ? form.samples.subarray(sampleOffset - stride, sampleOffset) : zero;
    out[target] = type;
    filterRow(type, cur, prev, form.bpp, out.subarray(target + 1, target + 1 + stride));
  }
  return out;
}

function cheapScreen(form: Form, width: number, height: number): Screened {
  const strategies: Strategy[] = [0, 1, 2, 3, 4, "minsum", "pairs"];
  const stride = width * form.bpp;
  const rowSize = stride + 1;
  const streams = strategies.map(() => new Uint8Array(rowSize * height));
  const rows = Array.from({ length: 5 }, (_, type) => {
    const row = new Uint8Array(rowSize);
    row[0] = type;
    return row;
  });
  const payloads = rows.map(row => row.subarray(1));
  const zero = new Uint8Array(stride);
  const seenPairs = new Uint32Array(65536);
  let stamp = 0;

  // Generate each filter once per row and share it across all seven strategies.
  for (let y = 0; y < height; y++) {
    const source = y * stride;
    const target = y * rowSize;
    const cur = form.samples.subarray(source, source + stride);
    const prev = y ? form.samples.subarray(source - stride, source) : zero;
    let minType = 0, pairType = 0;
    let minScore = Infinity, pairScore = Infinity;
    for (let type = 0; type < 5; type++) {
      const payload = payloads[type];
      filterRow(type, cur, prev, form.bpp, payload);
      let sum = 0, distinct = 0, previous = 0;
      const mark = ++stamp;
      for (let x = 0; x < stride; x++) {
        const value = payload[x];
        sum += value < 128 ? value : 256 - value;
        if (x > 0) {
          const pair = (previous << 8) | value;
          if (seenPairs[pair] !== mark) {
            seenPairs[pair] = mark;
            distinct++;
          }
        }
        previous = value;
      }
      if (sum < minScore) {
        minScore = sum;
        minType = type;
      }
      if (distinct < pairScore) {
        pairScore = distinct;
        pairType = type;
      }
    }
    streams[0].set(rows[0], target);
    streams[1].set(rows[1], target);
    streams[2].set(rows[2], target);
    streams[3].set(rows[3], target);
    streams[4].set(rows[4], target);
    streams[5].set(rows[minType], target);
    streams[6].set(rows[pairType], target);
  }

  let best: Screened | null = null;
  for (let i = 0; i < strategies.length; i++) {
    const candidate = {
      form, raw: streams[i], strategy: strategies[i],
      weight: screenWeight(streams[i], form),
    };
    if (best === null || candidate.weight < best.weight) best = candidate;
  }
  if (best === null) fail("empty filter screen");
  return best;
}

function bruteFiltered(form: Form, width: number, height: number): Uint8Array {
  const stride = width * form.bpp;
  const rowSize = stride + 1;
  const out = new Uint8Array(rowSize * height);
  const rows = Array.from({ length: 5 }, (_, type) => {
    const row = new Uint8Array(rowSize);
    row[0] = type;
    return row;
  });
  const payloads = rows.map(row => row.subarray(1));
  const zero = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const source = y * stride;
    const target = y * rowSize;
    const cur = form.samples.subarray(source, source + stride);
    const prev = y ? form.samples.subarray(source - stride, source) : zero;
    const dictionary = out.subarray(Math.max(0, target - 32768), target);
    let bestType = 0, bestSize = Infinity;
    for (let type = 0; type < 5; type++) {
      filterRow(type, cur, prev, form.bpp, payloads[type]);
      const size = dictionary.length
        ? deflateSync(rows[type], { level: 4, memLevel: 9, dictionary }).length
        : deflateSync(rows[type], { level: 4, memLevel: 9 }).length;
      if (size < bestSize) {
        bestSize = size;
        bestType = type;
      }
    }
    out.set(rows[bestType], target);
  }
  return out;
}

function selectFiltered(image: Image, a: Analysis): Screened {
  // Cheap screen winner per form, ranked by the zlib-6 proxy.
  const perForm: Screened[] = [];
  for (const form of makeForms(image, a)) {
    perForm.push(cheapScreen(form, image.width, image.height));
  }
  perForm.sort((x, y) => x.weight - y.weight);
  const fallback: Form = {
    name: "rgba-paeth", colourType: 6, bpp: 4,
    samples: image.rgba, plte: null, trns: null,
  };
  const fallbackRaw = fixedFiltered(fallback, image.width, image.height, 4);
  const safe: Screened = {
    form: fallback, raw: fallbackRaw, strategy: 4,
    weight: screenWeight(fallbackRaw, fallback),
  };
  // Shortlist, re-ranked by the ACTUAL final compressor (zlib-9) plus chunk
  // overhead — never by the zlib-6 proxy alone, which can eliminate the true
  // winner. EVERY per-form winner survives to this ranking, plus the
  // brute-force variant and the house-baseline candidate; only the winner is
  // custom-compressed afterwards. (Custom-deflating every finalist would be
  // the ideal ranking, but it does not fit the 60 s wall; zlib-9 ranking is
  // the affordable proxy — custom beats zlib-9 by a fairly uniform 10-16%
  // on every practice instance, so ranking flips are small.)
  const shortlist: Screened[] = [];
  const pushDistinct = (c: Screened): void => {
    for (const d of shortlist) {
      if (d.raw.length === c.raw.length && overhead(d.form) === overhead(c.form) &&
          Buffer.from(d.raw).equals(Buffer.from(c.raw))) return;
    }
    shortlist.push(c);
  };
  for (const c of perForm) pushDistinct(c);
  const brute = bruteFiltered(perForm[0].form, image.width, image.height);
  pushDistinct({
    form: perForm[0].form, raw: brute, strategy: "brute",
    weight: screenWeight(brute, perForm[0].form),
  });
  pushDistinct(safe);
  let best = shortlist[0];
  let bestFinal = Infinity;
  for (const c of shortlist) {
    const final = deflateSync(c.raw, { level: 9, memLevel: 9 }).length + overhead(c.form);
    if (final < bestFinal) {
      bestFinal = final;
      best = c;
    }
  }
  return best;
}

const LENGTH_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27,
  31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
];
const LENGTH_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2,
  2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const DISTANCE_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129,
  193, 257, 385, 513, 769, 1025, 1537, 2049, 3073,
  4097, 6145, 8193, 12289, 16385, 24577,
];
const DISTANCE_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6,
  6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const LEN_SYMBOL = new Uint16Array(259);
const LEN_BITS = new Uint8Array(259);
const LEN_VALUE = new Uint16Array(259);
const DIST_SYMBOL = new Uint8Array(32769);
const DIST_BITS = new Uint8Array(32769);
const DIST_VALUE = new Uint16Array(32769);
const RANGE_LOG = new Uint8Array(259);

for (let code = 0; code < LENGTH_BASE.length; code++) {
  const end = code === 28 ? 258 : LENGTH_BASE[code + 1] - 1;
  for (let length = LENGTH_BASE[code]; length <= end; length++) {
    LEN_SYMBOL[length] = 257 + code;
    LEN_BITS[length] = LENGTH_EXTRA[code];
    LEN_VALUE[length] = length - LENGTH_BASE[code];
  }
}
for (let code = 0; code < DISTANCE_BASE.length; code++) {
  const end = code === 29 ? 32768 : DISTANCE_BASE[code + 1] - 1;
  for (let distance = DISTANCE_BASE[code]; distance <= end; distance++) {
    DIST_SYMBOL[distance] = code;
    DIST_BITS[distance] = DISTANCE_EXTRA[code];
    DIST_VALUE[distance] = distance - DISTANCE_BASE[code];
  }
}
for (let i = 2; i < RANGE_LOG.length; i++) {
  RANGE_LOG[i] = RANGE_LOG[i >>> 1] + 1;
}

const FIXED_LL = new Uint8Array(288);
const FIXED_DD = new Uint8Array(32).fill(5);
for (let i = 0; i < 288; i++) {
  FIXED_LL[i] = i <= 143 ? 8 : i <= 255 ? 9 : i <= 279 ? 7 : 8;
}

class BitWriter {
  data: Uint8Array;
  used = 0;
  hold = 0;
  pending = 0;

  constructor(capacity: number) {
    this.data = new Uint8Array(Math.max(1024, capacity));
  }

  byte(value: number): void {
    if (this.used === this.data.length) {
      const next = new Uint8Array(this.data.length * 2);
      next.set(this.data);
      this.data = next;
    }
    this.data[this.used++] = value;
  }

  write(value: number, bits: number): void {
    if (bits === 0) return;
    this.hold |= value << this.pending;
    this.pending += bits;
    while (this.pending >= 8) {
      this.byte(this.hold & 255);
      this.hold >>>= 8;
      this.pending -= 8;
    }
  }

  finish(adler: number): Uint8Array {
    if (this.pending) {
      this.byte(this.hold & 255);
      this.hold = 0;
      this.pending = 0;
    }
    this.byte(adler >>> 24);
    this.byte((adler >>> 16) & 255);
    this.byte((adler >>> 8) & 255);
    this.byte(adler & 255);
    return this.data.slice(0, this.used);
  }
}

function packageMergeLengths(
  symbols: number[],
  sourceWeights: Float64Array,
  maxBits: number,
  alphabetSize: number,
): Uint8Array {
  const count = symbols.length;
  const capacity = count * maxBits;
  const weights = new Float64Array(capacity);
  const left = new Int32Array(capacity);
  const right = new Int32Array(capacity);
  let list = new Int32Array(count);
  for (let i = 0; i < count; i++) {
    weights[i] = sourceWeights[symbols[i]];
    list[i] = i;
  }
  let nextNode = count;
  for (let level = 1; level < maxBits; level++) {
    const packageCount = list.length >>> 1;
    const packages = new Int32Array(packageCount);
    for (let i = 0; i < packageCount; i++) {
      const a = list[i * 2];
      const b = list[i * 2 + 1];
      const node = nextNode++;
      weights[node] = weights[a] + weights[b];
      left[node] = a;
      right[node] = b;
      packages[i] = node;
    }
    const merged = new Int32Array(count + packageCount);
    let leaf = 0, pack = 0, at = 0;
    while (leaf < count || pack < packageCount) {
      if (pack === packageCount ||
          (leaf < count && weights[leaf] <= weights[packages[pack]])) {
        merged[at++] = leaf++;
      } else {
        merged[at++] = packages[pack++];
      }
    }
    list = merged;
  }
  const needed = count * 2 - 2;
  if (list.length < needed) fail("impossible length-limited Huffman alphabet");
  const lengths = new Uint8Array(alphabetSize);
  const stack: number[] = [];
  for (let i = 0; i < needed; i++) stack.push(list[i]);
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node < count) {
      lengths[symbols[node]]++;
    } else {
      stack.push(left[node], right[node]);
    }
  }
  for (const symbol of symbols) {
    if (lengths[symbol] === 0 || lengths[symbol] > maxBits) {
      fail("invalid package-merge result");
    }
  }
  return lengths;
}

function huffmanLengths(
  frequencies: Uint32Array,
  maxBits: number,
  minSymbols: number,
): Uint8Array {
  const n = frequencies.length;
  const lengths = new Uint8Array(n);
  const weights = new Float64Array(n * 2);
  const ranks = new Int32Array(n * 2);
  const parent = new Int32Array(n * 2).fill(-1);
  const symbols: number[] = [];
  for (let i = 0; i < n; i++) {
    if (frequencies[i] > 0) {
      weights[i] = frequencies[i];
      ranks[i] = i;
      symbols.push(i);
    }
  }
  for (let i = 0; symbols.length < minSymbols && i < n; i++) {
    if (weights[i] === 0) {
      weights[i] = 1;
      ranks[i] = i;
      symbols.push(i);
    }
  }
  if (symbols.length === 1) {
    lengths[symbols[0]] = 1;
    return lengths;
  }
  if (symbols.length === 0) fail("empty Huffman alphabet");

  const heap = new Int32Array(n * 2);
  let heapSize = 0;
  const less = (a: number, b: number): boolean =>
    weights[a] < weights[b] ||
    (weights[a] === weights[b] &&
      (ranks[a] < ranks[b] || (ranks[a] === ranks[b] && a < b)));
  const push = (node: number): void => {
    let at = heapSize++;
    while (at > 0) {
      const above = (at - 1) >>> 1;
      if (!less(node, heap[above])) break;
      heap[at] = heap[above];
      at = above;
    }
    heap[at] = node;
  };
  const pop = (): number => {
    const result = heap[0];
    const node = heap[--heapSize];
    if (heapSize > 0) {
      let at = 0;
      while (true) {
        let child = at * 2 + 1;
        if (child >= heapSize) break;
        if (child + 1 < heapSize && less(heap[child + 1], heap[child])) child++;
        if (!less(heap[child], node)) break;
        heap[at] = heap[child];
        at = child;
      }
      heap[at] = node;
    }
    return result;
  };

  for (const symbol of symbols) push(symbol);
  let nextNode = n;
  while (heapSize > 1) {
    const a = pop(), b = pop();
    weights[nextNode] = weights[a] + weights[b];
    ranks[nextNode] = Math.min(ranks[a], ranks[b]);
    parent[a] = parent[b] = nextNode;
    push(nextNode++);
  }

  const counts = new Int32Array(maxBits + 1);
  let limited = false;
  for (const symbol of symbols) {
    let depth = 0, node = symbol;
    while (parent[node] !== -1) {
      depth++;
      node = parent[node];
    }
    if (depth > maxBits) limited = true;
    else counts[depth]++;
  }
  symbols.sort((a, b) => weights[a] - weights[b] || b - a);
  if (limited) {
    // Exact length limiting is infrequent; ordinary trees use the fast heap.
    return packageMergeLengths(symbols, weights, maxBits, n);
  }

  let at = 0;
  for (let bits = maxBits; bits >= 1; bits--) {
    for (let i = 0; i < counts[bits]; i++) lengths[symbols[at++]] = bits;
  }
  if (at !== symbols.length) fail("Huffman leaf count mismatch");
  return lengths;
}

function canonicalCodes(lengths: Uint8Array): Uint16Array {
  const counts = new Uint16Array(16);
  const next = new Uint16Array(16);
  const codes = new Uint16Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i]) counts[lengths[i]]++;
  }
  let code = 0;
  for (let bits = 1; bits <= 15; bits++) {
    code = (code + counts[bits - 1]) << 1;
    next[bits] = code;
  }
  for (let symbol = 0; symbol < lengths.length; symbol++) {
    const bits = lengths[symbol];
    if (!bits) continue;
    let source = next[bits]++;
    let reversed = 0;
    for (let i = 0; i < bits; i++) {
      reversed = (reversed << 1) | (source & 1);
      source >>>= 1;
    }
    codes[symbol] = reversed;
  }
  return codes;
}

function decodeTable(lengths: Uint8Array): DecodeTable {
  let bits = 0;
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > bits) bits = lengths[i];
  }
  const table = new Uint32Array(1 << bits);
  const codes = canonicalCodes(lengths);
  for (let symbol = 0; symbol < lengths.length; symbol++) {
    const length = lengths[symbol];
    if (length === 0) continue;
    const entry = (length << 16) | symbol;
    const step = 1 << length;
    for (let at = codes[symbol]; at < table.length; at += step) {
      table[at] = entry;
    }
  }
  return { table, bits, mask: table.length - 1 };
}

class BitReader {
  data: Uint8Array;
  offset: number;
  hold = 0;
  pending = 0;

  constructor(data: Uint8Array, offset: number) {
    this.data = data;
    this.offset = offset;
  }

  need(bits: number): void {
    while (this.pending < bits) {
      if (this.offset >= this.data.length) fail("truncated deflate seed");
      this.hold |= this.data[this.offset++] << this.pending;
      this.pending += 8;
    }
  }

  read(bits: number): number {
    if (bits === 0) return 0;
    this.need(bits);
    const value = this.hold & ((1 << bits) - 1);
    this.hold >>>= bits;
    this.pending -= bits;
    return value;
  }

  symbol(tree: DecodeTable): number {
    this.need(tree.bits);
    const entry = tree.table[this.hold & tree.mask];
    const bits = entry >>> 16;
    if (bits === 0) fail("invalid deflate seed Huffman code");
    this.hold >>>= bits;
    this.pending -= bits;
    return entry & 65535;
  }

  align(): void {
    const discard = this.pending & 7;
    this.hold >>>= discard;
    this.pending -= discard;
  }
}

const FIXED_LL_DECODE = decodeTable(FIXED_LL);
const FIXED_DD_DECODE = decodeTable(FIXED_DD);

// Recover zlib's token choices and useful block boundaries. Keeping its matches
// in the cache prevents a bounded custom search from losing a known good path.
function readZlibSeed(compressed: Uint8Array, raw: Uint8Array): Seed {
  if (compressed.length < 6 ||
      (compressed[0] & 15) !== 8 ||
      (compressed[1] & 32) !== 0 ||
      (((compressed[0] << 8) | compressed[1]) % 31) !== 0) {
    fail("invalid zlib seed header");
  }
  const reader = new BitReader(compressed, 2);
  let capacity = Math.max(
    1,
    Math.min(raw.length, Math.max(1024, compressed.length * 3)),
  );
  let values = new Uint16Array(capacity);
  let distances = new Uint16Array(capacity);
  let positions = new Uint32Array(capacity + 1);
  let count = 0;
  let position = 0;
  const blockEnds: number[] = [];

  const append = (value: number, distance: number, length: number): void => {
    if (position + length > raw.length) fail("deflate seed exceeds raw input");
    if (count === capacity) {
      capacity = Math.max(capacity + 1, Math.min(raw.length, capacity * 2));
      const nextValues = new Uint16Array(capacity);
      const nextDistances = new Uint16Array(capacity);
      const nextPositions = new Uint32Array(capacity + 1);
      nextValues.set(values);
      nextDistances.set(distances);
      nextPositions.set(positions);
      values = nextValues;
      distances = nextDistances;
      positions = nextPositions;
    }
    values[count] = value;
    distances[count] = distance;
    positions[count] = position;
    count++;
    position += length;
  };

  let final = false;
  while (!final) {
    final = reader.read(1) !== 0;
    const type = reader.read(2);
    if (type === 0) {
      reader.align();
      const length = reader.read(16);
      const inverse = reader.read(16);
      if (((length ^ inverse) & 65535) !== 65535) {
        fail("invalid stored deflate seed block");
      }
      for (let i = 0; i < length; i++) {
        const literal = reader.read(8);
        if (literal !== raw[position]) fail("deflate seed literal mismatch");
        append(literal, 0, 1);
      }
    } else if (type === 1 || type === 2) {
      let llTree = FIXED_LL_DECODE;
      let ddTree = FIXED_DD_DECODE;
      if (type === 2) {
        const nLit = reader.read(5) + 257;
        const nDist = reader.read(5) + 1;
        const nCL = reader.read(4) + 4;
        const cl = new Uint8Array(19);
        for (let i = 0; i < nCL; i++) cl[CL_ORDER[i]] = reader.read(3);
        const clTree = decodeTable(cl);
        const lengths = new Uint8Array(nLit + nDist);
        let at = 0;
        while (at < lengths.length) {
          const symbol = reader.symbol(clTree);
          if (symbol < 16) {
            lengths[at++] = symbol;
          } else {
            let value = 0, repeat = 0;
            if (symbol === 16) {
              if (at === 0) fail("invalid initial code-length repeat");
              value = lengths[at - 1];
              repeat = reader.read(2) + 3;
            } else if (symbol === 17) {
              repeat = reader.read(3) + 3;
            } else if (symbol === 18) {
              repeat = reader.read(7) + 11;
            } else {
              fail("invalid code-length symbol");
            }
            if (at + repeat > lengths.length) fail("code-length repeat overflow");
            lengths.fill(value, at, at + repeat);
            at += repeat;
          }
        }
        llTree = decodeTable(lengths.subarray(0, nLit));
        ddTree = decodeTable(lengths.subarray(nLit));
      }

      while (true) {
        const symbol = reader.symbol(llTree);
        if (symbol < 256) {
          if (symbol !== raw[position]) fail("deflate seed literal mismatch");
          append(symbol, 0, 1);
        } else if (symbol === 256) {
          break;
        } else {
          if (symbol > 285) fail("invalid deflate seed length");
          const lengthCode = symbol - 257;
          const length = LENGTH_BASE[lengthCode] +
            reader.read(LENGTH_EXTRA[lengthCode]);
          const distanceCode = reader.symbol(ddTree);
          if (distanceCode > 29) fail("invalid deflate seed distance");
          const distance = DISTANCE_BASE[distanceCode] +
            reader.read(DISTANCE_EXTRA[distanceCode]);
          if (distance > position) fail("deflate seed distance exceeds history");
          append(256 + length, distance, length);
        }
      }
    } else {
      fail("invalid deflate seed block type");
    }
    blockEnds.push(count);
  }
  if (position !== raw.length) fail("deflate seed raw length mismatch");
  positions[count] = position;
  return {
    values: values.subarray(0, count),
    distances: distances.subarray(0, count),
    positions: positions.subarray(0, count + 1),
    count,
    blockEnds,
  };
}

class MatchFinder {
  head = new Int32Array(HASH_SIZE).fill(-1);
  headLong = new Int32Array(HASH_SIZE).fill(-1);
  headRun = new Int32Array(HASH_SIZE).fill(-1);
  prev = new Int32Array(32768).fill(-1);
  prevLong = new Int32Array(32768).fill(-1);
  prevRun = new Int32Array(32768).fill(-1);
  same: Uint16Array;

  constructor(raw: Uint8Array) {
    this.same = new Uint16Array(raw.length);
    for (let i = raw.length - 1; i >= 0; i--) {
      this.same[i] = i + 1 < raw.length && raw[i] === raw[i + 1]
        ? Math.min(258, this.same[i + 1] + 1) : 1;
    }
  }
}

function matchMode(longest: number, run: number, hasLongHash: boolean): number {
  if (run >= 6 && longest >= run) return 2;
  if (longest >= 5 && hasLongHash) return 1;
  if (run >= 3 && longest >= run) return 2;
  return 0;
}

function cacheMatches(
  raw: Uint8Array,
  range: BlockRange,
  finder: MatchFinder,
  seed: Seed,
  chainLimit: number,
): Matches {
  const start = range.start;
  const end = range.end;
  const n = end - start;
  const bestLen = new Uint16Array(n);
  const bestDist = new Uint16Array(n);
  const offsets = new Uint32Array(n + 1);
  let records = new Uint32Array(Math.max(1024, n * 2));
  let used = 0;
  let maximumFound = 0;
  let seedAt = range.first;
  let previousLength = 0;
  let previousDistance = 0;

  const reserve = (): void => {
    if (used < records.length) return;
    const next = new Uint32Array(records.length * 2);
    next.set(records);
    records = next;
  };
  const append = (length: number, distance: number): void => {
    reserve();
    records[used++] = (length << 16) | distance;
  };
  const addAlternative = (length: number, distance: number, begin: number): void => {
    for (let j = begin; j < used; j++) {
      if ((records[j] & 65535) === distance &&
          (records[j] >>> 16) >= length) return;
    }
    reserve();
    let at = used++;
    while (at > begin && (records[at - 1] >>> 16) > length) {
      records[at] = records[at - 1];
      at--;
    }
    records[at] = (length << 16) | distance;
  };

  for (let i = 0; i < n; i++) {
    const p = start + i;
    const begin = used;
    offsets[i] = begin;
    const maximum = Math.min(258, end - p);
    const run = finder.same[p];
    let longest = 2, distance = 0;
    let carriedLength = 0;

    if (maximum >= 3 && previousLength > 3 && previousDistance > 0) {
      carriedLength = Math.min(maximum, previousLength - 1);
      const q = p - previousDistance;
      while (carriedLength < maximum &&
          raw[q + carriedLength] === raw[p + carriedLength]) {
        carriedLength++;
      }
    }

    if (p + 2 < raw.length) {
      const word = (raw[p] << 16) | (raw[p + 1] << 8) | raw[p + 2];
      const mixed = Math.imul(word, 0x1e35a7bd);
      const hash = mixed >>> (32 - HASH_BITS);
      let longHash = -1;
      if (p + 5 < raw.length) {
        const tail = (raw[p + 3] << 16) | (raw[p + 4] << 8) | raw[p + 5];
        longHash = (mixed ^ Math.imul(tail, 0x85ebca6b)) >>> (32 - HASH_BITS);
      }
      const runHash = (hash ^ Math.imul(run, 0x9e37)) & HASH_MASK;

      if (maximum >= 3) {
        // Distance one is the closest possible source for this proven run.
        if (p > 0 && raw[p - 1] === raw[p] && run >= 3) {
          longest = Math.min(maximum, run);
          distance = 1;
          append(longest, distance);
        }

        const lower = Math.max(0, p - 32768);
        let mode = matchMode(longest, run, longHash >= 0);
        let visitedModes = 1 << mode;
        let candidate = mode === 0 ? finder.head[hash] :
          mode === 1 ? finder.headLong[longHash] : finder.headRun[runHash];
        let steps = 0;

        while (longest < maximum && candidate >= lower &&
            candidate >= 0 && steps < chainLimit) {
          steps++;
          const q = candidate;
          const d = p - q;
          if (raw[q] === raw[p] && raw[q + 1] === raw[p + 1] &&
              raw[q + 2] === raw[p + 2] &&
              (longest < 3 || raw[q + longest] === raw[p + longest])) {
            let length = 3;
            if (run >= 3) {
              length = Math.max(length, Math.min(maximum, run, finder.same[q]));
            }
            if (d === previousDistance && carriedLength > length) {
              length = carriedLength;
            }
            while (length + 4 <= maximum &&
                raw[q + length] === raw[p + length] &&
                raw[q + length + 1] === raw[p + length + 1] &&
                raw[q + length + 2] === raw[p + length + 2] &&
                raw[q + length + 3] === raw[p + length + 3]) {
              length += 4;
            }
            while (length < maximum && raw[q + length] === raw[p + length]) {
              length++;
            }
            if (length > longest) {
              longest = length;
              distance = d;
              append(length, d);
            }
          }
          if (longest === maximum) break;

          // Any improvement beyond five bytes must share the first six.
          // Any improvement beyond a complete byte run must share its length.
          const nextMode = matchMode(longest, run, longHash >= 0);
          if (nextMode !== mode && (visitedModes & (1 << nextMode)) === 0) {
            mode = nextMode;
            visitedModes |= 1 << mode;
            candidate = mode === 0 ? finder.head[hash] :
              mode === 1 ? finder.headLong[longHash] : finder.headRun[runHash];
          } else {
            const slot = candidate & 32767;
            candidate = mode === 0 ? finder.prev[slot] :
              mode === 1 ? finder.prevLong[slot] : finder.prevRun[slot];
          }
        }
      }

      // Search before insertion: the source exactly 32768 bytes back still owns
      // its ring slot during the search. Chains persist across Huffman blocks.
      const slot = p & 32767;
      finder.prev[slot] = finder.head[hash];
      finder.head[hash] = p;
      finder.prevRun[slot] = finder.headRun[runHash];
      finder.headRun[runHash] = p;
      if (longHash >= 0) {
        finder.prevLong[slot] = finder.headLong[longHash];
        finder.headLong[longHash] = p;
      }
    }

    if (carriedLength >= 3) {
      addAlternative(carriedLength, previousDistance, begin);
      if (carriedLength > longest ||
          (carriedLength === longest &&
            (distance === 0 || previousDistance < distance))) {
        longest = carriedLength;
        distance = previousDistance;
      }
    }

    if (seedAt < range.last && seed.positions[seedAt] === p) {
      const seedDistance = seed.distances[seedAt];
      if (seedDistance !== 0) {
        const seedLength = seed.values[seedAt] - 256;
        addAlternative(seedLength, seedDistance, begin);
        if (seedLength > longest ||
            (seedLength === longest &&
              (distance === 0 || seedDistance < distance))) {
          longest = seedLength;
          distance = seedDistance;
        }
      }
      seedAt++;
    }

    if (longest >= 3) {
      bestLen[i] = longest;
      bestDist[i] = distance;
      if (longest > maximumFound) maximumFound = longest;
      previousLength = longest;
      previousDistance = distance;
    } else {
      previousLength = 0;
      previousDistance = 0;
    }
  }
  offsets[n] = used;
  return {
    bestLen,
    bestDist,
    offsets,
    records: records.subarray(0, used),
    maximum: maximumFound,
  };
}

function newTokens(capacity: number): Tokens {
  const tokens: Tokens = {
    values: new Uint16Array(capacity),
    distances: new Uint16Array(capacity),
    count: 0,
    litFreq: new Uint32Array(286),
    distFreq: new Uint32Array(30),
    extraBits: 0,
  };
  tokens.litFreq[256] = 1;
  return tokens;
}

function seedTokens(seed: Seed, first: number, last: number): Tokens {
  const tokens: Tokens = {
    values: seed.values.subarray(first, last),
    distances: seed.distances.subarray(first, last),
    count: last - first,
    litFreq: new Uint32Array(286),
    distFreq: new Uint32Array(30),
    extraBits: 0,
  };
  tokens.litFreq[256] = 1;
  for (let i = 0; i < tokens.count; i++) {
    const value = tokens.values[i];
    if (value < 256) {
      tokens.litFreq[value]++;
    } else {
      const length = value - 256;
      const distance = tokens.distances[i];
      tokens.litFreq[LEN_SYMBOL[length]]++;
      tokens.distFreq[DIST_SYMBOL[distance]]++;
      tokens.extraBits += LEN_BITS[length] + DIST_BITS[distance];
    }
  }
  return tokens;
}

function lazyParse(
  raw: Uint8Array,
  start: number,
  n: number,
  bestLen: Uint16Array,
  bestDist: Uint16Array,
): Tokens {
  const tokens = newTokens(n);
  for (let i = 0; i < n;) {
    const length = bestLen[i];
    const nextLength = i + 1 < n ? bestLen[i + 1] : 0;
    const at = tokens.count++;
    if (length < 3 || nextLength > length) {
      const literal = raw[start + i++];
      tokens.values[at] = literal;
      tokens.litFreq[literal]++;
    } else {
      const distance = bestDist[i];
      tokens.values[at] = 256 + length;
      tokens.distances[at] = distance;
      tokens.litFreq[LEN_SYMBOL[length]]++;
      tokens.distFreq[DIST_SYMBOL[distance]]++;
      tokens.extraBits += LEN_BITS[length] + DIST_BITS[distance];
      i += length;
    }
  }
  return tokens;
}

// Backward shortest path. Every length 3..L is considered, including lengths
// between Deflate code boundaries. Equal-price intervals use range minima.
// The distance envelope considers every retained source that covers a length.
function optimalParse(
  raw: Uint8Array,
  start: number,
  n: number,
  matches: Matches,
  model: ParseCosts,
): Tokens {
  const costs = new Int32Array(n + 257);
  const sentinel = n + 256;
  costs.fill(COST_INFINITY, n + 1);
  const choiceLength = new Uint16Array(n);
  const choiceDistance = new Uint16Array(n);
  const maximumLevel = RANGE_LOG[Math.max(1, matches.maximum - 2)];
  const minima: Int32Array[] = [new Int32Array(0)];
  for (let level = 1; level <= maximumLevel; level++) {
    const row = new Int32Array(n + 257);
    row.fill(sentinel, n + 1);
    row[n] = n;
    minima.push(row);
  }

  const lengthCosts = new Int32Array(259);
  for (let length = 3; length <= 258; length++) {
    lengthCosts[length] =
      model.ll[LEN_SYMBOL[length]] + LEN_BITS[length] * COST_SCALE;
  }
  const groups: LengthGroup[] = [];
  for (let low = 3; low <= 258;) {
    let high = low;
    while (high < 258 && lengthCosts[high + 1] === lengthCosts[low]) high++;
    groups.push({ low, high, cost: lengthCosts[low] });
    low = high + 1;
  }
  const sortedGroups = groups.map((_, i) => i).sort((a, b) =>
    groups[a].cost - groups[b].cost || groups[b].high - groups[a].high);
  const groupOrders: number[][] = Array.from({ length: 259 }, () => []);
  for (let length = 3; length <= 258; length++) {
    const order = groupOrders[length];
    for (const group of sortedGroups) {
      if (groups[group].low <= length) order.push(group);
    }
  }

  const distancePrices = new Int32Array(32769);
  for (let distance = 1; distance <= 32768; distance++) {
    distancePrices[distance] =
      model.dd[DIST_SYMBOL[distance]] + DIST_BITS[distance] * COST_SCALE;
  }

  // At most 256 increasing match lengths, plus the seed and carried match.
  const envelopeLow = new Uint16Array(260);
  const envelopeHigh = new Uint16Array(260);
  const envelopeDistance = new Uint16Array(260);
  const envelopeCost = new Int32Array(260);
  const records = matches.records;
  const offsets = matches.offsets;

  for (let i = n - 1; i >= 0; i--) {
    let bestCost = costs[i + 1] + model.ll[raw[start + i]];
    let bestLength = 1;
    let bestDistance = 0;
    const longest = matches.bestLen[i];

    if (longest >= 3) {
      let envelopeCount = 0;
      let cheapestDistanceCost = COST_INFINITY;
      let cheapestDistance = 0;
      const begin = offsets[i];
      const stop = offsets[i + 1];

      for (let at = stop - 1; at >= begin; at--) {
        const record = records[at];
        const distance = record & 65535;
        const distanceCost = distancePrices[distance];
        if (distanceCost < cheapestDistanceCost) {
          cheapestDistanceCost = distanceCost;
          cheapestDistance = distance;
        }
        const high = record >>> 16;
        const low = at > begin ? (records[at - 1] >>> 16) + 1 : 3;
        if (low > high) continue;
        const previous = envelopeCount - 1;
        if (previous >= 0 &&
            envelopeCost[previous] === cheapestDistanceCost &&
            envelopeDistance[previous] === cheapestDistance) {
          envelopeLow[previous] = low;
        } else {
          envelopeLow[envelopeCount] = low;
          envelopeHigh[envelopeCount] = high;
          envelopeDistance[envelopeCount] = cheapestDistance;
          envelopeCost[envelopeCount] = cheapestDistanceCost;
          envelopeCount++;
        }
      }

      const fullWidth = longest - 2;
      const fullLevel = RANGE_LOG[fullWidth];
      let fullIndex = i + 3;
      if (fullLevel > 0) {
        const row = minima[fullLevel];
        const a = row[i + 3];
        const b = row[i + longest - (1 << fullLevel) + 1];
        fullIndex = costs[a] < costs[b] ? a : b;
      }
      const suffixMinimum = costs[fullIndex];
      const order = groupOrders[longest];

      for (let g = 0; g < order.length; g++) {
        const group = groups[order[g]];
        // All remaining groups cost at least this much. This bound is exact
        // and usually stops after the 258-byte offer on long repeated data.
        if (suffixMinimum + cheapestDistanceCost + group.cost >= bestCost) break;
        const groupHigh = Math.min(group.high, longest);

        for (let e = 0; e < envelopeCount; e++) {
          const low = Math.max(group.low, envelopeLow[e]);
          const high = Math.min(groupHigh, envelopeHigh[e]);
          if (low > high) continue;
          const price = group.cost + envelopeCost[e];
          if (suffixMinimum + price >= bestCost) continue;

          const width = high - low + 1;
          const level = RANGE_LOG[width];
          let target = i + low;
          if (level > 0) {
            const row = minima[level];
            const a = row[i + low];
            const b = row[i + high - (1 << level) + 1];
            target = costs[a] < costs[b] ? a : b;
          }
          const candidate = costs[target] + price;
          const length = target - i;
          if (candidate < bestCost ||
              (candidate === bestCost && length > bestLength)) {
            bestCost = candidate;
            bestLength = length;
            bestDistance = envelopeDistance[e];
          }
        }
      }
    }

    costs[i] = bestCost;
    choiceLength[i] = bestLength;
    choiceDistance[i] = bestDistance;

    if (maximumLevel >= 1) {
      minima[1][i] = costs[i] < costs[i + 1] ? i : i + 1;
      for (let level = 2; level <= maximumLevel; level++) {
        const lower = minima[level - 1];
        const a = lower[i];
        const b = lower[i + (1 << (level - 1))];
        minima[level][i] = costs[a] < costs[b] ? a : b;
      }
    }
  }

  const tokens = newTokens(n);
  for (let i = 0; i < n;) {
    const length = choiceLength[i];
    if (length === 0) fail("unreachable Deflate parsing position");
    const at = tokens.count++;
    if (length === 1) {
      const literal = raw[start + i];
      tokens.values[at] = literal;
      tokens.litFreq[literal]++;
    } else {
      const distance = choiceDistance[i];
      tokens.values[at] = 256 + length;
      tokens.distances[at] = distance;
      tokens.litFreq[LEN_SYMBOL[length]]++;
      tokens.distFreq[DIST_SYMBOL[distance]]++;
      tokens.extraBits += LEN_BITS[length] + DIST_BITS[distance];
    }
    i += length;
  }
  return tokens;
}

function repeatCodeLengths(lengths: Uint8Array): Repeat[] {
  const out: Repeat[] = [];
  for (let i = 0; i < lengths.length;) {
    const value = lengths[i];
    let run = 1;
    while (i + run < lengths.length && lengths[i + run] === value) run++;
    i += run;
    if (value === 0) {
      while (run > 0) {
        if (run >= 11) {
          const take = Math.min(run, 138);
          out.push({ symbol: 18, value: take - 11, bits: 7 });
          run -= take;
        } else if (run >= 3) {
          const take = Math.min(run, 10);
          out.push({ symbol: 17, value: take - 3, bits: 3 });
          run -= take;
        } else {
          out.push({ symbol: 0, value: 0, bits: 0 });
          run--;
        }
      }
    } else {
      out.push({ symbol: value, value: 0, bits: 0 });
      run--;
      while (run > 0) {
        if (run >= 3) {
          const take = Math.min(run, 6);
          out.push({ symbol: 16, value: take - 3, bits: 2 });
          run -= take;
        } else {
          out.push({ symbol: value, value: 0, bits: 0 });
          run--;
        }
      }
    }
  }
  return out;
}

function optimalCodeLengthRepeats(lengths: Uint8Array, cl: Uint8Array): Repeat[] {
  const n = lengths.length;
  const costs = new Int32Array(n + 1);
  const take = new Uint8Array(n);
  const symbols = new Uint8Array(n);
  const prices = new Uint8Array(19);
  for (let i = 0; i < prices.length; i++) prices[i] = cl[i] || 7;

  for (let i = n - 1; i >= 0; i--) {
    const value = lengths[i];
    let best = prices[value] + costs[i + 1];
    let bestTake = 1;
    let bestSymbol = value;
    let run = 1;
    while (run < 138 && i + run < n && lengths[i + run] === value) run++;

    if (i > 0 && lengths[i - 1] === value) {
      const maximum = Math.min(6, run);
      for (let count = 3; count <= maximum; count++) {
        const candidate = prices[16] + 2 + costs[i + count];
        if (candidate < best || (candidate === best && count > bestTake)) {
          best = candidate;
          bestTake = count;
          bestSymbol = 16;
        }
      }
    }
    if (value === 0) {
      for (let count = 3; count <= Math.min(10, run); count++) {
        const candidate = prices[17] + 3 + costs[i + count];
        if (candidate < best || (candidate === best && count > bestTake)) {
          best = candidate;
          bestTake = count;
          bestSymbol = 17;
        }
      }
      for (let count = 11; count <= run; count++) {
        const candidate = prices[18] + 7 + costs[i + count];
        if (candidate < best || (candidate === best && count > bestTake)) {
          best = candidate;
          bestTake = count;
          bestSymbol = 18;
        }
      }
    }
    costs[i] = best;
    take[i] = bestTake;
    symbols[i] = bestSymbol;
  }

  const repeats: Repeat[] = [];
  for (let i = 0; i < n;) {
    const symbol = symbols[i];
    const count = take[i];
    if (symbol < 16) repeats.push({ symbol, value: 0, bits: 0 });
    else if (symbol === 16) repeats.push({ symbol, value: count - 3, bits: 2 });
    else if (symbol === 17) repeats.push({ symbol, value: count - 3, bits: 3 });
    else repeats.push({ symbol, value: count - 11, bits: 7 });
    i += count;
  }
  return repeats;
}

function tokenBits(tokens: Tokens, ll: Uint8Array, dd: Uint8Array): number {
  let bits = tokens.extraBits;
  for (let i = 0; i < tokens.litFreq.length; i++) bits += tokens.litFreq[i] * ll[i];
  for (let i = 0; i < tokens.distFreq.length; i++) bits += tokens.distFreq[i] * dd[i];
  return bits;
}

function planBlock(tokens: Tokens): BlockPlan {
  const ll = huffmanLengths(tokens.litFreq, 15, 2);
  const dd = huffmanLengths(tokens.distFreq, 15, 1);
  let nLit = ll.length;
  while (nLit > 257 && ll[nLit - 1] === 0) nLit--;
  let nDist = dd.length;
  while (nDist > 1 && dd[nDist - 1] === 0) nDist--;
  const sequence = new Uint8Array(nLit + nDist);
  sequence.set(ll.subarray(0, nLit));
  sequence.set(dd.subarray(0, nDist), nLit);

  let repeats = repeatCodeLengths(sequence);
  let bestRepeats = repeats;
  let bestCL = new Uint8Array(19);
  let bestNCL = 4;
  let bestHeader = Infinity;
  for (let pass = 0; pass < 2; pass++) {
    const clFreq = new Uint32Array(19);
    for (const repeat of repeats) clFreq[repeat.symbol]++;
    const cl = huffmanLengths(clFreq, 7, 2);
    let nCL = 19;
    while (nCL > 4 && cl[CL_ORDER[nCL - 1]] === 0) nCL--;
    let headerBits = 3 + 5 + 5 + 4 + nCL * 3;
    for (const repeat of repeats) headerBits += cl[repeat.symbol] + repeat.bits;
    if (headerBits < bestHeader) {
      bestHeader = headerBits;
      bestRepeats = repeats;
      bestCL = cl;
      bestNCL = nCL;
    }
    if (pass === 0) repeats = optimalCodeLengthRepeats(sequence, cl);
  }

  const dynamicBits = bestHeader + tokenBits(tokens, ll, dd);
  const fixedBits = 3 + tokenBits(tokens, FIXED_LL, FIXED_DD);
  return {
    tokens,
    ll,
    dd,
    cl: bestCL,
    repeats: bestRepeats,
    nLit,
    nDist,
    nCL: bestNCL,
    dynamic: dynamicBits < fixedBits,
    bits: Math.min(dynamicBits, fixedBits),
  };
}

const FIXED_LL_CODES = canonicalCodes(FIXED_LL);
const FIXED_DD_CODES = canonicalCodes(FIXED_DD);

function emitBlock(writer: BitWriter, plan: BlockPlan, final: boolean): void {
  const before = writer.used * 8 + writer.pending;
  writer.write(final ? 1 : 0, 1);
  writer.write(plan.dynamic ? 2 : 1, 2);
  const ll = plan.dynamic ? plan.ll : FIXED_LL;
  const dd = plan.dynamic ? plan.dd : FIXED_DD;
  const llCodes = plan.dynamic ? canonicalCodes(ll) : FIXED_LL_CODES;
  const ddCodes = plan.dynamic ? canonicalCodes(dd) : FIXED_DD_CODES;
  if (plan.dynamic) {
    writer.write(plan.nLit - 257, 5);
    writer.write(plan.nDist - 1, 5);
    writer.write(plan.nCL - 4, 4);
    for (let i = 0; i < plan.nCL; i++) writer.write(plan.cl[CL_ORDER[i]], 3);
    const clCodes = canonicalCodes(plan.cl);
    for (const repeat of plan.repeats) {
      writer.write(clCodes[repeat.symbol], plan.cl[repeat.symbol]);
      writer.write(repeat.value, repeat.bits);
    }
  }
  const tokens = plan.tokens;
  for (let i = 0; i < tokens.count; i++) {
    const value = tokens.values[i];
    if (value < 256) {
      writer.write(llCodes[value], ll[value]);
    } else {
      const length = value - 256;
      const distance = tokens.distances[i];
      const lengthSymbol = LEN_SYMBOL[length];
      const distanceSymbol = DIST_SYMBOL[distance];
      writer.write(llCodes[lengthSymbol], ll[lengthSymbol]);
      writer.write(LEN_VALUE[length], LEN_BITS[length]);
      writer.write(ddCodes[distanceSymbol], dd[distanceSymbol]);
      writer.write(DIST_VALUE[distance], DIST_BITS[distance]);
    }
  }
  writer.write(llCodes[256], ll[256]);
  const written = writer.used * 8 + writer.pending - before;
  if (written !== plan.bits) fail("Deflate block bit-cost mismatch");
}

function chooseBlocks(seed: Seed): BlockRange[] {
  const boundarySet = new Set<number>([0, seed.count]);
  for (const end of seed.blockEnds) boundarySet.add(end);
  let target = SPLIT_STEP;
  for (let token = 1; token < seed.count; token++) {
    if (seed.positions[token] >= target) {
      boundarySet.add(token);
      target = seed.positions[token] + SPLIT_STEP;
    }
  }
  const boundaries = Array.from(boundarySet).sort((a, b) => a - b);
  const count = boundaries.length;
  const costs = new Float64Array(count).fill(Infinity);
  const previous = new Int32Array(count).fill(-1);
  const plans: (BlockPlan | null)[] = Array.from({ length: count }, () => null);
  costs[0] = 0;

  for (let last = 1; last < count; last++) {
    const lastToken = boundaries[last];
    const end = seed.positions[lastToken];
    for (let first = last - 1; first >= 0; first--) {
      const firstToken = boundaries[first];
      if (end - seed.positions[firstToken] > BLOCK_SIZE) break;
      const plan = planBlock(seedTokens(seed, firstToken, lastToken));
      const candidate = costs[first] + plan.bits;
      if (candidate < costs[last]) {
        costs[last] = candidate;
        previous[last] = first;
        plans[last] = plan;
      }
    }
    if (previous[last] < 0) fail("unreachable Deflate block boundary");
  }

  const ranges: BlockRange[] = [];
  for (let last = count - 1; last > 0;) {
    const first = previous[last];
    const firstToken = boundaries[first];
    const lastToken = boundaries[last];
    const seedPlan = plans[last];
    if (seedPlan === null) fail("missing Deflate seed plan");
    ranges.push({
      first: firstToken,
      last: lastToken,
      start: seed.positions[firstToken],
      end: seed.positions[lastToken],
      seedPlan,
    });
    last = first;
  }
  ranges.reverse();
  return ranges;
}

function entropyCosts(tokens: Tokens, previous: Tokens | null): ParseCosts {
  const ll = new Uint16Array(286);
  const dd = new Uint16Array(30);
  const history = previous === null ? 0 : 0.25;
  let litTotal = 286 * 0.5;
  let distTotal = 30 * 0.5;
  for (let i = 0; i < ll.length; i++) {
    litTotal += tokens.litFreq[i] +
      (previous === null ? 0 : previous.litFreq[i] * history);
  }
  for (let i = 0; i < dd.length; i++) {
    distTotal += tokens.distFreq[i] +
      (previous === null ? 0 : previous.distFreq[i] * history);
  }
  const litLog = Math.log2(litTotal);
  const distLog = Math.log2(distTotal);
  for (let i = 0; i < ll.length; i++) {
    const frequency = tokens.litFreq[i] + 0.5 +
      (previous === null ? 0 : previous.litFreq[i] * history);
    ll[i] = Math.round(
      Math.max(1, Math.min(15, litLog - Math.log2(frequency))) * COST_SCALE,
    );
  }
  for (let i = 0; i < dd.length; i++) {
    const frequency = tokens.distFreq[i] + 0.5 +
      (previous === null ? 0 : previous.distFreq[i] * history);
    dd[i] = Math.round(
      Math.max(1, Math.min(15, distLog - Math.log2(frequency))) * COST_SCALE,
    );
  }
  return { ll, dd };
}

function actualCosts(plan: BlockPlan): ParseCosts {
  const lengths = plan.dynamic ? plan.ll : FIXED_LL;
  const distances = plan.dynamic ? plan.dd : FIXED_DD;
  const ll = new Uint16Array(286);
  const dd = new Uint16Array(30);
  for (let i = 0; i < ll.length; i++) ll[i] = (lengths[i] || 15) * COST_SCALE;
  for (let i = 0; i < dd.length; i++) dd[i] = (distances[i] || 15) * COST_SCALE;
  return { ll, dd };
}

function sameTokens(a: Tokens, b: Tokens): boolean {
  if (a.count !== b.count) return false;
  for (let i = 0; i < a.count; i++) {
    if (a.values[i] !== b.values[i] || a.distances[i] !== b.distances[i]) {
      return false;
    }
  }
  return true;
}

function deflateCustom(raw: Uint8Array, standard: Uint8Array): Uint8Array {
  const writer = new BitWriter(standard.length + 1024);
  writer.byte(0x78);
  writer.byte(0x9c);
  if (raw.length === 0) {
    emitBlock(writer, planBlock(newTokens(0)), true);
    return writer.finish(adler32(raw));
  }

  const seed = readZlibSeed(standard, raw);
  const ranges = chooseBlocks(seed);
  const finder = new MatchFinder(raw);

  for (let block = 0; block < ranges.length; block++) {
    const range = ranges[block];
    const n = range.end - range.start;
    // Small inputs can afford the stronger search; large ones cannot. Budgets are
    // by byte count, never by clock. (Measured: chain 512 buys ~0.2% bytes for ~70%
    // more match-search time; a second fractional DP pass buys ~0.3% for ~25% more
    // time. Both are spent only where the input is small enough to afford them.)
    const chainLimit = raw.length > 1500000 ? 64 : 256;
    const dpPasses = raw.length > 1500000 ? 1 : 2;
    const matches = cacheMatches(raw, range, finder, seed, chainLimit);
    const lazy = planBlock(lazyParse(
      raw, range.start, n, matches.bestLen, matches.bestDist,
    ));
    let best = lazy.bits < range.seedPlan.bits ? lazy : range.seedPlan;
    let current = best;
    let previous: Tokens | null = null;

    for (let pass = 0; pass < dpPasses; pass++) {
      const model = entropyCosts(current.tokens, previous);
      const parsed = optimalParse(raw, range.start, n, matches, model);
      const candidate = planBlock(parsed);
      if (candidate.bits < best.bits) best = candidate;
      const stable = sameTokens(current.tokens, candidate.tokens);
      previous = current.tokens;
      current = candidate;
      if (stable) break;
    }

    // Finish against the actual winning fixed/dynamic code lengths.
    const polished = planBlock(optimalParse(
      raw, range.start, n, matches, actualCosts(best),
    ));
    if (polished.bits < best.bits) best = polished;
    emitBlock(writer, best, block === ranges.length - 1);
  }
  return writer.finish(adler32(raw));
}

function compressFinal(raw: Uint8Array): Uint8Array {
  const standard = deflateSync(raw, { level: 9, memLevel: 9 });
  let custom: Uint8Array | null = null;
  try {
    const candidate = deflateCustom(raw, standard);
    // Never trust the custom stream on bit accounting alone: inflate it and
    // compare every byte before it may replace the zlib-9 stream. (inflateSync
    // also verifies the stream's Adler-32.)
    const check = inflateSync(candidate);
    if (check.length === raw.length && check.equals(Buffer.from(raw))) {
      custom = candidate;
    }
  } catch {
    custom = null;
  }
  if (process.env.PNG_DEBUG) {
    process.stderr.write(`  raw=${raw.length} custom=${custom === null ? "invalid" : custom.length} zlib9=${standard.length}\n`);
  }
  return custom !== null && custom.length < standard.length ? custom : standard;
}

function encodePNG(image: Image, form: Form, compressed: Uint8Array): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(image.width, 0);
  ihdr.writeUInt32BE(image.height, 4);
  ihdr[8] = 8;
  ihdr[9] = form.colourType;
  const chunks: Buffer[] = [SIGNATURE, pngChunk("IHDR", ihdr)];
  if (form.colourType === 3) {
    if (form.plte === null) fail("indexed output lacks a palette");
    chunks.push(pngChunk("PLTE", form.plte));
  } else if (form.plte !== null) {
    fail("palette supplied for non-indexed output");
  }
  if (form.trns !== null) chunks.push(pngChunk("tRNS", form.trns));
  chunks.push(pngChunk("IDAT", compressed), pngChunk("IEND", EMPTY));
  let length = 0;
  for (const chunk of chunks) length += chunk.length;
  if (length > OUTPUT_LIMIT) fail(`output exceeds 4 MiB: ${length} bytes`);
  return Buffer.concat(chunks, length);
}

function main(): void {
  const input = process.env.MAKEFUN_INPUT_DIR || "/input";
  const output = process.env.MAKEFUN_OUTPUT_DIR || "/output";
  const expected = ["i001", "i002", "i003", "i004", "i005", "i006", "i007", "i008"];
  const present = readdirSync(input, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^i00[1-8]$/.test(entry.name))
    .map(entry => entry.name)
    .sort();
  // One failing instance must not prevent the other seven from being attempted.
  let failures = 0;
  for (const id of expected) {
    if (!present.includes(id)) {
      process.stderr.write(`${id}: FAILED missing input directory\n`);
      failures++;
      continue;
    }
    try {
      const source = readFileSync(join(input, id, "image.png"));
      const image = decodePNG(source);
      const analysis = analyse(image.rgba);
      const selected = selectFiltered(image, analysis);
      const compressed = compressFinal(selected.raw);
      const png = encodePNG(image, selected.form, compressed);
      const directory = join(output, id);
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "image.png"), png);
      process.stderr.write(`${id} ${png.length} ${selected.form.colourType} strat=${selected.strategy} form=${selected.form.name}\n`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`${id}: FAILED ${message}\n`);
      failures++;
    }
  }
  if (failures > 0) {
    process.stderr.write(`${failures} instance(s) failed\n`);
    process.exitCode = 1;
  }
}

main();
