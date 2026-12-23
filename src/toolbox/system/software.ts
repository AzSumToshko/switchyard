// Programs on this computer: what is installed (Windows' own list), what winget offers, where a
// command comes from, and installing, upgrading and removing through winget. A change runs in the
// background: the call waits for it as long as asked, and the job can be asked about afterwards.
import { lstatSync } from "node:fs";
import { extname, join } from "node:path";
import { killTree } from "../../procs";
import { ToolError, type Caller, type ToolResult } from "../outputs";
import { freshPath } from "./env";
import { bytes, clamp, count, cut, duration, limited, table } from "./format";
import { cli, decode, list, program, realProgram, type CliResult, type Shell } from "./ps";

const ACCEPT = ["--accept-source-agreements", "--disable-interactivity"];

function winget(): string {
  const path = program("winget");
  if (!path) throw new ToolError('winget is not on this computer. It comes with "App Installer" from the Microsoft Store.');
  return path;
}

/** Asks winget something. No answer is said as such, so it is never taken for "nothing found". */
async function ask(...args: string[]): Promise<CliResult> {
  const result = await cli([winget(), ...args, ...ACCEPT], { timeoutMs: 85_000 });
  if (result.timedOut) throw new ToolError("winget did not answer within a minute and a half.");
  if (result.code === null) throw new ToolError(`winget could not be started: ${cut(result.err, 200)}`);
  return result;
}

// ---- reading winget ----

/** How many columns a character takes in a console: East Asian wide characters take two, combining marks none. */
const charWidth = (char: string): number => {
  const code = char.codePointAt(0)!;
  if (code >= 0x300 && code <= 0x36f) return 0;
  return (code >= 0x1100 && code <= 0x115f) || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe6f) || (code >= 0xff00 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6) || (code >= 0x1f300 && code <= 0x1faff) ? 2 : 1;
};

/** The part of a line between two columns, counted as the console counts them. */
function columns(line: string, from: number, to: number): string {
  let at = 0;
  let out = "";
  for (const char of line) {
    if (at >= to) break;
    if (at >= from) out += char;
    at += charWidth(char);
  }
  return out.trim();
}

/** What a console would still show: progress bars and spinners write over themselves with a bare return. */
export const settled = (text: string): string[] => text.replace(/\r\n/g, "\n").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split("\n").map((line) => (line.includes("\r") ? line.split("\r").filter((part) => part.trim()).at(-1) ?? "" : line).trimEnd());

export interface Package { name: string; id: string; version: string; available?: string; source?: string }

/**
 * winget's table: a line of names, a line of dashes, rows. Columns start where their names do, in
 * whatever language they are, and come in a fixed order: name, id, version, then "available" or
 * "match" when there is one, then source.
 */
export function parseWinget(text: string, kind: "list" | "search" | "upgrade"): Package[] {
  const lines = settled(text);
  const rule = lines.findIndex((line) => /^-{10,}$/.test(line.trim()));
  if (rule < 1) return [];
  const head = lines[rule - 1]!;
  const starts: number[] = [];
  let at = 0;
  let previous = " ";
  let gap = 2;
  for (const char of head) {
    if (char !== " " && (previous === " " && (gap >= 1))) starts.push(at);
    gap = char === " " ? gap + 1 : 0;
    previous = char;
    at += charWidth(char);
  }
  const out: Package[] = [];
  for (const line of lines.slice(rule + 1)) {
    if (!line.trim()) break;
    const cells = starts.map((start, index) => columns(line, start, starts[index + 1] ?? Infinity));
    // "57 upgrades available." and the like come right after the rows.
    if (!cells[1] || !cells[2]) continue;
    const extra = cells.slice(3);
    const source = extra.find((cell) => cell === "winget" || cell === "msstore");
    out.push({ name: cells[0]!, id: cells[1], version: cells[2], ...(kind !== "search" && extra[0] && extra[0] !== source ? { available: extra[0] } : {}), ...(source ? { source } : {}) });
  }
  return out;
}

