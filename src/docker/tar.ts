// Tar, the one form in which the engine takes and gives files. Read and written as it streams, so
// a folder of many gigabytes never sits in memory: the plain format of 1988 (ustar), with the two
// ways later ones have of saying a long name or a large size (pax, GNU).
import { DockerError } from "./engine";

const BLOCK = 512;
/** Names and pax records are read into memory; nothing honest needs more than this. */
const MAX_META = 1024 * 1024;

export interface TarEntry {
  /** As it stands in the archive: "app/src/a.txt", a folder's with a slash at its end. */
  name: string;
  /** hardlink: the same file as `link`, an earlier entry. link: a symbolic link. */
  kind: "file" | "folder" | "link" | "hardlink" | "other";
  size: number;
  /** The permission bits. */
  mode: number;
  uid: number;
  gid: number;
  /** Milliseconds since 1970. */
  mtime: number;
  link: string;
}
/** Its body is read before the next entry is asked for, or left out. */
export interface TarRead extends TarEntry { body: AsyncGenerator<Buffer> }
export interface TarWrite extends Partial<Omit<TarEntry, "name" | "kind">> { name: string; kind: "file" | "folder" | "link"; body?: AsyncIterable<Uint8Array> }

// ---------------- reading ----------------

/** The bytes of a stream, taken in the pieces that are wanted. */
class Bytes {
  private held: Buffer = Buffer.alloc(0);
  private readonly from: AsyncIterator<Uint8Array>;
  constructor(source: AsyncIterable<Uint8Array>) { this.from = source[Symbol.asyncIterator](); }
  /** The next bytes, `most` at most; undefined at the end. */
  async some(most: number): Promise<Buffer | undefined> {
    while (!this.held.length) {
      const next = await this.from.next();
      if (next.done) return undefined;
      this.held = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value.buffer, next.value.byteOffset, next.value.byteLength);
    }
    const part = this.held.subarray(0, most);
    this.held = this.held.subarray(part.length);
    return part;
  }
  /** Exactly so many; undefined when it ends right here. */
  async exactly(count: number): Promise<Buffer | undefined> {
    const parts: Buffer[] = [];
    let left = count;
    while (left > 0) {
      const part = await this.some(left);
      if (!part) { if (left === count) return undefined; throw broken(); }
      parts.push(part);
      left -= part.length;
    }
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts, count);
  }
  async skip(count: number): Promise<void> {
    for (let left = count; left > 0;) { const part = await this.some(left); if (!part) throw broken(); left -= part.length; }
  }
}
const broken = () => new DockerError("The files arrived incomplete or damaged.", 502);

const text = (block: Buffer, at: number, length: number): string => {
  const field = block.subarray(at, at + length);
  const end = field.indexOf(0);
  return field.subarray(0, end < 0 ? length : end).toString("utf8");
};
/** Octal digits, or (a GNU way for large ones) the number itself with the first bit set. */
function number(block: Buffer, at: number, length: number): number {
  if (block[at]! & 0x80) {
    // A negative one is a time before 1970: nothing here needs it.
    if (block[at]! & 0x40) return 0;
    let value = block[at]! & 0x3f;
    for (let i = 1; i < length; i++) value = value * 256 + block[at + i]!;
    return value;
  }
  return parseInt(text(block, at, length).trim() || "0", 8) || 0;
}
/** The sum of a header's bytes, its own field counted as spaces. */
function sum(block: Buffer): number {
  let total = 8 * 32;
  for (let i = 0; i < BLOCK; i++) if (i < 148 || i >= 156) total += block[i]!;
  return total;
}
/** "30 path=a/very/long/name\n", one after another. The length counts bytes, not letters. */
function paxRecords(data: Buffer): Record<string, string> {
  const found: Record<string, string> = {};
  for (let at = 0; at < data.length;) {
    const space = data.indexOf(32, at);
    const length = space < 0 ? 0 : Number(data.subarray(at, space).toString("latin1"));
    if (!Number.isInteger(length) || length <= space - at + 1 || at + length > data.length) break;
    const record = data.subarray(space + 1, at + length - 1).toString("utf8");
    const equals = record.indexOf("=");
    if (equals > 0) found[record.slice(0, equals)] = record.slice(equals + 1);
    at += length;
  }
  return found;
}
const KINDS: Record<string, TarEntry["kind"]> = { "0": "file", "\0": "file", "7": "file", "1": "hardlink", "2": "link", "5": "folder" };

