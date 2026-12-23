// Copying between the caller's project and the folder it shares with its sandbox. What runs in the
// sandbox can write there, so nothing found there is followed: a link laid in it would lead to a
// file of the user's.
import { copyFileSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { ToolError } from "../../outputs";

const look = (path: string) => lstatSync(path, { throwIfNoEntry: false });

/** Refuses a path that is, or goes through, a link anywhere below `base`. */
export function noLinks(base: string, path: string): void {
  let at = base;
  for (const part of relative(base, path).split(sep).filter(Boolean)) {
    at = join(at, part);
    if (look(at)?.isSymbolicLink()) throw new ToolError(`${at} is a link, and links are not followed between a sandbox and this computer.`);
  }
}

/** Folders left out of a copied folder: big, and made again from what is copied. */
const LEFT_OUT = new Set(["node_modules", ".git"]);

export interface Copied {
  files: number;
  bytes: number;
  /** What was not copied: links, and folders in LEFT_OUT. */
  skipped: string[];
}

/** Copies a file, or a folder with what is in it. `guest` is the side the sandbox can write to. */
export function copyTree(from: string, to: string, guest: string): Copied {
  const done: Copied = { files: 0, bytes: 0, skipped: [] };
  const inGuest = (path: string) => !relative(guest, path).startsWith("..") && relative(guest, path) !== path;
  const walk = (source: string, target: string, top: boolean) => {
    if (inGuest(target)) noLinks(guest, target);
    const stat = look(source);
    if (!stat) return;
    if (stat.isSymbolicLink() || (!top && stat.isDirectory() && LEFT_OUT.has(source.split(sep).at(-1)!))) return void done.skipped.push(relative(dirname(from), source));
    if (stat.isDirectory()) {
      mkdirSync(target, { recursive: true });
      for (const name of readdirSync(source)) walk(join(source, name), join(target, name), false);
    } else if (stat.isFile()) {
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(source, target);
      done.files++;
      done.bytes += stat.size;
    }
  };
  walk(from, to, true);
  return done;
}