/** `winget show`: its "Name: value" lines, without the long release notes. */
export function parseShow(text: string): { name?: string; id?: string; fields: Array<[string, string]>; description?: string } {
  const lines = settled(text);
  const top = lines.map((line) => /^\S.*?\s(.+?) \[([^\]]+)\]$/.exec(line)).find(Boolean);
  const fields: Array<[string, string]> = [];
  let description = "";
  let inside = "";
  for (const line of lines) {
    const field = /^(\s{0,2})([A-Z][^:]{1,40}):(?:\s+(.*))?$/.exec(line);
    if (field && !(field[1] && inside === "Release Notes")) {
      if (!field[1]) inside = field[2]!;
      if (field[3]) fields.push([field[2]!, field[3]]);
    } else if (inside === "Description" && line.trim()) description += `${line.trim()} `;
  }
  return { name: top?.[1], id: top?.[2], fields, ...(description ? { description: description.trim() } : {}) };
}

const said = (text: string, max = 8) => settled(text).filter((line) => line.trim() && !/^[\s\-\\|/█▒▏▎▍▌▋▊▉]+(?:\s*[\d.,]+\s*(?:%|[KMG]?B.*))?$/.test(line)).slice(-max).join("\n");

// ---- installed programs, from the registry ----

interface Installed { name: string; version?: string; publisher?: string; date?: string; sizeKb?: number; folder?: string; scope: string }

const UNINSTALL = `param($a)
$seen=@{}
@(foreach($r in @(@('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall','computer'),@('HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall','computer'),@('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall','user'))){
  foreach($k in Get-ChildItem $r[0] -ErrorAction SilentlyContinue){
    $n=$k.GetValue('DisplayName'); if(-not $n -or $k.GetValue('SystemComponent') -eq 1 -or $k.GetValue('ParentKeyName')){ continue }
    $v=[string]$k.GetValue('DisplayVersion'); $key="$n|$v"; if($seen[$key]){ continue }; $seen[$key]=1
    @{ name=[string]$n; version=$v; publisher=[string]$k.GetValue('Publisher'); date=[string]$k.GetValue('InstallDate'); sizeKb=$k.GetValue('EstimatedSize'); folder=[string]$k.GetValue('InstallLocation'); scope=$r[1] } } })`;

// ---- which program a command starts ----

export async function whereIs(shell: Shell, name: string): Promise<ToolResult> {
  if (!/^[\w.+@-]+$/.test(name)) throw new ToolError("Give the command's bare name, for example \"node\".");
  const folders = await freshPath(shell);
  const endings = extname(name) ? [""] : (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").map((ext) => ext.toLowerCase());
  const hits: string[] = [];
  for (const folder of folders) for (const ending of endings) {
    const path = join(folder.replace(/^"|"$/g, ""), `${name}${ending}`);
    if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === false && !hits.some((hit) => hit.toLowerCase() === path.toLowerCase())) hits.push(path);
  }
  if (!hits.length) return { text: `No command "${name}" is on the PATH. software { action: "search", query: "${name}" } looks for something to install.` };
  let version = "";
  // Only a program is asked for its version, with a flag that nothing takes for an order. One from the Store's folder may only be a link to the Store.
  if (/\.(?:exe|cmd|bat)$/i.test(hits[0]!)) {
    const command = /\.(?:cmd|bat)$/i.test(hits[0]!) ? ["cmd", "/d", "/c", hits[0]!, "--version"] : [realProgram(hits[0]!), "--version"];
    const known = /^(?:node|npm|npx|pnpm|yarn|bun|bunx|deno|python\d*|pip\d*|uv|git|gh|docker|go|rustc|cargo|rustup|dotnet|java|javac|ruby|php|composer|cmake|ninja|gcc|clang|code|cursor|zed|claude|codex|wsl|winget|kubectl|helm|terraform|aws|az|gcloud|tailscale|ffmpeg|rg|fd|jq|curl|ssh|psql|sqlite3|pwsh|adb|flutter|dart|swift|make|node-gyp|tsc|eslint|vite|wrangler|vercel|supabase|stripe)(?:\.\w+)?$/i.test(name);
    if (known) {
      const answer = await cli(command, { timeoutMs: 8000 });
      version = cut(settled(answer.out || answer.err).find((line) => /\d/.test(line)), 120);
    }
    if (!version) version = await shell.run<string>("param($a) $v=(Get-Item -LiteralPath $a.path).VersionInfo; if($v.ProductVersion){ \"$($v.ProductName) $($v.ProductVersion)\" }", { path: hits[0]! }).catch(() => "");
  }
  const stale = program(name) ? "" : "\nSwitchyard started before this was put on the PATH: use the whole path until it is restarted.";
  return { text: `${name}: ${hits[0]}${version ? `\nVersion: ${version}` : ""}${hits.length > 1 ? `\nAlso on the PATH, later: ${hits.slice(1).join("; ")}` : ""}${stale}` };
}

