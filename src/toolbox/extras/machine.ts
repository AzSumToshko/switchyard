// The machine profile: what this computer is and has, so an agent does not spend its first minutes
// finding out. Built by the daemon, kept in ~/.switchyard/machine-profile.json, made again once a
// day and when asked. The user's own notes (machine-notes.md) and the projects are read fresh every
// time, since those change in between.
import { lstatSync, readFileSync, statSync } from "node:fs";
import { cpus, homedir, hostname, release as osRelease, totalmem, userInfo } from "node:os";
import { join } from "node:path";
import { HOME } from "../../config";
import { guard, release } from "../../procguard";
import { projectRoot } from "../../roots";
import { readJson, writeJson, writeText } from "../../store";
import { TOOLS, run, whichAll } from "../../toolchain";
import type { Toolbox } from "../service";
import { ToolError } from "../outputs";
import { OFFICE_APPS, detectOffice, registeredProgram, type OfficeApp } from "./office";
import { existsSync, mkdirSync } from "../../files";

export const PROFILE_PATH = join(HOME, "machine-profile.json");
export const NOTES_PATH = join(HOME, "machine-notes.md");
export const DAY_MS = 86_400_000;
const MAX_NOTES = 20_000;

export interface Program {
  name: string;
  version?: string;
  path?: string;
}
export interface ScreenInfo {
  primary: boolean;
  /** Where it is on the desktop, and its size, in the coordinates programs see (after scaling). */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Real pixels, and how much Windows enlarges things on it. */
  pixels?: string;
  scale?: number;
}
export interface MachineProfile {
  at: number;
  os: { name: string; version: string; host: string; user: string; language?: string; timezone: string };
  hardware: { model?: string; laptop?: boolean; cpu: string; cores: number; memoryGb: number; gpus: string[]; disks: { drive: string; sizeGb: number; freeGb: number }[] };
  screens: ScreenInfo[];
  tools: Program[];
  sshHosts: { name: string; address?: string }[];
  browsers: (Program & { isDefault?: boolean })[];
  editors: Program[];
  office: string[];
}

