// Searching the open folders for text, and replacing it.
// ripgrep does the looking when it is installed, since it reads a large project in a moment;
// without it the daemon reads the files itself. Either way files git ignores are left out, as
// in Zed's project search, and the answer is cut off at a number of matches the list can show.
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Finder } from "./finder";
import { IdeError, type Workspace } from "./workspace";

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
  files: { root: string; path: string; matches: SearchMatch[] }[];
  matches: number;
  /** True when there were more matches than are returned. */
  truncated: boolean;
  engine: "ripgrep" | "builtin";
}

const globs = (text: unknown): string[] => (typeof text === "string" ? text.split(",").map((glob) => glob.trim()).filter(Boolean) : []);

/** The query as a JavaScript pattern, used by the built-in search and by every replace. */
export function pattern(query: SearchQuery): RegExp {
  if (!query.query) throw new IdeError("Type what to search for.");
  let source = query.regex ? query.query : query.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (query.wholeWord) source = `\\b(?:${source})\\b`;
  try {
    return new RegExp(source, `g${query.caseSensitive ? "" : "i"}m`);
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
  private rg = Bun.which("rg");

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
    const args = ["--json", "--hidden", "--glob", "!.git", "--max-filesize", "2M", "--max-columns", "2000", query.caseSensitive ? "--case-sensitive" : "--ignore-case"];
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
    for (const [path, matches] of files) result.files.push({ root, path, matches });
  }

  private async builtin(root: string, query: SearchQuery, regex: RegExp, result: SearchResult): Promise<void> {
    const include = globs(query.include);
    const exclude = globs(query.exclude);
    for (const path of await this.finder.files(root)) {
      if (include.length && !matchGlob(include, path)) continue;
      if (exclude.length && matchGlob(exclude, path)) continue;
      const matches = fileMatches(join(root, path), regex);
      if (!matches.length) continue;
      result.files.push({ root, path, matches });
      result.matches += matches.reduce((sum, match) => sum + match.ranges.length, 0);
      if (result.matches >= MAX_MATCHES) {
        result.truncated = true;
        return;
      }
    }
  }

  /**
   * Replaces every match in the named files (or in every file that has one). The files are
   * written as they are on disk now; a file open in the editor with unsaved changes is the
   * interface's to deal with before it asks.
   */
  async replace(body: SearchQuery & { replacement?: unknown; files?: unknown }): Promise<{ files: number; replacements: number }> {
    if (typeof body.replacement !== "string") throw new IdeError("No replacement was given.");
    const regex = pattern(body);
    let targets: string[];
    if (Array.isArray(body.files) && body.files.length) targets = body.files.map((file) => this.workspace.resolve(file).path);
    else targets = (await this.search(body)).files.map((file) => join(file.root, file.path));
    let files = 0;
    let replacements = 0;
    for (const path of targets) {
      const text = readText(path);
      if (text === undefined) continue;
      let count = 0;
      // A plain-text search replaces with the text as typed; a pattern search may refer to its groups ($1).
      const next = text.replace(regex, (...args) => {
        count++;
        if (!body.regex) return body.replacement as string;
        const groups = args.slice(1, -2) as (string | undefined)[];
        return (body.replacement as string).replace(/\$(\$|&|\d{1,2})/g, (whole, key: string) => (key === "$" ? "$" : key === "&" ? (args[0] as string) : groups[Number(key) - 1] ?? (Number(key) <= groups.length ? "" : whole)));
      });
      if (!count || next === text) continue;
      writeFileSync(path, next, "utf8");
      files++;
      replacements += count;
    }
    return { files, replacements };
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

function fileMatches(path: string, regex: RegExp): SearchMatch[] {
  const text = readText(path);
  if (text === undefined) return [];
  regex.lastIndex = 0;
  if (!regex.test(text)) return [];
  const matches: SearchMatch[] = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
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