// ---- changes, as jobs ----

interface Job {
  id: string;
  owner: string;
  action: "install" | "upgrade" | "uninstall";
  what: string;
  startedAt: number;
  endedAt?: number;
  output: string;
  state: "running" | "done" | "failed" | "cancelled";
  code?: number | null;
  child: ReturnType<typeof Bun.spawn>;
  ended: Promise<void>;
}

/** Past this point the installer itself is at work, and stopping it would leave half a program. */
const installing = (job: Job) => job.action === "uninstall" || /Starting package|Successfully verified/i.test(job.output);

/** What the job is doing now, for someone waiting on it. */
const phase = (job: Job) => (/Starting package/i.test(job.output) ? "the installer is running" : /Successfully verified/i.test(job.output) ? "downloaded and checked" : /Downloading/i.test(job.output) ? "downloading" : "getting ready");

export class Jobs {
  private jobs = new Map<string, Job>();
  private seq = 0;

  start(caller: Caller, action: Job["action"], what: string, command: string[]): Job {
    const twin = [...this.jobs.values()].find((job) => job.state === "running" && job.what.toLowerCase() === what.toLowerCase());
    if (twin) throw new ToolError(twin.owner === caller.key ? `${what} is being worked on already: software { action: "job", id: "${twin.id}" } waits for it.` : `Another agent is changing ${what} right now. Try again when it is done.`);
    // Not tied to the daemon's life like other helpers: an installer cut off halfway is worse than one that finishes alone.
    const child = Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true });
    const job: Job = { id: `pkg${++this.seq}`, owner: caller.key, action, what, startedAt: Date.now(), output: "", state: "running", child, ended: Promise.resolve() };
    const take = async (stream: unknown) => {
      for await (const chunk of stream as AsyncIterable<Uint8Array>) job.output = (job.output + decode(chunk)).slice(-60_000);
    };
    job.ended = Promise.all([take(child.stdout).catch(() => {}), take(child.stderr).catch(() => {}), child.exited]).then(([, , code]) => {
      job.code = code;
      job.endedAt = Date.now();
      if (job.state === "running") job.state = code === 0 ? "done" : "failed";
    });
    this.jobs.set(job.id, job);
    // Old ones go: the last twenty are plenty to ask about.
    for (const old of [...this.jobs.values()].filter((entry) => entry.state !== "running").slice(0, -20)) this.jobs.delete(old.id);
    return job;
  }

  mine(caller: Caller, id?: string): Job {
    const mine = [...this.jobs.values()].filter((job) => job.owner === caller.key);
    const job = id ? mine.find((entry) => entry.id === id) : mine.at(-1);
    if (!job) throw new ToolError(id ? `You have no installation with the id ${id}.` : "You have not installed, upgraded or removed anything.");
    return job;
  }

  async wait(job: Job, seconds: number): Promise<void> {
    if (job.state === "running" && seconds > 0) await Promise.race([job.ended, Bun.sleep(seconds * 1000)]);
  }

  /** Stops a job that has not begun changing the computer. False when it is too late for that. */
  cancel(job: Job): boolean {
    if (job.state !== "running") return true;
    if (installing(job)) return false;
    job.state = "cancelled";
    killTree(job.child.pid);
    return true;
  }

  /** For a task that ended, the kill switch, and the daemon stopping. Returns the jobs left to finish. */
  cancelAll(owner?: string): string[] {
    return [...this.jobs.values()].filter((job) => job.state === "running" && (!owner || job.owner === owner)).filter((job) => !this.cancel(job)).map((job) => job.what);
  }

  running(): Array<{ id: string; action: string; what: string; since: number }> {
    return [...this.jobs.values()].filter((job) => job.state === "running").map((job) => ({ id: job.id, action: job.action, what: job.what, since: job.startedAt }));
  }
}

