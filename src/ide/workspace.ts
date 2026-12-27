// The folders open in the editor, and the rule every file route is held to: a path is only
// read or written when it lies inside one of them.
//
// The folders are the user's choice (the app's folder picker, or a project from the settings).
// A path that reaches the daemon is text from the interface, so it is made into the file
// system's own spelling before it is compared: "..", a junction or a link must not lead out of
// the folder it claims to be in.
import { existsSync, lstatSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { HOME } from "../config";
import { canonical } from "../gitops";
import { readJson, writeJson } from "../store";

export const IDE_STATE_PATH = join(HOME, "ide.json");

/** A request the caller got wrong, or that cannot be done as asked. `status` is the HTTP answer. */
export class IdeError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export interface Root {
  /** The folder, as the file system spells it. */
  path: string;
  name: string;
  /** True when the folder is inside a git repository. */
  git: boolean;
}

/** How many files outside the open folders stay readable after a language server named them. */
const MAX_POINTED = 4000;
/** How many folders the user's trust is remembered for; past that the oldest is forgotten, which only ever asks again. */
const MAX_TRUSTED = 400;

/**
 * A path on this computer's own drives: a letter, a colon and a slash (`C:\work`, `C:/work`).
 * Anything else is refused before the file system is asked, since Windows has many spellings that
 * reach another computer, and looking at one makes Windows sign in to that server: two slashes of
 * either kind (`\\server`, `//server`, `\/server`), the device forms (`\\?\UNC\`, `\\.\pipe\`) and
 * the NT forms (`\??\UNC\`, `\??\GLOBALROOT\Device\Mup\`). A local path in a device form
 * (`\\?\C:\`) and one relative to the current drive (`\work`) are refused with them: nothing here
 * is handed one. The drive must be this computer's own too (see `localDrive`). Elsewhere than
 * Windows (the tests may run there), an absolute path with one slash.
 * The same rule as `drive_path` in app/src/main.rs.
 */
export const localPath = (path: string) => (process.platform === "win32" ? /^[A-Za-z]:[\\/]/.test(path) && localDrive(path[0]!) : /^\/(?![\\/])/.test(path));

/** How long Windows' answer about a drive letter is kept: a share can be mapped to a letter at any time. */
const DRIVE_ANSWER_MS = 10_000;
const driveAnswers = new Map<string, { local: boolean; at: number }>();
/** GetDriveTypeW from kernel32, loaded the first time a drive is asked about; null where there is none. */
let driveType: ((root: Buffer) => number) | null | undefined;

/**
 * Whether a drive letter is one of this computer's own drives: not a network share mapped to the
 * letter (looking at a file there makes Windows sign in to that server, as a `\\server` path does)
 * and not a letter nothing is behind. Windows' answer (GetDriveTypeW) is quick, and is kept for a
 * few seconds per letter, since every file route asks.
 */
export function localDrive(letter: string): boolean {
  if (process.platform !== "win32") return true;
  const key = letter.toUpperCase();
  const known = driveAnswers.get(key);
  if (known && Date.now() - known.at < DRIVE_ANSWER_MS) return known.local;
  if (driveType === undefined) {
    driveType = null;
    try {
      // Loaded lazily: bun:ffi is only needed, and only present, where this runs.
      const { dlopen, FFIType } = require("bun:ffi") as typeof import("bun:ffi");
      const lib = dlopen("kernel32.dll", { GetDriveTypeW: { args: [FFIType.ptr], returns: FFIType.u32 } });
      driveType = (root) => lib.symbols.GetDriveTypeW(root);
    } catch {
      driveType = null;
    }
  }
  // 0 unknown, 1 no root folder, 4 a network share. Without Windows' answer nothing is taken.
  const kind = driveType ? driveType(Buffer.from(`${key}:\\\0`, "utf16le")) : 0;
  const local = /^[A-Z]$/.test(key) && ![0, 1, 4].includes(kind);
  driveAnswers.set(key, { local, at: Date.now() });
  return local;
}
const lower = (path: string) => (process.platform === "win32" ? path.toLowerCase() : path);

/** True when `inner` is `outer` or lies inside it. Both are canonical paths. */
export function within(outer: string, inner: string): boolean {
  const base = lower(outer).replace(/[\\/]+$/, "");
  const target = lower(inner);
  return target === base || target.startsWith(`${base}${sep}`);
}

/** Whether a folder is inside a git repository, found by looking for .git upwards. Never starts git. */
export function inGit(folder: string): boolean {
  let dir = folder;
  for (let depth = 0; depth < 40; depth++) {
    if (existsSync(join(dir, ".git"))) return true;
    const parent = resolve(dir, "..");
    if (parent === dir) return false;
    dir = parent;
  }
  return false;
}

export class Workspace {
  private roots: string[] = [];
  private recent: string[] = [];
  /** The folders the user said they trust (src/ide/trust.ts decides with them), oldest first. Kept here, in Switchyard's own folder, never in the folder that is trusted. */
  private trusted: string[] = [];
  /** Files outside the open folders that a language server named, oldest first. Not kept across a restart. */
  private pointed = new Set<string>();

  constructor(private readonly statePath = IDE_STATE_PATH) {
    const saved = readJson<{ roots?: unknown; recent?: unknown; trusted?: unknown }>(statePath, {});
    const folders = (list: unknown) => (Array.isArray(list) ? list.filter((path): path is string => typeof path === "string" && localPath(path)) : []);
    this.roots = folders(saved.roots).filter((path) => existsSync(path));
    this.recent = folders(saved.recent).slice(0, 30);
    this.trusted = folders(saved.trusted).slice(-MAX_TRUSTED);
  }

  private save(): void {
    writeJson(this.statePath, { roots: this.roots, recent: this.recent, trusted: this.trusted }, { pretty: true });
  }

  list(): Root[] {
    return this.roots.map((path) => ({ path, name: basename(path) || path, git: inGit(path) }));
  }

  /** Folders that were open before and are not now, newest first. */
  recentFolders(): string[] {
    return this.recent.filter((path) => !this.roots.some((root) => lower(root) === lower(path)));
  }

  /** Makes `paths` the open folders, in that order. Each must be an existing folder on this computer. */
  set(paths: unknown): Root[] {
    if (!Array.isArray(paths)) throw new IdeError("Expected a list of folders.");
    const next: string[] = [];
    for (const raw of paths) {
      if (typeof raw !== "string" || !raw.trim()) continue;
      const given = raw.trim();
      if (!localPath(given)) throw new IdeError(`${given} is not a folder on this computer.`);
      const path = canonical(given);
      let isFolder = false;
      try {
        isFolder = statSync(path).isDirectory();
      } catch {
        // falls through to the refusal below
      }
      if (!isFolder) throw new IdeError(`${given} is not a folder.`);
      if (!next.some((known) => lower(known) === lower(path))) next.push(path);
    }
    if (next.length > 24) throw new IdeError("That is more folders than can be open at once (24).");
    // What was open goes to the head of the recent list, so it can be opened again.
    this.recent = [...next, ...this.roots, ...this.recent].filter((path, index, all) => all.findIndex((other) => lower(other) === lower(path)) === index).slice(0, 30);
    this.roots = next;
    this.save();
    return this.list();
  }

  /** The open folder a canonical path lies in: the deepest one, when folders are nested. */
  rootOf(path: string): string | undefined {
    return this.roots.filter((root) => within(root, path)).sort((a, b) => b.length - a.length)[0];
  }

  /**
   * A path from the interface, as a file inside an open folder. Refused when it is not absolute,
   * is on another computer, or leaves every open folder once links and ".." are followed.
   */
  resolve(given: unknown): { root: string; path: string; rel: string } {
    if (typeof given !== "string" || !given) throw new IdeError("No path was given.");
    if (!localPath(given)) throw new IdeError("That path is not inside an open folder.", 403);
    const path = canonical(given);
    const root = this.rootOf(path);
    if (!root) throw new IdeError("That path is not inside an open folder.", 403);
    return { root, path, rel: relative(root, path).split(sep).join("/") };
  }

  /**
   * A path from the interface as the entry it names, for deleting, renaming or moving that entry.
   * A link or junction is the link itself: resolve() gives what it points at, and deleting that
   * would delete the user's own files behind it (node_modules/x is often a junction to a package
   * of the same project). What the link leads to must still lie inside an open folder (resolve()
   * checks it), and so must the link, with its folder followed to where it really is.
   */
  entry(given: unknown): { root: string; path: string; link: boolean } {
    const real = this.resolve(given);
    const full = resolve(given as string);
    let link = false;
    try {
      link = lstatSync(full).isSymbolicLink();
    } catch {
      // Not there: nothing is followed, and the caller says it is gone.
    }
    const parent = dirname(full);
    if (!link || parent === full) return { root: real.root, path: real.path, link: false };
    const path = join(canonical(parent), basename(full));
    const root = this.rootOf(path);
    if (!root) throw new IdeError("That path is not inside an open folder.", 403);
    return { root, path, link: true };
  }

  /**
   * A language server pointed at this file (the definition of something from a library, which
   * lies outside every open folder). It may be read from then on, and never written.
   */
  pointAt(path: string): void {
    if (!localPath(path)) return;
    const key = lower(resolve(path));
    // Taken out first so that a file named again counts as the newest.
    this.pointed.delete(key);
    this.pointed.add(key);
    if (this.pointed.size > MAX_POINTED) this.pointed.delete(this.pointed.values().next().value!);
  }

  /**
   * A path from the interface, as a file that may be read: one inside an open folder, or one a
   * language server pointed at. `outside` says it is the second kind, which is shown read-only.
   */
  readable(given: unknown): { path: string; outside: boolean } {
    try {
      return { path: this.resolve(given).path, outside: false };
    } catch (err) {
      if (typeof given === "string" && localPath(given) && this.pointed.has(lower(resolve(given)))) return { path: canonical(given), outside: true };
      throw err;
    }
  }

  /** One of the open folders, named by its path. */
  root(given: unknown): string {
    if (typeof given !== "string" || !given) throw new IdeError("No folder was given.");
    // Every open folder is on this computer's drives, so another spelling is not one of them, and is not looked at.
    if (!localPath(given)) throw new IdeError("That folder is not open.", 403);
    const path = canonical(given);
    const root = this.roots.find((known) => lower(known) === lower(path));
    if (!root) throw new IdeError("That folder is not open.", 403);
    return root;
  }

  paths(): string[] {
    return [...this.roots];
  }

  /** The folders the user chose to trust. */
  trustedFolders(): string[] {
    return [...this.trusted];
  }

  /** Remembers which folders the user trusts. Each is a folder that was open when it was chosen (Workspace.root), so none is text from a request. */
  setTrusted(folders: string[]): void {
    this.trusted = folders.slice(-MAX_TRUSTED);
    this.save();
  }
}
