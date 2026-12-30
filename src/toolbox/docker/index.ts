// The "docker" part of the toolbox: Docker as agents use it. Each tool asks the same routes the
// desktop's Docker page does (src/docker), so there is one way things are done and checked, and
// what an agent starts shows up on that page under the agent's name while it runs.
//
// What is different for an agent:
// - Values that look like secrets are hidden: in an inspection, in logs, in what a command prints.
// - Files of this computer are taken from and written to its own project only, folders mounted into
//   a new container included: a container's root can write to whatever is mounted into it.
// - Running an image, a command in a container, a build or a compose file starts programs as freely
//   as a shell, so it follows what the user set for the agent's shell and asks first (tooldef.ts).
import { mkdirSync } from "node:fs";
import { basename, posix, resolve } from "node:path";
import { z } from "zod";
import { DockerError } from "../../docker/engine";
import { execOnce, shellOf } from "../../docker/exec";
import { cleanPath, leadsTo } from "../../docker/files";
import { hostPath } from "../../docker/rows";
import type { DockerService } from "../../docker/service";
import type { ActionResult, BuildRow, CacheRow, ContainerDetail, ContainerRow, DiskView, DockerBrief, EnvRow, EventsAnswer, FileList, FileText, HubRow, ImageDetail, ImageRow, LogRead, MountRow, PortRow, StackRow, VolumeDetail } from "../../docker/types";
import { redact } from "../../reportkit";
import { projectPath, ToolError, type Caller, type ToolResult } from "../outputs";
import type { Toolbox } from "../service";
import { ago, bytes, clamp, count, cut, limited, stamp, table } from "../system/format";
import { composeReach } from "./composefacts";
import type { ToolArea, ToolDef } from "../tooldef";
import { existsSync } from "../../files";

const of = (box: Toolbox): DockerService => {
  if (!box.docker) throw new ToolError("Docker is not available here.");
  return box.docker;
};

/** One question to the service, as the page asks it. A job it starts carries the caller's name. */
async function ask<T = any>(box: Toolbox, caller: Caller, method: "GET" | "POST", path: string, given: Record<string, unknown> = {}): Promise<T> {
  const query = new URLSearchParams(method === "GET" ? Object.entries(given).filter(([, value]) => value !== undefined).map(([key, value]): [string, string] => [key, String(value)]) : []);
  try {
    return (await of(box).handle({ method, path, query, body: method === "POST" ? given : {}, by: caller.label })) as T;
  } catch (err) {
    // What Docker could not start it quotes, with all of its arguments.
    throw new ToolError(redact((err as Error).message));
  }
}

