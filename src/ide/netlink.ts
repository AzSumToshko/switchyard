// Whether a path on this computer's drives leads to another computer. A link or junction in a
// local folder can point at a share (\\server\share); following it, to find where a file really is
// or to open it, makes Windows sign in to that server with the user's account, as a \\server path
// does. So each link along the path is read without being followed, and the first one that leads
// off this computer ends the walk. The same rule as `reaches_network` in app/src/system.rs.
//
// Imports nothing of Switchyard's own but src/files.ts, which imports nothing: src/gitops.ts uses
// it, and the editor imports gitops.
import { lstatSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { LONGEST_PATH } from "../files";

/** How long Windows' answer about a drive letter is kept: a share can be mapped to a letter at any time. */
const DRIVE_ANSWER_MS = 10_000;
const driveAnswers = new Map<string, { kind: number; at: number }>();
/** GetDriveTypeW from kernel32, loaded the first time a drive is asked about; null where there is none. */
let driveType: ((root: Buffer) => number) | null | undefined;

/** Windows' kind of a drive letter (GetDriveTypeW): 0 unknown, 1 no root folder, 4 a network share. Kept a few seconds. */
function kindOf(key: string): number {
  const known = driveAnswers.get(key);
  if (known && Date.now() - known.at < DRIVE_ANSWER_MS) return known.kind;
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
  // Without Windows' answer nothing is known (0).
  const kind = driveType && /^[A-Z]$/.test(key) ? driveType(Buffer.from(`${key}:\\\0`, "utf16le")) : 0;
  driveAnswers.set(key, { kind, at: Date.now() });
  return kind;
}

/**
 * Whether a drive letter is one of this computer's own drives: not a network share mapped to the
 * letter (looking at a file there makes Windows sign in to that server, as a `\\server` path does)
 * and not a letter nothing is behind. Windows' answer (GetDriveTypeW) is quick, and is kept for a
 * few seconds per letter, since every file route asks.
 */
export function localDrive(letter: string): boolean {
  if (process.platform !== "win32") return true;
  const key = letter.toUpperCase();
  return /^[A-Z]$/.test(key) && ![0, 1, 4].includes(kindOf(key));
}

/**
 * Whether Windows says plainly that nothing is behind a drive letter (no root folder): no file can
 * be found there, so a list of folders to search (PATH) may pass over it. A share mapped to the
 * letter, or a letter Windows gives no answer about, is not this.
 */
export function emptyDrive(letter: string): boolean {
  if (process.platform !== "win32") return false;
  const key = letter.toUpperCase();
  return /^[A-Z]$/.test(key) && kindOf(key) === 1;
}

/** How many links one path may pass through before it is taken as a loop (Windows' own limit is 63). */
const MAX_LINKS = 63;

const parts = (path: string) => path.split(/[\\/]+/).filter((part) => part && part !== ".");

/** `names` with ".." taken away as Windows does it, by the spelling alone. */
function tidy(names: string[]): string[] {
  const out: string[] = [];
  for (const name of names) {
    if (name === "..") out.pop();
    else out.push(name);
  }
  return out;
}

/**
 * Where a link's target starts: a drive's root (`C:\`) or a local volume's (`\\?\Volume{...}\`),
 * with the names after it; null when it is on another computer (`\\server`, `\\?\UNC\`, a mapped
 * drive) or a form that is not plainly a local folder. `root` and `before` are where the link is,
 * for a target spelled relative to it.
 */
function target(link: string, root: string, before: string[]): { root: string; names: string[] } | null {
  const device = /^(?:[\\/]{2}[?.]|[\\/]\?\?)[\\/]/.exec(link);
  if (device) {
    const inner = link.slice(device[0].length);
    if (/^[A-Za-z]:(?:[\\/]|$)/.test(inner)) return target(inner, root, before);
    const volume = /^Volume\{[0-9A-Fa-f-]+\}(?=[\\/]|$)/.exec(inner);
    if (volume) return { root: `\\\\?\\${volume[0]}\\`, names: tidy(parts(inner.slice(volume[0].length))) };
    return null;
  }
  if (/^[\\/]{2}/.test(link)) return null;
  if (/^[A-Za-z]:[\\/]/.test(link) || /^[A-Za-z]:$/.test(link)) return localDrive(link[0]!) ? { root: `${link[0]!.toUpperCase()}:\\`, names: tidy(parts(link.slice(2))) } : null;
  // "C:folder" is relative to a current folder on that drive, which a link has none of.
  if (/^[A-Za-z]:/.test(link)) return null;
  if (/^[\\/]/.test(link)) return { root, names: tidy(parts(link)) };
  return { root, names: tidy([...before, ...parts(link)]) };
}

/**
 * Whether `name` is plainly not in the folder `parent`, after reading it failed with `err`: only a
 * part that is not there ends the walk with "stays on this computer". Anything else that stops the
 * reading (no right to it, a name Windows reads differently from how it is spelled, such as one
 * that ends in a dot or a space, which opening it drops) may hide a link, so it counts as leading
 * off this computer. The folder is listed to be sure, by the name as Windows would open it.
 */
function missing(parent: string, name: string, err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code !== "ENOENT" && code !== "ENOTDIR") return false;
  let names: string[];
  try {
    names = readdirSync(parent.endsWith("\\") ? parent : `${parent}\\`);
  } catch (listing) {
    // A file is no folder: nothing is in it.
    return (listing as NodeJS.ErrnoException | undefined)?.code === "ENOTDIR";
  }
  const opened = name.replace(/[. ]+$/, "").toUpperCase();
  return !names.some((there) => there.toUpperCase() === opened || there.toUpperCase() === name.toUpperCase());
}

