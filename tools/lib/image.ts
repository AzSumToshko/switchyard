// The little image handling the asset scripts need (tools/build-assets.ts, tools/apply-icon.ts):
// reading and writing PNG files, shrinking a picture well, and writing a Windows .ico file. It is
// written out here, on top of the zlib that ships with bun, so that making the icons needs no
// Python, no Pillow and no package from npm.
import { deflateSync, inflateSync } from "node:zlib";

/** A picture in memory: four bytes a pixel (red, green, blue, alpha), rows from the top, alpha not multiplied in. */
export interface Image {
  width: number;
  height: number;
  data: Uint8Array;
}

export function createImage(width: number, height: number): Image {
  return { width, height, data: new Uint8Array(width * height * 4) };
}

// ---------------------------------------------------------------------------------------------
// PNG

const PNG_SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** The CRC-32 every PNG chunk ends with. */
export function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = (CRC_TABLE[(c ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, body.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(body, 8);
  view.setUint32(8 + body.length, crc32(out, 4, 8 + body.length));
  return out;
}

// The predictor of PNG's fifth row filter: whichever of left, above and above-left is nearest to
// left + above - above-left.
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/**
 * Writes a picture as an 8-bit RGBA PNG. Each row gets whichever of the five row filters leaves
 * the smallest numbers (the usual rule of thumb), and the result is deflated as hard as zlib goes.
 */
export function encodePng(image: Image): Uint8Array {
  const { width, height, data } = image;
  if (data.length !== width * height * 4) throw new Error(`A ${width}x${height} picture needs ${width * height * 4} bytes, not ${data.length}.`);
  const bpp = 4;
  const stride = width * bpp;
  const raw = new Uint8Array((stride + 1) * height);
  const candidates = [0, 1, 2, 3, 4].map(() => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    const prior = row - stride;
    let best = 0;
    let bestCost = Infinity;
    for (let filter = 0; filter < 5; filter++) {
      const out = candidates[filter]!;
      let cost = 0;
      for (let x = 0; x < stride; x++) {
        const value = data[row + x]!;
        const left = x >= bpp ? data[row + x - bpp]! : 0;
        const up = y > 0 ? data[prior + x]! : 0;
        const upLeft = y > 0 && x >= bpp ? data[prior + x - bpp]! : 0;
        const predicted = filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? up : filter === 3 ? (left + up) >> 1 : paeth(left, up, upLeft);
        const filtered = (value - predicted) & 0xff;
        out[x] = filtered;
        cost += filtered < 128 ? filtered : 256 - filtered;
      }
      if (cost < bestCost) {
        bestCost = cost;
        best = filter;
      }
    }
    raw[y * (stride + 1)] = best;
    raw.set(candidates[best]!, y * (stride + 1) + 1);
  }
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8; // bits a channel
  header[9] = 6; // colour type: RGB with alpha
  // compression, filter method and interlacing stay 0: deflate, the five row filters, not interlaced
  const parts = [PNG_SIGNATURE, chunk("IHDR", header), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", new Uint8Array(0))];
  return concat(parts);
}

/**
 * Reads a PNG into RGBA. It understands what the icon sources are saved as: 8 bits a channel, RGB
 * or RGB with alpha, not interlaced. Anything else (a palette, greyscale, 16 bits, Adam7) is
 * refused with a message saying which, rather than read wrongly.
 */
export function decodePng(bytes: Uint8Array): Image {
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) throw new Error("Not a PNG file (the first eight bytes are not the PNG signature).");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let channels = 0;
  let sawHeader = false;
  let sawEnd = false;
  const compressed: Uint8Array[] = [];
  let at = 8;
  while (at < bytes.length && !sawEnd) {
    if (at + 12 > bytes.length) throw new Error("The PNG file is cut short (a chunk header runs past the end).");
    const length = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4]!, bytes[at + 5]!, bytes[at + 6]!, bytes[at + 7]!);
    const bodyStart = at + 8;
    const bodyEnd = bodyStart + length;
    if (bodyEnd + 4 > bytes.length) throw new Error(`The PNG file is cut short (the ${type} chunk runs past the end).`);
    if (view.getUint32(bodyEnd) !== crc32(bytes, at + 4, bodyEnd)) throw new Error(`The PNG file is damaged (the ${type} chunk fails its checksum).`);
    if (!sawHeader && type !== "IHDR") throw new Error("The PNG file does not start with its header chunk.");
    if (type === "IHDR") {
      if (length !== 13) throw new Error("The PNG header chunk has the wrong length.");
      width = view.getUint32(bodyStart);
      height = view.getUint32(bodyStart + 4);
      const depth = bytes[bodyStart + 8]!;
      const colourType = bytes[bodyStart + 9]!;
      const interlace = bytes[bodyStart + 12]!;
      if (width === 0 || height === 0) throw new Error("The PNG says it is zero pixels wide or tall.");
      if (depth !== 8) throw new Error(`Only PNGs with 8 bits a channel can be read; this one has ${depth}.`);
      if (colourType !== 2 && colourType !== 6) {
        const kind = colourType === 0 ? "greyscale" : colourType === 3 ? "a palette" : colourType === 4 ? "greyscale with alpha" : `unknown colour type ${colourType}`;
        throw new Error(`Only RGB and RGBA PNGs can be read; this one is ${kind}. Save it as 8-bit RGBA.`);
      }
      if (bytes[bodyStart + 10] !== 0 || bytes[bodyStart + 11] !== 0) throw new Error("The PNG uses a compression or filter method this reader does not know.");
      if (interlace !== 0) throw new Error("Interlaced (Adam7) PNGs cannot be read. Save it without interlacing.");
      channels = colourType === 6 ? 4 : 3;
      sawHeader = true;
    } else if (type === "IDAT") {
      compressed.push(bytes.subarray(bodyStart, bodyEnd));
    } else if (type === "tRNS") {
      throw new Error("The PNG marks one colour as transparent instead of carrying alpha, which cannot be read. Save it as 8-bit RGBA.");
    } else if (type === "IEND") {
      sawEnd = true;
    }
    at = bodyEnd + 4;
  }
  if (!sawHeader) throw new Error("The PNG file has no header chunk.");
  if (!sawEnd) throw new Error("The PNG file is cut short (it has no end chunk).");
  if (compressed.length === 0) throw new Error("The PNG file has no picture data.");

  let raw: Uint8Array;
  try {
    raw = inflateSync(concat(compressed));
  } catch (error) {
    throw new Error(`The PNG's picture data does not decompress: ${error instanceof Error ? error.message : String(error)}`);
  }
  const stride = width * channels;
  if (raw.length !== (stride + 1) * height) throw new Error(`The PNG's picture data is ${raw.length} bytes where ${(stride + 1) * height} were expected.`);

  // Undo the row filters in place; each row starts with one byte naming the filter it used.
  for (let y = 0; y < height; y++) {
    const start = y * (stride + 1);
    const filter = raw[start]!;
    const row = start + 1;
    const prior = row - (stride + 1);
    if (filter > 4) throw new Error(`Row ${y} of the PNG uses row filter ${filter}, which does not exist.`);
    if (filter === 0) continue;
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? raw[row + x - channels]! : 0;
      const up = y > 0 ? raw[prior + x]! : 0;
      const upLeft = y > 0 && x >= channels ? raw[prior + x - channels]! : 0;
      const predicted = filter === 1 ? left : filter === 2 ? up : filter === 3 ? (left + up) >> 1 : paeth(left, up, upLeft);
      raw[row + x] = (raw[row + x]! + predicted) & 0xff;
    }
  }

  const image = createImage(width, height);
  const out = image.data;
  for (let y = 0; y < height; y++) {
    let from = y * (stride + 1) + 1;
    let to = y * width * 4;
    for (let x = 0; x < width; x++) {
      out[to] = raw[from]!;
      out[to + 1] = raw[from + 1]!;
      out[to + 2] = raw[from + 2]!;
      out[to + 3] = channels === 4 ? raw[from + 3]! : 255;
      from += channels;
      to += 4;
    }
  }
  return image;
}

