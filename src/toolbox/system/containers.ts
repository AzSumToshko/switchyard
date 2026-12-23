// Linux on this computer: WSL's distributions, and Docker's containers, images and compose projects.
import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { ToolError, type Caller, type ToolResult } from "../outputs";
import { clamp, count, cut, limited, table } from "./format";
import { cli, program, type CliResult } from "./ps";

const EXTRA = { WSL_UTF8: "1" };
const failed = (result: CliResult, what: string): never => {
  throw new ToolError(result.timedOut ? `${what} took too long and was stopped.` : `${what} failed: ${cut(result.err || result.out, 500) || `code ${result.code}`}`);
};
/** A name handed to docker or wsl can never be read as one of their options. */
const safeName = (name: string | undefined, what: string): string => {
  const text = name?.trim() ?? "";
  if (!/^[\w][\w.\-/:@ ()]*$/.test(text)) throw new ToolError(`Give the ${what}, as the list shows it.`);
  return text;
};

// ---- WSL ----

export interface Distro { name: string; state: string; version: number; isDefault: boolean }

export function parseDistros(text: string): Distro[] {
  return text.split(/\r?\n/).flatMap((line) => {
    const match = /^(\*| )\s+(\S.*?)\s{2,}(\S+)\s+([12])\s*$/.exec(line);
    return match ? [{ isDefault: match[1] === "*", name: match[2]!, state: match[3]!, version: Number(match[4]) }] : [];
  });
}

function wslPath(): string {
  const path = program("wsl");
  if (!path) throw new ToolError("WSL is not on this computer. The user can add it with: wsl --install (as administrator).");
  return path;
}

async function distros(): Promise<Distro[]> {
  return parseDistros((await cli([wslPath(), "--list", "--verbose"], { timeoutMs: 20_000, env: EXTRA })).out);
}

export async function wslRead(): Promise<ToolResult> {
  const [all, version] = await Promise.all([distros(), cli([wslPath(), "--version"], { timeoutMs: 15_000, env: EXTRA })]);
  const release = /(\d+\.\d+[\d.]*)/.exec(version.out)?.[1];
  if (!all.length) return { text: `WSL${release ? ` ${release}` : ""} is here, without any distribution. The user can add one with: wsl --install -d Ubuntu` };
  const own = all.every((distro) => /^docker-desktop/.test(distro.name));
  return { text: `WSL${release ? ` ${release}` : ""}, ${count(all.length, "distribution")}\n${table(["NAME", "STATE", "WSL", "DEFAULT"], all.map((distro) => [distro.name, distro.state.toLowerCase(), distro.version, distro.isDefault ? "yes" : ""]))}${own ? "\nThese belong to Docker Desktop; there is no distribution of the user's own to work in." : ""}` };
}

export async function wslRun(args: { action: "run" | "stop" | "shutdown"; distro?: string; command?: string; user?: string; folder?: string; timeout_seconds?: number; force?: boolean }, signal: AbortSignal): Promise<ToolResult> {
  const all = await distros();
  if (args.action === "shutdown") {
    const running = all.filter((distro) => /^running$/i.test(distro.state));
    if (!running.length) return { text: "No distribution is running." };
    const docker = running.some((distro) => /^docker-desktop/.test(distro.name));
    if (docker && !args.force) throw new ToolError("Docker Desktop runs in WSL: shutting WSL down stops every container on this computer. Pass force: true if that is meant, or stop one distribution with action stop.");
    const result = await cli([wslPath(), "--shutdown"], { timeoutMs: 60_000, env: EXTRA, signal });
    if (result.code !== 0) failed(result, "wsl --shutdown");
    return { text: `Shut down WSL. Stopped: ${running.map((distro) => distro.name).join(", ")}.` };
  }
  const known = args.distro ? all.find((distro) => distro.name.toLowerCase() === args.distro!.toLowerCase()) : all.find((distro) => distro.isDefault);
  if (!known) throw new ToolError(all.length ? `There is no distribution "${args.distro}". Here: ${all.map((distro) => distro.name).join(", ")}.` : "WSL has no distribution on this computer.");
  if (args.action === "stop") {
    if (/^docker-desktop/.test(known.name) && !args.force) throw new ToolError(`${known.name} is Docker Desktop's: stopping it stops every container. Pass force: true if that is meant.`);
    const result = await cli([wslPath(), "--terminate", known.name], { timeoutMs: 30_000, env: EXTRA, signal });
    if (result.code !== 0) failed(result, `Stopping ${known.name}`);
    return { text: `Stopped ${known.name}.` };
  }
  if (!args.command?.trim()) throw new ToolError("Give the command to run.");
  const user = args.user ? ["--user", safeName(args.user, "user's name")] : [];
  const folder = args.folder ? ["--cd", args.folder.startsWith("-") ? `./${args.folder}` : args.folder] : [];
  const result = await cli([wslPath(), "--distribution", known.name, ...user, ...folder, "--exec", "sh", "-lc", args.command], { timeoutMs: clamp(args.timeout_seconds, 60, 1, 600) * 1000, env: EXTRA, signal });
  const show = (text: string) => (text.length > 8000 ? `${text.slice(0, 3000)}\n… ${text.length - 7000} characters left out …\n${text.slice(-4000)}` : text).trimEnd();
  const out = [show(result.out), result.err.trim() ? `stderr:\n${show(result.err)}` : ""].filter(Boolean).join("\n");
  return { text: `${result.timedOut ? "Stopped: it ran out of time" : signal.aborted ? "Stopped" : `Code ${result.code}`} (${known.name})\n${out || "(it printed nothing)"}`, isError: result.code !== 0 };
}