/**
 * A path on this computer's own drives: a letter, a colon and a slash (`C:\work`, `C:/work`).
 * Anything else is refused before the file system is asked, since Windows has many spellings that
 * reach another computer, and looking at one makes Windows sign in to that server: two slashes of
 * either kind (`\\server`, `//server`, `\/server`), the device forms (`\\?\UNC\`, `\\.\pipe\`) and
 * the NT forms (`\??\UNC\`, `\??\GLOBALROOT\Device\Mup\`). A local path in a device form
 * (`\\?\C:\`) and one relative to the current drive (`\work`) are refused with them: nothing here
 * is handed one, and so is a colon past the drive's (`C:\work\name:stream`, a stream of a file,
 * whose opening follows a link at `name`), and a path longer than any file can have (`LONGEST_PATH`
 * of src/files.ts, or `longest` when the caller knows a shorter bound). The drive must be this computer's own too
 * (see `localDrive`), and no link or junction on the way may lead to a share (`reachesNetwork`,
 * which reads each link without following it). Elsewhere than Windows (the tests may run there),
 * an absolute path with one slash. The same rule as `drive_path` in app/src/main.rs.
 */
export function localPath(path: string, longest = LONGEST_PATH): boolean {
  if (typeof path !== "string" || path.length > Math.min(longest, LONGEST_PATH)) return false;
  return process.platform === "win32" ? /^[A-Za-z]:[\\/]/.test(path) && !path.includes(":", 2) && localDrive(path[0]!) && !reachesNetwork(path) : /^\/(?![\\/])/.test(path);
}

/**
 * Where git, started in `cwd`, would be sent off this computer by the repository's own files: the
 * place (cut short) that a `.git` file (a linked worktree's, a submodule's) names as its git
 * folder, or that the git folder's `commondir` names, when it is not a path on this computer's
 * drives (localPath); undefined when git stays here. Git follows those files as it starts, and
 * Windows then signs in there with the user's account, so such a folder gets no git at all. The
 * .git found is the nearest above `cwd`, as git finds it. A folder that is itself on a share is
 * the user's choice, and its own .git file is not judged.
 */
export function awayGitDir(cwd: string): string | undefined {
  const away = (path: string) => (localPath(path) ? undefined : path.slice(0, 120));
  const common = (dir: string) => {
    let named = "";
    try {
      named = readFileSync(join(dir, "commondir"), "utf8").trim();
    } catch {
      // not a linked worktree's git folder
    }
    return named ? away(isAbsolute(named) ? named : resolve(dir, named)) : undefined;
  };
  for (let at = resolve(cwd); ; at = dirname(at)) {
    const dot = join(at, ".git");
    try {
      const facts = statSync(dot, { throwIfNoEntry: false });
      if (facts?.isDirectory()) return common(dot);
      if (facts?.isFile()) {
        const named = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dot, "utf8"))?.[1];
        if (!named || !localPath(at)) return undefined;
        const dir = isAbsolute(named) ? named : resolve(at, named);
        return away(dir) ?? common(dir);
      }
    } catch {
      // not readable: git would not get further either
      return undefined;
    }
    if (dirname(at) === at) return undefined;
  }
}

/** What git is refused with in a folder whose .git file or commondir names a place on another computer (awayGitDir). */
export const awaySaid = (place: string) => `Git was not started: this repository's .git file names a git folder that is not on this computer's drives (${place}). Opening it would make Windows sign in to that computer.`;

/**
 * True when the path, or a link or junction on the way to it, leads to another computer: a drive
 * that is not this computer's own, or a link whose target is a share. No link is followed to find
 * out; each is read where it is. A path whose rest is not there is judged by the part that is;
 * a part that cannot be read for any other reason counts as leading off it (`missing`). Elsewhere
 * than Windows, false.
 */
export function reachesNetwork(path: string): boolean {
  if (process.platform !== "win32") return false;
  const full = resolve(path);
  if (!/^[A-Za-z]:\\/.test(full) || !localDrive(full[0]!)) return true;
  // A colon past the drive's names a stream of a file (`name:stream`): no such file is there to
  // read, yet opening it follows a link at `name`.
  if (full.includes(":", 2)) return true;
  let root = `${full[0]!.toUpperCase()}:\\`;
  let done: string[] = [];
  let rest = tidy(parts(full.slice(3)));
  let links = 0;
  while (rest.length) {
    const name = rest.shift()!;
    if (name.includes(":")) return true;
    const here = root + [...done, name].join("\\");
    let link = false;
    try {
      link = lstatSync(here).isSymbolicLink();
    } catch (err) {
      return !missing(root + done.join("\\"), name, err);
    }
    if (!link) {
      done.push(name);
      continue;
    }
    if (++links > MAX_LINKS) return true;
    let to: string;
    try {
      to = readlinkSync(here);
    } catch {
      return true;
    }
    const next = target(to, root, done);
    if (!next) return true;
    root = next.root;
    rest = [...next.names, ...rest];
    done = [];
  }
  return false;
}
