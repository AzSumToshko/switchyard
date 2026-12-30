// Reading, writing and arranging the files of the open folders.
import { randomBytes } from "node:crypto";
import { chmodSync, cpSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import type { GitRunner } from "./gitrun";
import type { Recycle } from "./recycle";
import { reachesNetwork } from "./netlink";
import { IdeError, within, type Workspace } from "./workspace";
import { copyFileSync, existsSync, rmSync } from "../files";

/** Larger text files are not opened for editing: the editor holds a file whole, and so does every save. */
export const MAX_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;

/**
 * Folders and files that are never listed, searched or watched: Zed's default `file_scan_exclusions`
 * (ui/zed/settings/default.jsonc). They are version control's own data and operating system litter.
 */
export const EXCLUDED = new Set([".git", ".svn", ".hg", ".jj", ".sl", ".repo", "CVS", ".DS_Store", "Thumbs.db", ".classpath", ".settings"]);

/**
 * The file a save writes first, beside the file it replaces (see writeWhole): `.name.1a2b3c4d.switchyard-save`.
 * It is hidden from the tree, the finder, the search, the watcher, git's list of changes and
 * "commit all", and one left by a daemon that stopped in the middle of a save is removed when its
 * folder is next read.
 */
export const SAVE_TEMP = /^\..+\.[0-9a-f]{8}\.switchyard-save$/;
/** The same for git: the pathspec that leaves such files out. */
export const SAVE_TEMP_PATHSPEC = ":(exclude,glob)**/.*.switchyard-save";
/** A save is over in moments: a temporary file older than this was left by one that did not finish. */
const SAVE_TEMP_STALE_MS = 60_000;

/** Removes a save's temporary file that was left behind; answers whether `name` is one (and so not to be shown). */
export function saveLeftover(folder: string, name: string): boolean {
  if (!SAVE_TEMP.test(name)) return false;
  const path = join(folder, name);
  try {
    if (Date.now() - lstatSync(path).mtimeMs > SAVE_TEMP_STALE_MS) rmSync(path, { force: true });
  } catch {
    // gone already, or in use: the next look tries again
  }
  return true;
}

const IMAGES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp", ".ico": "image/x-icon", ".avif": "image/avif" };

/** Whether there is an entry at `path`: a link counts, also one whose target is gone. */
function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

export interface Entry {
  name: string;
  kind: "file" | "dir";
  /** True for a link or junction; it is listed, and followed only while it stays inside the open folder. */
  link?: boolean;
  /** True when git ignores it. */
  ignored?: boolean;
}

export type Encoding = "utf-8" | "utf-16le" | "utf-16be";
/** How a file ends its lines: all one way, or "mixed" when it has both, which a save keeps line by line. */
export type Eol = "lf" | "crlf" | "mixed";

export interface FileText {
  kind: "text";
  text: string;
  /** Changes whenever the file on disk does. A save names the version it was made from. */
  version: string;
  /** The line ending the file uses on disk. The editor works with "\n" and the save puts these back. */
  eol: Eol;
  /** True when the file starts with a byte order mark, which a save keeps. */
  bom: boolean;
  /** "legacy" is a file that is not UTF-8 or UTF-16: it is shown read-only, as it cannot be saved without changing its characters. */
  encoding: Encoding | "legacy";
  size: number;
  /** True for a file that can be read and not saved: outside the open folders (a language server pointed at it), or not in an encoding a save keeps. */
  readOnly?: boolean;
  /** Why the file is read-only, in words for the person. */
  note?: string;
}
export type FileContent = FileText | { kind: "image"; dataUrl: string; size: number; version: string } | { kind: "binary" | "large"; size: number; version: string };

/** What a file's bytes are, read without changing any of them. `raw` keeps the line endings as they are. */
export type Decoded = { kind: "text"; raw: string; encoding: Encoding; bom: boolean } | { kind: "legacy"; raw: string } | { kind: "binary" };

/**
 * Reads bytes as text the way a save can write them back byte for byte: UTF-8 (with or without
 * its mark), or UTF-16 with its mark. Bytes that are not valid UTF-8 are some older encoding we
 * cannot name for sure: they are "legacy", shown as Windows-1252 and never written from here.
 */
export function decode(bytes: Uint8Array): Decoded {
  const strict = (encoding: Encoding, from: number) => new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(bytes.subarray(from));
  const le = bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe;
  const be = bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff;
  if (le || be) {
    try {
      return { kind: "text", raw: strict(le ? "utf-16le" : "utf-16be", 2), encoding: le ? "utf-16le" : "utf-16be", bom: true };
    } catch {
      return { kind: "binary" };
    }
  }
  // A zero byte does not occur in text (outside UTF-16, which says so with its mark).
  if (bytes.subarray(0, 8192).includes(0)) return { kind: "binary" };
  const bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  try {
    return { kind: "text", raw: strict("utf-8", bom ? 3 : 0), encoding: "utf-8", bom };
  } catch {
    return { kind: "legacy", raw: new TextDecoder("windows-1252").decode(bytes) };
  }
}

/** Text as the bytes of a file in `encoding`. UTF-16 is always written with its mark, as it is only ever read with one. */
export function encode(raw: string, encoding: Encoding, bom: boolean): Buffer {
  if (encoding === "utf-16le") return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(raw, "utf16le")]);
  if (encoding === "utf-16be") return Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(raw, "utf16le").swap16()]);
  return Buffer.concat([bom ? Buffer.from([0xef, 0xbb, 0xbf]) : Buffer.alloc(0), Buffer.from(raw, "utf8")]);
}

