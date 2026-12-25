// One container or several: starting, stopping, making, and looking inside.
import { docker as command } from "./cli";
import { DockerError, ref } from "./engine";
import { envRows, hideSecrets, mountRows, time } from "./rows";
import { each, pause, type DockerService, type Routes } from "./service";
import type { ActionResult, ContainerAction, ContainerDetail, Health, PortRow, ProcessRow, RunSpec } from "./types";

const ACTIONS: ContainerAction[] = ["start", "stop", "restart", "pause", "unpause", "kill", "remove"];
/** The app gives up on a call after 30 seconds; what takes longer goes on and the state tells of it. */
const ANSWER_WITHIN_MS = 20_000;

/** Does one thing to several containers at once. */
export async function containerAction(docker: DockerService, given: string[], action: ContainerAction, options: { force?: boolean; volumes?: boolean } = {}): Promise<ActionResult> {
  if (!ACTIONS.includes(action)) throw new DockerError("That is not something a container can do.");
  if (!given.length) throw new DockerError("Name a container.");
  const rows = [...new Map(given.map((id) => { const row = docker.container(id); return [row.id, row] as const; })).values()];
  const result: ActionResult = { done: [], failed: [], pending: rows.map((row) => row.id) };
  const settle = (id: string) => (result.pending = result.pending.filter((other) => other !== id));
  const engine = docker.engine();
  const work = each(rows, 12, async (row) => {
    docker.mark(row.id, action);
    try {
      const path = `/containers/${row.id}`;
      // A container may take as long to stop as it was allowed to when it was made.
      const long = { timeoutMs: 600_000 };
      if (action === "remove") await engine.remove(path, { force: options.force === true, v: options.volumes === true }, long);
      else await engine.post(`${path}/${action}`, undefined, {}, long);
      result.done.push(row.id);
    } catch (err) {
      result.failed.push({ id: row.id, name: row.name, error: (err as Error).message });
    } finally {
      settle(row.id);
      docker.mark(row.id, null);
    }
  }).then(() => docker.readContainers().catch(() => {}));
  await Promise.race([work, pause(ANSWER_WITHIN_MS)]);
  return { ...result, done: [...result.done], failed: [...result.failed] };
}

const labelsOf = (labels: Record<string, string> | null | undefined) => Object.entries(labels ?? {}).map(([name, value]) => ({ name, value })).sort((a, b) => a.name.localeCompare(b.name));

/** "80/tcp": [{HostIp, HostPort}] and what is only exposed, as rows. */
function portsOf(raw: any): PortRow[] {
  const rows: PortRow[] = [];
  const bound = { ...(raw.HostConfig?.PortBindings ?? {}), ...Object.fromEntries(Object.entries(raw.NetworkSettings?.Ports ?? {}).filter(([, list]) => list)) } as Record<string, { HostIp?: string; HostPort?: string }[] | null>;
  for (const key of new Set([...Object.keys(raw.Config?.ExposedPorts ?? {}), ...Object.keys(bound)])) {
    const [port = "0", proto = "tcp"] = key.split("/");
    // The same port on IPv4 and IPv6 is one to a person; the IPv4 address is the one shown.
    const places = new Map([...(bound[key] ?? [])].filter((place) => place.HostPort).sort((a, b) => Number(b.HostIp?.includes(":") ?? false) - Number(a.HostIp?.includes(":") ?? false)).map((place) => [place.HostPort!, place]));
    if (!places.size) rows.push({ ip: "", host: null, container: Number(port), proto: proto as PortRow["proto"] });
    for (const place of places.values()) rows.push({ ip: place.HostIp ?? "", host: Number(place.HostPort), container: Number(port), proto: proto as PortRow["proto"] });
  }
  return rows.sort((a, b) => a.container - b.container);
}

