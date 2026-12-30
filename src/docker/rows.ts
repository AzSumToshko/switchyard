// Docker's own answers turned into the rows of types.ts. Nothing here asks the engine anything,
// so all of it is tested on written-down answers.
import { localPath } from "../ide/netlink";
import { redact } from "../reportkit";
import type { ContainerRow, ContainerState, EnvRow, Health, ImageRow, MountRow, NetworkRow, PortRow, ServiceRow, StackRow, Stat, VolumeRow } from "./types";

export const LABEL = {
  project: "com.docker.compose.project",
  service: "com.docker.compose.service",
  number: "com.docker.compose.container-number",
  files: "com.docker.compose.project.config_files",
  folder: "com.docker.compose.project.working_dir",
  envFile: "com.docker.compose.project.environment_file",
  dependsOn: "com.docker.compose.depends_on",
  oneoff: "com.docker.compose.oneoff",
  volume: "com.docker.compose.volume",
  /** On what Switchyard makes for its own use (a container to read a volume with): never listed. */
  own: "dev.switchyard.helper",
} as const;

const ZERO_TIME = /^0001-01-01/;
export const time = (text: unknown): number | null => {
  if (typeof text === "number") return text > 0 ? text * 1000 : null;
  if (typeof text !== "string" || !text || ZERO_TIME.test(text)) return null;
  const at = Date.parse(text);
  return Number.isFinite(at) ? at : null;
};

/** Ports as the engine lists them, once per port: the same one on IPv4 and IPv6 is one to a person. */
export function portRows(ports: { IP?: string; PrivatePort: number; PublicPort?: number; Type?: string }[] | null | undefined): PortRow[] {
  const seen = new Map<string, PortRow>();
  for (const port of ports ?? []) {
    const row: PortRow = { ip: port.PublicPort ? port.IP ?? "" : "", host: port.PublicPort ?? null, container: port.PrivatePort, proto: (port.Type ?? "tcp") as PortRow["proto"] };
    const key = `${row.host}/${row.container}/${row.proto}`;
    const known = seen.get(key);
    if (!known || (known.ip.includes(":") && !row.ip.includes(":"))) seen.set(key, row);
  }
  // Published ones first, and a port that is both published and exposed only once.
  const rows = [...seen.values()];
  return rows.filter((row) => row.host !== null || !rows.some((other) => other.host !== null && other.container === row.container && other.proto === row.proto))
    .sort((a, b) => Number(a.host === null) - Number(b.host === null) || a.container - b.container);
}

export function mountRows(mounts: any[] | null | undefined): MountRow[] {
  return (mounts ?? []).map((mount) => ({ type: (mount.Type ?? "bind") as MountRow["type"], name: mount.Name ?? "", source: hostPath(mount.Source ?? ""), target: mount.Destination ?? mount.Target ?? "", writable: mount.RW !== false }));
}

/** Docker Desktop shows a Windows folder by its place in its own Linux: "/run/desktop/mnt/host/c/Users/x" is C:\Users\x. */
export function hostPath(path: string): string {
  const match = /^\/(?:run\/desktop\/mnt\/host|host_mnt|mnt\/host)\/([a-z])(\/.*)?$/.exec(path);
  return match ? `${match[1]!.toUpperCase()}:${(match[2] ?? "\\").replace(/\//g, "\\")}` : path;
}

const STATES: ContainerState[] = ["running", "paused", "restarting", "exited", "created", "dead", "removing"];

/** Codes of a container that was asked to stop, not of one that failed: 130, 137 and 143 are Ctrl+C, kill and terminate. */
const ASKED = [0, 130, 137, 143];

/** Why a container needs looking at, in a few words; empty when it does not. */
export function problemOf(row: Pick<ContainerRow, "state" | "health" | "exitCode" | "oom" | "restarts">): string {
  if (row.oom && row.state !== "running") return "Ran out of memory";
  if (row.state === "restarting") return "Keeps restarting";
  if (row.state === "dead") return "Could not be removed";
  if (row.state === "running" && row.health === "unhealthy") return "Unhealthy";
  if (row.state === "exited" && row.exitCode !== null && !ASKED.includes(row.exitCode)) return `Exited with code ${row.exitCode}`;
  return "";
}

/** What only an inspection of one container tells: the list leaves it out. */
export interface Inspected { startedAt: number | null; finishedAt: number | null; exitCode: number | null; restarts: number; oom: boolean; image: string }
export const inspected = (raw: any): Inspected => ({
  startedAt: time(raw.State?.StartedAt), finishedAt: time(raw.State?.FinishedAt), exitCode: raw.State?.ExitCode ?? null,
  restarts: raw.RestartCount ?? 0, oom: raw.State?.OOMKilled === true, image: raw.Config?.Image ?? "",
});