/** Each line of a text and the ending it has ("" for the last). */
function linesOf(raw: string): { line: string; end: string }[] {
  const lines: { line: string; end: string }[] = [];
  let at = 0;
  for (const found of raw.matchAll(/\r\n|\n|\r/g)) {
    lines.push({ line: raw.slice(at, found.index), end: found[0] });
    at = found.index + found[0].length;
  }
  lines.push({ line: raw.slice(at), end: "" });
  return lines;
}

/** The ending most lines have; a file with none, or as many of each, is taken as "\n". */
function dominant(lines: { end: string }[]): "\n" | "\r\n" {
  let crlf = 0;
  let other = 0;
  for (const { end } of lines) if (end === "\r\n") crlf++; else if (end) other++;
  return crlf > other ? "\r\n" : "\n";
}

export function eolOf(raw: string): Eol {
  const crlf = (raw.match(/\r\n/g) ?? []).length;
  const all = (raw.match(/\r\n|\n|\r/g) ?? []).length;
  return crlf === 0 ? (all === 0 || !raw.includes("\r") ? "lf" : "mixed") : crlf === all ? "crlf" : "mixed";
}

/**
 * Puts line endings back into text the editor holds with "\n" only. A line that is still as it
 * was in `before` (the file on disk) keeps the ending it had there; a new or changed line gets
 * the ending most of the file uses. So a file with mixed endings is not made all one kind by a
 * save, and a CRLF file stays CRLF. Lines are matched in order: first the unchanged start and
 * end of the file, then, in between, each line to the next line of the same text.
 */
export function withEndings(text: string, before: string): string {
  const old = linesOf(before);
  const fresh = text.split("\n");
  const usual = dominant(old);
  const ends: (string | undefined)[] = new Array(fresh.length - 1).fill(undefined);
  // Only lines that have an ending are matched: the last line of either text has none.
  const oldCount = old.length - 1;
  const newCount = fresh.length - 1;
  let start = 0;
  while (start < oldCount && start < newCount && old[start]!.line === fresh[start]) {
    ends[start] = old[start]!.end;
    start++;
  }
  let tail = 0;
  while (tail < oldCount - start && tail < newCount - start && old[oldCount - 1 - tail]!.line === fresh[newCount - 1 - tail]) {
    ends[newCount - 1 - tail] = old[oldCount - 1 - tail]!.end;
    tail++;
  }
  const waiting = new Map<string, number[]>();
  for (let index = start; index < oldCount - tail; index++) {
    const list = waiting.get(old[index]!.line) ?? [];
    list.push(index);
    waiting.set(old[index]!.line, list);
  }
  let after = start;
  for (let index = start; index < newCount - tail; index++) {
    const list = waiting.get(fresh[index]!);
    while (list?.length && list[0]! < after) list.shift();
    if (list?.length) {
      const at = list.shift()!;
      ends[index] = old[at]!.end;
      after = at + 1;
    }
  }
  return fresh.map((line, index) => line + (index < newCount ? ends[index] ?? usual : "")).join("");
}

