// Which project a folder belongs to.
// Agents are often started in a sub-folder (api, frontend) or work in a copy of the repository
// somewhere else entirely. What the user thinks of as the project is the repository those all
// belong to, so that is what tasks and agents are grouped and named by.
import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { existsSync, LONGEST_PATH } from "./files";
import { localPath } from "./ide/netlink";

/**
 * Whether a folder a request names is on a drive of this computer (C:\code, D:/work), told by its
 * spelling alone, before anything looks at it. Any other spelling may name another computer
 * (\\server\share, //server/share, \\?\UNC\server\share, \??\UNC\...), and merely asking
 * Windows whether it exists signs in to that computer as the user, handing it the user's
 * credentials to try. A relative path is refused too: it would be read from the daemon's own folder.
 * Windows' long spelling of a drive's folder (\\?\C:\code) is a folder on this computer as well.
 * A name longer than any folder can have is refused too: some of Bun's file functions end the
 * whole process when handed one.
 */
export function localFolder(path: unknown): path is string {
  return typeof path === "string" && path.length <= LONGEST_PATH && /^(?:[\\/]{2}[?.][\\/])?[A-Za-z]:[\\/]/.test(path);
}

const cache = new Map<string, { at: number; root: string }>();
const TTL_MS = 5 * 60_000;

/**
 * The root of the repository that contains `folder`: the main repository even when `folder` is
 * inside a linked working copy of it. A folder outside any repository is its own project.
 * Reads a few small files and never starts git, so it is cheap enough to call for every row.
 */
export function projectRoot(folder: string): string {
  // A folder named any other way than on a drive of this computer is not looked at (localFolder):
  // asking whether it exists would sign in to the computer it names, and hold the caller up.
  if (!folder || !localFolder(folder)) return folder;
  const key = folder.toLowerCase();
  const known = cache.get(key);
  if (known && Date.now() - known.at < TTL_MS) return known.root;
  const root = canonical(existsSync(folder) ? find(folder) : gone(folder));
  if (cache.size > 2000) cache.clear();
  cache.set(key, { at: Date.now(), root });
  return root;
}

/** One spelling per folder: Windows can name the same folder two ways (RUNNER~1 and runneradmin), and git writes the long one. */
function canonical(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/**
 * A folder that no longer exists, which is what a finished working copy leaves behind. Such copies
 * are usually made beside the repository and named after it ("shop-fix-cart" beside "shop"), so a
 * repository next to it whose name the folder's name starts with is taken to be its project.
 */
function gone(folder: string): string {
  const parent = dirname(resolve(folder));
  const parts = basename(resolve(folder)).split("-");
  for (let keep = parts.length - 1; keep > 0; keep--) {
    const sibling = join(parent, parts.slice(0, keep).join("-"));
    if (existsSync(join(sibling, ".git"))) return find(sibling);
  }
  return folder;
}

function find(folder: string): string {
  let dir = resolve(folder);
  for (let depth = 0; depth < 40; depth++) {
    const marker = join(dir, ".git");
    if (existsSync(marker)) {
      try {
        if (statSync(marker).isDirectory()) return dir;
        return linkedMain(dir, marker) ?? dir;
      } catch {
        return dir;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return folder;
}

/**
 * The main repository of a linked working copy, whose ".git" file says "gitdir: <main>/.git/worktrees/<name>".
 * Any file can say that, and the project decides which notes and rules an agent gets, so it is
 * believed only when the main repository says the same back: the folder it keeps for the copy
 * names this copy's ".git" (its "gitdir" file), and leads back to the main repository's own (its
 * "commondir" file). Copies of copies point at the same main repository, so one step is enough.
 */
function linkedMain(dir: string, marker: string): string | undefined {
  const target = readFileSync(marker, "utf8").match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
  if (!target) return undefined;
  const admin = resolve(dir, target);
  // The file is the folder's own text: a place on another computer that it names is not looked
  // at, since looking makes Windows sign in there (localPath).
  if (!localPath(admin)) return undefined;
  const main = admin.replace(/[\\/]\.git[\\/]worktrees[\\/][^\\/]+[\\/]?$/, "");
  if (main === admin || !existsSync(main)) return undefined;
  try {
    const back = readFileSync(join(admin, "gitdir"), "utf8").trim();
    const common = readFileSync(join(admin, "commondir"), "utf8").trim();
    if (!back || !common) return undefined;
    if (!samePlace(resolve(admin, back), marker)) return undefined;
    if (!samePlace(resolve(admin, common), join(main, ".git")) || !statSync(join(main, ".git")).isDirectory()) return undefined;
    return main;
  } catch {
    return undefined;
  }
}

/** Whether two paths are the same place, however they are spelled. */
function samePlace(a: string, b: string): boolean {
  const plain = (path: string) => {
    const real = canonical(path).replace(/[\\/]+$/, "");
    return process.platform === "win32" ? real.toLowerCase() : real;
  };
  return plain(a) === plain(b);
}

const tops = new Map<string, { at: number; top: string }>();

/**
 * The top of the working copy that holds `folder`: the folder with the `.git` entry, which for a
 * linked copy is the copy itself, not the main repository. Paths inside a project are named
 * relative to this, so "src/app.ts" means the same file to an agent in the project and to one in
 * a copy of it. A folder that does not exist yet (a file about to be written) is looked up from
 * its nearest existing parent. Outside any repository, the folder itself.
 */
export function workingTop(folder: string): string {
  if (!folder || !localFolder(folder)) return folder;
  const key = folder.toLowerCase();
  const known = tops.get(key);
  if (known && Date.now() - known.at < TTL_MS) return known.top;
  let dir = resolve(folder);
  let top = dir;
  for (let depth = 0; depth < 40; depth++) {
    if (existsSync(join(dir, ".git"))) {
      top = dir;
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (tops.size > 2000) tops.clear();
  tops.set(key, { at: Date.now(), top });
  return top;
}

const same = (a: string, b: string) => a.replace(/[\\/]+$/, "").toLowerCase() === b.replace(/[\\/]+$/, "").toLowerCase();

/** The name people use for a project: its folder's name. Work started in the home folder itself would otherwise carry the account's name. */
export const projectName = (root: string) => (same(root, homedir()) ? "Home folder" : (root.split(/[\\/]/).filter(Boolean).pop() ?? root));


/**
 * What to call the project at `root`: the name the user gave it in a project profile, if it has
 * one (a profile on the repository itself, or on the folder the work is in); otherwise the
 * repository folder's name.
 */
export function projectLabel(root: string, profiles: { name: string; path: string }[], folder?: string): string {
  const named = profiles.find((profile) => same(profile.path, root)) ?? (folder ? profiles.find((profile) => same(profile.path, folder)) : undefined);
  return named?.name.trim() || projectName(root);
}
