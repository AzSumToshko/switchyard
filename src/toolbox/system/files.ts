// Finding files anywhere on the computer, and what the user opened or downloaded lately.
//
// Three ways to search, best first: Everything (instant, whole disks, when the user has it), the
// Windows Search index (fast, knows contents, but only the folders Windows indexes), and walking
// the folders (always works, bounded in time). The answer says which one it was and what it missed.
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { ToolError, type Caller, type ToolResult } from "../outputs";
import { wildcard } from "../saferegex";
import { ago, bytes, clamp, count, limited, stamp, table } from "./format";
import { cli, list, program, type Shell } from "./ps";
import { existsSync } from "../../files";
import { localPath } from "../../ide/netlink";

export interface SearchArgs {
  name?: string;
  ext?: string;
  folder?: string;
  content?: string;
  min_size?: string;
  max_size?: string;
  since?: string;
  kind?: "file" | "folder";
  sort?: "newest" | "largest" | "name";
  limit?: number;
  engine?: "auto" | "everything" | "index" | "walk";
}

export interface Query {
  name?: string;
  /** With dots, lower case. */
  exts: string[];
  folder?: string;
  content?: string;
  min?: number;
  max?: number;
  since?: number;
  kind?: "file" | "folder";
  sort: "newest" | "largest" | "name";
  limit: number;
}

export interface Hit { path: string; size: number | null; at: number | null; folder?: boolean }

/** "10mb", "1.5 GB", "300" as bytes. */
export function parseSize(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const match = /^([\d.]+)\s*([kmgt]?)i?b?$/i.exec(text.trim());
  if (!match || !Number.isFinite(Number(match[1]))) throw new ToolError(`"${text}" is not a size; write it like "10mb" or "1.5gb".`);
  return Math.round(Number(match[1]) * 1024 ** " kmgt".indexOf(match[2]!.toLowerCase() || " "));
}

/** "30m", "7d", "2w" ago, or a date. */
export function parseSince(text: string | undefined, now = Date.now()): number | undefined {
  if (!text) return undefined;
  const span = /^(\d+(?:\.\d+)?)\s*(m|min|h|d|w)[a-z]*$/i.exec(text.trim());
  if (span) return now - Number(span[1]) * ({ m: 60_000, min: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 } as Record<string, number>)[span[2]!.toLowerCase()]!;
  const at = Date.parse(/^\d{4}-\d\d-\d\d$/.test(text.trim()) ? `${text.trim()}T00:00:00` : text);
  if (Number.isNaN(at)) throw new ToolError(`"${text}" is not a time; write it like "7d", "3h" or "2026-12-01".`);
  return at;
}

/** A name with * and ?, matched without a regular expression: "*a*a*a*b" on a long name would take minutes as one. */
export const globRule = (glob: string) => wildcard(glob);
const isGlob = (text: string) => /[*?]/.test(text);

/** Whether a file is what was asked for, content aside. Every engine's answers go through this, so they agree. */
export function fits(hit: Hit, query: Query): boolean {
  const name = basename(hit.path);
  if (query.name && !(isGlob(query.name) ? globRule(query.name).test(name) : query.name.toLowerCase().split(/\s+/).every((word) => name.toLowerCase().includes(word)))) return false;
  if (query.exts.length && !query.exts.includes(extname(name).toLowerCase())) return false;
  if (query.kind && Boolean(hit.folder) !== (query.kind === "folder")) return false;
  if (query.min !== undefined && (hit.size ?? 0) < query.min) return false;
  if (query.max !== undefined && (hit.size ?? 0) > query.max) return false;
  if (query.since !== undefined && (hit.at ?? 0) < query.since) return false;
  return true;
}

// ---- the Windows Search index ----

