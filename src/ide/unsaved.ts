// The text of files with changes that are not saved yet, kept so that closing the window (or the
// app being updated, or the computer stopping) does not lose them. The editor sends a copy a
// moment after each edit and takes it back once the file is saved or the change is thrown away;
// when the editor opens again it puts what is kept back in its tabs, still unsaved. Nothing here
// ever writes to the file itself.
//
// The copies are in Switchyard's own folder, one file each, named by a hash of the path so no
// part of the path becomes a file name. Every path comes through Workspace.resolve, as on every
// other editor route: a copy is taken and given back only for a file inside an open folder.
import { createHash } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { HOME } from "../config";
import { readJson, writeJson } from "../store";
import { MAX_TEXT_BYTES } from "./files";
import { IdeError, type Workspace } from "./workspace";
import { existsSync, mkdirSync, rmSync } from "../files";

export const UNSAVED_DIR = join(HOME, "editor", "unsaved");
/** How many files' copies are kept; past that the oldest goes. */
const MAX_KEPT = 60;
/** A copy nobody came back for in this long is dropped: its folder was closed and not opened again. */
const MAX_AGE_MS = 30 * 24 * 60 * 60_000;

/** One file's unsaved text, and what the editor knew of the file when the editing began. */
export interface UnsavedCopy {
  path: string;
  text: string;
  /** The file's version on disk that the text was edited from: when the file's version is another now, the file changed meanwhile. */
  version: string;
  eol: string;
  bom: boolean;
  encoding: string;
  /** When the copy was made. */
  at: number;
}

export class Unsaved {
  constructor(private readonly workspace: Workspace, private readonly dir = UNSAVED_DIR) {}

  private file(path: string): string {
    return join(this.dir, `${createHash("sha256").update(path.toLowerCase()).digest("hex").slice(0, 40)}.json`);
  }

  /** Keeps the unsaved text of a file inside an open folder. Only the named fields are taken. */
  put(body: { path?: unknown; text?: unknown; version?: unknown; eol?: unknown; bom?: unknown; encoding?: unknown }): { kept: true } {
    const { path } = this.workspace.resolve(body?.path);
    if (typeof body.text !== "string") throw new IdeError("No text was given.");
    if (Buffer.byteLength(body.text, "utf8") > MAX_TEXT_BYTES) throw new IdeError("That text is too large to keep.", 413);
    const copy: UnsavedCopy = {
      path,
      text: body.text,
      version: typeof body.version === "string" ? body.version.slice(0, 100) : "",
      eol: body.eol === "crlf" || body.eol === "mixed" ? body.eol : "lf",
      bom: body.bom === true,
      encoding: body.encoding === "utf-16le" || body.encoding === "utf-16be" ? body.encoding : "utf-8",
      at: Date.now(),
    };
    mkdirSync(this.dir, { recursive: true });
    writeJson(this.file(path), copy);
    this.prune();
    return { kept: true };
  }

  /** Forgets a file's copy: it was saved, or its changes were thrown away. */
  drop(body: { path?: unknown }): { dropped: boolean } {
    const { path } = this.workspace.resolve(body?.path);
    const file = this.file(path);
    const had = existsSync(file);
    rmSync(file, { force: true });
    return { dropped: had };
  }

  /** The copies of files inside the folders open now, newest first. Copies for folders that are not open stay until they are, or grow old. */
  list(): UnsavedCopy[] {
    const copies: UnsavedCopy[] = [];
    for (const copy of this.all()) {
      try {
        // The path is checked again as if it came from the page: the folder must still be open.
        const { path } = this.workspace.resolve(copy.path);
        if (this.file(path) === copy.file) copies.push({ path, text: copy.text, version: copy.version, eol: copy.eol, bom: copy.bom, encoding: copy.encoding, at: copy.at });
      } catch {
        // not in an open folder now
      }
    }
    return copies.sort((a, b) => b.at - a.at);
  }

  private all(): (UnsavedCopy & { file: string })[] {
    if (!existsSync(this.dir)) return [];
    const copies: (UnsavedCopy & { file: string })[] = [];
    for (const name of readdirSync(this.dir)) {
      if (!/^[0-9a-f]{40}\.json$/.test(name)) continue;
      const file = join(this.dir, name);
      const copy = readJson<Partial<UnsavedCopy> | null>(file, null, () => {});
      if (!copy || typeof copy.path !== "string" || typeof copy.text !== "string" || typeof copy.at !== "number") continue;
      copies.push({ path: copy.path, text: copy.text, version: String(copy.version ?? ""), eol: String(copy.eol ?? "lf"), bom: copy.bom === true, encoding: String(copy.encoding ?? "utf-8"), at: copy.at, file });
    }
    return copies;
  }

  /** Drops copies that are too old, and the oldest when there are too many. */
  private prune(): void {
    const names = readdirSync(this.dir).filter((name) => /^[0-9a-f]{40}\.json$/.test(name));
    if (names.length <= MAX_KEPT && !names.some((name) => this.old(join(this.dir, name)))) return;
    const kept = names.map((name) => ({ file: join(this.dir, name), at: statSync(join(this.dir, name)).mtimeMs })).sort((a, b) => b.at - a.at);
    kept.forEach(({ file }, index) => { if (index >= MAX_KEPT || this.old(file)) rmSync(file, { force: true }); });
  }

  private old(file: string): boolean {
    try {
      return Date.now() - statSync(file).mtimeMs > MAX_AGE_MS;
    } catch {
      return false;
    }
  }
}
