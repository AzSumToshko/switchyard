// The file functions that Bun ends the whole process in, past any catch, when they are handed a
// very long path on Windows: existsSync, accessSync, fs.exists and fs.promises.access from about
// 49,000 characters, rmSync, copyFileSync, Bun.which and a program's name from about 32,700. Paths
// come from requests, agents and files of every kind, so the daemon uses these instead. Past
// LONGEST_PATH they answer as for a name too long for Windows: existsSync false, which null, and
// the others throw ENAMETOOLONG. Other fs functions only throw on such a name and are used as they are.
// child_process's spawn and spawnSync are here too: a long program name, or a bare one looked up in
// a PATH with a folder that long, ends Bun as well. readdir with both recursive and withFileTypes
// ends Bun once an entry is more than 4,096 characters below where it started; nothing of
// src/ may call it so (tests/files.test.ts).
//
// A network path (\\server\share) is not refused here: a user's folder may be on one. Where a
// path comes from untrusted text, the caller refuses those first (localPath in src/ide/netlink.ts).
//
// Imports nothing of Switchyard's own, so that anything may import it.
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { delimiter, isAbsolute, sep } from "node:path";

/**
 * The longest path that is handed to the file system. Windows names no file past 32,767
 * characters (counted as JavaScript counts them), and Bun ends at about 32,770.
 */
export const LONGEST_PATH = 32_000;

/**
 * The longest name of one file or folder Windows takes. A program's bare name is looked up as
 * folder + "\" + name (+ an extension) in each folder of PATH, so with folders of at most
 * LONGEST_PATH and names of at most this, what is looked up stays short of the 32,767 where Bun ends.
 */
export const LONGEST_NAME = 255;

/** A program named without a folder, which is looked up in PATH. */
const bare = (command: string) => !/[\\/:]/.test(command);

function tooLong(path: fs.PathLike): boolean {
  if (typeof path === "string") return path.length > LONGEST_PATH;
  if (path instanceof URL) return path.href.length > LONGEST_PATH;
  // A Buffer holds UTF-8, which is never fewer bytes than the characters it spells.
  return Buffer.isBuffer(path) ? path.toString("utf8").length > LONGEST_PATH : false;
}

/** The error Node gives for a name too long; the path itself is left out of it, as it is too long to show. */
function nameTooLong(syscall: string): NodeJS.ErrnoException {
  const err = new Error(`ENAMETOOLONG: name too long, ${syscall}`) as NodeJS.ErrnoException;
  err.code = "ENAMETOOLONG";
  err.syscall = syscall;
  return err;
}

/** fs.existsSync; false for a path longer than any file can have. */
export function existsSync(path: fs.PathLike): boolean {
  return !tooLong(path) && fs.existsSync(path);
}

/** fs.accessSync; throws ENAMETOOLONG for a path longer than any file can have. */
export function accessSync(path: fs.PathLike, mode?: number): void {
  if (tooLong(path)) throw nameTooLong("access");
  fs.accessSync(path, mode);
}

/** fs.promises.access; rejects with ENAMETOOLONG for a path longer than any file can have. */
export async function access(path: fs.PathLike, mode?: number): Promise<void> {
  if (tooLong(path)) throw nameTooLong("access");
  return fsp.access(path, mode);
}

/** Whether something is at the path, as a promise (fs.exists without its callback); false for a path too long. */
export async function exists(path: fs.PathLike): Promise<boolean> {
  if (tooLong(path)) return false;
  return fsp.access(path).then(() => true, () => false);
}

/** fs.rmSync; throws ENAMETOOLONG for a path longer than any file can have, even with force. */
export function rmSync(path: fs.PathLike, options?: fs.RmOptions): void {
  if (tooLong(path)) throw nameTooLong("rm");
  fs.rmSync(path, options);
}

/** fs.copyFileSync; throws ENAMETOOLONG when either path is longer than any file can have. */
export function copyFileSync(from: fs.PathLike, to: fs.PathLike, mode?: number): void {
  if (tooLong(from) || tooLong(to)) throw nameTooLong("copyfile");
  fs.copyFileSync(from, to, mode);
}

/**
 * Whether a program's path still fits once Bun puts the folder it starts in before it: a relative
 * path with a folder part (sub\tool.exe) is looked up there, and Bun 1.3.14 ends the process when
 * that folder, a "\" and the path pass 32,767 characters (31,990 + 900 did, and 20,000 + 13,000).
 * A bare name is looked up in PATH instead (searchPathFits), and an absolute path stands alone.
 */