/** `size`: how much it has written too, which Docker adds up file by file and takes seconds for. */
export async function containerDetail(docker: DockerService, given: unknown, size = false): Promise<ContainerDetail> {
  const row = docker.container(given);
  const engine = docker.engine();
  const raw = await engine.get<any>(`/containers/${row.id}/json`, size ? { size: true } : {}, { timeoutMs: 25_000 });
  const health = raw.State?.Health;
  const policy = raw.HostConfig?.RestartPolicy;
  // The name it was started from may point at a newer image by now: then starting it again as it is runs the old one.
  const now = await engine.get<any>(`/images/${ref(raw.Config?.Image || "none", "image")}/json`).then((image) => image?.Id as string, () => undefined);
  return {
    id: raw.Id, name: String(raw.Name ?? "").replace(/^\//, ""), image: raw.Config?.Image ?? "", imageId: raw.Image ?? "",
    platform: [raw.ImageManifestDescriptor?.platform?.os ?? raw.Platform, raw.ImageManifestDescriptor?.platform?.architecture].filter(Boolean).join("/"),
    command: raw.Config?.Cmd ?? [], entrypoint: raw.Config?.Entrypoint ?? [], workdir: raw.Config?.WorkingDir || "/", user: raw.Config?.User || "root", hostname: raw.Config?.Hostname ?? "",
    createdAt: time(raw.Created) ?? 0, startedAt: time(raw.State?.StartedAt), finishedAt: time(raw.State?.FinishedAt), exitCode: raw.State?.Running ? null : raw.State?.ExitCode ?? null,
    error: raw.State?.Error ?? "", oom: raw.State?.OOMKilled === true, restarts: raw.RestartCount ?? 0,
    restartPolicy: policy?.Name && policy.Name !== "no" ? (policy.MaximumRetryCount ? `${policy.Name}:${policy.MaximumRetryCount}` : policy.Name) : "no",
    outdated: Boolean(now && raw.Image && now !== raw.Image), env: envRows(raw.Config?.Env), labels: labelsOf(raw.Config?.Labels),
    ports: portsOf(raw), mounts: mountRows(raw.Mounts),
    networks: Object.entries((raw.NetworkSettings?.Networks ?? {}) as Record<string, any>).map(([name, net]) => ({ name, ip: net.IPAddress ?? "", ipv6: net.GlobalIPv6Address ?? "", gateway: net.Gateway ?? "", mac: net.MacAddress ?? "", aliases: net.Aliases ?? [] })),
    health: health ? { status: health.Status as Health, failing: health.FailingStreak ?? 0, test: (raw.Config?.Healthcheck?.Test ?? []).slice(1).join(" "), log: ((health.Log ?? []) as any[]).slice(-5).reverse().map((entry) => ({ at: time(entry.End) ?? 0, exitCode: entry.ExitCode ?? 0, output: String(entry.Output ?? "").trim().slice(0, 2000) })) } : null,
    limits: { memory: raw.HostConfig?.Memory ?? 0, cpus: (raw.HostConfig?.NanoCpus ?? 0) / 1e9, pids: raw.HostConfig?.PidsLimit ?? 0 },
    privileged: raw.HostConfig?.Privileged === true, tty: raw.Config?.Tty === true, logDriver: raw.HostConfig?.LogConfig?.Type ?? "",
    sizeRw: raw.SizeRw ?? null, raw: hideSecrets(raw),
  };
}

/** Windows' C:\Users\x is what Docker Desktop takes as it is; a name without a slash is a volume. */
export function createBody(spec: RunSpec): Record<string, unknown> {
  const port = (value: unknown, what: string) => { const number = Number(value); if (!Number.isInteger(number) || number < 1 || number > 65535) throw new DockerError(`${what} is not a port.`); return number; };
  const exposed: Record<string, object> = {};
  const bound: Record<string, { HostIp: string; HostPort: string }[]> = {};
  for (const entry of spec.ports ?? []) {
    const key = `${port(entry.container, `"${entry.container}"`)}/${entry.proto === "udp" ? "udp" : "tcp"}`;
    exposed[key] = {};
    // Without a host port Docker picks a free one.
    (bound[key] ??= []).push({ HostIp: entry.ip ?? "", HostPort: entry.host ? String(port(entry.host, `"${entry.host}"`)) : "" });
  }
  for (const entry of spec.env ?? []) if (!/^[^=\s]+$/.test(entry.name)) throw new DockerError(`"${entry.name}" is not a name for a variable.`);
  for (const entry of spec.mounts ?? []) {
    if (!entry.target?.startsWith("/")) throw new DockerError("A folder in the container starts with /.");
    if (!entry.source) throw new DockerError("Say which folder or volume to mount.");
  }
  return {
    Image: spec.image, ...(spec.command?.length ? { Cmd: spec.command } : {}), Env: (spec.env ?? []).map((entry) => `${entry.name}=${entry.value}`), ExposedPorts: exposed,
    HostConfig: {
      PortBindings: bound, AutoRemove: spec.remove === true, ...(spec.network ? { NetworkMode: spec.network } : {}),
      Mounts: (spec.mounts ?? []).map((entry) => ({ Type: entry.type === "volume" ? "volume" : "bind", Source: entry.source, Target: entry.target, ReadOnly: entry.readonly === true })),
      RestartPolicy: { Name: spec.remove ? "no" : spec.restart ?? "no" }, Memory: Math.max(0, Math.round(spec.memory ?? 0)), NanoCpus: Math.max(0, Math.round((spec.cpus ?? 0) * 1e9)),
    },
  };
}

/** Makes a container and starts it. A container that cannot be started is taken away again: its settings were wrong. */
export async function runContainer(docker: DockerService, spec: RunSpec): Promise<{ id: string; name: string }> {
  if (!spec.image?.trim()) throw new DockerError("Say which image to run.");
  if (spec.name && !/^[a-zA-Z0-9][\w.-]+$/.test(spec.name)) throw new DockerError("A container's name has letters, digits, dots, dashes and underscores only.");
  const engine = docker.engine();
  const made = await engine.post<{ Id: string }>("/containers/create", createBody(spec), { name: spec.name || undefined });
  try {
    await engine.post(`/containers/${made.Id}/start`);
  } catch (err) {
    await engine.remove(`/containers/${made.Id}`, { force: true, v: true }).catch(() => {});
    throw err;
  }
  await docker.readContainers();
  return { id: made.Id, name: docker.containers().find((row) => row.id === made.Id)?.name ?? spec.name ?? made.Id.slice(0, 12) };
}

const RESTART = /^(no|always|unless-stopped|on-failure(?::\d+)?)$/;

export const routes: Routes = {
  "POST /containers/action": (docker, { body }) => containerAction(docker, (Array.isArray(body.ids) ? body.ids : [body.id]).map(String), body.action, { force: body.force === true, volumes: body.volumes === true }),
  "GET /containers/inspect": (docker, { query }) => containerDetail(docker, query.get("id"), query.has("size")),
  "GET /containers/top": async (docker, { query }): Promise<{ processes: ProcessRow[] }> => {
    const answer = await docker.engine().get<{ Titles: string[]; Processes: string[][] | null }>(`/containers/${docker.container(query.get("id")).id}/top`, { ps_args: "aux" });
    const at = (name: string) => answer.Titles.findIndex((title) => title.toUpperCase() === name);
    const [pid, user, cpu, memory, spent, words] = [at("PID"), at("USER"), at("%CPU"), at("%MEM"), at("TIME"), at("COMMAND")];
    return { processes: (answer.Processes ?? []).map((row) => ({ pid: row[pid] ?? "", user: row[user] ?? "", cpu: row[cpu] ?? "", memory: row[memory] ?? "", time: row[spent] ?? "", command: row[words] ?? row.at(-1) ?? "" })) };
  },
  /** What it changed in its files since it was made. */
  "GET /containers/changes": async (docker, { query }) => {
    const changes = (await docker.engine().get<{ Path: string; Kind: number }[] | null>(`/containers/${docker.container(query.get("id")).id}/changes`)) ?? [];
    return { total: changes.length, changes: changes.slice(0, 2000).map((entry) => ({ path: entry.Path, kind: (["changed", "added", "deleted"] as const)[entry.Kind] ?? "changed" })) };
  },
  "POST /containers/rename": async (docker, { body }) => {
    const name = String(body.name ?? "").trim();
    if (!/^[a-zA-Z0-9][\w.-]+$/.test(name)) throw new DockerError("A container's name has letters, digits, dots, dashes and underscores only.");
    await docker.engine().post(`/containers/${docker.container(body.id).id}/rename`, undefined, { name });
  },
  /** Its limits and when it starts by itself; these change while it runs. */
  "POST /containers/update": async (docker, { body }) => {
    const change: Record<string, unknown> = {};
    if (body.restart !== undefined) {
      if (!RESTART.test(String(body.restart))) throw new DockerError("That is not a way to restart.");
      const [name, count] = String(body.restart).split(":");
      change.RestartPolicy = { Name: name, MaximumRetryCount: Number(count ?? 0) };
    }
    if (body.memory !== undefined) { change.Memory = Math.max(0, Math.round(Number(body.memory) || 0)); change.MemorySwap = change.Memory === 0 ? 0 : -1; }
    if (body.cpus !== undefined) change.NanoCpus = Math.max(0, Math.round((Number(body.cpus) || 0) * 1e9));
    await docker.engine().post(`/containers/${docker.container(body.id).id}/update`, change);
  },
  /** Runs an image. Fetching it first makes this a job. */
  "POST /containers/run": async (docker, { body }) => {
    const spec = body as RunSpec;
    if (!spec.pull) return runContainer(docker, spec);
    createBody(spec); // what is wrong with it is said before anything is fetched
    return { job: docker.jobs.start({ kind: "run", title: `Run ${spec.image}`, target: { type: "image", id: spec.image } }, async (job) => {
      await docker.pull(spec.image, job);
      const made = await runContainer(docker, spec);
      return `${made.name} is running`;
    }).id };
  },
  /** An image from a container as it is now. */
  "POST /containers/commit": async (docker, { body }) => {
    const [repo, tag] = splitTag(String(body.ref ?? ""));
    await docker.engine().post("/commit", {}, { container: docker.container(body.id).id, repo, tag, pause: true }, { timeoutMs: 25_000 });
  },
  /** The same container again from the image its name has now: what "recreate" is in compose. */
  "POST /containers/recreate": (docker, { body }) => {
    const row = docker.container(body.id);
    if (!row.stack || !row.service) throw new DockerError("Only a container of a stack can be made anew: the compose file says how.");
    const stack = docker.knownStack(row.stack);
    return { job: docker.jobs.start({ kind: "stack", title: `Recreate ${row.name}`, target: { type: "stack", id: row.stack } }, async (job) => {
      await command(docker.context(), ["compose", ...composeArgs(stack), "--progress", "plain", "up", "--detach", "--no-deps", "--force-recreate", row.service], { cwd: stack.folder || undefined, signal: job.signal, onLine: (line) => job.say(line) });
      return `${row.service} was made anew`;
    }).id };
  },
};

/** "ghcr.io/a/b:1.2" as its name and its tag. The colon of a registry's port is not a tag's. */
export function splitTag(text: string): [string, string] {
  const clean = text.trim();
  if (!/^[a-z0-9][\w.\-/:]*$/i.test(clean)) throw new DockerError("An image's name has lower-case letters, digits, dots, dashes and slashes, and may end with :tag.");
  const at = clean.lastIndexOf(":");
  return at > clean.lastIndexOf("/") ? [clean.slice(0, at), clean.slice(at + 1)] : [clean, "latest"];
}

/** How compose is told which stack: by its name and its own files, from its own folder. */
export function composeArgs(stack: { name: string; files: string[]; folder: string; envFiles?: string[] }): string[] {
  return ["-p", stack.name, ...stack.files.flatMap((file) => ["-f", file]), ...(stack.files.length && stack.folder ? ["--project-directory", stack.folder] : []), ...(stack.envFiles ?? []).flatMap((file) => ["--env-file", file])];
}
