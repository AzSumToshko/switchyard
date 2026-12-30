// Searching the open folders for text, and replacing it.
// ripgrep does the looking when it is installed, since it reads a large project in a moment;
// without it the daemon reads the files itself. Either way files git ignores are left out, as
// in Zed's project search, and the answer is cut off at a number of matches the list can show.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { decode, encode, versionOf, writeWhole } from "./files";
import type { Finder } from "./finder";
import { IdeError, type Workspace } from "./workspace";
import { existsSync, which } from "../files";

const MAX_MATCHES = 3000;
const MAX_LINE = 400;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

export interface SearchQuery {
  query: string;
  regex?: boolean;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  /** Globs of files to look in ("src/**", "*.ts"), separated by commas. Empty: everywhere. */
  include?: string;
  /** Globs of files to leave out. */
  exclude?: string;
  /** Open folders to search. Missing: all of them. */
  roots?: string[];
}

export interface SearchMatch {
  /** Line number, from 1. */
  line: number;
  /** The line, cut to a length that fits a list. `offset` is how many characters were cut from its start. */
  text: string;
  offset: number;
  /** Where in the whole line each match starts and ends. */
  ranges: [number, number][];
}

export interface SearchResult {
  /** `version` is the file's version (as a read gives it) when it was searched: a replace made from this list skips a file that changed since. */
  files: { root: string; path: string; matches: SearchMatch[]; version?: string }[];
  matches: number;
  /** True when there were more matches than are returned. */
  truncated: boolean;
  engine: "ripgrep" | "builtin";
}

const globs = (text: unknown): string[] => (typeof text === "string" ? text.split(",").map((glob) => glob.trim()).filter(Boolean) : []);

/**
 * The query as a JavaScript pattern, used by the built-in search and by every replace. It is only
 * ever run over one line at a time, without the line's ending, the way ripgrep searches: so "^" and
 * "$" are the line's start and end, and no match reaches into the next line.
 */
export function pattern(query: SearchQuery): RegExp {
  if (!query.query) throw new IdeError("Type what to search for.");
  let source = query.regex ? query.query : query.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (query.wholeWord) source = `\\b(?:${source})\\b`;
  try {
    return new RegExp(source, `g${query.caseSensitive ? "" : "i"}`);
  } catch (err) {
    throw new IdeError(`That pattern is not valid: ${(err as Error).message}`);
  }
}

/** A long line shown around its first match. */
function shown(line: string, ranges: [number, number][]): { text: string; offset: number } {
  if (line.length <= MAX_LINE) return { text: line, offset: 0 };
  const offset = Math.max(0, Math.min(ranges[0]?.[0] ?? 0, line.length - MAX_LINE) - 40);
  return { text: line.slice(offset, offset + MAX_LINE), offset };
}

function matchGlob(globList: string[], path: string): boolean {
  return globList.some((glob) => new Bun.Glob(glob.includes("/") ? glob : `**/${glob}`).match(path) || new Bun.Glob(`${glob.replace(/\/$/, "")}/**`).match(path));
}

export class Search {
  private rg = which("rg");

  constructor(private readonly workspace: Workspace, private readonly finder: Finder, private readonly useRipgrep = true) {}

  private roots(given: unknown): string[] {
    const all = this.workspace.paths();
    if (!Array.isArray(given) || !given.length) return all;
    return given.map((root) => this.workspace.root(root));
  }

  async search(query: SearchQuery): Promise<SearchResult> {
    const regex = pattern(query);
    const roots = this.roots(query.roots);
    const result: SearchResult = { files: [], matches: 0, truncated: false, engine: this.rg && this.useRipgrep ? "ripgrep" : "builtin" };
    for (const root of roots) {
      if (result.truncated) break;
      if (result.engine === "ripgrep") await this.ripgrep(root, query, result);
      else await this.builtin(root, query, regex, result);
    }
    return result;
  }