const LEGACY_NOTE = "Read-only. This file is not UTF-8 or UTF-16 text, so saving it here could change its characters.";
const OUTSIDE_NOTE = "Read-only. This file is outside the open folders; a language server pointed here.";
/** What a save of a file larger than the editor opens is told. */
export const TOO_LARGE_TO_SAVE = "This file is too large to save from the editor: it saves files of up to 4 MB.";

/**
 * ReplaceFileW and SetFileAttributesW from kernel32, loaded the first time a file is saved; null
 * where there are none.
 */
let kernel: { replace(replaced: Buffer, replacement: Buffer): boolean; attributes(path: Buffer, attributes: number): boolean } | null | undefined;
function windowsFiles(): typeof kernel {
  if (kernel !== undefined) return kernel;
  kernel = null;
  if (process.platform !== "win32") return null;
  try {
    // Loaded lazily: bun:ffi is only needed, and only present, where this runs.
    const { dlopen, FFIType } = require("bun:ffi") as typeof import("bun:ffi");
    const lib = dlopen("kernel32.dll", {
      ReplaceFileW: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      SetFileAttributesW: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    });
    kernel = {
      // REPLACEFILE_IGNORE_MERGE_ERRORS: a file system that cannot carry over every attribute still gets the new text.
      replace: (replaced, replacement) => lib.symbols.ReplaceFileW(replaced, replacement, null, 0x2, null, null) !== 0,
      attributes: (path, attributes) => lib.symbols.SetFileAttributesW(path, attributes) !== 0,
    };
  } catch {
    kernel = null;
  }
  return kernel;
}
const HIDDEN_SYSTEM = 0x2 | 0x4;
const NORMAL = 0x80;

const wide = (path: string) => Buffer.from(`${path}\0`, "utf16le");

/**
 * Writes a whole file so that it is either all old or all new: the bytes go to a file beside it
 * first, which then takes its place. Written in place, a crash, a full disk or a program reading
 * at the wrong moment would find half a file, and the person's file would be cut short for good.
 *
 * On Windows the old file is swapped out by ReplaceFileW, which keeps what belongs to the file
 * rather than to its text: hidden and other attributes, its permissions, when it was made, and
 * the note of where it was downloaded from. A plain rename would drop all of those. Where the
 * swap is not possible (a read-only file, one a program holds open without letting it be
 * replaced, a file with other names, a drive that cannot) the file is written in place as before,
 * so a save never fails only for being careful; a read-only file is then refused by Windows.
 */
export function writeWhole(path: string, bytes: Uint8Array): void {
  const before = lstatSync(path, { throwIfNoEntry: false });
  // A file with more than one name (a hard link) would lose the link to the new file.
  if (before && (!before.isFile() || before.nlink > 1)) return writeFileSync(path, bytes);
  const temporary = join(dirname(path), `.${basename(path)}.${randomBytes(4).toString("hex")}.switchyard-save`);
  try {
    writeFileSync(temporary, bytes, { flag: "wx" });
  } catch {
    // A folder that takes no new files (the person may write the file, not beside it): as before.
    return writeFileSync(path, bytes);
  }
  const windows = windowsFiles();
  // Hidden and a system file while it is there, so Explorer and other programs pass it over (it is
  // not shown here either; see SAVE_TEMP). ReplaceFileW keeps the attributes of the file replaced.
  windows?.attributes(wide(temporary), HIDDEN_SYSTEM);
  try {
    if (!before) {
      // A new file takes the temporary one's place and attributes: it is made a plain file first.
      windows?.attributes(wide(temporary), NORMAL);
      return renameSync(temporary, path);
    }
    if (windows) {
      if (windows.replace(wide(path), wide(temporary))) return;
    } else {
      renameSync(temporary, path);
      chmodSync(path, before.mode & 0o7777);
      return;
    }
  } catch {
    // Taken up below: the file is written in place.
  } finally {
    // A hidden system file is removed like any other by Node; its attributes are cleared first all the same, in case.
    if (existsSync(temporary)) {
      windows?.attributes(wide(temporary), NORMAL);
      rmSync(temporary, { force: true });
    }
  }
  writeFileSync(path, bytes);
}