// ---- Docker ----

const DESKTOP = join(process.env.ProgramFiles ?? "C:\\Program Files", "Docker", "Docker", "Docker Desktop.exe");

function dockerPath(): string {
  const path = program("docker", [join(process.env.ProgramFiles ?? "C:\\Program Files", "Docker", "Docker", "resources", "bin", "docker.exe")]);
  if (!path) throw new ToolError('Docker is not on this computer. software { action: "info", id: "Docker.DockerDesktop" } shows how to add it.');
  return path;
}

const docker = (args: string[], timeoutMs = 30_000, options: { cwd?: string; signal?: AbortSignal } = {}) => cli([dockerPath(), ...args], { timeoutMs, ...options });

/** The version of Docker's engine, or undefined when it is not running. */
export async function dockerUp(timeoutMs = 10_000): Promise<string | undefined> {
  if (!program("docker")) return undefined;
  const result = await docker(["version", "--format", "{{.Server.Version}}"], timeoutMs);
  return result.code === 0 && result.out.trim() ? result.out.trim() : undefined;
}

/** `--format json` prints one object a line; `compose ls` one list. */
export function parseJsonLines<T>(text: string): T[] {
  return text.split(/\r?\n/).flatMap((line): T[] => {
    if (!line.trim()) return [];
    try {
      const value = JSON.parse(line);
      return Array.isArray(value) ? value : [value];
    } catch {
      return [];
    }
  });
}

/** "0.0.0.0:8099->80/tcp, [::]:8099->80/tcp" as "8099->80": what can be opened from this computer. */
export function shortPorts(text: string): string {
  const seen = new Set<string>();
  for (const part of text.split(",").map((piece) => piece.trim())) {
    const match = /:(\d+(?:-\d+)?)->(\d+(?:-\d+)?)\/(\w+)/.exec(part);
    if (match) seen.add(`${match[1]}->${match[2]}${match[3] === "tcp" ? "" : `/${match[3]}`}`);
  }
  return [...seen].join(" ");
}

async function needDocker(): Promise<string> {
  dockerPath();
  const version = await dockerUp();
  if (!version) throw new ToolError('Docker is installed but not running. docker_control { action: "start_docker" } starts Docker Desktop and waits for it.');
  return version;
}

interface Container { ID: string; Names: string; Image: string; Status: string; State: string; Ports: string; Labels?: string }
interface Project { Name: string; Status: string; ConfigFiles: string }

const label = (container: Container, name: string) => new RegExp(`(?:^|,)${name.replace(/\./g, "\\.")}=([^,]*)`).exec(container.Labels ?? "")?.[1] ?? "";