// ---------------------------------------------------------------------------------------------
// Resizing

function lanczos3(x: number): number {
  if (x === 0) return 1;
  if (x <= -3 || x >= 3) return 0;
  const px = Math.PI * x;
  return (3 * Math.sin(px) * Math.sin(px / 3)) / (px * px);
}

interface Taps {
  /** How many source pixels each output pixel may read. */
  size: number;
  /** For each output pixel, the first source pixel it reads... */
  first: Int32Array;
  /** ...how many it reads... */
  count: Int32Array;
  /** ...and their weights, `size` slots per output pixel, adding up to 1. */
  weights: Float64Array;
}

// The weights for one direction. When shrinking, the Lanczos window is stretched by the shrink
// factor, so every source pixel under an output pixel counts (that is what keeps thin lines from
// breaking up); when enlarging it is the plain three-lobe window. Same footprint Pillow uses.
function taps(from: number, to: number): Taps {
  const scale = from / to;
  const stretch = Math.max(scale, 1);
  const support = 3 * stretch;
  const size = Math.ceil(support) * 2 + 1;
  const first = new Int32Array(to);
  const count = new Int32Array(to);
  const weights = new Float64Array(to * size);
  for (let i = 0; i < to; i++) {
    const centre = (i + 0.5) * scale;
    const lo = Math.max(0, Math.trunc(centre - support + 0.5));
    const hi = Math.min(from, Math.trunc(centre + support + 0.5));
    let total = 0;
    for (let k = 0; k < hi - lo; k++) {
      const weight = lanczos3((lo + k - centre + 0.5) / stretch);
      weights[i * size + k] = weight;
      total += weight;
    }
    if (total !== 0) for (let k = 0; k < hi - lo; k++) weights[i * size + k] = weights[i * size + k]! / total;
    first[i] = lo;
    count[i] = hi - lo;
  }
  return { size, first, count, weights };
}