const KEY_BEGINS = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const KEY_ENDS = /-----END [A-Z ]*PRIVATE KEY-----/;
/** A line of a key's own, also behind a build step's number: letters and digits without a space, or one of its headers. */
const KEY_LINE = /^(?:#\d+ [\d.]+ )?\s*(?:[A-Za-z0-9+/=]*|(?:Proc-Type|DEK-Info): .*)\s*$/;
/**
 * redact() for text that came line by line. A private key has many lines, and only its first says what
 * it is: the others are left empty, also when the part that was asked for begins in the middle of it.
 */
export function redactLines(lines: string[]): string[] {
  const out = lines.map((line) => redact(line));
  let inside = false;
  for (const [at, line] of lines.entries()) {
    if (KEY_BEGINS.test(line)) inside = !KEY_ENDS.test(line);
    else if (KEY_ENDS.test(line)) {
      out[at] = "";
      if (!inside) for (let back = at - 1; back >= 0 && lines[back]!.trim() && KEY_LINE.test(lines[back]!); back--) out[back] = "";
      inside = false;
    } else if (inside && (inside = KEY_LINE.test(line))) out[at] = "";
  }
  return out;
}

/** Hides what looks like a secret, and the secrets of an environment wherever they are repeated: in "--requirepass …" nothing says what it is. */
function hiding(env: EnvRow[]): (text: string) => string {
  const values = env.filter((entry) => entry.secret && entry.value.length > 5).map((entry) => entry.value).sort((a, b) => b.length - a.length);
  return (text) => redact(values.reduce((all, value) => all.split(value).join("[redacted]"), text));
}

/** The service with Docker read: its containers, or everything (`whole`: images, volumes and networks take it a moment longer). */
async function ready(box: Toolbox, whole = true): Promise<DockerService> {
  const docker = of(box);
  try {
    await docker.now(whole);
  } catch (err) {
    throw new ToolError(`${(err as Error).message}${docker.engineState === "missing" ? ' software { action: "info", id: "Docker.DockerDesktop" } shows how to add it.' : docker.engineState === "stopped" ? ' docker_control { action: "start_docker" } starts its engine, without any window.' : ""}`);
  }
  return docker;
}

/** Waits for a job as long as the caller wants to, and says how it went or that it goes on. */
async function finish(box: Toolbox, id: string, seconds: number, signal?: AbortSignal): Promise<ToolResult> {
  const docker = of(box);
  const row = await docker.jobs.ended(id, seconds * 1000, signal);
  const tail = redactLines((await docker.jobs.output(id, 0, 0)).lines).slice(row.state === "failed" ? -25 : -8).filter(Boolean).map((line) => line.slice(0, 400));
  if (row.state === "running") return { text: `Still going after ${seconds}s${row.progress !== null ? ` (${Math.round(row.progress * 100)}%)` : ""}: ${row.title}. ${redact(row.line)}\nIt goes on by itself: docker { action: "job", name: "${id}" } waits for it.` };
  if (row.state === "done") return { text: [`${row.title}: ${row.result || "done"}.`, ...tail].join("\n") };
  return { text: [`${row.title}: ${row.state === "failed" ? `failed. ${redact(row.error)}` : "was stopped"}`, ...tail].join("\n"), isError: true };
}

const portText = (ports: PortRow[]) => ports.filter((port) => port.host !== null).map((port) => `${port.host}->${port.container}${port.proto === "tcp" ? "" : `/${port.proto}`}`).join(" ");
const containerRows = (rows: ContainerRow[]) => table(["CONTAINER", "STATUS", "PORTS", "IMAGE", "STACK"], rows.map((row) => [row.name, row.problem && !row.status.includes("unhealthy") ? `${row.status} !` : row.status, portText(row.ports), cut(row.image, 60), row.stack]));
const stackRowsText = (rows: StackRow[]) => table(["STACK", "STATE", "SERVICES", "FILE"], rows.map((row) => [row.name, row.state === "partial" ? `partial (${row.running} of ${row.total})` : row.state, row.services.map((service) => service.name).join(" ").slice(0, 80), row.fileMissing ? "(its compose file is gone)" : cut(row.files[0], 110)]));
const imageText = (row: ImageRow) => row.tags[0] ?? "(untagged)";

function failures(result: ActionResult, done: string): ToolResult {
  const lines = [result.done.length ? `${done} ${count(result.done.length, "of them", "of them")}.` : "", ...result.failed.map((row) => `${row.name}: ${redact(row.error)}`), result.pending.length ? `${result.pending.length} still going; docker { action: "containers" } tells when.` : ""].filter(Boolean);
  return { text: lines.join("\n"), isError: result.failed.length > 0 };
}

// ---------------- looking ----------------

const LOOK = ["status", "containers", "stacks", "projects", "images", "volumes", "networks", "inspect", "logs", "stats", "top", "events", "disk", "builds", "why", "jobs", "job", "search"] as const;
interface LookArgs { action?: (typeof LOOK)[number]; name?: string; stack?: string; all?: boolean; lines?: number; since?: string; contains?: string; limit?: number; wait_seconds?: number }

/** "10m", "2h", "3d" or a date, as milliseconds since 1970. */
export function sinceMs(text: string | undefined, now = Date.now()): number | undefined {
  if (!text) return undefined;
  const span = /^(\d+(?:\.\d+)?)\s*(s|m|h|d)$/.exec(text.trim());
  const at = span ? now - Number(span[1]) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[span[2] as "s"] : Date.parse(text);
  if (!Number.isFinite(at)) throw new ToolError('since is a time or a span such as "10m".');
  return at;
}

async function logs(box: Toolbox, caller: Caller, docker: DockerService, args: LookArgs): Promise<ToolResult> {
  const stack = args.stack ? docker.stacks().find((row) => row.name === args.stack) : undefined;
  if (args.stack && !stack) throw new ToolError(`There is no stack called ${args.stack}.`);
  const rows = stack ? docker.containers().filter((row) => row.stack === stack.name) : [docker.container(args.name)];
  if (!rows.length) return { text: `${args.stack} has no containers.` };
  const wanted = clamp(args.lines, 60, 1, 1000);
  const since = sinceMs(args.since);
  const opened = await ask<{ id: string }>(box, caller, "POST", "/logs/open", { ids: rows.map((row) => row.id), tail: args.contains ? 5000 : wanted, since });
  try {
    const lines: { c: string; at: number; text: string }[] = [];
    let after = 0;
    // The first answer waits until what was printed before is there, in order of time, or says that
    // there is nothing; the rest of it is then read without waiting.
    for (let turn = 0; turn < 12; turn++) {
      const read = await ask<LogRead>(box, caller, "GET", "/logs/read", { id: opened.id, after, ...(turn ? {} : { wait: 1 }) });
      lines.push(...read.lines);
      after = read.seq;
      if (!read.lines.length) break;
    }
    const names = new Map(rows.map((row) => [row.id, row.service || row.name]));
    const plain = lines.map((line) => ({ ...line, text: line.text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").trimEnd() }));
    // Each container's lines by themselves: another's may stand between those of a key.
    for (const row of rows) { const own = plain.filter((line) => line.c === row.id); redactLines(own.map((line) => line.text)).forEach((clean, at) => { own[at]!.text = clean; }); }
    const text = plain.filter((line) => line.text && (!args.contains || line.text.toLowerCase().includes(args.contains.toLowerCase())));
    const shown = text.slice(-wanted).map((line) => `${rows.length > 1 ? `${names.get(line.c)} | ` : ""}${line.text.slice(0, 600)}`);
    return { text: shown.length ? shown.join("\n") : `${stack?.name ?? rows[0]!.name} has printed nothing${args.contains ? ` with "${args.contains}" in it` : ""}${args.since ? ` since ${args.since}` : ""}.` };
  } finally {
    void ask(box, caller, "POST", "/logs/close", { id: opened.id }).catch(() => {});
  }
}

async function inspect(box: Toolbox, caller: Caller, docker: DockerService, name: string | undefined): Promise<ToolResult> {
  const wanted = String(name ?? "");
  const isContainer = docker.containers().some((row) => row.name === wanted || (wanted.length >= 6 && row.id.startsWith(wanted)));
  if (!isContainer) {
    // The beginning of an id counts from six letters on: "db" and "cafe" are names, and the beginning of some image's id too.
    const image = docker.images().find((row) => row.tags.includes(wanted) || row.tags.includes(`${wanted}:latest`)) ?? (wanted.length >= 6 ? docker.images().find((row) => row.id.replace("sha256:", "").startsWith(wanted.replace("sha256:", ""))) : undefined);
    if (image) {
      const detail = await ask<ImageDetail>(box, caller, "GET", "/images/detail", { id: image.id });
      const hide = hiding(detail.env);
      return { text: [`${detail.tags.join(", ") || "(untagged)"}  ${bytes(detail.size)}  ${detail.os}/${detail.arch}  made ${stamp(detail.createdAt)}`, `runs: ${hide([...detail.entrypoint, ...detail.command].join(" "))}  in ${detail.workdir || "/"} as ${detail.user || "root"}`, detail.exposed.length ? `ports: ${detail.exposed.join(" ")}` : "", detail.env.length ? `environment: ${detail.env.map((row) => `${row.name}=${row.secret ? "(hidden)" : cut(hide(row.value), 80)}`).join("  ")}` : "", `used by: ${image.usedBy.map((id) => docker.containers().find((row) => row.id === id)?.name).filter(Boolean).join(", ") || "nothing"}`, `layers:\n${table(["SIZE", "STEP"], detail.layers.filter((layer) => layer.size > 0).sort((a, b) => b.size - a.size).slice(0, 12).map((layer) => [bytes(layer.size), cut(layer.command, 130)]))}`].filter(Boolean).join("\n") };
    }
  }
  const row = docker.container(wanted);
  const detail = await ask<ContainerDetail>(box, caller, "GET", "/containers/inspect", { id: row.id });
  const hide = hiding(detail.env);
  return {
    text: [
      `${detail.name}  ${row.status}${row.problem ? `  (${row.problem})` : ""}  restarts ${detail.restarts}, policy ${detail.restartPolicy}`,
      `image: ${detail.image}${detail.outdated ? "  (a newer image has this name now; it runs the old one until it is made anew)" : ""}`,
      `runs: ${hide([...detail.entrypoint, ...detail.command].join(" "))}  in ${detail.workdir} as ${detail.user}`,
      row.stack ? `stack: ${row.stack}, service ${row.service}` : "",
      detail.error ? `error: ${hide(detail.error)}` : "",
      detail.ports.length ? `ports: ${detail.ports.map((port) => (port.host ? `${port.host}->${port.container}/${port.proto}` : `${port.container}/${port.proto} (not published)`)).join("  ")}` : "",
      detail.networks.length ? `networks: ${detail.networks.map((net) => `${net.name} ${net.ip}`).join("  ")}` : "",
      detail.mounts.length ? `mounts:\n${detail.mounts.map((mount) => `  ${mount.type === "volume" ? mount.name : mount.source} -> ${mount.target}${mount.writable ? "" : " (read only)"}`).join("\n")}` : "",
      detail.limits.memory || detail.limits.cpus ? `limits: ${[detail.limits.memory && bytes(detail.limits.memory), detail.limits.cpus && `${detail.limits.cpus} processors`].filter(Boolean).join(", ")}` : "",
      detail.health ? `health: ${detail.health.status}${detail.health.failing ? `, failed ${detail.health.failing} times in a row` : ""}. ${detail.health.log[0]?.output ? `Last said: ${cut(hide(detail.health.log[0].output), 300)}` : ""}` : "",
      detail.env.length ? `environment:\n${detail.env.map((entry) => `  ${entry.name}=${entry.secret ? "(hidden)" : cut(hide(entry.value), 160)}`).join("\n")}` : "",
    ].filter(Boolean).join("\n"),
  };
}

async function look(box: Toolbox, caller: Caller, args: LookArgs): Promise<ToolResult> {
  const action = args.action ?? "status";
  const docker = await ready(box, !["status", "containers", "logs", "stats", "top", "why", "jobs", "job", "stacks", "projects"].includes(action));
  const limit = clamp(args.limit, 40, 1, 300);
  const like = (...texts: string[]) => !args.name || texts.some((text) => text.toLowerCase().includes(args.name!.toLowerCase()));
  const list = <T,>(rows: T[], what: string, head: string[], cells: (row: T) => (string | number | null)[], none = `No ${what} matches.`): ToolResult => {
    const { rows: shown, more } = limited(rows, limit);
    return { text: rows.length ? `${count(rows.length, what)}\n${table(head, shown.map(cells))}${more}` : none };
  };
  switch (action) {
    case "logs": return logs(box, caller, docker, args);
    case "inspect": return inspect(box, caller, docker, args.name);
    case "images": return list([...docker.images()].filter((row) => like(...row.tags, row.id)), "image", ["IMAGE", "ID", "SIZE", "MADE", "USED BY"], (row) => [imageText(row), row.id.slice(7, 19), bytes(row.size), ago(row.createdAt), row.usedBy.length || ""]);
    case "volumes": return list(docker.volumes().filter((row) => like(row.name, row.stack)), "volume", ["VOLUME", "SIZE", "USED BY", "STACK"], (row) => [row.anonymous ? `${row.name.slice(0, 20)}… (unnamed)` : row.name, row.size === null ? "" : bytes(row.size), row.usedBy.map((id) => docker.containers().find((one) => one.id === id)?.name).filter(Boolean).join(" ").slice(0, 80) || "nothing", row.stack]);
    case "networks": return list(docker.networks().filter((row) => like(row.name, row.stack)), "network", ["NETWORK", "DRIVER", "SUBNET", "CONTAINERS", "STACK"], (row) => [row.name, row.driver, row.subnets.join(" "), row.usedBy.length, row.stack]);
    case "stacks": case "projects": return list(docker.stacks().filter((row) => like(row.name)), "stack", ["STACK", "STATE", "SERVICES", "FILE"], (row) => [row.name, row.state === "partial" ? `partial (${row.running} of ${row.total})` : row.state, row.services.map((service) => service.name).join(" ").slice(0, 80), row.fileMissing ? "(its compose file is gone)" : cut(row.files[0], 110)], "No stack matches.");
    case "stats": {
      const figures = await docker.stats.once();
      return list(docker.containers().filter((row) => row.state === "running" && like(row.name, row.stack)).sort((a, b) => (figures[b.id]?.mem ?? 0) - (figures[a.id]?.mem ?? 0)), "running container", ["NAME", "CPU", "MEMORY", "NETWORK IN/OUT", "DISK READ/WRITE", "PIDS"], (row) => { const use = figures[row.id]; return use ? [row.name, `${use.cpu}%`, `${bytes(use.mem)} / ${bytes(use.limit)}`, `${bytes(use.rx)}/s ${bytes(use.tx)}/s`, `${bytes(use.read)}/s ${bytes(use.write)}/s`, use.pids] : [row.name, "", "", "", "", ""]; }, "No running container matches.");
    }
    case "top": {
      const { processes } = await ask(box, caller, "GET", "/containers/top", { id: args.name });
      const hide = hiding((await ask<ContainerDetail>(box, caller, "GET", "/containers/inspect", { id: args.name })).env);
      return list(processes as { pid: string; user: string; cpu: string; memory: string; time: string; command: string }[], "process", ["PID", "USER", "CPU%", "MEM%", "TIME", "COMMAND"], (row) => [row.pid, row.user, row.cpu, row.memory, row.time, cut(hide(row.command), 160)]);
    }
    case "events": {
      const { events } = await ask<EventsAnswer>(box, caller, "GET", "/events", {});
      const from = sinceMs(args.since) ?? 0;
      return list(events.filter((event) => event.at >= from && like(event.name, event.stack)).reverse(), "event", ["WHEN", "TYPE", "WHAT", "NAME", "DETAIL"], (event) => [`${ago(event.at)}`, event.type, event.action, event.name.slice(0, 60), event.detail], "Nothing has happened since Switchyard began to listen (it listens while Docker is looked at).");
    }
    case "disk": {
      const disk = await ask<DiskView>(box, caller, "GET", "/disk", {});
      const line = (what: string, part: DiskView["images"]) => [what, part.count, part.active, bytes(part.size), bytes(part.reclaimable)];
      return { text: [table(["", "COUNT", "IN USE", "SIZE", "CAN GO"], [line("images", disk.images), line("containers", disk.containers), line("volumes", disk.volumes), line("build cache", disk.cache)]), disk.file ? `Docker's disk file: ${bytes(disk.file.size)} at ${disk.file.path}, ${bytes(disk.file.free)} free on that drive.` : "", `docker_remove cleans: stopped_containers (${bytes(disk.plan.containers.size)}), untagged_images (${bytes(disk.plan.dangling.size)}), unused_images (${bytes(disk.plan.unused.size)}), build_cache (${bytes(disk.plan.cache.size)}).`].filter(Boolean).join("\n") };
    }
    case "builds": {
      const builds = await ask<BuildRow[] | { builds: BuildRow[] }>(box, caller, "GET", "/builds", {});
      const rows = (Array.isArray(builds) ? builds : builds.builds).filter((row) => like(row.name, row.ref));
      if (args.name && rows.length === 1) {
        const detail = await ask(box, caller, "GET", "/builds/detail", { ref: rows[0]!.ref });
        return { text: `${rows[0]!.name}: ${rows[0]!.status}${detail.error ? `\n${redact(detail.error)}` : ""}\n${redact(String(detail.log ?? "")).split("\n").slice(-clamp(args.lines, 40, 1, 400)).join("\n")}` };
      }
      return list(rows, "build", ["NAME", "STATUS", "WHEN", "TOOK", "STEPS", "FROM CACHE"], (row) => [row.name, row.status, ago(row.createdAt), row.duration ? `${Math.round(row.duration / 1000)}s` : "", row.steps, row.cached]);
    }
    case "why": {
      if (!args.name && !args.stack) throw new ToolError("Name the container or the stack that does not do what it should.");
      const brief = await ask<DockerBrief>(box, caller, "GET", "/brief", args.stack ? { stack: args.stack } : { container: args.name });
      return { text: brief.prompt };
    }
    case "jobs": return list(docker.jobs.list(), "job", ["ID", "WHAT", "STATE", "SAYS", "BY"], (row) => [row.id, row.title, row.state, cut(redact(row.error || row.result || row.line), 100), row.by || "the user"], "Nothing is being done, and nothing was lately.");
    case "job": return finish(box, String(args.name ?? docker.jobs.list().find((row) => row.by === caller.label)?.id ?? ""), clamp(args.wait_seconds, 50, 0, 600));
    case "search": {
      const found = await ask<HubRow[] | { results: HubRow[] }>(box, caller, "GET", "/images/search", { q: args.name });
      return list(Array.isArray(found) ? found : found.results, "image", ["IMAGE", "STARS", "", "WHAT IT IS"], (row) => [row.name, row.stars, row.official ? "official" : "", cut(row.description, 110)], "Docker Hub has nothing by that name.");
    }
  }
  // status and containers
  const all = docker.containers();
  const live = all.filter((row) => row.state === "running");
  const wanted = (args.all || args.name || !live.length ? all : all.filter((row) => row.state === "running" || row.state === "restarting" || row.health === "unhealthy")).filter((row) => like(row.name, row.image, row.stack));
  const { rows: shown, more } = limited([...wanted], limit);
  const head = `${live.length} of ${count(all.length, "container")} running${args.all || args.name || live.length === all.length ? "" : " (all: true shows the stopped ones)"}`;
  const rows = shown.length ? `${containerRows(shown)}${more}` : "No container matches.";
  if (action === "containers") return { text: `${head}\n${rows}` };
  const stacks = docker.stacks().filter((row) => like(row.name));
  return { text: [`Docker is running. ${head}`, rows, stacks.length ? `\n${stackRowsText(stacks)}` : ""].filter(Boolean).join("\n") };
}

// ---------------- doing ----------------

const VERBS: Record<string, string> = { start: "Started", stop: "Stopped", restart: "Restarted", pause: "Paused", unpause: "Resumed", kill: "Ended" };

interface ControlArgs { action: string; name?: string; project?: string; services?: string[]; timeout_seconds?: number }

/** Starting and stopping what is there already. */
async function control(box: Toolbox, caller: Caller, args: ControlArgs): Promise<ToolResult> {
  const seconds = clamp(args.timeout_seconds, args.action === "start_docker" ? 120 : args.project ? 300 : 60, 5, 600);
  if (args.action === "start_docker") {
    const docker = of(box);
    if (await docker.now().then(() => true, () => false)) return { text: "Docker is already running." };
    return finish(box, (await ask<{ job: string }>(box, caller, "POST", "/engine/start")).job, seconds);
  }
  const docker = await ready(box);
  if (args.project) {
    if (!["start", "stop", "restart"].includes(args.action)) throw new ToolError(`A whole stack cannot be asked to ${args.action}; name a container.`);
    return finish(box, (await ask<{ job: string }>(box, caller, "POST", "/stacks/action", { name: args.project, action: args.action, services: args.services })).job, seconds);
  }
  const row = docker.container(args.name);
  const result = await ask<ActionResult>(box, caller, "POST", "/containers/action", { ids: [row.id], action: args.action });
  if (result.failed.length || result.pending.length) return failures(result, "Did");
  const now = docker.containers().find((one) => one.id === row.id);
  return { text: `${VERBS[args.action] ?? "Did"} ${row.name}. ${now ? `It is ${now.state}${now.health ? `, ${now.health}` : ""} now.` : ""}` };
}

interface ComposeArgs { action: "up" | "pull" | "build" | "recreate" | "scale"; project?: string; folder?: string; services?: string[]; replicas?: number; timeout_seconds?: number }

/** What a compose file says: it may run any command and mount any folder, so this is as free as a shell. */
async function compose(box: Toolbox, caller: Caller, args: ComposeArgs): Promise<ToolResult> {
  await ready(box);
  const seconds = clamp(args.timeout_seconds, 300, 5, 600);
  // A compose file from the agent's own project; another project's is reached by its name, once the user brought it up.
  const name = args.folder ? (await ask<{ name: string }>(box, caller, "POST", "/stacks/add", { path: projectPath(caller, args.folder) })).name : args.project;
  if (!name) throw new ToolError("Give the stack's name as project, or the folder its compose file is in.");
  const { job } = args.action === "scale" ? await ask<{ job: string }>(box, caller, "POST", "/stacks/scale", { name, service: args.services?.[0], replicas: args.replicas })
    : await ask<{ job: string }>(box, caller, "POST", "/stacks/action", { name, action: args.action, services: args.services });
  return finish(box, job, seconds);
}

/** What a command in a container printed, without colours and without secrets. */
const printed = (data: Buffer | string): string => redact(data.toString().replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").trimEnd());

async function exec(box: Toolbox, caller: Caller, args: { name: string; command: string | string[]; user?: string; env?: Record<string, string>; timeout_seconds?: number; max_chars?: number }): Promise<ToolResult> {
  const docker = await ready(box);
  const row = docker.container(args.name);
  if (row.state !== "running") throw new ToolError(`${row.name} is not running (${row.status}). docker { action: "why", name: "${row.name}" } says what is known about it.`);
  let words: string[];
  if (Array.isArray(args.command)) words = args.command;
  else {
    const shell = await shellOf(docker.engine(), row.id);
    if (!shell) throw new ToolError(`${row.name} has no shell. Give the command as a list: ["/app/server", "--version"].`);
    words = [shell.sh, "-c", args.command];
  }
  const seconds = clamp(args.timeout_seconds, 60, 1, 600);
  const ran = await execOnce(docker.engine(), row.id, words, { user: args.user, env: Object.entries(args.env ?? {}).map(([key, value]) => `${key}=${value}`), timeoutMs: seconds * 1000, most: 2 * 1024 * 1024 }).catch((err) => {
    // Docker does not end a command nobody listens to any more: started a second time it would run twice.
    if (err instanceof DockerError && err.status === 504) throw new ToolError(`It had not ended after ${seconds}s and may go on in ${row.name}: docker { action: "top", name: "${row.name}" } shows whether it does. Give it more timeout_seconds.`);
    throw err;
  });
  const most = clamp(args.max_chars, 8000, 200, 60_000);
  const short = (text: string) => (text.length > most ? `${text.slice(0, most * 0.3)}\n… ${text.length - most} characters left out …\n${text.slice(-most * 0.7)}` : text);
  return { text: [`code ${ran.code ?? "?"}`, short(printed(ran.out)), ran.err ? `errors:\n${short(printed(ran.err))}` : "", ran.cut ? "(it printed more than is kept)" : ""].filter(Boolean).join("\n"), isError: ran.code !== 0 };
}

interface RunArgs { image: string; name?: string; command?: string[]; ports?: string[]; env?: Record<string, string>; mounts?: string[]; network?: string; restart?: string; remove?: boolean; memory_mb?: number; cpus?: number; timeout_seconds?: number }

/** "8080:80", "127.0.0.1:8080:80", "80" (any free port), "53:53/udp" */
export function portArg(text: string): { ip?: string; host: number | null; container: number; proto: "tcp" | "udp" } {
  const match = /^(?:(\d+\.\d+\.\d+\.\d+):)?(?:(\d+):)?(\d+)(?:\/(tcp|udp))?$/.exec(text.trim());
  if (!match) throw new ToolError(`"${text}" is not a port. Write "8080:80", or "80" for any free port.`);
  // Bound to this computer unless said otherwise: Docker's own default opens it to the whole network.
  return { ip: match[1] ?? "127.0.0.1", host: match[2] ? Number(match[2]) : null, container: Number(match[3]), proto: (match[4] as "tcp" | "udp") ?? "tcp" };
}

/** "./data:/data", "C:\\x\\data:/data:ro", "volume:/data". Folders must be the caller's own. */
export function mountArg(caller: Caller, text: string): { type: "bind" | "volume"; source: string; target: string; readonly: boolean } {
  const match = /^((?:[A-Za-z]:[\\/])?[^:]+):(\/[^:]*)(?::(ro|rw))?$/.exec(text.trim());
  if (!match) throw new ToolError(`"${text}" is not a mount. Write "./data:/data", "name-of-volume:/data", with :ro at the end to read only.`);
  const [, source = "", target = "", mode] = match;
  if (/^[\w][\w.-]*$/.test(source)) return { type: "volume", source, target, readonly: mode === "ro" };
  try {
    return { type: "bind", source: projectPath(caller, source), target, readonly: mode === "ro" };
  } catch {
    throw new ToolError(`${source} cannot be mounted: only folders of your own project can, and volumes by name. The user can run it with that folder from Switchyard's Docker page.`);
  }
}

async function runImage(box: Toolbox, caller: Caller, args: RunArgs): Promise<ToolResult> {
  const docker = await ready(box);
  const mounts = (args.mounts ?? []).map((mount) => mountArg(caller, mount));
  // A volume that is not there yet is made, and is nothing but a volume.
  for (const mount of mounts) if (mount.type === "volume" && docker.volumes().some((row) => row.name === mount.source)) await ownVolume(box, caller, mount.source);
  const spec = {
    image: args.image, name: args.name, command: args.command, env: Object.entries(args.env ?? {}).map(([name, value]) => ({ name, value: String(value) })),
    ports: (args.ports ?? []).map(portArg), mounts, network: args.network, restart: args.restart, remove: args.remove,
    memory: args.memory_mb ? args.memory_mb * 1e6 : undefined, cpus: args.cpus, pull: !docker.images().some((row) => row.tags.includes(args.image.includes(":") ? args.image : `${args.image}:latest`)),
  };
  const answer = await ask<{ id?: string; name?: string; job?: string }>(box, caller, "POST", "/containers/run", spec);
  if (answer.job) return finish(box, answer.job, clamp(args.timeout_seconds, 180, 5, 600));
  await Bun.sleep(700);
  await docker.readContainers();
  const row = docker.containers().find((one) => one.id === answer.id);
  return { text: row ? `${row.name} is ${row.state}${row.problem ? ` (${row.problem})` : ""}.${portText(row.ports) ? ` Ports: ${portText(row.ports)}.` : ""}${row.state === "exited" ? ` docker { action: "logs", name: "${row.name}" } shows what it said.` : ""}` : `${answer.name} ran and is gone.`, isError: Boolean(row?.problem) };
}

interface ImageArgs { action: "pull" | "tag" | "scan"; ref: string; new_ref?: string; platform?: string; timeout_seconds?: number }

async function image(box: Toolbox, caller: Caller, args: ImageArgs): Promise<ToolResult> {
  await ready(box);
  if (args.action === "tag") {
    if (!args.new_ref) throw new ToolError("Give the new name as new_ref.");
    await ask(box, caller, "POST", "/images/tag", { id: args.ref, ref: args.new_ref });
    return { text: `${args.ref} is also called ${args.new_ref} now.` };
  }
  const { job } = await ask<{ job: string }>(box, caller, "POST", `/images/${args.action === "scan" ? "scan" : "pull"}`, { ref: args.ref, platform: args.platform });
  return finish(box, job, clamp(args.timeout_seconds, 300, 5, 600));
}

async function push(box: Toolbox, caller: Caller, args: { ref: string; timeout_seconds?: number }): Promise<ToolResult> {
  await ready(box);
  return finish(box, (await ask<{ job: string }>(box, caller, "POST", "/images/push", { ref: args.ref })).job, clamp(args.timeout_seconds, 300, 5, 600));
}

interface BuildArgs { tag?: string; folder?: string; dockerfile?: string; target?: string; args?: Record<string, string>; no_cache?: boolean; platform?: string; timeout_seconds?: number }

async function build(box: Toolbox, caller: Caller, args: BuildArgs): Promise<ToolResult> {
  await ready(box);
  const folder = projectPath(caller, args.folder ?? ".");
  if (!existsSync(folder)) throw new ToolError(`There is no folder ${folder}.`);
  // A file that is no Dockerfile is quoted in the build's error.
  const dockerfile = args.dockerfile ? projectPath(caller, resolve(folder, args.dockerfile)) : undefined;
  const { job } = await ask<{ job: string }>(box, caller, "POST", "/builds/start", { folder, dockerfile, tag: args.tag, target: args.target, args: Object.entries(args.args ?? {}).map(([name, value]) => ({ name, value: String(value) })), noCache: args.no_cache, platform: args.platform });
  return finish(box, job, clamp(args.timeout_seconds, 600, 5, 600));
}

const isOwn = (caller: Caller, folder: string): boolean => { try { projectPath(caller, folder); return true; } catch { return false; } };

/**
 * A folder of this computer that is mounted into a container is the computer's: reading and writing it
 * from inside is held to the caller's project as doing so from outside is. `whole`: everything below the
 * path is reached too, as a copy does. Returns the folder outside the project that would be.
 */
export function mountedOutside(caller: Caller, mounts: readonly Pick<MountRow, "type" | "source" | "target">[], given: string, whole = false): string | undefined {
  const path = cleanPath(given);
  const isIn = (one: string, folder: string) => one === folder || one.startsWith(`${folder.replace(/\/$/, "")}/`);
  const under = mounts.filter((mount) => isIn(path, mount.target)).sort((a, b) => b.target.length - a.target.length).slice(0, 1);
  return [...under, ...(whole ? mounts.filter((mount) => isIn(mount.target, path)) : [])].find((mount) => mount.type === "bind" && !isOwn(caller, mount.source))?.source;
}

/** The folder of this computer a volume is only another name for ("o=bind, device=…"); undefined for a volume of Docker's own. */
async function folderOf(box: Toolbox, caller: Caller, name: string): Promise<string | undefined> {
  const { options } = await ask<VolumeDetail>(box, caller, "GET", "/volumes/detail", { name });
  const option = (wanted: string) => options.find((entry) => entry.name === wanted)?.value ?? "";
  return /\br?bind\b/.test(option("o")) ? hostPath(option("device")) : undefined;
}
async function ownVolume(box: Toolbox, caller: Caller, name: string): Promise<void> {
  const folder = await folderOf(box, caller, name);
  if (folder !== undefined && !isOwn(caller, folder)) throw new ToolError(`The volume ${name} is ${folder} on this computer, which is outside your project.`);
}

/** The same for a path as it was given, which may lead into such a folder by a link, or over /proc. */
async function ownPath(box: Toolbox, caller: Caller, row: ContainerRow, path: string, into?: string): Promise<void> {
  const mounts = await Promise.all(row.mounts.map(async (mount) => {
    const folder = mount.type === "volume" && mount.name ? await folderOf(box, caller, mount.name) : undefined;
    return folder === undefined ? mount : { ...mount, type: "bind" as const, source: folder };
  }));
  if (!mounts.some((mount) => mount.type === "bind" && !isOwn(caller, mount.source))) return;
  const [real = path, ...targets] = await leadsTo(of(box), row.id, [path, ...mounts.map((mount) => mount.target)]);
  const outside = mountedOutside(caller, mounts.map((mount, at) => ({ ...mount, target: targets[at]! })), into === undefined ? real : posix.join(real, into), into !== undefined);
  if (outside) throw new ToolError(`${into === undefined ? path : posix.join(cleanPath(path), into)} in ${row.name} is, or has in it, ${outside} on this computer, which is outside your project.`);
}

interface FilesArgs { action: "list" | "read" | "copy_out" | "copy_in" | "write"; name?: string; volume?: string; path: string; local?: string; text?: string; limit?: number }

async function files(box: Toolbox, caller: Caller, args: FilesArgs): Promise<ToolResult> {
  const docker = await ready(box);
  if (Boolean(args.name) === Boolean(args.volume)) throw new ToolError("Name a container, or a volume.");
  const place = args.volume ? { volume: args.volume } : { container: docker.container(args.name).id };
  const what = args.volume ?? args.name!;
  // What is copied in goes below the path under its own name; what is copied out is all of it.
  if (args.name) await ownPath(box, caller, docker.container(args.name), args.path, args.action === "copy_in" ? basename(resolve(args.local ?? "")) : args.action === "copy_out" ? "." : undefined);
  else await ownVolume(box, caller, args.volume!);
  if (args.action === "list") {
    const found = await ask<FileList>(box, caller, "GET", "/files", { ...place, path: args.path });
    const { rows, more } = limited(found.entries, clamp(args.limit, 100, 1, 1000));
    return { text: found.entries.length ? `${what}:${found.path}\n${table(["NAME", "SIZE", "CHANGED", "MODE"], rows.map((row) => [`${row.name}${row.kind === "folder" ? "/" : row.link ? ` -> ${row.link}` : ""}`, row.kind === "file" ? bytes(row.size) : "", stamp(row.modifiedAt), row.mode]))}${more || (found.more ? "\n(there are more)" : "")}` : `${what}:${found.path} is empty.` };
  }
  if (args.action === "read") {
    const read = await ask<FileText>(box, caller, "GET", "/files/read", { ...place, path: args.path });
    if (read.binary) return { text: `${args.path} is not text (${bytes(read.size)}). copy_out brings it into your project.` };
    return { text: `${redact(read.text)}${read.truncated ? `\n(the first part of ${bytes(read.size)})` : ""}` };
  }
  if (args.action === "write") {
    if (args.text === undefined) throw new ToolError("Give the text.");
    await ask(box, caller, "POST", "/files/write", { ...place, path: args.path, text: args.text });
    return { text: `Wrote ${args.path} in ${what}.${args.volume ? "" : " A container's own files are lost when it is made anew, unless the path is on a volume."}` };
  }
  if (!args.local) throw new ToolError("Give local: a path in your project.");
  const local = projectPath(caller, args.local);
  if (args.action === "copy_out") mkdirSync(local, { recursive: true });
  const { job } = await ask<{ job: string }>(box, caller, "POST", args.action === "copy_out" ? "/files/download" : "/files/upload", args.action === "copy_out" ? { ...place, path: args.path, folder: local } : { ...place, path: args.path, from: [local] });
  return finish(box, job, 300);
}

interface VolumeArgs { action: "create" | "backup" | "restore" | "clone"; name: string; to?: string; file?: string; folder?: string; replace?: boolean; timeout_seconds?: number }

async function volume(box: Toolbox, caller: Caller, args: VolumeArgs): Promise<ToolResult> {
  await ready(box);
  if (args.action === "create") { await ask(box, caller, "POST", "/volumes/create", { name: args.name }); return { text: `Made the volume ${args.name}.` }; }
  if (args.action !== "restore" || of(box).volumes().some((row) => row.name === args.name)) await ownVolume(box, caller, args.name);
  const { job } = args.action === "clone" ? await ask<{ job: string }>(box, caller, "POST", "/volumes/clone", { from: args.name, to: args.to })
    : args.action === "backup" ? await ask<{ job: string }>(box, caller, "POST", "/volumes/backup", { name: args.name, folder: projectPath(caller, args.folder ?? ".") })
    : await ask<{ job: string }>(box, caller, "POST", "/volumes/restore", { name: args.name, file: projectPath(caller, args.file ?? ""), replace: args.replace === true });
  return finish(box, job, clamp(args.timeout_seconds, 300, 5, 600));
}

// ---------------- removing ----------------

const CLEAN: Record<string, object> = { stopped_containers: { containers: true }, untagged_images: { images: "dangling" }, unused_images: { images: "unused" }, build_cache: { cache: "unused" }, unused_networks: { networks: true } };

async function remove(box: Toolbox, caller: Caller, args: { what: string; name?: string; force?: boolean }): Promise<ToolResult> {
  const docker = await ready(box);
  const clean = CLEAN[args.what];
  if (clean) return finish(box, (await ask<{ job: string }>(box, caller, "POST", "/prune", clean as Record<string, unknown>)).job, 600);
  if (!args.name) throw new ToolError(`Name the ${args.what}.`);
  if (args.what === "container") {
    const row = docker.container(args.name);
    const result = await ask<ActionResult>(box, caller, "POST", "/containers/action", { ids: [row.id], action: "remove", force: args.force });
    return result.failed.length || result.pending.length ? failures(result, "Removed") : { text: `Removed the container ${row.name}.` };
  }
  if (args.what === "project" || args.what === "stack") {
    const ended = await finish(box, (await ask<{ job: string }>(box, caller, "POST", "/stacks/action", { name: args.name, action: "down" })).job, 300);
    return ended.isError ? ended : { text: `Took down the stack ${args.name}: its containers and networks are gone, its volumes are kept.` };
  }
  if (args.what === "volume") {
    const result = await ask<ActionResult>(box, caller, "POST", "/volumes/remove", { names: [args.name] });
    return result.failed.length ? failures(result, "Removed") : { text: `Removed the volume ${args.name}. Its data is gone.` };
  }
  if (args.what === "network") {
    const result = await ask<ActionResult | undefined>(box, caller, "POST", "/networks/remove", { ids: [args.name] });
    return result?.failed?.length ? failures(result, "Removed") : { text: `Removed the network ${args.name}.` };
  }
  // The name goes on as it was given. The service takes the beginning of an id only when it is long enough: "db" is one too, of some other image.
  const result = await ask<ActionResult>(box, caller, "POST", "/images/remove", { ids: [args.name], force: args.force });
  return result.failed.length ? failures(result, "Removed") : { text: `Removed the image ${args.name}.` };
}

// ---------------- the tools ----------------

const wait = (seconds: number) => z.number().optional().describe(`How long to wait for it (default ${seconds}, at most 600). It goes on by itself after that; docker { action: "job" } waits on.`);

const TOOLS: ToolDef[] = [
  {
    name: "docker", risk: "observe", reachesOut: (args) => args.action === "search", group: "docker", title: "Look at Docker",
    description: "Everything there is to see in Docker, in short lines: containers with ports and health, compose stacks, images, volumes, networks; one container or image in detail (inspect); logs of a container or of a whole stack; what containers use (stats), their processes (top), events, disk use, builds and their logs. " +
      "why: collects what is needed to find out why a container or a stack fails, in one call. Secrets are shown as (hidden). docker_control starts and stops, docker_exec runs a command inside, docker_remove removes.",
    schema: {
      action: z.enum(LOOK).optional().describe("Default status: containers and stacks together. job: wait for something you started. search: look on Docker Hub."),
      name: z.string().optional().describe("inspect, logs, top, why: the container (inspect: or an image). job: its id. search: what to look for. Otherwise only what has this in its name."),
      stack: z.string().optional().describe("logs, why: a whole compose stack instead of one container."),
      all: z.boolean().optional().describe("Stopped containers too."),
      lines: z.number().int().optional().describe("logs: how many of the last lines (default 60). builds with a name: lines of its log."),
      since: z.string().optional().describe('logs, events: only since then, e.g. "10m".'),
      contains: z.string().optional().describe("logs: only lines with this in them."),
      limit: z.number().int().optional().describe("How many to show (default 40)."),
      wait_seconds: wait(50),
    },
    maxSeconds: 620, run: (box, caller, args) => look(box, caller, args),
  },
  {
    name: "docker_control", risk: "act", group: "docker", title: "Start and stop in Docker",
    description: "Start, stop, restart, pause or end a container; start, stop or restart a whole compose stack or some of its services; or start Docker's engine itself and wait until it answers (no window opens). docker_compose brings a stack up from its file. The user sees it happen on Switchyard's Docker page.",
    schema: {
      action: z.enum(["start", "stop", "restart", "pause", "unpause", "kill", "start_docker"]),
      name: z.string().optional().describe("The container."),
      project: z.string().optional().describe("Or the compose stack."),
      services: z.array(z.string()).optional().describe("Only these services of the stack."),
      timeout_seconds: z.number().optional().describe("Default 60; for a stack 300, start_docker 120."),
    },
    maxSeconds: 620, run: (box, caller, args) => control(box, caller, args),
  },
  {
    // A tool of its own, apart from starting and stopping: a compose file can name any command and any folder.
    name: "docker_compose", risk: "act", shellLike: true, asksFirst: true, group: "docker", title: "Bring up a compose stack",
    // The question shows what the file mounts and which powers it asks for, read from the file.
    facts: (_box, caller, args) => {
      if (!args.folder || typeof args.folder !== "string") return args.project ? { about: `The stack "${String(args.project).slice(0, 80)}" as Docker knows it; its compose file is not read here.` } : undefined;
      try {
        const about = composeReach(projectPath(caller, args.folder));
        return about ? { about } : undefined;
      } catch {
        return undefined;
      }
    },
    description: "Bring a compose stack up from its file (up: makes what is missing, makes anew what changed), pull its images, build it, recreate it, or scale one service. Name a stack Docker knows, or the folder in your project with the compose file. A failure answers with the lines that say why. Taking a stack down is docker_remove { what: \"stack\" }.",
    schema: {
      action: z.enum(["up", "pull", "build", "recreate", "scale"]),
      project: z.string().optional().describe("The stack, as docker { action: \"stacks\" } lists it."),
      folder: z.string().optional().describe("Or the folder in your project with its compose file."),
      services: z.array(z.string()).optional().describe("Only these services. scale: the one service."),
      replicas: z.number().int().optional().describe("scale: how many of the service."),
      timeout_seconds: wait(300),
    },
    maxSeconds: 620, run: (box, caller, args) => compose(box, caller, args),
  },
  {
    name: "docker_exec", risk: "act", shellLike: true, asksFirst: true, group: "docker", title: "Run a command in a container",
    description: "Run a command inside a running container and get its code and output, without quoting for two shells: a line for its shell, or a list for no shell. For a database console, a migration, a look at a file. Secrets in the output are hidden. For something you type into, use term_open with docker exec -it.",
    schema: {
      name: z.string().describe("The container."),
      command: z.union([z.string(), z.array(z.string())]).describe('"ls -la /app", or ["psql", "-U", "app", "-c", "select 1"].'),
      user: z.string().optional().describe('Run as this user, e.g. "root".'),
      env: z.record(z.string(), z.string()).optional(),
      timeout_seconds: z.number().optional().describe("Default 60, at most 600."),
      max_chars: z.number().optional().describe("Budget for the output (default 8000)."),
    },
    maxSeconds: 620, run: (box, caller, args) => exec(box, caller, args),
  },
  {
    name: "docker_run", risk: "act", shellLike: true, asksFirst: true, group: "docker", title: "Run an image",
    description: "Make a container from an image and start it, fetching the image when it is not here. Ports are open to this computer only unless you name an address. Only folders of your own project can be mounted; volumes by name. It keeps running after your task; remove what you made for a test with docker_remove. For more than one service write a compose file and use docker_compose.",
    schema: {
      image: z.string().describe('"postgres:17-alpine"'), name: z.string().optional(),
      command: z.array(z.string()).optional().describe("Instead of the image's own command."),
      ports: z.array(z.string()).optional().describe('"8080:80", or "80" for any free port.'),
      env: z.record(z.string(), z.string()).optional(),
      mounts: z.array(z.string()).optional().describe('"./data:/data", "volume-name:/data", ":ro" at the end to read only.'),
      network: z.string().optional(), restart: z.enum(["no", "always", "unless-stopped", "on-failure"]).optional(),
      remove: z.boolean().optional().describe("Removed by itself when it ends."),
      memory_mb: z.number().optional(), cpus: z.number().optional(), timeout_seconds: wait(180),
    },
    maxSeconds: 620, run: (box, caller, args) => runImage(box, caller, args),
  },
  {
    name: "docker_image", risk: "act", reachesOut: true, group: "docker", title: "Pull, tag or check an image",
    description: "Pull an image, give one another name, or scan one for known vulnerabilities. A long pull goes on in the background and is waited for with docker { action: \"job\" }.",
    schema: {
      action: z.enum(["pull", "tag", "scan"]),
      ref: z.string().describe('The image: "nginx:1.29".'),
      new_ref: z.string().optional().describe("tag: the other name."),
      platform: z.string().optional().describe('pull: "linux/arm64"'), timeout_seconds: wait(300),
    },
    maxSeconds: 620, run: (box, caller, args) => image(box, caller, args),
  },
  {
    // Building and pushing are tools of their own: what the user allows is remembered for a tool, and
    // whoever may build must not thereby be allowed to publish.
    name: "docker_build", risk: "act", reachesOut: true, shellLike: true, asksFirst: true, group: "docker", title: "Build an image",
    description: "Build an image from a Dockerfile in your project. It goes on in the background when it takes longer than you wait; a build that fails answers with the lines that say why.",
    schema: {
      tag: z.string().optional().describe('The name to give it: "shop-api:dev".'),
      folder: z.string().optional().describe("The folder that is built, in your project (default your working folder)."),
      dockerfile: z.string().optional().describe("When it is not Dockerfile in that folder."),
      target: z.string().optional().describe("Stop at this stage."),
      args: z.record(z.string(), z.string()).optional().describe("Build arguments. Not for secrets: they stay in the image."),
      no_cache: z.boolean().optional(), platform: z.string().optional().describe('"linux/arm64"'), timeout_seconds: wait(600),
    },
    maxSeconds: 620, run: (box, caller, args) => build(box, caller, args),
  },
  {
    name: "docker_push", risk: "outward", group: "docker", title: "Push an image",
    description: "Send an image to its registry, with the login the user's docker has. Others can then have it: push only what you were asked to.",
    schema: { ref: z.string().describe('"ghcr.io/me/shop-api:1.4"'), timeout_seconds: wait(300) },
    maxSeconds: 620, run: (box, caller, args) => push(box, caller, args),
  },
  {
    name: "docker_files", risk: "act", riskFor: (args) => (args.action === "list" || args.action === "read" ? "observe" : "act"), group: "docker", title: "Files in a container or a volume",
    description: "List a folder, read or write a text file inside a container (also one that has stopped or has no shell) or a volume (also one nothing uses), or copy files and folders between it and your project.",
    schema: {
      action: z.enum(["list", "read", "write", "copy_out", "copy_in"]),
      name: z.string().optional().describe("The container."), volume: z.string().optional().describe("Or the volume."),
      path: z.string().describe("The path in there. copy_in: the folder it goes into."),
      local: z.string().optional().describe("copy_out: the folder in your project it goes into. copy_in: the file or folder of your project."),
      text: z.string().optional().describe("write: the whole new text."), limit: z.number().int().optional(),
    },
    maxSeconds: 620, run: (box, caller, args) => files(box, caller, args),
  },
  {
    // Restoring over a volume that has data replaces what is in it.
    name: "docker_volume", risk: "system", riskFor: (args) => (args.action === "restore" && args.replace ? "system" : "act"), group: "docker", title: "Make, back up, restore or copy a volume",
    description: "Make a volume, save one as a .tar.gz in your project, restore one from such a file (into a new volume; replace: true writes over one that has data), or copy one to a new name. Back a volume up before a risky migration.",
    schema: {
      action: z.enum(["create", "backup", "restore", "clone"]), name: z.string().describe("The volume. restore: the one it goes into."),
      to: z.string().optional().describe("clone: the new volume."), folder: z.string().optional().describe("backup: a folder in your project (default your working folder)."),
      file: z.string().optional().describe("restore: the .tar.gz in your project."), replace: z.boolean().optional(), timeout_seconds: wait(300),
    },
    maxSeconds: 620, run: (box, caller, args) => volume(box, caller, args),
  },
  {
    name: "docker_remove", risk: "system", group: "docker", title: "Remove from Docker",
    description: "Remove a container, an image, a volume (its data goes with it), a network, or a compose stack's containers (its volumes stay); or clean up: stopped_containers, untagged_images, unused_images (every image no container uses), build_cache, unused_networks. docker { action: \"disk\" } says how much each frees. This cannot be undone.",
    schema: {
      what: z.enum(["container", "image", "volume", "network", "project", "stack", ...Object.keys(CLEAN)] as [string, ...string[]]),
      name: z.string().optional(),
      force: z.boolean().optional().describe("A running container, or an image still in use, too."),
    },
    maxSeconds: 620, run: (box, caller, args) => remove(box, caller, args),
  },
];

export const area: ToolArea = {
  name: "docker",
  tools: TOOLS,
  init(box) {
    // The kill switch stops what agents have going in Docker; what the user started goes on.
    box.onFreeze((frozen) => { if (frozen) for (const job of box.docker?.jobs.running() ?? []) if (job.by) box.docker!.jobs.cancel(job.id); });
  },
};