export function containerRow(raw: any, more: Inspected | undefined, doing: ContainerRow["doing"] = null): ContainerRow {
  const labels = (raw.Labels ?? {}) as Record<string, string>;
  const status = String(raw.Status ?? "");
  const state = STATES.includes(raw.State) ? (raw.State as ContainerState) : "created";
  const told = String(raw.Health?.Status ?? /\((healthy|unhealthy|health: starting)\)/.exec(status)?.[1] ?? "").replace("health: ", "");
  const code = /^Exited \((\d+)\)/.exec(status)?.[1];
  const row: ContainerRow = {
    id: raw.Id, name: String(raw.Names?.[0] ?? raw.Id.slice(0, 12)).replace(/^\//, ""),
    // The list gives only the id once another image has taken the name; what it was started from is in the inspection.
    image: /^sha256:/.test(raw.Image) && more?.image ? more.image : raw.Image, imageId: raw.ImageID ?? "",
    command: raw.Command ?? "", createdAt: (raw.Created ?? 0) * 1000, state, status,
    health: state === "running" && ["healthy", "unhealthy", "starting"].includes(told) ? (told as Health) : null,
    exitCode: state === "running" || state === "paused" || state === "created" ? null : code !== undefined ? Number(code) : more?.exitCode ?? null,
    startedAt: more?.startedAt ?? null, finishedAt: state === "running" || state === "paused" ? null : more?.finishedAt ?? null,
    restarts: more?.restarts ?? 0, oom: more?.oom ?? false,
    ports: portRows(raw.Ports), mounts: mountRows(raw.Mounts), networks: Object.keys(raw.NetworkSettings?.Networks ?? {}),
    stack: labels[LABEL.project] ?? "", service: labels[LABEL.service] ?? "", doing, problem: "",
  };
  row.problem = problemOf(row);
  return row;
}

// ---------------- secrets ----------------

const SECRET_NAME = /(?:^|_|-|\b)(?:pass(?:word|wd|phrase)?|pwd|secret|token|api_?key|apikey|access_?key|private_?key|credentials?|auth|salt|jwt|dsn|connection_?string|encryption_?key|signing_?key|key)(?:$|_|-|\b)/i;
/** Names that look like one of those and never hold one. */
const NOT_SECRET = /^(?:GPG_KEYS?|.*_KEYS?_(?:URL|ID|PATH|FILE)|.*(?:PASSWORD|SECRET|TOKEN|KEY)_FILE|AUTHOR|.*_AUTH_(?:URL|METHOD|ENABLED)|SSH_AUTH_SOCK)$/i;

export function envRows(env: string[] | null | undefined): EnvRow[] {
  return (env ?? []).map((entry) => {
    const at = entry.indexOf("=");
    const name = at < 0 ? entry : entry.slice(0, at);
    const value = at < 0 ? "" : entry.slice(at + 1);
    const byName = SECRET_NAME.test(name) && !NOT_SECRET.test(name);
    return { name, value, secret: value !== "" && (byName || redact(value) !== value) };
  });
}

const HIDDEN = "[hidden]";
/** An inspection as Docker gave it, with what looks like a secret taken out of the environment, commands and labels. */
export function hideSecrets(raw: any): any {
  const env = (list: string[] | null | undefined) => (list ? envRows(list).map((row) => `${row.name}=${row.secret ? HIDDEN : row.value}`) : list);
  const words = (value: any): any => (typeof value === "string" ? redact(value) : Array.isArray(value) ? value.map(words) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, words(entry)])) : value);
  const copy = structuredClone(raw);
  for (const part of [copy?.Config, copy?.ContainerConfig, copy?.config]) if (part?.Env) part.Env = env(part.Env);
  return words(copy);
}

// ---------------- images, volumes, networks ----------------

export function imageRow(raw: any, containers: ContainerRow[]): ImageRow {
  const tags = ((raw.RepoTags ?? []) as string[]).filter((tag) => tag && tag !== "<none>:<none>");
  return {
    id: raw.Id, tags, digests: (raw.RepoDigests ?? []) as string[], createdAt: (raw.Created ?? 0) * 1000, size: raw.Size ?? 0,
    usedBy: containers.filter((row) => row.imageId === raw.Id).map((row) => row.id), dangling: tags.length === 0,
  };
}