/**
 * Resizes a picture with a Lanczos-3 filter, across then down. The colours are multiplied by
 * their alpha while they are averaged and divided back at the end: without that, the invisible
 * colour of fully transparent pixels would leak into the edge of the shape as a dark fringe.
 */
export function resize(image: Image, width: number, height: number): Image {
  const { width: sw, height: sh, data } = image;
  const across = taps(sw, width);
  const down = taps(sh, height);

  // Across: every source row becomes a row `width` wide, kept as fractions so nothing is rounded twice.
  // A sharp edge makes the filter overshoot a little (below nothing, above full). Cutting that
  // off between the two passes, as Pillow does, keeps the faint halo beside an edge from being
  // carried into the second pass and made stronger.
  const clamp = (value: number) => (value <= 0 ? 0 : value >= 255 ? 255 : value);
  const mid = new Float32Array(width * sh * 4);
  const line = new Float32Array(sw * 4);
  for (let y = 0; y < sh; y++) {
    const row = y * sw * 4;
    for (let x = 0; x < sw; x++) {
      const alpha = data[row + x * 4 + 3]!;
      const share = alpha / 255;
      line[x * 4] = data[row + x * 4]! * share;
      line[x * 4 + 1] = data[row + x * 4 + 1]! * share;
      line[x * 4 + 2] = data[row + x * 4 + 2]! * share;
      line[x * 4 + 3] = alpha;
    }
    for (let x = 0; x < width; x++) {
      const start = across.first[x]!;
      const n = across.count[x]!;
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let k = 0; k < n; k++) {
        const weight = across.weights[x * across.size + k]!;
        const p = (start + k) * 4;
        r += line[p]! * weight;
        g += line[p + 1]! * weight;
        b += line[p + 2]! * weight;
        a += line[p + 3]! * weight;
      }
      const o = (y * width + x) * 4;
      mid[o] = clamp(r);
      mid[o + 1] = clamp(g);
      mid[o + 2] = clamp(b);
      mid[o + 3] = clamp(a);
    }
  }

  // Down, then back to whole numbers with the alpha divided out again.
  const out = createImage(width, height);
  const byte = (value: number) => (value <= 0 ? 0 : value >= 255 ? 255 : Math.round(value));
  for (let y = 0; y < height; y++) {
    const start = down.first[y]!;
    const n = down.count[y]!;
    for (let x = 0; x < width; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let k = 0; k < n; k++) {
        const weight = down.weights[y * down.size + k]!;
        const p = ((start + k) * width + x) * 4;
        r += mid[p]! * weight;
        g += mid[p + 1]! * weight;
        b += mid[p + 2]! * weight;
        a += mid[p + 3]! * weight;
      }
      const o = (y * width + x) * 4;
      const alpha = byte(a);
      if (alpha === 0) continue;
      // A pixel that rounds to fully opaque is taken as opaque, so solid areas keep their exact colour.
      const back = 255 / Math.max(a, alpha === 255 ? 255 : 0.5);
      out.data[o] = byte(r * back);
      out.data[o + 1] = byte(g * back);
      out.data[o + 2] = byte(b * back);
      out.data[o + 3] = alpha;
    }
  }
  return out;
}

