// Copying between the caller's project and the folder it shares with its sandbox. What runs in the
// sandbox can write there, so nothing found there is followed: a link laid in it would lead to a
// file of the user's.
import { constants, lstatSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { ToolError } from "../../outputs";
import { copyFileSync, existsSync, mkdirSync } from "../../../files";

const look = (path: string) => lstatSync(path, { throwIfNoEntry: false });

/** Refuses a path that is, or goes through, a link anywhere below `base`. */
export function noLinks(base: string, path: string): void {
  let at = base;
  for (const part of relative(base, path).split(sep).filter(Boolean)) {
    at = join(at, part);
    if (look(at)?.isSymbolicLink()) throw new ToolError(`${at} is a link, and links are not followed between a sandbox and this computer.`);
  }
}

/** Whether `path` is `base` or inside it, by name (both already real). */
const within = (base: string, path: string) => {
  const rel = relative(base, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

/**
 * Refuses a place in the shared folder that, read on the disk now, leads out of it: the folder that
 * holds it (or the nearest one of its folders that is there yet) and the place itself when it is
 * there. Asked right before each write and each read, because the sandbox can swap a folder for a
 * junction to a folder of the user's between an earlier look (noLinks) and the write.
 */
export function stillInside(guest: string, path: string): void {
  const base = realpathSync(guest);
  let at = dirname(path);
  while (!existsSync(at) && dirname(at) !== at) at = dirname(at);
  const leads = [realpathSync(at), ...(look(path) ? [realpathSync(path)] : [])];
  if (leads.some((real) => !within(base, real)) || look(path)?.isSymbolicLink()) throw new ToolError(`${path} leads out of the folder shared with the sandbox now (a link was laid there), and links are not followed between a sandbox and this computer.`);
}

/** Folders left out of a copied folder: big, and made again from what is copied. */
const LEFT_OUT = new Set(["node_modules", ".git"]);

export interface Copied {
  files: number;
  bytes: number;
  /** What was not copied: links, and folders in LEFT_OUT. */
  skipped: string[];
}

/**
 * Copies a file, or a folder with what is in it. `guest` is the side the sandbox can write to.
 * `between` is called after a place was first looked at and before it is written or read: tests
 * swap a folder for a junction there, as a program in the sandbox could.
 */
export function copyTree(from: string, to: string, guest: string, between?: (path: string) => void): Copied {
  const done: Copied = { files: 0, bytes: 0, skipped: [] };
  const inGuest = (path: string) => !relative(guest, path).startsWith("..") && relative(guest, path) !== path;
  const walk = (source: string, target: string, top: boolean) => {
    if (inGuest(target)) noLinks(guest, target);
    const stat = look(source);
    if (!stat) return;
    if (stat.isSymbolicLink() || (!top && stat.isDirectory() && LEFT_OUT.has(source.split(sep).at(-1)!))) return void done.skipped.push(relative(dirname(from), source));
    between?.(target);
    if (inGuest(source)) stillInside(guest, source);
    if (stat.isDirectory()) {
      if (inGuest(target)) stillInside(guest, target);
      mkdirSync(target, { recursive: true });
      for (const name of readdirSync(source)) walk(join(source, name), join(target, name), false);
    } else if (stat.isFile()) {
      if (inGuest(target)) stillInside(guest, dirname(target));
      mkdirSync(dirname(target), { recursive: true });
      if (inGuest(target)) {
        // The folder is checked again once it is made, and a file there is taken away rather than
        // written through: one made in its place since then (a link) stops the copy (COPYFILE_EXCL).
        stillInside(guest, target);
        if (look(target)?.isFile()) unlinkSync(target);
        copyFileSync(source, target, constants.COPYFILE_EXCL);
      } else copyFileSync(source, target);
      done.files++;
      done.bytes += stat.size;
    }
  };
  walk(from, to, true);
  return done;
}
