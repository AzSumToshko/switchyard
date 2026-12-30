// This computer's side of copying to and from Docker: where a file is put, under which name, and
// folders as an archive. What comes out of a container is not trusted: its names cannot lead out of
// the folder it is put in, and no link is ever made on this computer that could.
import { constants, statSync } from "node:fs";
import { link, lstat, open, readdir, utimes, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, normalize } from "node:path";
import { DockerError } from "./engine";
import { readTar, type TarWrite } from "./tar";
import { copyFile, existsSync, mkdir, rm } from "../files";

/** The folder something is written into: the one that was chosen, else the user's Downloads. */
export function targetFolder(given: unknown): string {
  if (given === undefined || given === null || given === "") {
    const downloads = join(homedir(), "Downloads");
    return existsSync(downloads) ? downloads : homedir();
  }
  if (typeof given !== "string" || !isAbsolute(given) || given.includes("\0")) throw new DockerError("Say the whole path of the folder.");
  const folder = normalize(given);
  if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new DockerError(`There is no folder ${folder}.`, 404);
  return folder;
}

/** A path nothing has yet: "a.txt", then "a (2).txt". */
export function freshPath(path: string, taken: (path: string) => boolean = existsSync): string {
  if (!taken(path)) return path;
  const ending = extname(path);
  const start = path.slice(0, path.length - ending.length);
  for (let turn = 2; ; turn++) { const other = `${start} (${turn})${ending}`; if (!taken(other)) return other; }
}

/** What went wrong with a file of this computer, in words. */
export function hostProblem(err: unknown): unknown {
  const { code, path } = (err ?? {}) as { code?: string; path?: string };
  const what = path ? ` ${path}` : "";
  if (code === "ENOSPC") return new DockerError("There is no room left on this computer's disk.");
  if (code === "EACCES" || code === "EPERM") return new DockerError(`Windows does not allow reading or writing${what || " there"}.`);
  if (code === "EBUSY") return new DockerError(`Another program is using${what || " that file"}.`);
  if (code === "ENOENT") return new DockerError(path ? `There is no ${path}.` : "That file is not there any more.");
  return err;
}

/** Names Windows gives to devices, whatever their ending. */
const DEVICE = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(?:\.|$)/i;
/** A name from Linux as one Windows can have. "a:b" would otherwise be a hidden part of a file called a. */
export function safeName(name: string): string {
  const clean = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/[. ]+$/, (end) => "_".repeat(end.length)).slice(0, 240);
  return DEVICE.test(clean) ? `_${clean}` : clean || "_";
}

/** The parts of a name in an archive; undefined when it leads upwards. */
function parts(name: string): string[] | undefined {
  const found = name.split("/").filter((part) => part && part !== ".");
  return found.includes("..") ? undefined : found;
}

export interface Unpacked { path: string; files: number; bytes: number; /** What was not taken: links that lead elsewhere, devices. */ left: number }

/**
 * Writes an archive the engine gave for one path into `folder`: a file as a file, a folder as a new
 * folder called `name`. A link to a file that came along becomes that file; others are left out.
 * What was written is taken away again when it does not come to an end.
 */