  private async ripgrep(root: string, query: SearchQuery, result: SearchResult): Promise<void> {
    // "--crlf": a line that ends in "\r\n" ends before the "\r", as it does for the built-in search and for replace.
    const args = ["--json", "--hidden", "--glob", "!.git", "--glob", "!.*.switchyard-save", "--max-filesize", "2M", "--max-columns", "2000", "--crlf", query.caseSensitive ? "--case-sensitive" : "--ignore-case"];
    if (!query.regex) args.push("--fixed-strings");
    if (query.wholeWord) args.push("--word-regexp");
    for (const glob of globs(query.include)) args.push("--glob", glob);
    for (const glob of globs(query.exclude)) args.push("--glob", `!${glob}`);
    // "-e" and "--" keep a query that starts with a dash, and the folder, from being read as options.
    const child = Bun.spawn([this.rg!, ...args, "-e", query.query, "--", "."], { cwd: root, stdout: "pipe", stderr: "pipe", stdin: "ignore", windowsHide: true });
    const errors = new Response(child.stderr).text();
    const decoder = new TextDecoder();
    let rest = "";
    const files = new Map<string, SearchMatch[]>();
    const take = (line: string) => {
      if (!line) return;
      let event: any;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (event.type !== "match" || typeof event.data?.path?.text !== "string" || typeof event.data?.lines?.text !== "string") return;
      const text = (event.data.lines.text as string).replace(/\r?\n$/, "");
      const bytes = Buffer.from(event.data.lines.text as string);
      // ripgrep counts bytes; the editor counts characters.
      const at = (offset: number) => bytes.subarray(0, offset).toString("utf8").length;
      const ranges = (event.data.submatches as { start: number; end: number }[]).map((sub): [number, number] => [at(sub.start), at(sub.end)]);
      const path = (event.data.path.text as string).replace(/^\.[\\/]/, "").split("\\").join("/");
      const list = files.get(path) ?? [];
      files.set(path, list);
      list.push({ line: event.data.line_number, ...shown(text, ranges), ranges });
      result.matches += ranges.length;
    };
    for await (const chunk of child.stdout as unknown as AsyncIterable<Uint8Array>) {
      rest += decoder.decode(chunk, { stream: true });
      const lines = rest.split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) take(line);
      if (result.matches >= MAX_MATCHES) {
        result.truncated = true;
        child.kill();
        break;
      }
    }
    take(rest);
    const code = await child.exited;
    // 1 means "nothing found"; 2 is a real problem (a pattern ripgrep cannot read, say).
    if (code === 2 && !result.truncated && !files.size) {
      const message = (await errors).split("\n").find((line) => line.trim()) ?? "ripgrep failed";
      throw new IdeError(`The search could not run: ${message.trim().slice(0, 300)}`);
    }
    for (const [path, matches] of files) result.files.push({ root, path, matches, ...versionAt(join(root, path)) });
  }

  private async builtin(root: string, query: SearchQuery, regex: RegExp, result: SearchResult): Promise<void> {
    const include = globs(query.include);
    const exclude = globs(query.exclude);
    for (const path of await this.finder.files(root)) {
      if (include.length && !matchGlob(include, path)) continue;
      if (exclude.length && matchGlob(exclude, path)) continue;
      // The version is taken before the file is read, so a change made while it is read counts as a change.
      const version = versionAt(join(root, path));
      const matches = fileMatches(join(root, path), regex);
      if (!matches.length) continue;
      result.files.push({ root, path, matches, ...version });
      result.matches += matches.reduce((sum, match) => sum + match.ranges.length, 0);
      if (result.matches >= MAX_MATCHES) {
        result.truncated = true;
        return;
      }
    }
  }

  /**
   * Replaces every match in the named files (or in every file that has one). `files` are paths,
   * or paths with the version the search found them at: a file that changed since it was searched
   * is skipped, as the matches the person saw are no longer the ones in it. A file that is not
   * text this can write back byte for byte (not UTF-8 or UTF-16, or binary) is skipped too, and
   * so is one too large to search. Each file keeps its encoding, its byte order mark and its line
   * endings. What was skipped, and why, is in the answer. A file open in the editor with unsaved
   * changes is the interface's to leave out before it asks.
   */
  async replace(body: SearchQuery & { replacement?: unknown; files?: unknown }): Promise<{ files: number; replacements: number; skipped: { path: string; reason: SkipReason }[] }> {
    if (typeof body.replacement !== "string") throw new IdeError("No replacement was given.");
    const regex = pattern(body);
    let targets: { path: string; version?: string }[];
    if (Array.isArray(body.files) && body.files.length) {
      targets = body.files.map((file) => {
        const named: { path?: unknown; version?: unknown } = typeof file === "object" && file !== null ? file : { path: file };
        return { path: this.workspace.resolve(named.path).path, ...(typeof named.version === "string" ? { version: named.version } : {}) };
      });
    } else targets = (await this.search(body)).files.map((file) => ({ path: join(file.root, file.path), ...(file.version ? { version: file.version } : {}) }));
    let files = 0;
    let replacements = 0;
    const skipped: { path: string; reason: SkipReason }[] = [];
    for (const { path, version } of targets) {
      if (!existsSync(path)) { skipped.push({ path, reason: "gone" }); continue; }
      if (version !== undefined && versionOf(path) !== version) { skipped.push({ path, reason: "changed" }); continue; }
      if (statSync(path).size > MAX_FILE_BYTES) { skipped.push({ path, reason: "large" }); continue; }
      const decoded = decode(readFileSync(path));
      if (decoded.kind !== "text") { skipped.push({ path, reason: "not-text" }); continue; }
      let count = 0;
      // A plain-text search replaces with the text as typed; a pattern search may refer to its groups ($1).
      const replaced = (...args: unknown[]) => {
        count++;
        if (!body.regex) return body.replacement as string;
        // After the groups come the offset and the whole line, and an object of named groups when the pattern has some.
        const groups = args.slice(1, typeof args.at(-1) === "object" ? -3 : -2) as (string | undefined)[];
        return (body.replacement as string).replace(/\$(\$|&|\d{1,2})/g, (whole, key: string) => (key === "$" ? "$" : key === "&" ? (args[0] as string) : groups[Number(key) - 1] ?? (Number(key) <= groups.length ? "" : whole)));
      };
      // Line by line, as the search found the matches: a pattern never sees a line's ending, so it
      // cannot take or move one ("\s+$" on "a  \r\n"), and it changes only text a line showed.
      // Nothing follows the ending of the last line, as there is no line there to search.
      const next = linesOf(decoded.raw).map(({ line, end }, index, all) => (index === all.length - 1 && line === "" ? "" : line.replace(regex, replaced) + end)).join("");
      if (!count || next === decoded.raw) continue;
      // Written as a save from the editor is: all old or all new, never half a file (writeWhole).
      writeWhole(path, encode(next, decoded.encoding, decoded.bom));
      files++;
      replacements += count;
    }
    return { files, replacements, skipped };
  }
}