const pairs = (labels: Record<string, string> | null | undefined) => Object.entries(labels ?? {}).map(([name, value]) => ({ name, value })).sort((a, b) => a.name.localeCompare(b.name));

export function volumeRow(raw: any, containers: ContainerRow[], size: number | null): VolumeRow {
  const labels = (raw.Labels ?? {}) as Record<string, string>;
  return {
    name: raw.Name, driver: raw.Driver ?? "local", createdAt: time(raw.CreatedAt), size,
    usedBy: containers.filter((row) => row.mounts.some((mount) => mount.type === "volume" && mount.name === raw.Name)).map((row) => row.id),
    anonymous: "com.docker.volume.anonymous" in labels || /^[0-9a-f]{64}$/.test(raw.Name), stack: labels[LABEL.project] ?? "", labels: pairs(labels),
  };
}

export function networkRow(raw: any, containers: ContainerRow[]): NetworkRow {
  const config = (raw.IPAM?.Config ?? []) as { Subnet?: string; Gateway?: string }[];
  return {
    id: raw.Id, name: raw.Name, driver: raw.Driver ?? "", scope: raw.Scope ?? "", internal: raw.Internal === true,
    subnets: config.flatMap((entry) => (entry.Subnet ? [entry.Subnet] : [])), gateways: config.flatMap((entry) => (entry.Gateway ? [entry.Gateway] : [])),
    createdAt: time(raw.Created), stack: raw.Labels?.[LABEL.project] ?? "", usedBy: containers.filter((row) => row.networks.includes(raw.Name)).map((row) => row.id),
    builtin: ["bridge", "host", "none"].includes(raw.Name),
  };
}

// ---------------- stacks ----------------

/** What is kept of a stack, so it is still listed when it has no containers. */
export interface KnownStack { name: string; files: string[]; folder: string; envFiles?: string[]; services?: string[]; seenAt: number }

/** "db:service_healthy:false,cache:service_started:true" */
export function dependencies(text: string | undefined): ServiceRow["dependsOn"] {
  return (text ?? "").split(",").filter(Boolean).map((entry) => {
    const [service = "", condition = ""] = entry.split(":");
    return { service, condition: /healthy/.test(condition) ? "healthy" as const : /completed/.test(condition) ? "completed" as const : "started" as const };
  });
}

const once = <T>(list: T[]): T[] => [...new Set(list)];

/** Longer than any compose file's or folder's path a person keeps. */
const LONGEST_LABEL_PATH = 1024;

/**
 * Whether a compose file or folder that a container's labels name may be looked at. Labels come
 * with the image as much as from compose, so they are anyone's text: only a plain path on this
 * computer's own drives is taken (localPath). Another computer's share would make Windows sign in
 * to it, and a very long name ends Bun itself; neither is handed to the file system or to compose.
 */
export const composePath = (path: unknown): path is string => typeof path === "string" && localPath(path, LONGEST_LABEL_PATH);

/** A stack with only the paths that may be looked at (composePath); the others are as good as gone. A stack saved before this rule loads through it too. */
export function localStack(stack: KnownStack): KnownStack {
  const files = Array.isArray(stack.files) ? stack.files.filter((file) => composePath(file)) : [];
  const envFiles = Array.isArray(stack.envFiles) ? stack.envFiles.filter((file) => composePath(file)) : undefined;
  return { ...stack, files, folder: composePath(stack.folder) ? stack.folder : "", ...(envFiles ? { envFiles } : {}) };
}

/** A stack from the labels compose puts on its containers. */
export function knownFrom(raws: any[]): KnownStack[] {
  const found = new Map<string, KnownStack>();
  for (const raw of raws) {
    const labels = (raw.Labels ?? {}) as Record<string, string>;
    const name = labels[LABEL.project];
    if (!name || found.has(name)) continue;
    const list = (text: unknown) => (typeof text === "string" ? text.split(",").filter(Boolean) : []);
    found.set(name, localStack({ name, files: list(labels[LABEL.files]), folder: labels[LABEL.folder] ?? "", envFiles: list(labels[LABEL.envFile]), seenAt: Date.now() }));
  }
  return [...found.values()];
}