const DONE: Record<Job["action"], string> = { install: "Installed", upgrade: "Upgraded", uninstall: "Removed" };

export function tellJob(job: Job): ToolResult {
  const took = duration((job.endedAt ?? Date.now()) - job.startedAt);
  const tail = said(job.output);
  if (job.state === "running") return { text: `Still at it after ${took}: ${job.action} ${job.what} (${phase(job)}). It goes on in the background; software { action: "job", id: "${job.id}" } waits for it. If Windows asked the user for permission, it waits for their answer.${tail ? `\n${tail}` : ""}` };
  if (job.state === "done") return { text: `${DONE[job.action]} ${job.what} in ${took}.${tail ? `\n${tail}` : ""}${job.action === "install" ? '\nsoftware { action: "where", query: "<command>" } finds its command; programs already running do not see a changed PATH.' : ""}` };
  if (job.state === "cancelled") return { text: `The ${job.action} of ${job.what} was cancelled before it changed anything.`, isError: true };
  const code = job.code === null || job.code === undefined ? "?" : `0x${(job.code >>> 0).toString(16).toUpperCase()}`;
  return { text: `winget could not ${job.action} ${job.what} (code ${code}, after ${took}).${tail ? `\n${tail}` : ""}${/administrator|elevat|0x80073d28|0x8a150056/i.test(`${job.output} ${code}`) ? "\nIt needs administrator rights, which Switchyard does not have; ask the user to run it." : ""}`, isError: true };
}

// ---- the tools ----