/** Why a replace left a file alone: it is no longer there, it changed since the search, it is too large, or it is not text that can be written back as it was. */
export type SkipReason = "gone" | "changed" | "large" | "not-text";

/** A file's version, or nothing when it cannot be looked at. */
function versionAt(path: string): { version?: string } {
  try {
    return { version: versionOf(path) };
  } catch {
    return {};
  }
}

/** A file's text, or nothing when it is too large, missing or not text. Line endings and a byte order mark are kept as they are. */
function readText(path: string): string | undefined {
  try {
    if (statSync(path).size > MAX_FILE_BYTES) return undefined;
    const bytes = readFileSync(path);
    if (bytes.subarray(0, 8192).includes(0)) return undefined;
    return bytes.toString("utf8");
  } catch {
    return undefined;
  }
}

/** A text's lines, each with the ending it has ("" for the last), split where ripgrep splits them: at "\n" and "\r\n". */
function linesOf(raw: string): { line: string; end: string }[] {
  const lines: { line: string; end: string }[] = [];
  let at = 0;
  for (const found of raw.matchAll(/\r?\n/g)) {
    lines.push({ line: raw.slice(at, found.index), end: found[0] });
    at = found.index + found[0].length;
  }
  lines.push({ line: raw.slice(at), end: "" });
  return lines;
}

function fileMatches(path: string, regex: RegExp): SearchMatch[] {
  const text = readText(path);
  if (text === undefined) return [];
  const matches: SearchMatch[] = [];
  const lines = linesOf(text);
  for (let index = 0; index < lines.length; index++) {
    const { line } = lines[index]!;
    const ranges: [number, number][] = [];
    regex.lastIndex = 0;
    for (let found = regex.exec(line); found; found = regex.exec(line)) {
      // An empty match would be found again at the same place for ever.
      if (found[0].length === 0) regex.lastIndex++;
      else ranges.push([found.index, found.index + found[0].length]);
      if (ranges.length > 200) break;
    }
    if (ranges.length) matches.push({ line: index + 1, ...shown(line, ranges), ranges });
  }
  return matches;
}