export async function* readTar(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<TarRead> {
  const from = new Bytes(chunks);
  let pax: Record<string, string> = {};
  let everywhere: Record<string, string> = {};
  let longName: string | undefined;
  let longLink: string | undefined;
  for (;;) {
    const block = await from.exactly(BLOCK);
    // It ends with empty blocks; what comes after them is padding.
    if (!block || block.every((byte) => byte === 0)) return;
    if (sum(block) !== number(block, 148, 8)) throw broken();
    const type = String.fromCharCode(block[156]!);
    let size = number(block, 124, 12);
    const padding = (length: number) => (BLOCK - (length % BLOCK)) % BLOCK;
    if ("xgLK".includes(type)) {
      if (size > MAX_META) throw broken();
      const data = size ? await from.exactly(size) : Buffer.alloc(0);
      if (!data) throw broken();
      await from.skip(padding(size));
      if (type === "x") pax = paxRecords(data);
      else if (type === "g") everywhere = { ...everywhere, ...paxRecords(data) };
      else if (type === "L") longName = data.toString("utf8").replace(/\0+$/, "");
      else longLink = data.toString("utf8").replace(/\0+$/, "");
      continue;
    }
    const more = { ...everywhere, ...pax };
    if (more.size !== undefined) size = Number(more.size);
    if (!Number.isSafeInteger(size) || size < 0) throw broken();
    const prefix = block.subarray(257, 263).toString("latin1") === "ustar\0" ? text(block, 345, 155) : "";
    const name = more.path ?? longName ?? (prefix ? `${prefix}/${text(block, 0, 100)}` : text(block, 0, 100));
    const link = more.linkpath ?? longLink ?? text(block, 157, 100);
    // Before folders had a kind of their own, a slash at the end said so.
    const kind = KINDS[type] === "file" && name.endsWith("/") ? "folder" : KINDS[type] ?? "other";
    pax = {};
    longName = longLink = undefined;
    let left = size;
    const body = (async function* () {
      while (left > 0) { const part = await from.some(left); if (!part) throw broken(); left -= part.length; yield part; }
    })();
    const seconds = more.mtime !== undefined ? Number(more.mtime) : number(block, 136, 12);
    yield { name, kind, size, mode: number(block, 100, 8) & 0o7777, uid: Number(more.uid ?? number(block, 108, 8)) || 0, gid: Number(more.gid ?? number(block, 116, 8)) || 0, mtime: Number.isFinite(seconds) ? Math.floor(seconds * 1000) : 0, link, body };
    await from.skip(left + padding(size));
    left = 0;
  }
}

// ---------------- writing ----------------

/** The largest number eleven octal digits hold. */
const MOST = 8 ** 11 - 1;

function header(name: Buffer, type: string, size: number, entry: TarWrite, link: Buffer): Buffer {
  const block = Buffer.alloc(BLOCK);
  const octal = (value: number, at: number, length: number) => block.write(Math.max(0, Math.floor(value)).toString(8).padStart(length - 1, "0").slice(-(length - 1)), at, "latin1");
  name.copy(block, 0, 0, 100);
  octal((entry.mode ?? (entry.kind === "folder" ? 0o755 : 0o644)) & 0o7777, 100, 8);
  octal(entry.uid ?? 0, 108, 8);
  octal(entry.gid ?? 0, 116, 8);
  octal(size, 124, 12);
  octal(Math.min(MOST, (entry.mtime ?? Date.now()) / 1000), 136, 12);
  block.write(type, 156, "latin1");
  link.copy(block, 157, 0, 100);
  block.write("ustar\0" + "00", 257, "latin1");
  block.write(`${sum(block).toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return block;
}

/** One record of a pax header. Its length counts its own digits. */
function record(key: string, value: string): Buffer {
  const rest = Buffer.byteLength(` ${key}=${value}\n`);
  let length = rest + String(rest).length;
  length = rest + String(length).length;
  return Buffer.from(`${length} ${key}=${value}\n`);
}

/** What stands before an entry's bytes. A name that is long or not plain letters gets a pax header in front. */
export function tarHeader(entry: TarWrite): Buffer {
  const folder = entry.kind === "folder";
  const name = folder && !entry.name.endsWith("/") ? `${entry.name}/` : entry.name;
  const link = entry.kind === "link" ? entry.link ?? "" : "";
  const size = entry.kind === "file" ? entry.size ?? 0 : 0;
  const plain = (value: string) => value.length <= 100 && /^[\x20-\x7e]*$/.test(value);
  const records = [...(plain(name) ? [] : [record("path", name)]), ...(plain(link) ? [] : [record("linkpath", link)]), ...(size > MOST ? [record("size", String(size))] : []), ...([entry.uid ?? 0, entry.gid ?? 0].some((id) => id > 0o7777777) ? [record("uid", String(entry.uid ?? 0)), record("gid", String(entry.gid ?? 0))] : [])];
  const own = header(Buffer.from(name), folder ? "5" : entry.kind === "link" ? "2" : "0", size > MOST ? 0 : size, entry, Buffer.from(link));
  if (!records.length) return own;
  const data = Buffer.concat(records);
  return Buffer.concat([header(Buffer.from("PaxHeaders/entry"), "x", data.length, { name: "", kind: "file" }, Buffer.alloc(0)), data, Buffer.alloc((BLOCK - (data.length % BLOCK)) % BLOCK), own]);
}

/** An archive of these entries. Each file gets exactly the bytes its size says: a log that grew meanwhile is cut, one that shrank is filled up. */
export async function* writeTar(entries: AsyncIterable<TarWrite> | Iterable<TarWrite>): AsyncGenerator<Buffer> {
  for await (const entry of entries) {
    yield tarHeader(entry);
    const size = entry.kind === "file" ? entry.size ?? 0 : 0;
    let left = size;
    if (left > 0 && entry.body) for await (const part of entry.body) {
      const wanted = part.length > left ? part.subarray(0, left) : part;
      left -= wanted.length;
      if (wanted.length) yield Buffer.isBuffer(wanted) ? wanted : Buffer.from(wanted.buffer, wanted.byteOffset, wanted.byteLength);
      if (left <= 0) break;
    }
    for (let fill = left + ((BLOCK - (size % BLOCK)) % BLOCK); fill > 0;) { const part = Math.min(fill, 64 * 1024); yield Buffer.alloc(part); fill -= part; }
  }
  yield Buffer.alloc(2 * BLOCK);
}