export async function softwareRead(shell: Shell, jobs: Jobs, caller: Caller, args: { action: "list" | "search" | "info" | "upgrades" | "where" | "job"; query?: string; id?: string; limit?: number; wait_seconds?: number }): Promise<ToolResult> {
  const limit = clamp(args.limit, 30, 1, 300);
  const query = args.query?.trim() ?? "";
  if (args.action === "job") {
    const job = jobs.mine(caller, args.id);
    await jobs.wait(job, clamp(args.wait_seconds, 50, 0, 600));
    return tellJob(job);
  }
  if (args.action === "list") {
    const all = list(await shell.run<Installed[]>(UNINSTALL)).sort((a, b) => a.name.localeCompare(b.name));
    const hits = all.filter((entry) => !query || `${entry.name} ${entry.publisher}`.toLowerCase().includes(query.toLowerCase()));
    if (!hits.length) return { text: `None of the ${all.length} installed programs matches "${query}". Store apps and command-line tools without an installer are not in this list; action "where" finds a command.` };
    const { rows, more } = limited(hits, limit);
    const date = (raw?: string) => (/^\d{8}$/.test(raw ?? "") ? `${raw!.slice(0, 4)}-${raw!.slice(4, 6)}-${raw!.slice(6)}` : "");
    return { text: `${count(hits.length, "installed program")}${query ? ` matching "${query}"` : ""}\n${table(["NAME", "VERSION", "PUBLISHER", "INSTALLED", "SIZE", "FOR", "FOLDER"], rows.map((entry) => [cut(entry.name, 60), entry.version, cut(entry.publisher, 30), date(entry.date), entry.sizeKb ? bytes(entry.sizeKb * 1024) : "", entry.scope, rows.length <= 10 ? entry.folder : ""]))}${more}` };
  }
  if (args.action === "where") {
    if (!query) throw new ToolError("Give the command's name in query.");
    return whereIs(shell, query);
  }
  if (args.action === "upgrades") {
    const result = await ask("upgrade");
    const hits = parseWinget(result.out, "upgrade").filter((entry) => entry.available && (!query || `${entry.name} ${entry.id}`.toLowerCase().includes(query.toLowerCase())));
    if (!hits.length) return { text: query ? `winget has no newer version of anything matching "${query}".` : said(result.out) || "Everything winget knows is up to date." };
    const { rows, more } = limited(hits, limit);
    return { text: `${count(hits.length, "program")} can be upgraded\n${table(["NAME", "ID", "NOW", "NEWEST"], rows.map((entry) => [cut(entry.name, 50), entry.id, entry.version, entry.available]))}${more}` };
  }
  const wanted = (args.id ?? query).trim();
  if (!wanted || wanted.startsWith("-")) throw new ToolError(args.action === "info" ? "Give the package's id (action search finds it)." : "Say what to look for in query.");
  if (args.action === "search") {
    const result = await ask("search", "--query", wanted);
    const hits = parseWinget(result.out, "search");
    if (!hits.length) return { text: said(result.out || result.err) || `winget knows nothing called "${wanted}".` };
    const { rows, more } = limited(hits, limit);
    return { text: `${table(["NAME", "ID", "VERSION", "SOURCE"], rows.map((entry) => [cut(entry.name, 50), entry.id, entry.version, entry.source]))}${more}\nInstall one with software_change { action: "install", id: "…" }.` };
  }
  const result = await ask("show", "--id", wanted, "--exact");
  const about = parseShow(result.out);
  if (!about.id) return { text: said(result.out || result.err) || `winget has no package with the id "${wanted}".`, isError: true };
  const skip = /^(?:Release Notes|Copyright|Tags|Privacy|Author|Publisher Support|Purchase|Documentation|Description|Installer SHA256|Offline)/i;
  return { text: [`${about.name} [${about.id}]`, about.description ? cut(about.description, 400) : "", ...about.fields.filter(([name]) => !skip.test(name)).map(([name, value]) => `${name}: ${cut(value, 200)}`)].filter(Boolean).join("\n") };
}

export async function softwareChange(jobs: Jobs, caller: Caller, args: { action: "install" | "upgrade" | "uninstall" | "cancel"; id?: string; version?: string; scope?: "user" | "machine"; wait_seconds?: number }, notify: (title: string, body: string) => void): Promise<ToolResult> {
  if (args.action === "cancel") {
    const job = jobs.mine(caller, args.id);
    if (job.state !== "running") return tellJob(job);
    if (!jobs.cancel(job)) throw new ToolError(`The installer of ${job.what} is already at work; stopping it now could leave half a program. Wait for it with software { action: "job", id: "${job.id}" }.`);
    return { text: `Cancelled: ${job.action} ${job.what}. Nothing was changed.` };
  }
  const id = args.id?.trim();
  if (!id || id.startsWith("-")) throw new ToolError('Give the exact package id, as software { action: "search" } shows it (for example "BurntSushi.ripgrep.MSVC").');
  if (args.version?.startsWith("-")) throw new ToolError("That is not a version.");
  if (args.action !== "install" && /switchyard/i.test(id)) throw new ToolError("Switchyard runs you; it is not changed from here. The user updates or removes it themselves.");
  const command = [winget(), args.action, "--id", id, "--exact", "--silent", ...(args.version ? ["--version", args.version] : []), ...(args.scope && args.action !== "uninstall" ? ["--scope", args.scope] : []), ...(args.action === "uninstall" ? [] : ["--accept-package-agreements"]), ...ACCEPT];
  const job = jobs.start(caller, args.action, id, command);
  // An installer may make Windows ask for permission out of nowhere: the user should know whose it is.
  notify(`${caller.label}: ${args.action} ${id}`, "Started by an agent. If Windows asks for permission in the next minutes, this may be why.");
  await jobs.wait(job, clamp(args.wait_seconds, 90, 0, 600));
  return tellJob(job);
}
