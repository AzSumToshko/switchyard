// Reading and writing the files Switchyard keeps its state in.
// A write goes to a temporary file that is then renamed over the real one, so a crash or a
// power cut in the middle leaves the previous version intact instead of half a file.
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { join } from "node:path";
import { HOME } from "./config";
import { existsSync, rmSync } from "./files";

/** The layout of the state folder. Raise it, and add a step to `MIGRATIONS`, when a stored shape changes. */
export const STATE_FORMAT = 1;

let counter = 0;

/** Replaces `path` with `text` in one step. */
export function writeText(path: string, text: string, mode?: number): void {
  const temp = `${path}.${process.pid}.${counter++}.tmp`;
  try {
    // Flushed to the disk before it takes the real file's place; otherwise a power cut could leave the new name pointing at nothing.
    const handle = openSync(temp, "w", mode);
    try {
      writeSync(handle, text);
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
    // On Windows a rename fails for a moment while another process (a scanner, a reader) has the target open.
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(temp, path);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (attempt >= 5 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw err;
        Bun.sleepSync(15 * (attempt + 1));
      }
    }
  } finally {
    rmSync(temp, { force: true });
  }
}

export function writeJson(path: string, value: unknown, options: { pretty?: boolean; mode?: number } = {}): void {
  writeText(path, JSON.stringify(value, null, options.pretty ? 2 : undefined), options.mode);
}

/**
 * Reads a JSON state file. A missing file gives `fallback`. A file that cannot be parsed is
 * moved aside (as `<name>.corrupt-<time>`) rather than overwritten by the next save, and
 * `fallback` is returned; `onCorrupt` hears about it so the user can be told.
 */
export function readJson<T>(path: string, fallback: T, onCorrupt: (movedTo: string) => void = reportCorrupt): T {
  if (!existsSync(path)) return fallback;
  let text = "";
  // Another process may hold the file for a moment (a scanner, a backup). Returning the fallback
  // then would let the next save replace good data with an empty state, so try a few times.
  for (let attempt = 0; ; attempt++) {
    try {
      text = readFileSync(path, "utf8");
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return fallback;
      if (attempt >= 4) throw new Error(`${path} could not be read: ${(err as Error).message}`);
      Bun.sleepSync(40 * (attempt + 1));
    }
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    const aside = `${path}.corrupt-${Date.now()}`;
    try {
      renameSync(path, aside);
      onCorrupt(aside);
    } catch {
      // could not move it; the caller still gets the fallback
    }
    return fallback;
  }
}

/** Files that were found damaged since the daemon started, for the health page. */
export const corruptFiles: string[] = [];
function reportCorrupt(movedTo: string): void {
  corruptFiles.push(movedTo);
  console.error(`a state file could not be read and was moved aside: ${movedTo}`);
}

/** Upgrade steps: `MIGRATIONS[n]` turns a state folder of format n into format n + 1. */
const MIGRATIONS: Record<number, () => void> = {};

export class FormatError extends Error {}

/**
 * Brings the state folder up to this build's format. Throws if the folder was written by a
 * newer build: running an older one against it could damage what the newer one stored.
 */
export function migrateState(): void {
  const FORMAT_PATH = join(HOME, "format.json");
  const stored = readJson<{ format?: number }>(FORMAT_PATH, {}).format ?? 1;
  if (stored > STATE_FORMAT) {
    throw new FormatError(`The data in ${HOME} was written by a newer version of Switchyard (format ${stored}; this version understands ${STATE_FORMAT}). Install the newer version again.`);
  }
  for (let format = stored; format < STATE_FORMAT; format++) {
    MIGRATIONS[format]?.();
    writeJson(FORMAT_PATH, { format: format + 1 });
  }
  if (!existsSync(FORMAT_PATH)) writeJson(FORMAT_PATH, { format: STATE_FORMAT });
}