/** Cuts a rectangle out of a picture. */
export function crop(image: Image, left: number, top: number, width: number, height: number): Image {
  if (left < 0 || top < 0 || left + width > image.width || top + height > image.height) throw new Error("The rectangle to cut out reaches outside the picture.");
  const out = createImage(width, height);
  for (let y = 0; y < height; y++) {
    const from = ((top + y) * image.width + left) * 4;
    out.data.set(image.data.subarray(from, from + width * 4), y * width * 4);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// ICO

/**
 * Writes a Windows .ico holding the given pictures as they are, each stored as a PNG (which
 * Windows has read since Vista) and none resized. A picture can be at most 256 pixels a side;
 * the format writes 256 as 0.
 */
export function encodeIco(frames: Image[]): Uint8Array {
  const pngs = frames.map((frame) => {
    if (frame.width !== frame.height || frame.width < 1 || frame.width > 256) throw new Error(`An icon frame has to be square and at most 256 pixels, not ${frame.width}x${frame.height}.`);
    return encodePng(frame);
  });
  const header = new Uint8Array(6 + 16 * frames.length);
  const view = new DataView(header.buffer);
  view.setUint16(2, 1, true); // 1 = icon (2 would be a cursor)
  view.setUint16(4, frames.length, true);
  let offset = header.length;
  pngs.forEach((png, i) => {
    const entry = 6 + 16 * i;
    const size = frames[i]!.width;
    header[entry] = size === 256 ? 0 : size;
    header[entry + 1] = size === 256 ? 0 : size;
    // two bytes stay 0: no palette, reserved
    view.setUint16(entry + 4, 1, true); // colour planes
    view.setUint16(entry + 6, 32, true); // bits a pixel
    view.setUint32(entry + 8, png.length, true);
    view.setUint32(entry + 12, offset, true);
    offset += png.length;
  });
  return concat([header, ...pngs]);
}

/** Reads the frames back out of a PNG-backed .ico, to check one that was just written. */
export function decodeIco(bytes: Uint8Array): Image[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 6 || view.getUint16(0, true) !== 0 || view.getUint16(2, true) !== 1) throw new Error("Not an .ico file.");
  const frames: Image[] = [];
  const count = view.getUint16(4, true);
  for (let i = 0; i < count; i++) {
    const entry = 6 + 16 * i;
    if (entry + 16 > bytes.length) throw new Error("The .ico file is cut short (its list of frames runs past the end).");
    const size = bytes[entry]! || 256;
    const length = view.getUint32(entry + 8, true);
    const offset = view.getUint32(entry + 12, true);
    if (offset + length > bytes.length) throw new Error(`Frame ${i} of the .ico runs past the end of the file.`);
    const frame = decodePng(bytes.subarray(offset, offset + length));
    if (frame.width !== size || frame.height !== (bytes[entry + 1]! || 256)) throw new Error(`Frame ${i} of the .ico is listed as ${size} pixels but holds a ${frame.width}x${frame.height} picture.`);
    frames.push(frame);
  }
  return frames;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