export const versionOf = (path: string): string => {
  const stat = statSync(path);
  return `${Math.round(stat.mtimeMs)}:${stat.size}`;
};

export class Files {
  /**
   * `git` says which files are ignored; without it, and in a folder that is not trusted
   * (src/ide/gitrun.ts), none is marked. `recycle` is where deleted files go (src/ide/recycle.ts);
   * without it nothing is deleted except by the person's choice to delete for good.
   */
  constructor(private readonly workspace: Workspace, private readonly git?: GitRunner, private readonly recycle?: Recycle) {}

  /**
   * Which of `names` in `dir` git ignores. Empty when the folder is not in a repository, when git
   * is missing, and when the open folder `root` is not trusted: git is not started there, so the
   * tree shows every file alike.
   */
  private async ignoredIn(root: string, dir: string, names: string[]): Promise<Set<string>> {
    if (!names.length || !this.git?.allowed(root)) return new Set();
    try {
      const ran = await this.git.run(root, dir, ["check-ignore", "--stdin", "-z"], { input: names.map((name) => `${name}\0`).join("") });
      return new Set(ran.out.split("\0").filter(Boolean));
    } catch {
      return new Set();
    }
  }

  /** What a folder holds: folders first, then files, each by name. */
  async list(given: unknown): Promise<{ path: string; entries: Entry[] }> {
    const { path, root } = this.workspace.resolve(given);
    let raw;
    try {
      raw = readdirSync(path, { withFileTypes: true });
    } catch (err) {
      throw new IdeError((err as NodeJS.ErrnoException).code === "ENOENT" ? "That folder is no longer there." : `The folder could not be read: ${(err as Error).message}`, 404);
    }
    const entries: Entry[] = [];
    for (const item of raw) {
      if (EXCLUDED.has(item.name) || saveLeftover(path, item.name)) continue;
      let dir = item.isDirectory();
      const link = item.isSymbolicLink();
      if (link) {
        // A link to another computer is left out: finding out what it is would sign in there.
        if (reachesNetwork(join(path, item.name))) continue;
        try {
          dir = statSync(join(path, item.name)).isDirectory();
        } catch {
          continue; // a link to nothing
        }
      }
      entries.push({ name: item.name, kind: dir ? "dir" : "file", ...(link ? { link: true } : {}) });
    }
    const ignored = await this.ignoredIn(root, path, entries.map((entry) => entry.name));
    for (const entry of entries) if (ignored.has(entry.name)) entry.ignored = true;
    const order = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
    entries.sort((a, b) => (a.kind === b.kind ? order.compare(a.name, b.name) : a.kind === "dir" ? -1 : 1));
    return { path, entries };
  }