function fitsInFolder(command: string, cwd: unknown): boolean {
  if (bare(command) || isAbsolute(command)) return true;
  const folder = typeof cwd === "string" ? cwd : cwd instanceof URL ? cwd.href : process.cwd();
  return folder.length + 1 + command.length <= LONGEST_PATH;
}

/** Bun.which; null for a program's name (or a folder to look in) longer than any file can have. */
export function which(command: string, options?: { PATH?: string; cwd?: string }): string | null {
  if (!programName(command) || (options?.cwd?.length ?? 0) > LONGEST_PATH || !fitsInFolder(command, options?.cwd)) return null;
  // Without a PATH given, Bun.which reads the process's own.
  if (!searchPathFits(options?.PATH ?? process.env.PATH, bare(command) ? command : "")) return null;
  return options ? Bun.which(command, options) : Bun.which(command);
}

const found = new Map<string, { at: number; path: string | null }>();
/**
 * which() for a bare name in the process's own PATH, remembered for a minute. The daemon asks for
 * every agent's launch each time it lists the agents (every state it sends), and with a long PATH
 * each search takes milliseconds, which added up to pauses of a second or more on a busy computer.
 * A program installed or removed is seen within a minute, and at once when PATH changes.
 */
export function whichSoon(command: string): string | null {
  // The PATH searched is the one it is remembered by (Bun.which alone may read the PATH the process started with).
  const PATH = process.env.PATH ?? "";
  const key = `${command}\0${PATH}`;
  const hit = found.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.path;
  const path = which(command, { PATH });
  if (found.size >= 64) found.clear();
  found.set(key, { at: Date.now(), path });
  return path;
}

/**
 * Whether a program's name or path may be handed to Bun.spawn: one longer than any file can have
 * ends Bun, and so does a bare name longer than any file's name, looked up in PATH's folders.
 */
export function programName(command: unknown): command is string {
  return typeof command === "string" && command.length > 0 && command.length <= (bare(command) ? LONGEST_NAME : LONGEST_PATH);
}

/**
 * Whether a PATH may be searched for a program's bare name. Bun 1.3.14 ends the process when one of
 * its folders, with the name added, passes 32,767 characters: in Bun.which, and when Bun.spawn or
 * child_process starts a bare name with such a PATH in the child's environment. So each folder is
 * checked with the name (when it is known) added, and without it no longer than LONGEST_PATH,
 * which leaves room for any name of LONGEST_NAME. How long the whole PATH is does not matter.
 */
export function searchPathFits(PATH: string | undefined, name = ""): boolean {
  if (name.length > LONGEST_NAME) return false;
  return !PATH || PATH.split(delimiter).every((folder) => folder.length <= LONGEST_PATH && folder.length + 1 + name.length <= LONGEST_PATH + 1 + LONGEST_NAME);
}

/** Every PATH of an environment: Windows does not tell Path from PATH, so there may be more than one. */
function pathsOf(env: NodeJS.ProcessEnv | Record<string, string | undefined>): (string | undefined)[] {
  return Object.keys(env).filter((key) => key.toUpperCase() === "PATH").map((key) => env[key]);
}

/**
 * Throws ENAMETOOLONG for a start child_process would end Bun in: a program's name longer than
 * any file can have, a relative path that does not fit with the folder it starts in, or a bare name
 * looked up in a PATH that does not fit. Through a shell, the program is the shell, which Bun finds
 * without the PATH, and the command line is an argument.
 */
function refuseStart(command: unknown, rest: unknown[]): void {
  const options = rest.find((one) => one !== null && typeof one === "object" && !Array.isArray(one)) as childProcess.SpawnOptions | undefined;
  if (options?.shell) return;
  if (typeof command !== "string") return;
  if (tooLong(command) || (bare(command) && command.length > LONGEST_NAME) || !fitsInFolder(command, options?.cwd)) throw nameTooLong("spawn");
  if (bare(command) && !pathsOf(options?.env ?? process.env).every((PATH) => searchPathFits(PATH, command))) throw nameTooLong("spawn");
}

/** child_process.spawn; throws ENAMETOOLONG for a program's name, or a folder of the PATH it is looked up in, longer than any file can have. */
export const spawn = ((command: string, ...rest: unknown[]) => {
  refuseStart(command, rest);
  return (childProcess.spawn as (...args: unknown[]) => childProcess.ChildProcess)(command, ...rest);
}) as typeof childProcess.spawn;

/** child_process.spawnSync; throws ENAMETOOLONG as spawn does. */
export const spawnSync = ((command: string, ...rest: unknown[]) => {
  refuseStart(command, rest);
  return (childProcess.spawnSync as (...args: unknown[]) => childProcess.SpawnSyncReturns<string | Buffer>)(command, ...rest);
}) as typeof childProcess.spawnSync;