export async function dockerRead(args: { action?: "status" | "containers" | "images" | "projects" | "logs" | "stats"; name?: string; all?: boolean; lines?: number; since?: string; contains?: string; limit?: number }): Promise<ToolResult> {
  const action = args.action ?? "status";
  const running = needDocker();
  // Asked together with the lists below, since each question to Docker takes a while; the ones that go on alone wait for it.
  if (action === "logs" || action === "images" || action === "stats") await running;
  const limit = clamp(args.limit, 40, 1, 300);
  const like = (...texts: string[]) => !args.name || texts.some((text) => text.toLowerCase().includes(args.name!.toLowerCase()));
  if (action === "logs") {
    const name = safeName(args.name, "container's name");
    if (args.since && !/^[\w:.+-]+$/.test(args.since)) throw new ToolError('since is a time or a span such as "10m".');
    const lines = clamp(args.lines, 60, 1, 1000);
    const result = await docker(["logs", "--tail", String(args.contains ? 5000 : lines), ...(args.since ? ["--since", args.since] : []), name]);
    if (result.code !== 0) failed(result, `Reading the logs of ${name}`);
    // A container's own two streams come apart; most programs use one of them.
    let rows = [...result.out.split("\n"), ...result.err.split("\n")].map((line) => line.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").trimEnd()).filter(Boolean);
    if (args.contains) rows = rows.filter((line) => line.toLowerCase().includes(args.contains!.toLowerCase()));
    rows = rows.slice(-lines).map((line) => line.slice(0, 600));
    return { text: rows.length ? rows.join("\n") : `${name} has printed nothing${args.contains ? ` with "${args.contains}" in it` : ""}${args.since ? ` since ${args.since}` : ""}.` };
  }
  if (action === "images") {
    const rows = parseJsonLines<Record<string, string>>((await docker(["images", "--format", "{{json .}}"])).out).filter((row) => like(`${row.Repository}:${row.Tag}`));
    const { rows: shown, more } = limited(rows, limit);
    return { text: `${count(rows.length, "image")}\n${table(["IMAGE", "ID", "SIZE", "MADE"], shown.map((row) => [`${row.Repository}:${row.Tag}`, row.ID, row.Size, row.CreatedSince]))}${more}` };
  }
  if (action === "stats") {
    const rows = parseJsonLines<Record<string, string>>((await docker(["stats", "--no-stream", "--format", "{{json .}}"])).out).filter((row) => like(row.Name ?? ""));
    return { text: rows.length ? table(["NAME", "CPU", "MEMORY", "NETWORK", "DISK"], rows.map((row) => [row.Name, row.CPUPerc, row.MemUsage, row.NetIO, row.BlockIO])) : "No running container matches." };
  }
  const [version, containers, projects] = await Promise.all([
    running,
    action === "projects" ? ([] as Container[]) : docker(["ps", "--all", "--no-trunc=false", "--format", "{{json .}}"]).then((result) => parseJsonLines<Container>(result.out)),
    action === "containers" ? ([] as Project[]) : docker(["compose", "ls", "--all", "--format", "json"]).then((result) => parseJsonLines<Project>(result.out)),
  ]);
  const shownProjects = projects.filter((row) => like(row.Name));
  const projectTable = shownProjects.length ? table(["PROJECT", "STATE", "FILE"], shownProjects.map((row) => [row.Name, row.Status, cut(row.ConfigFiles.split(",")[0], 110)])) : "";
  if (action === "projects") return { text: projectTable ? `${count(shownProjects.length, "compose project")}\n${projectTable}` : "No compose project matches." };
  const live = containers.filter((row) => row.State === "running");
  const wanted = (args.all || args.name || !live.length ? containers : live).filter((row) => like(row.Names, row.Image, label(row, "com.docker.compose.project")));
  const { rows: shown, more } = limited(wanted, limit);
  const containerTable = shown.length ? `${table(["CONTAINER", "STATUS", "PORTS", "IMAGE", "PROJECT"], shown.map((row) => [row.Names, row.Status, shortPorts(row.Ports), cut(row.Image, 60), label(row, "com.docker.compose.project")]))}${more}` : "No container matches.";
  const head = `${live.length} of ${count(containers.length, "container")} running${args.all || args.name || live.length === containers.length ? "" : " (all: true shows the stopped ones)"}`;
  if (action === "containers") return { text: `${head}\n${containerTable}` };
  return { text: [`Docker ${version} is running. ${head}`, containerTable, projectTable ? `\n${projectTable}` : ""].filter(Boolean).join("\n") };
}

export async function dockerControl(caller: Caller, args: { action: "start" | "stop" | "restart" | "start_docker" | "compose_up"; name?: string; project?: string; folder?: string; timeout_seconds?: number }, signal: AbortSignal): Promise<ToolResult> {
  if (args.action === "start_docker") {
    dockerPath();
    const already = await dockerUp();
    if (already) return { text: `Docker ${already} is already running.` };
    if (!existsSync(DESKTOP)) throw new ToolError("Docker's engine is not running, and Docker Desktop is not in its usual place, so it cannot be started from here.");
    const since = Date.now();
    // On its own: it is the user's program and stays when Switchyard goes.
    Bun.spawn([DESKTOP], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
    const until = since + clamp(args.timeout_seconds, 120, 5, 600) * 1000;
    while (Date.now() < until && !signal.aborted) {
      await Bun.sleep(2000);
      const version = await dockerUp(5000);
      if (version) return { text: `Docker Desktop is up after ${Math.round((Date.now() - since) / 1000)}s (engine ${version}).` };
    }
    return { text: "Docker Desktop was started, but its engine does not answer yet. docker { action: \"status\" } tells when it does. It may be asking the user something in its window.", isError: true };
  }
  await needDocker();
  const timeout = clamp(args.timeout_seconds, args.action === "compose_up" ? 300 : 60, 5, 600) * 1000;
  if (args.action === "compose_up") {
    const base = caller.cwd ?? caller.roots[0];
    let where: string[] = [];
    let cwd: string | undefined;
    if (args.folder) {
      if (!isAbsolute(args.folder) && !base) throw new ToolError("Give the folder's whole path.");
      cwd = resolve(base ?? "", args.folder);
      if (!existsSync(cwd)) throw new ToolError(`There is no folder ${cwd}.`);
    } else if (args.project) {
      const name = safeName(args.project, "project's name");
      const known = parseJsonLines<Project>((await docker(["compose", "ls", "--all", "--format", "json"])).out).find((row) => row.Name === name);
      if (!known) throw new ToolError(`Docker knows no compose project "${name}". Give the folder of its compose file instead.`);
      where = ["-p", name, ...known.ConfigFiles.split(",").flatMap((file) => ["-f", file])];
    } else throw new ToolError("Give the project's name, or the folder its compose file is in.");
    const result = await docker(["compose", ...where, "up", "--detach"], timeout, { cwd, signal });
    if (result.code !== 0) failed(result, "docker compose up");
    return { text: `Up.\n${cut(result.err || result.out, 1500)}` };
  }
  if (args.project) {
    const name = safeName(args.project, "project's name");
    const result = await docker(["compose", "-p", name, args.action], timeout, { signal });
    if (result.code !== 0) failed(result, `docker compose ${args.action}`);
    return { text: `${args.action === "stop" ? "Stopped" : args.action === "start" ? "Started" : "Restarted"} the compose project ${name}.\n${cut(result.err || result.out, 1000)}`.trim() };
  }
  const name = safeName(args.name, "container's name");
  const result = await docker([args.action, name], timeout, { signal });
  if (result.code !== 0) failed(result, `docker ${args.action} ${name}`);
  const state = await docker(["inspect", "--format", "{{.State.Status}}{{if .State.Health}}, {{.State.Health.Status}}{{end}}", name]);
  return { text: `${name}: ${args.action} done. It is ${state.out.trim() || "in an unknown state"} now.` };
}

export async function dockerRemove(args: { what: "container" | "image" | "volume" | "network" | "project" | "unused_images"; name?: string; force?: boolean }, signal: AbortSignal): Promise<ToolResult> {
  await needDocker();
  if (args.what === "unused_images") {
    const result = await docker(["image", "prune", "--force"], 120_000, { signal });
    if (result.code !== 0) failed(result, "docker image prune");
    return { text: `Removed the images without a name that nothing uses. ${cut(result.out.split("\n").filter(Boolean).at(-1), 200)}` };
  }
  const name = safeName(args.name, `${args.what}'s name`);
  if (args.what === "project") {
    // Volumes are kept: they hold the data.
    const result = await docker(["compose", "-p", name, "down"], 120_000, { signal });
    if (result.code !== 0) failed(result, "docker compose down");
    return { text: `Took down the compose project ${name}: its containers and networks are gone, its volumes are kept.\n${cut(result.err || result.out, 1000)}`.trim() };
  }
  const command = args.what === "container" ? ["rm", ...(args.force ? ["--force"] : []), name] : args.what === "image" ? ["rmi", ...(args.force ? ["--force"] : []), name] : [args.what, "rm", name];
  const result = await docker(command, 60_000, { signal });
  if (result.code !== 0) failed(result, `Removing the ${args.what} ${name}`);
  return { text: `Removed the ${args.what} ${name}.${args.what === "volume" ? " Its data is gone." : ""}` };
}