const text = (value: string) => value.replace(/'/g, "''");
const sqlDate = (at: number) => new Date(at).toISOString().slice(0, 19).replace("T", " ").replace(/-/g, "/");
/** In LIKE, [ % _ stand for more than themselves. */
const like = (value: string) => text(value).replace(/[[%_]/g, "[$&]");
/** Inside CONTAINS a phrase is held by double quotes. */
const phrase = (value: string) => text(value.replace(/["*]/g, " ").trim());

/** The question in Windows Search's SQL. Everything the caller typed is quoted for the place it goes. */
export function indexSql(query: Query): string {
  const where = [`scope='file:${query.folder ? text(query.folder.replace(/\\/g, "/")) : ""}'`];
  if (query.name) {
    if (isGlob(query.name)) where.push(`System.FileName LIKE '${like(query.name).replace(/\*+/g, "%").replace(/\?/g, "_")}'`);
    else for (const word of query.name.split(/\s+/).filter(Boolean)) where.push(`System.FileName LIKE '%${like(word)}%'`);
  }
  // Asked as a word, which the index answers at once; compared with = it reads every row and runs out of time.
  if (query.exts.length) where.push(`(${query.exts.map((ext) => `CONTAINS(System.FileExtension,'"${phrase(ext)}"')`).join(" OR ")})`);
  if (query.content) where.push(`CONTAINS(System.Search.Contents,'"${phrase(query.content)}"')`);
  if (query.min !== undefined) where.push(`System.Size >= ${query.min}`);
  if (query.max !== undefined) where.push(`System.Size <= ${query.max}`);
  if (query.since !== undefined) where.push(`System.DateModified >= '${sqlDate(query.since)}'`);
  const order = { newest: "System.DateModified DESC", largest: "System.Size DESC", name: "System.FileName" }[query.sort];
  return `SELECT TOP ${Math.min(query.limit * 3 + 20, 1000)} System.ItemUrl, System.Size, System.DateModified, System.ItemType FROM SYSTEMINDEX WHERE ${where.join(" AND ")} ORDER BY ${order}`;
}

/** The index's own address of a file, "file:C:/Users/…". Its display path has the folders' translated names, which open nothing. */
export const urlPath = (url: string | null) => (/^file:/i.test(url ?? "") ? url!.replace(/^file:(?:\/\/\/)?/i, "").replace(/\//g, "\\") : "");

const INDEX = `param($a)
$c=New-Object -ComObject ADODB.Connection; $c.CommandTimeout=[int]$a.seconds
$c.Open("Provider=Search.CollatorDSO;Extended Properties='Application=Windows';")
try{ $r=$c.Execute($a.sql); @(while(-not $r.EOF){ $d=$r.Fields.Item(2).Value; $s=$r.Fields.Item(1).Value
  @{ path=[string]$r.Fields.Item(0).Value; size=$(if($s -isnot [DBNull]){[int64]$s}); at=$(if($d -is [datetime]){ [int64]([datetime]::SpecifyKind($d,'Utc')-[datetime]'1970-01-01').TotalMilliseconds }); folder=([string]$r.Fields.Item(3).Value -eq 'Directory') }
  $r.MoveNext() }) } finally { $c.Close() }`;

// ---- Everything ----

function everythingArgs(query: Query): string[] {
  const parts: string[] = [];
  if (query.name) parts.push(...(isGlob(query.name) ? [`wfn:"${query.name}"`] : query.name.split(/\s+/)));
  if (query.exts.length) parts.push(`ext:${query.exts.map((ext) => ext.slice(1)).join(";")}`);
  if (query.min !== undefined) parts.push(`size:>=${query.min}`);
  if (query.max !== undefined) parts.push(`size:<=${query.max}`);
  if (query.since !== undefined) parts.push(`dm:>=${stamp(query.since).slice(0, 10)}`);
  if (query.kind) parts.push(query.kind === "folder" ? "folder:" : "file:");
  return ["-json", "-size", "-dm", "-full-path-and-name", "-date-format", "1", "-n", String(query.limit * 2 + 20), "-sort", { newest: "date-modified-descending", largest: "size-descending", name: "name" }[query.sort], ...(query.folder ? ["-path", query.folder] : []), ...parts];
}

// ---- walking ----

/** Where nobody looks for their own files, and where walking spends all its time. */
const SKIP = new Set(["node_modules", "$recycle.bin", "system volume information", "windows", "winsxs", ".git", "$windows.~bt", "windows.old", "appdata", "programdata", "__pycache__", ".cache", ".pnpm-store"]);

export async function walk(roots: string[], query: Query, options: { ms?: number; content?: boolean } = {}): Promise<{ hits: Hit[]; complete: boolean; folders: number }> {
  const until = Date.now() + (options.ms ?? 15_000);
  const hits: Hit[] = [];
  let folders = 0;
  let complete = true;
  // Nearest folders first: what people look for is seldom deep.
  let level = roots;
  while (level.length) {
    const next: string[] = [];
    for (let index = 0; index < level.length; index += 16) {
      if (Date.now() > until || hits.length >= 5000) return { hits, complete: false, folders };
      await Promise.all(level.slice(index, index + 16).map(async (folder) => {
        const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
        folders++;
        for (const entry of entries) {
          const path = join(folder, entry.name);
          const isFolder = entry.isDirectory();
          if (isFolder && !entry.isSymbolicLink() && !SKIP.has(entry.name.toLowerCase())) next.push(path);
          // By name first, so only what may fit is asked for its size and date.
          if (!fits({ path, size: null, at: null, folder: isFolder }, { ...query, min: undefined, max: undefined, since: undefined })) continue;
          if (isFolder && query.kind !== "folder" && !query.name) continue;
          const facts = await stat(path).catch(() => undefined);
          if (!facts) continue;
          const hit: Hit = { path, size: isFolder ? null : facts.size, at: facts.mtimeMs, folder: isFolder };
          if (!fits(hit, query)) continue;
          if (query.content) {
            if (isFolder || facts.size > 4_000_000) continue;
            const body = await readFile(path).catch(() => undefined);
            if (!body || body.subarray(0, 1000).includes(0) || !body.toString("utf8").toLowerCase().includes(query.content.toLowerCase())) continue;
          }
          hits.push(hit);
        }
      }));
    }
    level = next;
  }
  return { hits, complete, folders };
}

const order: Record<Query["sort"], (a: Hit, b: Hit) => number> = {
  newest: (a, b) => (b.at ?? 0) - (a.at ?? 0),
  largest: (a, b) => (b.size ?? 0) - (a.size ?? 0),
  name: (a, b) => basename(a.path).localeCompare(basename(b.path)),
};

const GET_EVERYTHING = 'Everything would search whole disks in an instant; the user can add it with software_change { action: "install", id: "voidtools.Everything" } and { id: "voidtools.Everything.Cli" }.';

export async function fileSearch(shell: Shell, caller: Caller, args: SearchArgs): Promise<ToolResult> {
  const base = caller.cwd ?? caller.roots[0];
  const folder = args.folder ? (isAbsolute(args.folder) || /^~/.test(args.folder) || base ? resolve(args.folder.startsWith("~") ? join(homedir(), args.folder.slice(1)) : isAbsolute(args.folder) ? args.folder : join(base!, args.folder)) : undefined) : undefined;
  // A folder on another computer is not looked at: looking makes Windows sign in there (localPath).
  if (folder && !localPath(folder)) throw new ToolError(`${folder.slice(0, 300)} is not a folder on this computer's drives.`);
  if (args.folder && (!folder || !existsSync(folder))) throw new ToolError(`There is no folder ${folder ?? args.folder}.`);
  const query: Query = {
    name: args.name?.trim() || undefined, exts: (args.ext ?? "").split(/[\s,;]+/).filter(Boolean).map((ext) => `.${ext.replace(/^\*?\./, "").toLowerCase()}`), folder, content: args.content?.trim() || undefined,
    min: parseSize(args.min_size), max: parseSize(args.max_size), since: parseSince(args.since), kind: args.kind, sort: args.sort ?? "newest", limit: clamp(args.limit, 25, 1, 200),
  };
  if (!query.name && !query.exts.length && !query.content && query.min === undefined && query.since === undefined) throw new ToolError("Say what to look for: part of the name, an extension, words inside it, a size or a date.");
  const engine = args.engine ?? "auto";
  const notes: string[] = [];
  let hits: Hit[] | undefined;
  let how = "";
  const es = program("es", ["C:\\Program Files\\Everything\\es.exe", "C:\\Program Files\\Everything 1.5a\\es.exe"]);
  if (engine === "everything" && !es) throw new ToolError(`Everything's command line (es.exe) is not on this computer. ${GET_EVERYTHING}`);
  if (es && !query.content && (engine === "auto" || engine === "everything")) {
    const result = await cli([es, ...everythingArgs(query)], { timeoutMs: 15_000 });
    if (result.code === 0) {
      try {
        hits = (JSON.parse(result.out || "[]") as Array<{ filename: string; size?: number; date_modified?: string | number }>).map((row) => ({ path: row.filename, size: row.size ?? null, at: row.date_modified ? Date.parse(String(row.date_modified)) || null : null }));
        how = "Everything (whole disks)";
      } catch {
        notes.push("Everything's answer could not be read.");
      }
    } else notes.push(`Everything did not answer (is it running?).`);
  }
  if (!hits && (engine === "auto" || engine === "index")) {
    try {
      hits = list(await shell.run<Hit[]>(INDEX, { sql: indexSql(query), seconds: 10 }, 20_000)).map((hit) => ({ ...hit, path: urlPath(hit.path) })).filter((hit) => hit.path && fits(hit, query));
      how = "the Windows Search index (the folders Windows indexes; not the whole disk)";
    } catch {
      notes.push("The Windows Search index did not answer in time.");
      if (engine === "index") throw new ToolError("The Windows Search index did not answer. Name a folder, or use engine: \"walk\".");
    }
  }
  if (engine === "walk" || (engine === "auto" && !hits?.length)) {
    const roots = folder ? [folder] : [homedir()];
    if (hits) notes.push("The index had nothing, so the folders themselves were read.");
    const walked = await walk(roots, query);
    hits = walked.hits;
    how = `reading ${roots.join(", ")} (${count(walked.folders, "folder")}${walked.complete ? "" : ", stopped at the time limit"}; without node_modules, .git, AppData and Windows' own)`;
  }
  hits = (hits ?? []).sort(order[query.sort]);
  const foot = [`Searched with ${how}.`, ...notes, es || query.content ? "" : GET_EVERYTHING].filter(Boolean).join(" ");
  if (!hits.length) return { text: `Nothing found. ${foot}` };
  const { rows, more } = limited(hits, query.limit);
  return { text: `${table(["CHANGED", "SIZE", "PATH"], rows.map((hit) => [stamp(hit.at), hit.folder ? "folder" : bytes(hit.size), hit.path]))}${more}\n${foot}` };
}

// ---- lately ----

const RECENT = `param($a)
$k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders')
$down=[Environment]::ExpandEnvironmentVariables([string]$k.GetValue('{374DE290-123F-4565-9164-39C4925E467B}',"$env:USERPROFILE\\Downloads"))
$files=@(if($a.downloads -and (Test-Path -LiteralPath $down)){ Get-ChildItem -LiteralPath $down -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne 'desktop.ini' } | Sort-Object CreationTimeUtc -Descending | Select-Object -First $a.limit | ForEach-Object {
  $z=$(if(-not $_.PSIsContainer){ Get-Content -LiteralPath $_.FullName -Stream Zone.Identifier -ErrorAction SilentlyContinue }) -join [char]10
  @{path=$_.FullName; size=$(if(-not $_.PSIsContainer){$_.Length}); at=(ms $_.CreationTime); folder=[bool]$_.PSIsContainer; zone=$z} } })
$sh=New-Object -ComObject WScript.Shell
$opened=@(if($a.opened){ Get-ChildItem -LiteralPath ([Environment]::GetFolderPath('Recent')) -Filter *.lnk -ErrorAction SilentlyContinue | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First ($a.limit*2) | ForEach-Object { $t=$sh.CreateShortcut($_.FullName).TargetPath; if($t){ @{path=$t; at=(ms $_.LastWriteTime); there=(Test-Path -LiteralPath $t)} } } })
@{down=$down; files=$files; opened=$opened}`;

/** Where a download came from, out of what the browser wrote beside it; without the query, which can carry a sign-in. */
export function zoneSource(zone: string | undefined): string {
  const read = (key: string) => new RegExp(`^${key}=(.+)$`, "m").exec(zone ?? "")?.[1]?.trim();
  const url = [read("HostUrl"), read("ReferrerUrl")].find((value) => value && /^https?:/i.test(value));
  if (!url) return zone && /ZoneId=[34]/.test(zone) ? "the internet" : "";
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname.length > 60 ? `${parsed.pathname.slice(0, 57)}…` : parsed.pathname}`;
  } catch {
    return "";
  }
}

export async function recentFiles(shell: Shell, args: { from?: "downloads" | "opened" | "both"; limit?: number }): Promise<ToolResult> {
  const from = args.from ?? "both";
  const limit = clamp(args.limit, 15, 1, 100);
  const answer = await shell.run<{ down: string; files: Array<Hit & { zone?: string }>; opened: Array<{ path: string; at: number; there: boolean }> }>(RECENT, { downloads: from !== "opened", opened: from !== "downloads", limit }, 40_000);
  const lines: string[] = [];
  if (from !== "opened") {
    const files = list(answer.files);
    lines.push(files.length ? `Newest in ${answer.down}\n${table(["ARRIVED", "SIZE", "NAME", "FROM"], files.map((file) => [`${stamp(file.at)}`, file.folder ? "folder" : bytes(file.size), basename(file.path), zoneSource(file.zone)]))}` : `${answer.down} is empty.`);
  }
  if (from !== "downloads") {
    const seen = new Set<string>();
    const opened = list(answer.opened).filter((row) => !seen.has(row.path.toLowerCase()) && seen.add(row.path.toLowerCase())).slice(0, limit);
    lines.push(opened.length ? `Opened lately by the user\n${table(["WHEN", "PATH"], opened.map((row) => [ago(row.at), `${row.path}${row.there ? "" : "   (gone or moved)"}`]))}` : "Windows keeps no list of recently opened files here.");
  }
  return { text: lines.join("\n\n") };
}