/** What only Windows itself can answer, asked in one go. Every part stands alone, so one that fails leaves the others. */
const SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
$os = Get-CimInstance Win32_OperatingSystem
$pc = Get-CimInstance Win32_ComputerSystem
$display = (Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion').DisplayVersion
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class SyMode { [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct M { [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string name; public short a, b, size, extra; public int fields, x, y, o, f; public short c1, c2, c3, c4, c5; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string form; public short log; public int bits, width, height, flags, hz, i1, i2, i3, i4, i5, i6, i7, i8; } [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool EnumDisplaySettingsW(string d, int n, ref M m); public static int[] Size(string d) { M m = new M(); m.size = (short)Marshal.SizeOf(typeof(M)); return EnumDisplaySettingsW(d, -1, ref m) ? new[] { m.width, m.height } : new[] { 0, 0 }; } }'
$screens = @([System.Windows.Forms.Screen]::AllScreens | ForEach-Object { $s = [SyMode]::Size($_.DeviceName); @{ primary = $_.Primary; x = $_.Bounds.X; y = $_.Bounds.Y; width = $_.Bounds.Width; height = $_.Bounds.Height; realWidth = $s[0]; realHeight = $s[1] } })
$browsers = @('HKLM:\\SOFTWARE\\Clients\\StartMenuInternet', 'HKCU:\\SOFTWARE\\Clients\\StartMenuInternet' | ForEach-Object { Get-ChildItem $_ } | ForEach-Object { $path = [string](Get-ItemProperty "$($_.PSPath)\\shell\\open\\command").'(default)' -replace '^"([^"]+)".*$', '$1'; if ($path -and (Test-Path -LiteralPath $path)) { @{ name = [string](Get-ItemProperty $_.PSPath).'(default)'; path = $path; version = (Get-Item -LiteralPath $path).VersionInfo.ProductVersion } } })
@{
  os = [string]$os.Caption; version = [string]$os.Version; display = [string]$display; language = (Get-UICulture).Name
  model = ("$($pc.Manufacturer) $($pc.Model)").Trim(); laptop = [bool](Get-CimInstance Win32_Battery)
  gpus = @(Get-CimInstance Win32_VideoController | ForEach-Object { [string]$_.Name })
  disks = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { @{ drive = $_.DeviceID; size = [double]$_.Size; free = [double]$_.FreeSpace } })
  screens = $screens; browsers = $browsers
  defaultBrowser = [string](Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice').ProgId
} | ConvertTo-Json -Depth 5 -Compress
`;

async function askWindows(): Promise<any> {
  if (process.platform !== "win32") return {};
  // The script is given encoded: its quotes would not survive a command line.
  const child = Bun.spawn(["powershell", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(SCRIPT, "utf16le").toString("base64")], { stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true, timeout: 60_000 });
  guard(child.pid, "machine profile");
  const out = await new Response(child.stdout).text();
  await child.exited;
  release(child.pid);
  try {
    return JSON.parse(out);
  } catch {
    return {};
  }
}

/** Developer tools looked for on PATH, and how each says its version. */
const DEV: [name: string, command: string, args?: string[]][] = [
  ["git", "git"], ["bun", "bun"], ["node", "node"], ["npm", "npm"], ["pnpm", "pnpm"], ["python", "python"], ["uv", "uv"], ["Rust (cargo)", "cargo"], ["Go", "go", ["version"]],
  [".NET SDK", "dotnet"], ["Java", "java"], ["docker", "docker"], ["WSL", "wsl"], ["winget", "winget"], ["GitHub CLI", "gh"], ["tailscale", "tailscale", ["version"]], ["pwsh", "pwsh"], ["ffmpeg", "ffmpeg", ["-version"]], ["adb", "adb"], ["ssh", "ssh", ["-V"]],
];

/** The version a program names on its first line; what follows is often about something else (the compiler it was built with). */
export function versionIn(text: string): string | undefined {
  const first = text.replace(/\0/g, "").split(/\r?\n/).find((line) => line.trim()) ?? "";
  return first.match(/(?<![\w.])v?(\d+\.\d+(?:\.\d+)*)/)?.[1] ?? first.match(/\bversion\s+"?([\w.-]*\d[\w.-]*)/i)?.[1];
}

/** Where a command is. Programs from the Store are on PATH as links that look like missing files to most checks. */
function commandPath(command: string): string | undefined {
  const found = whichAll(command)[0];
  if (found || process.platform !== "win32") return found;
  const link = join(process.env.LOCALAPPDATA ?? "", "Microsoft", "WindowsApps", `${command}.exe`);
  try {
    lstatSync(link);
    return link;
  } catch {
    return undefined;
  }
}

async function devTools(): Promise<Program[]> {
  const wanted: [string, string, string[]][] = [
    ...DEV.map(([name, command, args]): [string, string, string[]] => [name, command, args ?? ["--version"]]),
    // The agents' own programs, from the list Switchyard keeps current.
    ...TOOLS.filter((tool) => tool.kind === "cli").map((tool): [string, string, string[]] => [tool.label, tool.id === "claude-code" ? "claude" : tool.id === "codex-cli" ? "codex" : "cursor-agent", ["--version"]]),
  ];
  const out: (Program | undefined)[] = new Array(wanted.length);
  let next = 0;
  // A few at a time: each is a program started, and the user is working on this computer.
  await Promise.all(Array.from({ length: 5 }, async () => {
    while (next < wanted.length) {
      const at = next++;
      const [name, command, args] = wanted[at]!;
      const path = commandPath(command);
      if (!path) continue;
      const result = await run([path, ...args], { timeoutMs: 10_000, maxOutput: 200_000 });
      const version = result.code === 0 ? versionIn(result.output) : undefined;
      // On PATH but not able to say its version: Windows' stand-in for Python that only opens the
      // Store, or .NET without its SDK. Not something an agent can use.
      if (result.code !== 0 && !result.timedOut) continue;
      out[at] = { name, version, path };
    }
  }));
  return out.filter((tool): tool is Program => tool !== undefined);
}

/** The names a user can ssh to. Only names and addresses: no users, no keys. */
export function sshHosts(text: string): { name: string; address?: string }[] {
  // A host may have several blocks; ssh puts them together, and the first address given counts.
  const hosts = new Map<string, { name: string; address?: string }>();
  let current: { name: string; address?: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const [, key, value] = line.match(/^\s*(\w+)(?:\s+|\s*=\s*)(.+?)\s*$/) ?? [];
    if (!key || !value) continue;
    if (/^host$/i.test(key)) {
      current = value.split(/\s+/).filter((name) => !/[*?!]/.test(name)).map((name) => hosts.get(name) ?? { name });
      for (const host of current) hosts.set(host.name, host);
    } else if (/^match$/i.test(key)) current = [];
    else if (/^hostname$/i.test(key)) for (const host of current) host.address ??= value;
  }
  return [...hosts.values()];
}

async function editors(): Promise<Program[]> {
  const local = process.env.LOCALAPPDATA ?? "";
  const programs = process.env.ProgramFiles ?? "";
  const places: [string, string[], string][] = [
    ["Zed", [join(local, "Programs", "Zed", "Zed.exe"), join(local, "Zed", "Zed.exe")], "zed"],
    ["VS Code", [join(local, "Programs", "Microsoft VS Code", "Code.exe"), join(programs, "Microsoft VS Code", "Code.exe")], "code"],
    ["Cursor", [join(local, "Programs", "cursor", "Cursor.exe"), join(programs, "cursor", "Cursor.exe")], "cursor"],
  ];
  const found = places.flatMap(([name, paths, command]): Program[] => {
    const path = paths.find((one) => existsSync(one)) ?? whichAll(command)[0];
    return path ? [{ name, path }] : [];
  });
  const notepad = await registeredProgram("notepad++.exe");
  return notepad ? [...found, { name: "Notepad++", path: notepad }] : found;
}

const list = (value: unknown): any[] => (Array.isArray(value) ? value : value ? [value] : []);
const gb = (bytes: unknown) => Math.round(Number(bytes) / 1_073_741_824);

export async function buildProfile(): Promise<MachineProfile> {
  const [windows, tools, office, found] = await Promise.all([askWindows(), devTools(), detectOffice(), editors()]);
  let ssh = "";
  try {
    ssh = readFileSync(join(homedir(), ".ssh", "config"), "utf8");
  } catch {
    // none
  }
  const seen = new Set<string>();
  const byDefault = String(windows.defaultBrowser ?? "").toLowerCase();
  const defaultIs = (path: string) => (/chrome/.test(byDefault) ? /\\chrome\.exe$/i : /edge/.test(byDefault) ? /msedge\.exe$/i : /firefox/.test(byDefault) ? /firefox\.exe$/i : /brave/.test(byDefault) ? /brave\.exe$/i : /^$/).test(path);
  return {
    at: Date.now(),
    os: { name: String(windows.os || process.platform).replace(/^Microsoft /, "").replace(/^Майкрософт /, ""), version: [windows.display, windows.version || osRelease()].filter(Boolean).join(", "), host: hostname(), user: userInfo().username, language: windows.language, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone },
    hardware: {
      model: windows.model || undefined, laptop: typeof windows.laptop === "boolean" ? windows.laptop : undefined,
      cpu: cpus()[0]?.model.trim() ?? "unknown", cores: cpus().length, memoryGb: gb(totalmem()),
      gpus: list(windows.gpus), disks: list(windows.disks).map((disk) => ({ drive: disk.drive, sizeGb: gb(disk.size), freeGb: gb(disk.free) })),
    },
    screens: list(windows.screens).map((screen) => ({
      primary: screen.primary === true, x: screen.x, y: screen.y, width: screen.width, height: screen.height,
      ...(screen.realWidth ? { pixels: `${screen.realWidth}x${screen.realHeight}`, scale: Math.round((screen.realWidth / screen.width) * 100) } : {}),
    })),
    tools,
    sshHosts: sshHosts(ssh),
    browsers: list(windows.browsers).filter((browser) => !/iexplore\.exe$/i.test(browser.path) && !seen.has(browser.path.toLowerCase()) && seen.add(browser.path.toLowerCase())).map((browser) => ({ name: browser.name, version: browser.version, path: browser.path, ...(defaultIs(browser.path) ? { isDefault: true } : {}) })),
    editors: found,
    office: (Object.keys(office) as OfficeApp[]).map((app) => OFFICE_APPS[app].label),
  };
}

/** The profile as an agent reads it. */
export function profileText(profile: MachineProfile, projects: { name: string; path: string }[], notes: string, now = Date.now()): string {
  const { os, hardware } = profile;
  const hours = Math.floor((now - profile.at) / 3_600_000);
  const program = (one: Program & { isDefault?: boolean }) => `${one.name}${one.version ? ` ${one.version}` : ""}${one.isDefault ? " (default)" : ""}`;
  return [
    "# This computer",
    ...(notes.trim() ? ["", "## The user's notes", notes.trim()] : []),
    "",
    "## System",
    `- ${os.name} (${os.version}), computer ${os.host}, user ${os.user}${os.language ? `, language ${os.language}` : ""}, time zone ${os.timezone}`,
    `- ${[hardware.model, hardware.laptop ? "a laptop" : ""].filter(Boolean).join(", ") || "Hardware"}: ${hardware.cpu}, ${hardware.cores} threads, ${hardware.memoryGb} GB memory${hardware.gpus.length ? `, ${hardware.gpus.join(" and ")}` : ""}`,
    ...(hardware.disks.length ? [`- Disks: ${hardware.disks.map((disk) => `${disk.drive} ${disk.freeGb} of ${disk.sizeGb} GB free`).join("; ")}`] : []),
    ...(profile.screens.length ? ["", "## Screens (desktop coordinates)", ...[...profile.screens].sort((a, b) => Number(b.primary) - Number(a.primary) || a.x - b.x).map((screen) => `- ${screen.primary ? "Primary" : "Other"}: ${screen.width}x${screen.height} at ${screen.x},${screen.y}${screen.pixels && screen.scale !== 100 ? ` (${screen.pixels} pixels at ${screen.scale}%)` : ""}`)] : []),
    ...(profile.tools.length ? ["", "## Developer tools on PATH", ...profile.tools.map((tool) => `- ${program(tool)}: ${tool.path}`)] : []),
    ...(profile.sshHosts.length ? ["", "## ssh hosts (~/.ssh/config)", ...profile.sshHosts.map((host) => `- ${host.name}${host.address ? ` (${host.address})` : ""}`)] : []),
    ...(projects.length ? ["", "## Projects Switchyard knows", ...projects.map((project) => `- ${project.name}: ${project.path}`)] : []),
    "",
    "## Programs",
    `- Browsers: ${profile.browsers.map(program).join(", ") || "none found"}`,
    `- Editors: ${profile.editors.map((editor) => `${editor.name} (${editor.path})`).join(", ") || "none found"}`,
    `- Office: ${profile.office.join(", ") || "none"}${profile.office.length ? " (tools excel, word, outlook, powerpoint)" : ""}`,
    "",
    `Looked up ${hours < 1 ? "within the last hour" : hours === 1 ? "an hour ago" : `${hours} hours ago`}; machine_profile with refresh looks again.`,
  ].join("\n");
}

export class Machine {
  private profile: MachineProfile | undefined = readJson<MachineProfile | undefined>(PROFILE_PATH, undefined);
  private building: Promise<MachineProfile> | undefined;
  private timer: ReturnType<typeof setInterval>;

  constructor(private readonly box: Toolbox, private readonly build: () => Promise<MachineProfile> = buildProfile) {
    // Looked at every hour rather than once a day: a computer that sleeps would keep missing the day's one time.
    this.timer = setInterval(() => {
      if (this.age() > DAY_MS) void this.refresh().catch(() => {});
    }, 3_600_000);
    this.timer.unref?.();
    box.onShutdown(() => clearInterval(this.timer));
  }

  age(now = Date.now()): number {
    return this.profile ? now - this.profile.at : Infinity;
  }

  /** Looks everything up again. Asked twice at once, it looks once. */
  refresh(): Promise<MachineProfile> {
    return (this.building ??= this.build().then((built) => {
      this.profile = built;
      try {
        writeJson(PROFILE_PATH, built, { pretty: true });
      } catch (err) {
        this.box.hooks.log(`machine profile not kept: ${(err as Error).message}`);
      }
      return built;
    }).finally(() => (this.building = undefined)));
  }

  /** The profile as it is known. An old one is answered at once and made again behind it; only the very first waits. */
  async get(): Promise<MachineProfile> {
    if (!this.profile) return this.refresh();
    if (this.age() > DAY_MS) void this.refresh().catch(() => {});
    return this.profile;
  }

  /** The projects with a profile, then those of recent tasks. */
  projects(): { name: string; path: string }[] {
    const out = new Map<string, { name: string; path: string }>();
    const add = (path: string, name?: string) => {
      const key = path.toLowerCase();
      if (!out.has(key) && existsSync(path)) out.set(key, { name: name || path.split(/[\\/]/).filter(Boolean).at(-1) || path, path });
    };
    for (const project of this.box.hub.getProjects()) add(project.path, project.name);
    for (const task of this.box.hub.list().slice(-200)) add(projectRoot(task.projectRoot ?? task.worktree?.repo ?? task.cwd));
    return [...out.values()].slice(0, 40);
  }

  notes(): string {
    try {
      return statSync(NOTES_PATH).size > MAX_NOTES * 4 ? readFileSync(NOTES_PATH, "utf8").slice(0, MAX_NOTES) : readFileSync(NOTES_PATH, "utf8");
    } catch {
      return "";
    }
  }

  saveNotes(text: unknown): string {
    if (typeof text !== "string") throw new ToolError("Send the notes as text.");
    if (text.length > MAX_NOTES) throw new ToolError(`The notes are ${text.length} characters; at most ${MAX_NOTES} are kept, since every agent that asks reads them.`);
    mkdirSync(HOME, { recursive: true });
    writeText(NOTES_PATH, text);
    return text;
  }

  async text(refresh = false): Promise<string> {
    return profileText(refresh ? await this.refresh() : await this.get(), this.projects(), this.notes());
  }

  view(): { at: number | null; ageMs: number | null; refreshing: boolean; notes: boolean } {
    return { at: this.profile?.at ?? null, ageMs: this.profile ? this.age() : null, refreshing: this.building !== undefined, notes: this.notes().trim().length > 0 };
  }
}

export const machine = (box: Toolbox): Machine => box.service("extras-machine", () => new Machine(box));