  read(given: unknown): FileContent & { path: string } {
    const { path, outside } = this.workspace.readable(given);
    let stat;
    try {
      stat = statSync(path);
    } catch {
      throw new IdeError("That file is no longer there.", 404);
    }
    if (stat.isDirectory()) throw new IdeError("That is a folder.");
    const version = `${Math.round(stat.mtimeMs)}:${stat.size}`;
    // Outside the open folders only text is shown: what a language server points at is source.
    const image = outside ? undefined : IMAGES[extname(path).toLowerCase()];
    if (image) {
      if (stat.size > MAX_IMAGE_BYTES) return { path, kind: "large", size: stat.size, version };
      return { path, kind: "image", dataUrl: `data:${image};base64,${readFileSync(path).toString("base64")}`, size: stat.size, version };
    }
    if (stat.size > MAX_TEXT_BYTES) return { path, kind: "large", size: stat.size, version };
    const decoded = decode(readFileSync(path));
    if (decoded.kind === "binary") return { path, kind: "binary", size: stat.size, version };
    const eol = eolOf(decoded.raw);
    const text = decoded.raw.replace(/\r\n?/g, "\n");
    if (decoded.kind === "legacy") return { path, kind: "text", text, version, eol, bom: false, encoding: "legacy", size: stat.size, readOnly: true, note: LEGACY_NOTE };
    return { path, kind: "text", text, version, eol, bom: decoded.bom, encoding: decoded.encoding, size: stat.size, ...(outside ? { readOnly: true, note: OUTSIDE_NOTE } : {}) };
  }

  /**
   * Saves a file. `expect` is the version the text was edited from: when the file on disk has
   * changed since (an agent wrote to it), the save is refused with 409 unless `force` is set,
   * so neither side's work is lost without the person seeing it.
   *
   * The text comes with "\n" line endings. How it is written follows the file on disk: its
   * encoding, its byte order mark, and its line endings line by line (`withEndings`). `eol`,
   * `bom` and `encoding` change that only when they are given. A file on disk that is not text
   * this can write back as it was (an older encoding, a binary file) is not written over unless
   * `force` is set, which the person chooses after seeing the file changed.
   */
  write(body: { path?: unknown; text?: unknown; expect?: unknown; force?: unknown; eol?: unknown; bom?: unknown; encoding?: unknown }): { path: string; version: string } {
    const { path } = this.workspace.resolve(body.path);
    if (typeof body.text !== "string") throw new IdeError("No text was given.");
    const exists = existsSync(path);
    if (exists && statSync(path).isDirectory()) throw new IdeError("That is a folder.");
    if (exists && body.force !== true && typeof body.expect === "string" && versionOf(path) !== body.expect) {
      throw new IdeError("The file changed on disk since it was opened.", 409);
    }
    let before: Decoded | undefined;
    if (exists && statSync(path).size <= MAX_TEXT_BYTES) before = decode(readFileSync(path));
    if (exists && body.force !== true && (!before || before.kind !== "text")) throw new IdeError("This file is not saved from here: it is not UTF-8 or UTF-16 text, and saving would change its characters.", 415);
    const was = before?.kind === "text" ? before : undefined;
    const encoding: Encoding = body.encoding === "utf-8" || body.encoding === "utf-16le" || body.encoding === "utf-16be" ? body.encoding : was?.encoding ?? "utf-8";
    const bom = typeof body.bom === "boolean" ? body.bom : was?.bom ?? false;
    const plain = body.text.replace(/\r\n?/g, "\n");
    const raw = body.eol === "crlf" ? plain.replace(/\n/g, "\r\n") : body.eol === "lf" ? plain : was ? withEndings(plain, was.raw) : plain;
    const bytes = encode(raw, encoding, bom);
    if (bytes.length > MAX_TEXT_BYTES) throw new IdeError(TOO_LARGE_TO_SAVE, 413);
    if (!exists && !existsSync(dirname(path))) mkdirSync(dirname(path), { recursive: true });
    writeWhole(path, bytes);
    return { path, version: versionOf(path) };
  }