export function stackRows(raws: any[], containers: ContainerRow[], known: KnownStack[], exists: (path: string) => boolean, jobOf: (name: string) => string | null = () => null): StackRow[] {
  const byId = new Map(raws.map((raw) => [raw.Id as string, (raw.Labels ?? {}) as Record<string, string>]));
  const rows = known.map((stack): StackRow => {
    // A one-off ("docker compose run") is a container of the stack and not of its services.
    const own = containers.filter((row) => row.stack === stack.name && byId.get(row.id)?.[LABEL.oneoff] !== "True");
    const services = new Map<string, ServiceRow>();
    for (const name of stack.services ?? []) services.set(name, { name, image: "", containers: [], running: 0, dependsOn: [], ports: [], networks: [], volumes: [] });
    for (const row of own) {
      const service = services.get(row.service) ?? { name: row.service, image: "", containers: [], running: 0, dependsOn: [], ports: [], networks: [], volumes: [] };
      service.image = row.image;
      service.containers.push(row.id);
      if (row.state === "running") service.running++;
      service.dependsOn = dependencies(byId.get(row.id)?.[LABEL.dependsOn]);
      service.ports = once([...service.ports, ...row.ports]);
      service.networks = once([...service.networks, ...row.networks]);
      service.volumes = once([...service.volumes, ...row.mounts.filter((mount) => mount.type === "volume").map((mount) => mount.name)]);
      services.set(row.service, service);
    }
    const running = own.filter((row) => row.state === "running").length;
    // A service that runs once and ends well (a migration) does not make a running stack a partial one.
    const waiting = own.filter((row) => row.state !== "running" && !(row.state === "exited" && row.exitCode === 0)).length;
    return {
      name: stack.name, state: !own.length ? "down" : !running ? "stopped" : waiting ? "partial" : "running",
      files: stack.files, folder: stack.folder, fileMissing: !stack.files.length || !stack.files.every((file) => composePath(file) && exists(file)),
      services: [...services.values()].sort((a, b) => a.name.localeCompare(b.name)), running, total: own.length, problems: own.filter((row) => row.problem).length,
      networks: once(own.flatMap((row) => row.networks)).sort(), volumes: once(own.flatMap((row) => row.mounts.filter((mount) => mount.type === "volume").map((mount) => mount.name))).sort(),
      job: jobOf(stack.name),
    };
  });
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}

// ---------------- figures ----------------

/** The counters of one reading that rates are worked out from. */
export interface Counters { at: number; rx: number; tx: number; read: number; write: number }

/** One reading of /containers/<id>/stats, as docker's own command works it out. */
export function statOf(raw: any, before: Counters | undefined): { stat: Stat; counters: Counters } {
  const cpu = (raw.cpu_stats?.cpu_usage?.total_usage ?? 0) - (raw.precpu_stats?.cpu_usage?.total_usage ?? 0);
  const system = (raw.cpu_stats?.system_cpu_usage ?? 0) - (raw.precpu_stats?.system_cpu_usage ?? 0);
  const cores = raw.cpu_stats?.online_cpus || raw.cpu_stats?.cpu_usage?.percpu_usage?.length || 1;
  const usage = raw.memory_stats?.usage ?? 0;
  // What the system keeps of files is given back when somebody needs it: not counted, as docker stats does.
  const cache = raw.memory_stats?.stats?.inactive_file ?? raw.memory_stats?.stats?.total_inactive_file ?? 0;
  const nets = Object.values((raw.networks ?? {}) as Record<string, { rx_bytes?: number; tx_bytes?: number }>);
  const disk = (kind: string) => ((raw.blkio_stats?.io_service_bytes_recursive ?? []) as { op: string; value: number }[]).filter((entry) => entry.op?.toLowerCase() === kind).reduce((sum, entry) => sum + entry.value, 0);
  const counters: Counters = { at: time(raw.read) ?? Date.now(), rx: nets.reduce((sum, net) => sum + (net.rx_bytes ?? 0), 0), tx: nets.reduce((sum, net) => sum + (net.tx_bytes ?? 0), 0), read: disk("read"), write: disk("write") };
  const seconds = before ? (counters.at - before.at) / 1000 : 0;
  const rate = (now: number, then: number | undefined) => (seconds > 0 && then !== undefined ? Math.max(0, Math.round((now - then) / seconds)) : 0);
  return {
    counters,
    stat: {
      cpu: system > 0 && cpu > 0 ? Math.round((cpu / system) * cores * 1000) / 10 : 0,
      mem: Math.max(0, usage > cache ? usage - cache : usage), limit: raw.memory_stats?.limit ?? 0,
      rx: rate(counters.rx, before?.rx), tx: rate(counters.tx, before?.tx), read: rate(counters.read, before?.read), write: rate(counters.write, before?.write),
      pids: raw.pids_stats?.current ?? 0,
    },
  };
}
