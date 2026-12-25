// The disk: what takes room, what each kind of cleaning would take away, and the cleaning.
//
// Docker cleans by rules of its own, and what it says before it does is less than what it does. So
// the plan is worked out here by those same rules (they were read in the engine's source, 29.1:
// daemon/prune.go, daemon/containerd/image_prune.go, daemon/volume/service/service.go, and
// buildkit's cache/manager.go), and the cleaning itself is left to the engine.
//
// Adding everything up takes Docker ten to twenty seconds here. So the page is answered at once
// from the lists there are, the measuring goes on by itself, and its answer is kept for a minute.
import { readFileSync, statfsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { currentContext } from "./contexts";
import { DockerError, type Engine } from "./engine";
import { sizeText } from "./images";
import type { JobHandle } from "./jobs";
import { MAX_WAIT_MS, pause, type DockerService, type Routes } from "./service";
import type { DiskPlan, DiskView, PruneRequest } from "./types";
import { letGo } from "./volumes";

const FRESH_MS = 60_000;
const MEASURE_MS = 180_000;
const ANONYMOUS = "com.docker.volume.anonymous";

/** What the plan is worked out from: Docker's own lists, only as much of them as the rules look at. */
export interface Contents {
  /** `image` is the name it was made from, which the rules go by. `on`: it runs, or is paused. */
  containers: { id: string; on: boolean; image: string; imageId: string; volumes: string[]; networks: string[]; size: number }[];
  /** `shared` is the part of its size that another image has too. */
  images: { id: string; tags: string[]; digests: string[]; size: number; shared: number }[];
  volumes: { name: string; driver: string; labels: string[]; options: boolean; size: number | null }[];
  networks: { name: string; builtin: boolean }[];
  cache: { id: string; parents: string[]; type: string; inUse: boolean; shared: boolean; size: number }[];
}

/** "alpine" and "docker.io/library/alpine:latest" are one name. */
export function fullName(image: string): string {
  const [named = "", digest] = image.split("@");
  const tagged = named.lastIndexOf(":") > named.lastIndexOf("/") ? named : digest ? named : `${named}:latest`;
  const first = tagged.split("/")[0]!;
  const whole = !tagged.includes("/") ? `docker.io/library/${tagged}` : /[.:]|^localhost$/.test(first) ? tagged : `docker.io/${tagged}`;
  return `${whole.replace(/^index\.docker\.io\//, "docker.io/")}${digest ? `@${digest}` : ""}`;
}

/**
 * An image goes with its last name. A name stays when a container was made from it, also when it
 * has come to mean a newer image since; and an image that a container was made from by its id
 * keeps one name. Untagged ones stay while any container, stopped ones included, comes from them.
 */
function removedImages(images: Contents["images"], containers: Contents["containers"], all: boolean): Contents["images"] {
  const names = new Set(containers.flatMap(({ image }) => { const full = fullName(image); return [full, ...(/:[\w.-]+@/.test(full) ? [full.split("@")[0]!] : [])]; }));
  const byId = new Set(containers.filter(({ image, imageId }) => imageId.startsWith(`sha256:${image.replace(/^sha256:/, "")}`) || image.endsWith(`@${imageId}`)).map((container) => container.imageId));
  const used = new Set(containers.map((container) => container.imageId));
  return images.filter(({ id, tags, digests }) => {
    if (!tags.length && !digests.length) return !used.has(id);
    return all && !byId.has(id) && ![...tags, ...(tags.length ? [] : digests)].some((name) => names.has(fullName(name)));
  });
}

/** Cache that is in use stays, and so does everything it is built on. Without `all`, so do the build's own tools and what an image still shares. */
function removedCache(cache: Contents["cache"], all: boolean): Contents["cache"] {
  const byId = new Map(cache.map((record) => [record.id, record]));
  const kept = new Set<string>();
  const keep = (id: string) => { const queue = [id]; for (let next = queue.pop(); next !== undefined; next = queue.pop()) { if (kept.has(next)) continue; kept.add(next); queue.push(...(byId.get(next)?.parents ?? [])); } };
  for (const record of cache) if (record.inUse || (!all && (record.shared || record.type === "internal" || record.type === "frontend"))) keep(record.id);
  return cache.filter((record) => !kept.has(record.id));
}

const total = (sizes: (number | null)[]): number => sizes.reduce<number>((sum, size) => sum + Math.max(0, size ?? 0), 0);

/** What each kind of cleaning would remove, if it were the only one. */
export function planOf(contents: Contents, containers = contents.containers): DiskPlan {
  const images = (all: boolean) => { const gone = removedImages(contents.images, containers, all); return { count: gone.length, size: total(gone.map((image) => image.size - Math.max(0, image.shared))) }; };
  const held = new Set(containers.flatMap((container) => container.volumes));
  // Volumes of other drivers, and those with options (a network share, a folder of the computer), are never cleaned away.
  const free = contents.volumes.filter((volume) => !held.has(volume.name) && volume.driver === "local" && !volume.options);
  const volumes = (list: Contents["volumes"]) => ({ count: list.length, size: total(list.map((volume) => volume.size)) });
  const joined = new Set(containers.filter((container) => container.on).flatMap((container) => container.networks));
  const cache = removedCache(contents.cache, false);
  const stopped = containers.filter((container) => !container.on);
  return {
    containers: { count: stopped.length, size: total(stopped.map((container) => container.size)) },
    dangling: images(false), unused: images(true),
    // The label and not the look of the name: Docker leaves the ones from before it had the label.
    anonymous: volumes(free.filter((volume) => volume.labels.includes(ANONYMOUS))), volumes: volumes(free),
    networks: { count: contents.networks.filter((network) => !network.builtin && !joined.has(network.name)).length },
    cache: { count: cache.length, size: total(cache.map((record) => record.size)) },
  };
}

/** The whole answer. `imagesSize`: with every layer counted once, which only Docker can tell. */
export function viewOf(contents: Contents, at: number, imagesSize?: number): Omit<DiskView, "file"> {
  const { containers, images, volumes, cache } = contents;
  const plan = planOf(contents);
  const all = removedCache(cache, true);
  // What an image shares with the cache is there once and goes only with the image.
  const cacheAll = { count: all.length, size: total(all.filter((record) => !record.shared).map((record) => record.size)) };
  const used = new Set(containers.map((container) => container.imageId));
  const held = new Set(containers.flatMap((container) => container.volumes));
  return {
    at, plan, cacheAll, afterContainers: planOf(contents, containers.filter((container) => container.on)),
    images: { count: images.length, active: images.filter((image) => used.has(image.id)).length, size: imagesSize ?? total(images.map((image) => image.size)), reclaimable: plan.unused.size },
    containers: { count: containers.length, active: containers.filter((container) => container.on).length, size: total(containers.map((container) => container.size)), reclaimable: plan.containers.size },
    volumes: { count: volumes.length, active: volumes.filter((volume) => held.has(volume.name)).length, size: total(volumes.map((volume) => volume.size)), reclaimable: plan.volumes.size },
    cache: { count: cache.length, active: cache.filter((record) => record.inUse).length, size: total(cache.map((record) => record.size)), reclaimable: cacheAll.size },
  };
}

// ---------------- asking Docker ----------------

const ON = ["running", "paused", "restarting"];

/** What the lists that are kept anyway tell: every count, and the sizes that are known. */
function known(docker: DockerService): Contents {
  return {
    containers: docker.containers().map((row) => ({ id: row.id, on: ON.includes(row.state), image: row.image, imageId: row.imageId, volumes: row.mounts.filter((mount) => mount.type === "volume").map((mount) => mount.name), networks: row.networks, size: 0 })),
    images: docker.images().map((row) => ({ id: row.id, tags: row.tags, digests: realDigests(row.digests), size: row.size, shared: 0 })),
    volumes: docker.volumes().map((row) => ({ name: row.name, driver: row.driver, labels: row.labels.map((label) => label.name), options: false, size: row.size })),
    networks: docker.networks().map((row) => ({ name: row.name, builtin: row.builtin })),
    cache: [],
  };
}
const realDigests = (digests: string[] | null | undefined): string[] => (digests ?? []).filter((digest) => !digest.startsWith("<none>"));

interface Measured { at: number; contents: Contents; imagesSize: number | undefined }

async function measure(docker: DockerService): Promise<Measured> {
  const engine = docker.engine();
  const ask = (type: string) => engine.get<any>("/system/df", { type }, { timeoutMs: MEASURE_MS });
  const [images, containers, cache, volumes] = await Promise.all([ask("image"), ask("container"), ask("build-cache"), engine.get<{ Volumes: any[] | null }>("/volumes"), docker.measureVolumes(), docker.readNetworks()]);
  const names = new Map(docker.containers().map((row) => [row.id, row.image]));
  const sizes = new Map(docker.volumes().map((row) => [row.name, row.size]));
  const list = (answer: any, old: string, now: string): any[] => answer?.[old] ?? answer?.[now]?.Items ?? [];
  return {
    at: Date.now(),
    imagesSize: images?.LayersSize ?? images?.ImageUsage?.TotalSize,
    contents: {
      containers: list(containers, "Containers", "ContainerUsage").map((raw) => ({
        // The list has the id in place of a name that means another image by now; the name is in the inspection.
        id: raw.Id, on: ON.includes(raw.State), image: names.get(raw.Id) ?? raw.Image ?? "", imageId: raw.ImageID ?? "", size: raw.SizeRw ?? 0,
        volumes: (raw.Mounts ?? []).filter((mount: any) => mount.Type === "volume").map((mount: any) => mount.Name), networks: Object.keys(raw.NetworkSettings?.Networks ?? {}),
      })),
      images: list(images, "Images", "ImageUsage").map((raw) => ({ id: raw.Id, tags: (raw.RepoTags ?? []).filter((tag: string) => tag && tag !== "<none>:<none>"), digests: realDigests(raw.RepoDigests), size: raw.Size ?? 0, shared: raw.SharedSize ?? 0 })),
      volumes: (volumes.Volumes ?? []).map((raw) => ({ name: raw.Name, driver: raw.Driver ?? "local", labels: Object.keys(raw.Labels ?? {}), options: Object.keys(raw.Options ?? {}).length > 0, size: sizes.get(raw.Name) ?? null })),
      networks: docker.networks().map((row) => ({ name: row.name, builtin: row.builtin })),
      cache: list(cache, "BuildCache", "BuildCacheUsage").map((raw) => ({ id: raw.ID, parents: raw.Parents ?? (raw.Parent ? [raw.Parent] : []), type: raw.Type ?? "", inUse: raw.InUse === true, shared: raw.Shared === true, size: raw.Size ?? 0 })),
    },
  };
}

interface Kept { last?: Measured; running?: Promise<void>; problem: string; /** When a cleaning ended: what was being measured then counts what is gone. */ cleanedAt?: number }
/** By engine: when another one is chosen, the plan must not speak of what the last one had. */
const kept = new WeakMap<Engine, Kept>();
const keptFor = (docker: DockerService): Kept => { const engine = docker.engine(); const found = kept.get(engine) ?? { problem: "" }; kept.set(engine, found); return found; };

/** At most one at a time: whoever asks meanwhile waits for the same one. */
function measuring(docker: DockerService): Promise<void> {
  const mine = keptFor(docker);
  const began = Date.now();
  return (mine.running ??= measure(docker).then((last) => { if (began >= (mine.cleanedAt ?? 0)) mine.last = last; mine.problem = ""; }, (err) => { mine.problem = (err as Error).message; }).finally(() => { mine.running = undefined; docker.wake(); }));
}

async function disk(docker: DockerService, fresh: boolean): Promise<DiskView> {
  await docker.now();
  const mine = keptFor(docker);
  const age = Date.now() - (mine.last?.at ?? 0);
  if (fresh ? age > 3000 : age > FRESH_MS) void measuring(docker);
  if (fresh && mine.running) {
    const late = pause(MAX_WAIT_MS);
    await Promise.race([mine.running, late]);
    // That one began before a cleaning ended and was thrown away: the next is on its way.
    if (!mine.last && !mine.problem && mine.running) await Promise.race([mine.running, late]);
    if (!mine.running && mine.problem) throw new DockerError(`Docker could not say how much room it takes: ${mine.problem}`, 502);
  }
  const { last } = mine;
  return { ...(last ? viewOf(last.contents, last.at, last.imagesSize) : viewOf(known(docker), 0)), measuring: mine.running !== undefined, file: diskFile(docker.context()) };
}

// ---------------- the virtual disk ----------------

/** Docker Desktop's one large file. It grows with what is put in and does not shrink by itself when that is removed. */
export function diskFile(context: string, settings = join(process.env.APPDATA ?? "", "Docker", "settings-store.json")): DiskView["file"] {
  if (process.platform !== "win32") return null;
  // Another computer's engine keeps its things there.
  const { endpoint } = currentContext(context);
  if (endpoint?.kind !== "pipe") return null;
  let read: { CustomWslDistroDir?: unknown; DataFolder?: unknown } = {};
  try { read = JSON.parse(readFileSync(settings, "utf8")); } catch { /* the usual places then */ }
  const chosen = typeof read.CustomWslDistroDir === "string" && read.CustomWslDistroDir ? [read.CustomWslDistroDir] : [];
  const wsl = [...chosen, join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Docker", "wsl")];
  const places = [
    ...wsl.flatMap((folder) => [join(folder, "disk", "docker_data.vhdx"), join(folder, "data", "ext4.vhdx")]),
    // Without WSL it is a Hyper-V disk.
    ...(typeof read.DataFolder === "string" && read.DataFolder ? [join(read.DataFolder, "DockerDesktop.vhdx")] : []),
  ];
  for (const path of places) {
    try {
      const { size } = statSync(path);
      const drive = statfsSync(path);
      return { path, size, free: drive.bavail * drive.bsize };
    } catch {
      // not there
    }
  }
  return null;
}

// ---------------- cleaning ----------------

interface Step { what: string; path: string; query: Record<string, string>; gone(answer: any): number; one: string; many: string }

/** The questions to the engine, in the order in which one makes room for the next: a container's image is free once it has gone. */
export function pruneSteps(request: PruneRequest): Step[] {
  const filters = (value: object) => ({ filters: JSON.stringify(value) });
  const count = (list: unknown): number => (Array.isArray(list) ? list.length : 0);
  const steps: Step[] = [];
  if (request.containers === true) steps.push({ what: "Removing stopped containers", path: "/containers/prune", query: {}, gone: (answer) => count(answer.ContainersDeleted), one: "container", many: "containers" });
  if (request.images) steps.push({ what: request.images === "unused" ? "Removing images no container uses" : "Removing untagged images", path: "/images/prune", query: filters({ dangling: [request.images === "unused" ? "false" : "true"] }), gone: (answer) => (answer.ImagesDeleted ?? []).filter((entry: { Deleted?: string }) => entry.Deleted).length, one: "image", many: "images" });
  if (request.networks === true) steps.push({ what: "Removing networks nothing is on", path: "/networks/prune", query: {}, gone: (answer) => count(answer.NetworksDeleted), one: "network", many: "networks" });
  if (request.volumes) steps.push({ what: request.volumes === "all" ? "Removing volumes no container uses" : "Removing volumes without a name", path: "/volumes/prune", query: request.volumes === "all" ? filters({ all: ["true"] }) : {}, gone: (answer) => count(answer.VolumesDeleted), one: "volume", many: "volumes" });
  if (request.cache) steps.push({ what: "Emptying the build cache", path: "/build/prune", query: request.cache === "all" ? { all: "true" } : {}, gone: (answer) => count(answer.CachesDeleted), one: "cache entry", many: "cache entries" });
  return steps;
}

/** Every word is checked: a request that is misread here takes somebody's data. */
export function pruneRequest(body: any): PruneRequest {
  const request: PruneRequest = {};
  const wrong = () => new DockerError("That is not something that can be cleaned.");
  for (const key of ["containers", "networks"] as const) { const value = body?.[key]; if (typeof value === "boolean") { if (value) request[key] = true; } else if (value !== undefined) throw wrong(); }
  const one = <T extends string>(value: unknown, allowed: T[]): T | undefined => { if (value === undefined || value === false) return undefined; if (!allowed.includes(value as T)) throw wrong(); return value as T; };
  request.images = one(body?.images, ["dangling", "unused"]);
  request.volumes = one(body?.volumes, ["anonymous", "all"]);
  request.cache = one(body?.cache, ["unused", "all"]);
  if (!Object.values(request).some(Boolean)) throw new DockerError("Say what to clean.");
  return request;
}

async function prune(docker: DockerService, request: PruneRequest, job: JobHandle): Promise<string> {
  const engine = docker.engine();
  const steps = pruneSteps(request);
  let freed = 0;
  const removed: string[] = [];
  const problems: string[] = [];
  for (const [index, step] of steps.entries()) {
    job.progress(index / steps.length);
    job.say(step.what);
    try {
      if (step.path === "/volumes/prune") await letGo(docker);
      const answer = (await engine.post<any>(step.path, undefined, step.query, { timeoutMs: 3_600_000, signal: job.signal })) ?? {};
      const gone = step.gone(answer);
      const size = Number(answer.SpaceReclaimed ?? 0);
      freed += size;
      if (gone) removed.push(`${gone} ${gone === 1 ? step.one : step.many}`);
      job.say(gone ? `${gone} ${gone === 1 ? step.one : step.many} removed${size ? `, ${sizeText(size)}` : ""}` : "Nothing to remove");
    } catch (err) {
      if (job.signal.aborted) throw err;
      // One kind that fails is no reason to leave the others.
      problems.push(`${step.what}: ${(err as Error).message}`);
      job.say(problems.at(-1)!);
    }
  }
  const result = freed ? `Freed ${sizeText(freed)}` : removed.length ? `Removed ${removed.join(", ")}` : "There was nothing to clean";
  if (problems.length) throw new DockerError(`${result}. Not everything was cleaned. ${problems.join(" ")}`);
  return result;
}

async function startPrune(docker: DockerService, body: any): Promise<{ job: string }> {
  const request = pruneRequest(body);
  await docker.now();
  if (docker.jobs.running().some((job) => job.kind === "prune")) throw new DockerError("Docker is being cleaned already.", 409);
  // Before 23 (API 1.42) Docker took every unused volume for the request that now takes only those without a name.
  if (request.volumes === "anonymous") {
    const [major = 0, minor = 0] = String((await docker.engine().hello()).ApiVersion ?? "").split(".").map(Number);
    if (major < 1 || (major === 1 && minor < 42)) throw new DockerError("This version of Docker cannot tell volumes without a name from the others. Remove them one by one.");
  }
  return { job: docker.jobs.start({ kind: "prune", title: "Clean up Docker", target: { type: "engine", id: "engine" } }, async (job) => {
    try {
      return await prune(docker, request, job);
    } finally {
      await Promise.all([docker.readContainers(), docker.readImages(), docker.readVolumes(), docker.readNetworks()].map((reading) => reading.catch(() => {})));
      // What was measured before is no longer so, nor is what is being measured just now.
      const mine = keptFor(docker);
      mine.last = undefined;
      mine.cleanedAt = Date.now();
      void (mine.running ?? Promise.resolve()).then(() => measuring(docker));
    }
  }).id };
}

export const routes: Routes = {
  "GET /disk": (docker, { query }) => disk(docker, query.has("fresh") && query.get("fresh") !== "0"),
  "POST /prune": (docker, { body }) => startPrune(docker, body),
};