  /** A name a person typed for a new file or folder: one path segment or several, never upwards. */
  private target(parent: unknown, name: unknown): string {
    const { path } = this.workspace.resolve(parent);
    if (typeof name !== "string" || !name.trim()) throw new IdeError("Type a name.");
    const parts = name.trim().split(/[\\/]+/).filter(Boolean);
    if (!parts.length || parts.some((part) => part === "." || part === ".." || /[<>:"|?*\x00-\x1f]/.test(part) || /[. ]$/.test(part))) throw new IdeError("That name cannot be used for a file.");
    // The parent may be a link out of the folder only if resolve() let it through; the new path is checked again.
    return this.workspace.resolve(join(path, ...parts)).path;
  }

  create(body: { parent?: unknown; name?: unknown; kind?: unknown }): { path: string } {
    const path = this.target(body.parent, body.name);
    if (existsSync(path)) throw new IdeError(`${basename(path)} already exists.`, 409);
    if (body.kind === "dir") mkdirSync(path, { recursive: true });
    else {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "", { flag: "wx" });
    }
    return { path };
  }

  /** Renames or moves. `to` is the new full path, or `name` a new name in the same folder. */
  rename(body: { path?: unknown; to?: unknown; name?: unknown }): { path: string } {
    // A link or junction is renamed itself; what it points at stays where it is.
    const from = this.workspace.entry(body.path);
    if (from.path === from.root) throw new IdeError("An open folder cannot be renamed from here.");
    const to = typeof body.to === "string" ? this.workspace.entry(body.to).path : this.target(dirname(from.path), body.name);
    if (!present(from.path)) throw new IdeError("That file is no longer there.", 404);
    // Windows names are not case sensitive: a rename that only changes case is the same path and is allowed.
    if (present(to) && to.toLowerCase() !== from.path.toLowerCase()) throw new IdeError(`${basename(to)} already exists.`, 409);
    if (within(from.path, to) && to.toLowerCase() !== from.path.toLowerCase()) throw new IdeError("A folder cannot be moved into itself.");
    mkdirSync(dirname(to), { recursive: true });
    renameSync(from.path, to);
    return { path: to };
  }

  /** Copies a file or folder beside itself or to `to`; the copy gets a free name ("name copy.ext"). */
  copy(body: { path?: unknown; to?: unknown }): { path: string } {
    const from = this.workspace.resolve(body.path).path;
    if (!existsSync(from)) throw new IdeError("That file is no longer there.", 404);
    const folder = typeof body.to === "string" ? this.workspace.resolve(body.to).path : dirname(from);
    const ext = statSync(from).isDirectory() ? "" : extname(from);
    const stem = basename(from, ext);
    let target = join(folder, basename(from));
    for (let n = 1; existsSync(target); n++) target = join(folder, `${stem} copy${n === 1 ? "" : ` ${n}`}${ext}`);
    target = this.workspace.resolve(target).path;
    if (within(from, target)) throw new IdeError("A folder cannot be copied into itself.");
    if (statSync(from).isDirectory()) cpSync(from, target, { recursive: true, errorOnExist: true });
    else copyFileSync(from, target);
    return { path: target };
  }

  /**
   * Deletes a file or folder by moving it to the Recycle Bin. Where it cannot go there without
   * Windows deleting it for good (a drive without a bin, one too large for it) nothing is deleted:
   * the answer says why (`kept`), and the page asks whether to delete it for good, which it then
   * asks for with `permanent`.
   */
  async remove(body: { path?: unknown; permanent?: unknown }): Promise<{ removed: string; recycled: boolean } | { kept: string; reason: string }> {
    const { path, root, link } = this.workspace.entry(body.path);
    if (path === root) throw new IdeError("An open folder cannot be deleted from here. Close it instead.");
    if (!present(path)) throw new IdeError("That file is no longer there.", 404);
    if (link) {
      // Only the link goes, and nothing is lost with it: removing it recursively, or through the
      // bin, could take the files it points at.
      try {
        unlinkSync(path);
      } catch {
        rmdirSync(path);
      }
      return { removed: path, recycled: false };
    }
    if (body.permanent !== true) {
      const reason = this.recycle ? await this.recycle(path) : "There is no Recycle Bin here.";
      if (reason !== undefined) return { kept: path, reason };
      return { removed: path, recycled: true };
    }
    rmSync(path, { recursive: true, force: true });
    return { removed: path, recycled: false };
  }
}