/**
 * fs.watch on a folder, with its end taken care of. On Windows, Bun's watcher of a folder that is
 * deleted gives no "error": it repeats one event without end, hundreds a second, each
 * naming the folder's own absolute path where a change inside it names a relative one. Such an
 * event, or an error, closes the watcher and calls `ended` once (with the error, if there was one);
 * `changed` hears every other event, with the file's name relative to the folder ("" when none is
 * given). Throws as fs.watch does when the folder cannot be watched.
 *
 * Bun 1.3.14 gives two fs.watch calls on the same path in one process one watcher, and the first
 * decides for both whether subfolders count: a trigger's watch of a project's top folder made the
 * Code page's recursive watch of it deaf to every subfolder. A watch without subfolders is given
 * the path with a separator at its end, which Bun takes as another path; the names it then reports
 * begin with a separator, which is taken off.
 */
export function watchFolder(
  folder: string,
  options: { recursive?: boolean; persistent?: boolean },
  changed: (event: string, file: string) => void,
  ended: (error?: Error) => void,
): fs.FSWatcher {
  const flat = !options.recursive && process.platform === "win32" && !folder.endsWith(sep);
  const path = flat ? folder + sep : folder;
  if (tooLong(path)) throw nameTooLong("watch");
  let over = false;
  const end = (error?: Error) => {
    if (over) return;
    over = true;
    watcher.close();
    ended(error);
  };
  const watcher = fs.watch(path, options, (event, file) => {
    if (over) return;
    const given = file == null ? "" : String(file);
    const name = flat && given.startsWith(sep) ? given.slice(1) : given;
    if (name && isAbsolute(name)) return end();
    changed(event, name);
  });
  watcher.on("error", (error: Error) => end(error));
  return watcher;
}

// More of the same, found later on Bun 1.3.14: these end the process on a path past about 32,700
// characters as well (mkdir only when recursive, and rmdir with the recursive option the types no
// longer name, but they are guarded whatever the options). Each keeps the type of the function it stands for, overloads included.

/** fs.mkdirSync; throws ENAMETOOLONG for a path longer than any folder can have. */
export const mkdirSync = ((path: fs.PathLike, options?: fs.MakeDirectoryOptions | fs.Mode | null) => {
  if (tooLong(path)) throw nameTooLong("mkdir");
  return fs.mkdirSync(path, options as fs.MakeDirectoryOptions);
}) as typeof fs.mkdirSync;

/** fs.rmdirSync; throws ENAMETOOLONG for a path longer than any folder can have. */
export function rmdirSync(path: fs.PathLike): void {
  if (tooLong(path)) throw nameTooLong("rmdir");
  fs.rmdirSync(path);
}

/** fs.cpSync; throws ENAMETOOLONG when either path is longer than any file can have. */
export function cpSync(from: string | URL, to: string | URL, options?: fs.CopySyncOptions): void {
  if (tooLong(from) || tooLong(to)) throw nameTooLong("cp");
  fs.cpSync(from, to, options);
}

/** fs.promises.mkdir; rejects with ENAMETOOLONG for a path longer than any folder can have. */
export const mkdir = (async (path: fs.PathLike, options?: fs.MakeDirectoryOptions | fs.Mode | null) => {
  if (tooLong(path)) throw nameTooLong("mkdir");
  return fsp.mkdir(path, options as fs.MakeDirectoryOptions);
}) as typeof fsp.mkdir;

/** fs.promises.rmdir; rejects with ENAMETOOLONG for a path longer than any folder can have. */
export async function rmdir(path: fs.PathLike): Promise<void> {
  if (tooLong(path)) throw nameTooLong("rmdir");
  return fsp.rmdir(path);
}

/** fs.promises.rm; rejects with ENAMETOOLONG for a path longer than any file can have, even with force. */
export async function rm(path: fs.PathLike, options?: fs.RmOptions): Promise<void> {
  if (tooLong(path)) throw nameTooLong("rm");
  return fsp.rm(path, options);
}

/** fs.promises.cp; rejects with ENAMETOOLONG when either path is longer than any file can have. */
export async function cp(from: string | URL, to: string | URL, options?: fs.CopyOptions): Promise<void> {
  if (tooLong(from) || tooLong(to)) throw nameTooLong("cp");
  return fsp.cp(from, to, options);
}

/** fs.promises.copyFile; rejects with ENAMETOOLONG when either path is longer than any file can have. */
export async function copyFile(from: fs.PathLike, to: fs.PathLike, mode?: number): Promise<void> {
  if (tooLong(from) || tooLong(to)) throw nameTooLong("copyfile");
  return fsp.copyFile(from, to, mode);
}
