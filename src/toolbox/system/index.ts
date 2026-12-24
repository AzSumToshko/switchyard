// The "system" part of the toolbox: the computer itself, in short answers. Processes and ports,
// what is installed, the user's variables, services, WSL and Docker, the network, files and the
// Recycle Bin.
//
// Looking and changing are separate tools (software and software_change), because the risk is set
// per tool: the user can let agents look and still be asked before anything changes, and the kill
// switch leaves the looking ones working.
import { z } from "zod";
import type { Caller } from "../outputs";
import type { Toolbox } from "../service";
import type { ToolArea, ToolDef } from "../tooldef";
import { dockerControl, dockerRead, dockerRemove, dockerUp, wslRead, wslRun } from "./containers";
import { envChange, envRead } from "./env";
import { fileSearch, recentFiles } from "./files";
import { cpuLoad, sysInfo } from "./info";
import { networkChange, networkRead, tailscale, wifiNow } from "./network";
import { devPorts, ports, procFind, procKill } from "./processes";
import { Shell } from "./ps";
import { servicesChange, servicesRead } from "./services";
import { Jobs, softwareChange, softwareRead } from "./software";
import { trash, trashList, trashRestore } from "./trash";

/** What the app shows of the computer. */
export interface Summary {
  at: number;
  cpu: number;
  memory: { used: number; total: number };
  ports: Array<{ port: number; pid: number; name: string }>;
  /** The engine's version, false when it is installed and not running, null when there is no Docker. */
  docker: string | false | null;
  wifi: { ssid: string; signal?: number } | null;
  tailscale: { state: string; address?: string; online: number; devices: number } | null;
}

const FRESH_MS = 30_000;

export class SystemService {
  readonly shell = new Shell();
  readonly jobs = new Jobs();
  private running = new Set<{ owner: string; stop: AbortController }>();
  private summary: Summary | undefined;
  private refreshing: Promise<Summary> | undefined;
  private closed = false;

  /** Runs something that changes the computer so that the task ending, or the kill switch, can stop it. */
  async stoppable<T>(caller: Caller, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const entry = { owner: caller.key, stop: new AbortController() };
    this.running.add(entry);
    try {
      return await work(entry.stop.signal);
    } finally {
      this.running.delete(entry);
    }
  }

  /** Stops one caller's work, or everyone's. Returns what is past stopping and goes on by itself. */
  stop(owner?: string): string[] {
    for (const entry of this.running) if (!owner || entry.owner === owner) entry.stop.abort();
    return this.jobs.cancelAll(owner);
  }

  async refresh(): Promise<Summary> {
    this.refreshing ??= (async () => {
      const os = await import("node:os");
      const [cpu, dev, docker, wifi, net] = await Promise.all([cpuLoad(300), devPorts().catch(() => []), Bun.which("docker") ? dockerUp(8000).then((version) => version ?? (false as const)).catch(() => false as const) : null, wifiNow().catch(() => []), tailscale().catch(() => undefined)]);
      const on = wifi.find((entry) => entry.ssid);
      const peers = Object.values(net?.Peer ?? {});
      this.summary = {
        at: Date.now(), cpu: Math.round(cpu), memory: { used: os.totalmem() - os.freemem(), total: os.totalmem() }, ports: dev, docker,
        wifi: on ? { ssid: on.ssid!, signal: on.signal } : null,
        tailscale: net ? { state: net.BackendState, address: net.Self?.TailscaleIPs?.[0], online: peers.filter((peer) => peer.Online).length, devices: peers.length } : null,
      };
      return this.summary;
    })().finally(() => (this.refreshing = undefined));
    return this.refreshing;
  }

  /** The last summary, at once. A stale one is renewed behind it, so the app's next look has it. */
  peek(): Summary | null {
    if (!this.closed && process.platform === "win32" && (!this.summary || Date.now() - this.summary.at > FRESH_MS)) void this.refresh().catch(() => {});
    return this.summary ?? null;
  }

  async fresh(): Promise<Summary> {
    return this.summary && Date.now() - this.summary.at < 5000 ? this.summary : this.refresh();
  }

  close(): void {
    this.closed = true;
    this.stop();
    this.shell.close();
  }
}

const of = (box: Toolbox) => box.service("system", () => new SystemService());

const limit = (what: string) => z.number().int().optional().describe(`How many to show (default ${what}).`);
const wait = (seconds: number) => z.number().optional().describe(`How long to wait for it (default ${seconds}, at most 600). It goes on in the background after that.`);

