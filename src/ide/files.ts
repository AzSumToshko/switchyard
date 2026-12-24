// Reading, writing and arranging the files of the open folders.
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import type { GitRunner } from "./gitrun";
import { IdeError, within, type Workspace } from "./workspace";

/** Larger text files are not opened for editing: the editor holds a file whole, and so does every save. */
export const MAX_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;

/**
 * Folders and files that are never listed, searched or watched: Zed's default `file_scan_exclusions`
 * (ui/zed/settings/default.jsonc). They are version control's own data and operating system litter.
 */
export const EXCLUDED = new Set([".git", ".svn", ".hg", ".jj", ".sl", ".repo", "CVS", ".DS_Store", "Thumbs.db", ".classpath", ".settings"]);

const IMAGES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp", ".ico": "image/x-icon", ".avif": "image/avif" };

export interface Entry {
  name: string;
  kind: "file" | "dir";
  /** True for a link or junction; it is listed, and followed only while it stays inside the open folder. */
  link?: boolean;
  /** True when git ignores it. */
  ignored?: boolean;
}

export interface FileText {
  kind: "text";
  text: string;
  /** Changes whenever the file on disk does. A save names the version it was made from. */
  version: string;
  /** The line ending the file uses on disk. The editor works with "\n" and the save puts these back. */
  eol: "lf" | "crlf";
  /** True when the file starts with a byte order mark, which a save keeps. */
  bom: boolean;
  encoding: "utf-8" | "utf-16le";
  size: number;
  /** True for a file outside the open folders that a language server pointed at: it can be read and not saved. */
  readOnly?: boolean;
}
export type FileContent = FileText | { kind: "image"; dataUrl: string; size: number; version: string } | { kind: "binary" | "large"; size: number; version: string };

const versionOf = (path: string): string => {
  const stat = statSync(path);
  return `${Math.round(stat.mtimeMs)}:${stat.size}`;
};

export class Files {
  /** `git` says which files are ignored; without it, and in a folder that is not trusted (src/ide/gitrun.ts), none is marked. */
  constructor(private readonly workspace: Workspace, private readonly git?: GitRunner) {}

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
      if (EXCLUDED.has(item.name)) continue;
      let dir = item.isDirectory();
      const link = item.isSymbolicLink();
      if (link) {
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
    const bytes = readFileSync(path);
    const utf16 = bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe;
    // A zero byte does not occur in text (outside UTF-16, which says so with its mark).
    if (!utf16 && bytes.subarray(0, 8192).includes(0)) return { path, kind: "binary", size: stat.size, version };
    const bom = utf16 || (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf);
    const raw = utf16 ? new TextDecoder("utf-16le").decode(bytes.subarray(2)) : new TextDecoder("utf-8").decode(bom ? bytes.subarray(3) : bytes);
    const crlf = (raw.match(/\r\n/g) ?? []).length;
    const eol = crlf > 0 && crlf >= (raw.match(/\n/g) ?? []).length / 2 ? "crlf" : "lf";
    return { path, kind: "text", text: raw.replace(/\r\n?/g, "\n"), version, eol, bom, encoding: utf16 ? "utf-16le" : "utf-8", size: stat.size, ...(outside ? { readOnly: true } : {}) };
  }

  /**
   * Saves a file. `expect` is the version the text was edited from: when the file on disk has
   * changed since (an agent wrote to it), the save is refused with 409 unless `force` is set,
   * so neither side's work is lost without the person seeing it.
   */
  write(body: { path?: unknown; text?: unknown; expect?: unknown; force?: unknown; eol?: unknown; bom?: unknown; encoding?: unknown }): { path: string; version: string } {
    const { path } = this.workspace.resolve(body.path);
    if (typeof body.text !== "string") throw new IdeError("No text was given.");
    const exists = existsSync(path);
    if (exists && statSync(path).isDirectory()) throw new IdeError("That is a folder.");
    if (exists && body.force !== true && typeof body.expect === "string" && versionOf(path) !== body.expect) {
      throw new IdeError("The file changed on disk since it was opened.", 409);
    }
    if (!exists && !existsSync(dirname(path))) mkdirSync(dirname(path), { recursive: true });
    const text = body.eol === "crlf" ? body.text.replace(/\n/g, "\r\n") : body.text;
    if (body.encoding === "utf-16le") writeFileSync(path, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]));
    else writeFileSync(path, body.bom === true ? `﻿${text}` : text, "utf8");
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
    const from = this.workspace.resolve(body.path);
    if (from.path === from.root) throw new IdeError("An open folder cannot be renamed from here.");
    const to = typeof body.to === "string" ? this.workspace.resolve(body.to).path : this.target(dirname(from.path), body.name);
    if (!existsSync(from.path)) throw new IdeError("That file is no longer there.", 404);
    // Windows names are not case sensitive: a rename that only changes case is the same path and is allowed.
    if (existsSync(to) && to.toLowerCase() !== from.path.toLowerCase()) throw new IdeError(`${basename(to)} already exists.`, 409);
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

  remove(body: { path?: unknown }): { removed: string } {
    const { path, root } = this.workspace.resolve(body.path);
    if (path === root) throw new IdeError("An open folder cannot be deleted from here. Close it instead.");
    if (!existsSync(path)) throw new IdeError("That file is no longer there.", 404);
    rmSync(path, { recursive: true, force: true });
    return { removed: path };
  }
}