export async function unpack(chunks: AsyncIterable<Uint8Array>, folder: string, name: string, options: { signal?: AbortSignal; onBytes?(bytes: number, all: number | null): void } = {}): Promise<Unpacked> {
  const result: Unpacked = { path: "", files: 0, bytes: 0, left: 0 };
  /** Where each entry went, by its name in the archive without the first folder. */
  const places = new Map<string, { path: string; folder: boolean }>();
  /** Windows takes "Readme" and "README" for one file. */
  const used = new Set<string>();
  const links: { key: string; target: string }[] = [];
  let top: string[] | undefined;
  const claim = (parent: string, wanted: string): string => { const path = freshPath(join(parent, safeName(wanted)), (other) => used.has(other.toLowerCase())); used.add(path.toLowerCase()); return path; };
  const folderFor = async (at: string[]): Promise<string> => {
    const key = at.join("/");
    const known = places.get(key);
    if (known?.folder) return known.path;
    const path = claim(await folderFor(at.slice(0, -1)), at.at(-1)!);
    await mkdir(path);
    places.set(key, { path, folder: true });
    return path;
  };
  // Another copy may take the same name in this very moment. So the name counts once something was
  // made under it: only then is it ours, and ours to take away again.
  const begin = async <T>(make: (path: string) => Promise<T>): Promise<T> => {
    const taken = new Set<string>();
    for (;;) {
      const path = freshPath(join(folder, safeName(name)), (other) => taken.has(other) || existsSync(other));
      try { const made = await make(path); result.path = path; return made; } catch (err) { if ((err as { code?: string }).code !== "EEXIST") throw err; taken.add(path); }
    }
  };
  const write = async (file: FileHandle, path: string, body: AsyncIterable<Buffer>, size: number, mtime: number, alone: boolean) => {
    try {
      for await (const part of body) {
        options.signal?.throwIfAborted();
        for (let at = 0; at < part.length;) at += (await file.write(part, at)).bytesWritten;
        result.bytes += part.length;
        options.onBytes?.(result.bytes, alone ? size : null);
      }
    } finally { await file.close(); }
    result.files++;
    if (mtime > 0) await utimes(path, new Date(mtime), new Date(mtime)).catch(() => {});
  };
  try {
    for await (const entry of readTar(chunks)) {
      options.signal?.throwIfAborted();
      const at = parts(entry.name);
      if (!at) { result.left++; continue; }
      if (!top) {
        // The first entry is what was asked for. "/" and "." have no name of their own.
        if (entry.kind !== "folder") {
          if (entry.kind !== "file") throw new DockerError("That is neither a file nor a folder.");
          await write(await begin((path) => open(path, "wx")), result.path, entry.body, entry.size, entry.mtime, true);
          return result;
        }
        top = at;
        await begin((path) => mkdir(path));
        places.set("", { path: result.path, folder: true });
        continue;
      }
      const inside = at.slice(top.length);
      if (!inside.length || at.slice(0, top.length).join("/") !== top.join("/")) { result.left++; continue; }
      const key = inside.join("/");
      if (entry.kind === "folder") await folderFor(inside);
      else if (entry.kind === "file") {
        const path = claim(await folderFor(inside.slice(0, -1)), inside.at(-1)!);
        await write(await open(path, "wx"), path, entry.body, entry.size, entry.mtime, false);
        places.set(key, { path, folder: false });
      } else if (entry.kind === "hardlink") {
        const target = parts(entry.link)?.slice(top.length).join("/");
        const from = target ? places.get(target) : undefined;
        if (from && !from.folder) await second(key, inside, from.path);
        else result.left++;
      } else if (entry.kind === "link") links.push({ key, target: entry.link });
      else result.left++;
    }
    if (!top) throw new DockerError("Nothing came.");
    // A link may point at another one, so it is gone over until nothing new is found.
    for (let rest = links; rest.length;) {
      const open: typeof links = [];
      for (const one of rest) {
        const inside = one.key.split("/");
        const target = led(inside.slice(0, -1), one.target);
        const from = target === undefined ? undefined : places.get(target);
        if (from && !from.folder) await second(one.key, inside, from.path); else open.push(one);
      }
      if (open.length === rest.length) { result.left += open.length; break; }
      rest = open;
    }
    return result;
  } catch (err) {
    if (result.path) await rm(result.path, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    throw hostProblem(err);
  }

  /** The same file under a second name; a copy where the disk cannot do that. */
  async function second(key: string, inside: string[], from: string): Promise<void> {
    const path = claim(await folderFor(inside.slice(0, -1)), inside.at(-1)!);
    await link(from, path).catch(() => copyFile(from, path, constants.COPYFILE_EXCL));
    places.set(key, { path, folder: false });
    result.files++;
  }
}

/** Where a link in `folder` leads, inside what came along; undefined when it leads out of it. */
function led(folder: string[], target: string): string | undefined {
  if (!target || target.startsWith("/")) return undefined;
  const at = [...folder];
  for (const part of target.split("/")) {
    if (!part || part === ".") continue;
    if (part !== "..") at.push(part);
    else if (!at.length) return undefined;
    else at.pop();
  }
  return at.join("/");
}

// ---------------- from here into a container ----------------

export interface Packed { entries: { path: string; entry: TarWrite }[]; bytes: number; files: number; /** Links and what cannot be read. */ left: number }

const MOST_FILES = 300_000;

/** Files and folders of this computer, listed for an archive. A link is not followed: it may lead back to where it is. */
export async function gather(from: string[], owner: { uid: number; gid: number }, signal?: AbortSignal): Promise<Packed> {
  const packed: Packed = { entries: [], bytes: 0, files: 0, left: 0 };
  const names = new Set<string>();
  const add = async (path: string, name: string, asked: boolean): Promise<void> => {
    signal?.throwIfAborted();
    const stat = await lstat(path).catch((err) => { if (asked) throw hostProblem(err); return undefined; });
    if (!stat || (!stat.isFile() && !stat.isDirectory())) { if (asked) throw new DockerError(`${path} is a link or a device, which cannot be copied.`); packed.left++; return; }
    if (packed.entries.length >= MOST_FILES) throw new DockerError(`These are more than ${MOST_FILES.toLocaleString("en")} files. Copy them in parts.`);
    // Windows does not know which files are programs, so all of them may be run, as docker cp has it.
    const mode = stat.isDirectory() || process.platform === "win32" ? 0o755 : stat.mode & 0o777;
    packed.entries.push({ path, entry: { name, kind: stat.isDirectory() ? "folder" : "file", size: stat.isFile() ? stat.size : 0, mtime: stat.mtimeMs, mode, ...owner } });
    if (stat.isFile()) { packed.files++; packed.bytes += stat.size; return; }
    for (const child of (await readdir(path).catch((err) => { if (asked) throw hostProblem(err); packed.left++; return [] as string[]; })).sort()) await add(join(path, child), `${name}/${child}`, false);
  };
  for (const given of from) {
    const path = normalize(given).replace(/(?<=.)[\\/]+$/, "");
    const name = basename(path);
    if (!name || dirname(path) === path) throw new DockerError("A whole drive cannot be copied. Choose a folder.");
    if (names.has(name)) throw new DockerError(`Two of these are called ${name}. Copy them one after the other.`);
    names.add(name);
    await add(path, name, true);
  }
  return packed;
}

/** The archive's entries with their bytes, read when their turn comes. */
export async function* contents(packed: Packed, onBytes?: (bytes: number) => void): AsyncGenerator<TarWrite> {
  let sent = 0;
  for (const { path, entry } of packed.entries) {
    if (entry.kind !== "file" || !entry.size) { yield entry; continue; }
    const file = await open(path, "r").catch((err) => { throw hostProblem(err); });
    try {
      yield { ...entry, body: (async function* () {
        for (;;) {
          const { buffer, bytesRead } = await file.read(Buffer.allocUnsafe(256 * 1024), 0, 256 * 1024);
          if (!bytesRead) return;
          sent += bytesRead;
          onBytes?.(sent);
          yield buffer.subarray(0, bytesRead);
        }
      })() };
    } finally { await file.close(); }
  }
}