// env with reveal hands a secret to the agent, so it asks first. Looking up packages online or
// asking the network about a host reaches outside, so it waits while the kill switch is on.
// wsl_run runs commands as a shell does and follows what the user set for the agent's own shell.
const tools: ToolDef[] = [
  {
    name: "sys_info", risk: "observe", group: "system", title: "About this computer",
    description: "How this computer is doing, in a dozen lines: Windows version and uptime, processor and its load, memory, graphics cards and their memory, free disk space, battery and power plan, screens, who is signed in, whether the screen is locked. Use it instead of a string of Get-CimInstance calls.",
    schema: {}, maxSeconds: 60, run: (box) => sysInfo(of(box).shell),
  },
  {
    name: "proc_find", risk: "observe", group: "system", title: "Find processes",
    description: "Find running processes by name, pid, port, window title or command line, with memory, processor use, start time, owner and parent. Without anything to look for: the largest ones. tree shows what started a process and what it started. proc_kill ends one.",
    schema: {
      name: z.string().optional().describe('Part of the program\'s name, or with wildcards: "node", "chrome*.exe".'),
      pid: z.number().int().optional(),
      port: z.number().int().optional().describe("The process that listens on this port."),
      title: z.string().optional().describe("Part of its window's title."),
      command: z.string().optional().describe('Part of its command line, e.g. "vite" or a project folder.'),
      tree: z.boolean().optional().describe("Also show parents and children (of the first three found)."),
      sort: z.enum(["memory", "cpu", "started"]).optional().describe("Default memory."),
      limit: limit("15"),
    },
    maxSeconds: 90, run: (box, _caller, args) => procFind(of(box).shell, args),
  },
  {
    name: "proc_kill", risk: "system", group: "system", title: "End a process",
    description: "End a process and what it started, by pid or by the port it listens on; the answer names exactly what ended. Windows' own processes, Switchyard, running agents (you too) and servers other agents started are refused. For what you started with serve_start use serve_stop.",
    schema: {
      pid: z.union([z.number().int(), z.array(z.number().int())]).optional().describe("One pid, or several."),
      port: z.number().int().optional().describe("End whatever listens on this TCP port."),
      tree: z.boolean().optional().describe("false: only the process itself, not what it started."),
      force: z.boolean().optional().describe("Needed for the Windows desktop (explorer.exe) only."),
    },
    maxSeconds: 90, run: (box, caller, args) => procKill(box, of(box).shell, caller, args),
  },
  {
    name: "ports", risk: "observe", group: "system", title: "Who listens on which port",
    description: 'Which program holds a port, and what else listens: port, process, command line, and whether only this computer or the network can reach it. "Who holds 3000": { port: 3000 }. To free a port: proc_kill { port }.',
    schema: {
      port: z.number().int().optional().describe("Only this port (TCP and UDP)."),
      proto: z.enum(["tcp", "udp"]).optional().describe("Default tcp, or both when a port is given."),
      name: z.string().optional().describe("Only programs with this in their name or command line."),
      all: z.boolean().optional().describe("Windows' own ports too."),
      limit: limit("40"),
    },
    maxSeconds: 60, run: (box, _caller, args) => ports(of(box).shell, args),
  },
  {
    name: "software", risk: "observe", reachesOut: (args) => ["search", "info", "upgrades"].includes(String(args.action)), group: "system", title: "Look up software",
    description: "What is installed and what could be. list: installed programs. where: which file a command runs, and its version. search and info: packages winget offers. upgrades: what has a newer version. job: wait for an installation you started. software_change installs, upgrades and removes.",
    schema: {
      action: z.enum(["list", "where", "search", "info", "upgrades", "job"]),
      query: z.string().optional().describe("list, search, upgrades: part of a name. where: the command, e.g. \"node\"."),
      id: z.string().optional().describe("info: the exact package id. job: the job's id (default: your last)."),
      wait_seconds: wait(50),
      limit: limit("30"),
    },
    maxSeconds: 620, run: (box, caller, args) => softwareRead(of(box).shell, of(box).jobs, caller, args),
  },
  {
    name: "software_change", risk: "system", group: "system", title: "Install, upgrade or remove software",
    description: "Install, upgrade or uninstall a program with winget, silently, by its exact package id (software { action: \"search\" } finds it). Long ones go on in the background and are waited for with software { action: \"job\" }. The user is told, since Windows may ask them for permission. An installation still downloading is cancelled when your task ends.",
    schema: {
      action: z.enum(["install", "upgrade", "uninstall", "cancel"]),
      id: z.string().optional().describe('The exact package id, e.g. "BurntSushi.ripgrep.MSVC". cancel: the job\'s id.'),
      version: z.string().optional().describe("A version other than the newest."),
      scope: z.enum(["user", "machine"]).optional().describe("user needs no administrator, where the package offers it."),
      wait_seconds: wait(90),
    },
    maxSeconds: 620, run: (box, caller, args) => softwareChange(of(box).jobs, caller, args, box.hooks.notify),
  },
  {
    name: "env", risk: "outward", riskFor: (args) => (args.reveal ? "outward" : "observe"), group: "system", title: "Read environment variables",
    description: "The user's own environment variables as Windows keeps them (what programs started from now on get). list, get one, or path: PATH entry by entry, with folders that do not exist marked. Values that look like secrets are hidden unless you ask with reveal. env_change changes them.",
    schema: {
      action: z.enum(["list", "get", "path"]).optional().describe("Default list, or get when a name is given."),
      name: z.string().optional(),
      contains: z.string().optional().describe("list: only those with this in them."),
      reveal: z.boolean().optional().describe("get: show a value that looks like a secret."),
    },
    run: (box, _caller, args) => envRead(of(box).shell, args),
  },
  {
    name: "env_change", risk: "system", group: "system", title: "Change environment variables",
    description: "Set or remove one of the user's environment variables, or add a folder to or remove it from the user's PATH. Only the user's own, never the computer's. PATH is changed one entry at a time, and how it was is kept in a file. Do not put secrets in a value.",
    schema: {
      action: z.enum(["set", "unset", "path_add", "path_remove"]),
      name: z.string().optional().describe("set, unset: the variable."),
      value: z.string().optional().describe("set: its value; %NAME% parts are kept as references."),
      folder: z.string().optional().describe("path_add, path_remove: the folder's whole path."),
      first: z.boolean().optional().describe("path_add: put it before the user's other entries."),
    },
    run: (box, caller, args) => envChange(of(box).shell, caller, args),
  },
  {
    name: "services", risk: "observe", group: "system", title: "Look up services, scheduled tasks and startup programs",
    description: "What runs by itself on this computer: Windows services, scheduled tasks (with their last result and next run) and programs that start at sign-in. list or, for one by its exact name, status with what it runs. services_change starts, stops and switches them.",
    schema: {
      kind: z.enum(["service", "task", "startup"]).optional().describe("Default service."),
      action: z.enum(["list", "status"]).optional(),
      name: z.string().optional().describe("list: part of the name. status: the exact name."),
      running: z.boolean().optional().describe("true: only running ones. false: only stopped ones."),
      all: z.boolean().optional().describe("Stopped services and Windows' own scheduled tasks too."),
      limit: limit("40"),
    },
    maxSeconds: 90, run: (box, _caller, args) => servicesRead(of(box).shell, args),
  },
  {
    name: "services_change", risk: "system", group: "system", title: "Start, stop or switch a service, task or startup program",
    description: "Start, stop, restart, enable or disable a Windows service or a scheduled task, or switch a startup program on or off. Most services need an administrator: then nothing changes and you get the command the user can run. Services Windows cannot do without are refused.",
    schema: {
      kind: z.enum(["service", "task", "startup"]).optional().describe("Default service."),
      action: z.enum(["start", "stop", "restart", "enable", "disable"]).describe("startup programs: enable and disable only."),
      name: z.string().describe("The exact name, as services shows it."),
    },
    maxSeconds: 120, run: (box, _caller, args) => servicesChange(of(box).shell, args),
  },
  {
    name: "wsl", risk: "observe", group: "system", title: "Linux distributions (WSL)",
    description: "The Linux distributions of the Windows Subsystem for Linux on this computer: which there are, which run, which is the default. wsl_run runs a command in one.",
    schema: {}, maxSeconds: 60, run: () => wslRead(),
  },
  {
    name: "wsl_run", risk: "act", shellLike: true, asksFirst: true, group: "system", title: "Run a command in Linux (WSL)",
    description: "Run a shell command in a Linux distribution (sh -lc) and get its code and output, without quoting for two shells. Windows drives are under /mnt/c. Also stops one distribution, or shuts all of WSL down (refused while Docker lives in it, unless force).",
    schema: {
      action: z.enum(["run", "stop", "shutdown"]).optional().describe("Default run."),
      command: z.string().optional().describe("The command, as you would type it in Linux."),
      distro: z.string().optional().describe("Default: the default distribution."),
      user: z.string().optional(),
      folder: z.string().optional().describe("The folder to run it in; a Windows path works too."),
      timeout_seconds: z.number().optional().describe("Default 60, at most 600."),
      force: z.boolean().optional(),
    },
    maxSeconds: 620, run: (box, caller, args) => of(box).stoppable(caller, (signal) => wslRun({ ...args, action: args.action ?? "run" }, signal)),
  },
  {
    name: "docker", risk: "observe", group: "system", title: "Look at Docker",
    description: "Whether Docker runs, its containers with ports and health, images, compose projects, a container's logs, and what containers use. docker_control starts and stops, docker_remove removes.",
    schema: {
      action: z.enum(["status", "containers", "images", "projects", "logs", "stats"]).optional().describe("Default status: containers and projects together."),
      name: z.string().optional().describe("logs: the container. Otherwise only what has this in its name."),
      all: z.boolean().optional().describe("Stopped containers too."),
      lines: z.number().int().optional().describe("logs: how many of the last lines (default 60)."),
      since: z.string().optional().describe('logs: only since then, e.g. "10m".'),
      contains: z.string().optional().describe("logs: only lines with this in them."),
      limit: limit("40"),
    },
    maxSeconds: 60, run: (_box, _caller, args) => dockerRead(args),
  },
  {
    name: "docker_control", risk: "act", group: "system", title: "Start and stop in Docker",
    description: "Start, stop or restart a container or a whole compose project, bring a compose project up from its folder, or start Docker Desktop itself and wait until its engine answers.",
    schema: {
      action: z.enum(["start", "stop", "restart", "compose_up", "start_docker"]),
      name: z.string().optional().describe("The container."),
      project: z.string().optional().describe("Or the compose project."),
      folder: z.string().optional().describe("compose_up: the folder with the compose file."),
      timeout_seconds: z.number().optional().describe("Default 60; compose_up 300, start_docker 120."),
    },
    maxSeconds: 620, run: (box, caller, args) => of(box).stoppable(caller, (signal) => dockerControl(caller, args, signal)),
  },
  {
    name: "docker_remove", risk: "system", group: "system", title: "Remove from Docker",
    description: "Remove a container, an image, a volume (its data goes with it), a network, or a compose project's containers (its volumes stay); or the unnamed images nothing uses. This cannot be undone.",
    schema: {
      what: z.enum(["container", "image", "volume", "network", "project", "unused_images"]),
      name: z.string().optional(),
      force: z.boolean().optional().describe("A running container, or an image still in use, too."),
    },
    maxSeconds: 150, run: (box, caller, args) => of(box).stoppable(caller, (signal) => dockerRemove(args, signal)),
  },
  {
    name: "network", risk: "observe", reachesOut: (args) => ["dns", "ping", "trace", "port", "public_ip", "ensure_home"].includes(String(args.action)), group: "system", title: "Look at the network",
    description: 'Adapters and addresses (status), Wi-Fi with networks in range and saved ones, Tailscale devices, and questions: dns, ping, trace, port (is host:port open), public_ip. ensure_home says whether the homelab ("ssh home") can be reached and what is missing; network_change switches Wi-Fi for it.',
    schema: {
      action: z.enum(["status", "wifi", "tailscale", "dns", "ping", "trace", "port", "public_ip", "ensure_home"]).optional().describe("Default status."),
      host: z.string().optional().describe("dns, ping, trace, port: the name or address."),
      port: z.number().int().optional(),
      type: z.string().optional().describe("dns: A, AAAA, CNAME, MX, TXT, NS, SRV… Without it: what programs here resolve it to."),
      server: z.string().optional().describe("dns: ask this server."),
      count: z.number().int().optional().describe("ping: how many (4). trace: how many steps at most (24)."),
      all: z.boolean().optional().describe("status: adapters that are down too."),
    },
    maxSeconds: 90, run: (box, _caller, args) => networkRead(of(box).shell, args),
  },
  {
    name: "network_change", risk: "system", group: "system", title: "Switch Wi-Fi",
    description: "Connect to a Wi-Fi network this computer has saved, or ensure_home: switch to the homelab's network when \"ssh home\" cannot be reached otherwise (nothing changes when it can). The user's own connection drops for a moment. If it fails, the computer goes back to the network it was on.",
    schema: {
      action: z.enum(["wifi_connect", "ensure_home"]),
      profile: z.string().optional().describe("wifi_connect: the saved network's name."),
    },
    maxSeconds: 90, run: (box, _caller, args) => networkChange(of(box).shell, args),
  },
  {
    name: "file_search", risk: "observe", group: "system", title: "Find files on the computer",
    description: "Find files anywhere on the computer, not only in your project: by name (part of it, or with * and ?), extension, size, date, or words inside them. Uses Everything when it is installed, else the Windows Search index, else reads the folders for some seconds; the answer says which, and what that leaves out. Inside your project your own search tools are better.",
    schema: {
      name: z.string().optional().describe('Words in the name, or a pattern: "invoice", "*.config.ts".'),
      ext: z.string().optional().describe('One or more extensions: "pdf", "png,jpg".'),
      folder: z.string().optional().describe("Only below this folder (~ is the user's profile)."),
      content: z.string().optional().describe("Words inside the file."),
      min_size: z.string().optional().describe('"10mb".'),
      max_size: z.string().optional(),
      since: z.string().optional().describe('Changed since: "7d", "3h" or "2026-12-01".'),
      kind: z.enum(["file", "folder"]).optional(),
      sort: z.enum(["newest", "largest", "name"]).optional().describe("Default newest."),
      limit: limit("25"),
      engine: z.enum(["auto", "everything", "index", "walk"]).optional().describe("walk reads the folders themselves: slower, but nothing is missing from an index."),
    },
    maxSeconds: 90, run: (box, caller, args) => fileSearch(of(box).shell, caller, args),
  },
  {
    name: "recent_files", risk: "observe", group: "system", title: "Recent downloads and files",
    description: "The newest files in the user's Downloads folder, with sizes and the site each came from, and the files the user opened lately. For \"the file I just downloaded\" or \"the document I had open\".",
    schema: { from: z.enum(["downloads", "opened", "both"]).optional().describe("Default both."), limit: limit("15") },
    maxSeconds: 60, run: (box, _caller, args) => recentFiles(of(box).shell, args),
  },
  {
    name: "trash", risk: "system", group: "system", title: "Move files to the Recycle Bin",
    description: "Delete files or folders by moving them to the Recycle Bin. Use this instead of rm, del or Remove-Item for anything of the user's: it can be undone with trash_restore. Refuses drives, Windows' and programs' folders, the user's main folders, and anything too large for the bin.",
    schema: { paths: z.union([z.string(), z.array(z.string())]).describe("One path or several, relative to your working folder or absolute. No wildcards.") },
    maxSeconds: 300, run: (box, caller, args) => trash(of(box).shell, caller, args),
  },
  {
    name: "trash_list", risk: "observe", group: "system", title: "What is in the Recycle Bin",
    description: "What is in the user's Recycle Bin, newest first: where each thing was, its size, when it was deleted, and the id trash_restore takes.",
    schema: { contains: z.string().optional().describe("Only those with this in their old path."), limit: limit("25") },
    maxSeconds: 60, run: (box, _caller, args) => trashList(of(box).shell, args),
  },
  {
    name: "trash_restore", risk: "system", group: "system", title: "Put something back from the Recycle Bin",
    description: "Put a file or folder from the Recycle Bin back where it was, by its id from trash_list or by its old path (the newest one deleted from there). Never overwrites: refused when something is at that place again.",
    schema: { id: z.string().optional(), path: z.string().optional().describe("Where it was.") },
    maxSeconds: 60, run: (box, caller, args) => trashRestore(of(box).shell, caller, args),
  },
];

export const area: ToolArea = {
  name: "system",
  tools,
  init(box) {
    const left = (names: string[]) => names.length && box.hooks.log(`left to finish, their installers are at work: ${names.join(", ")}`);
    box.onTaskEnd((key) => left(of(box).stop(key)));
    box.onFreeze((frozen) => frozen && left(of(box).stop()));
    box.onShutdown(() => of(box).close());
  },
  view: (box) => ({ summary: of(box).peek(), installing: of(box).jobs.running() }),
  route(box, req) {
    if (req.path === "summary" && req.method === "GET") return of(box).fresh();
    return undefined;
  },
};
