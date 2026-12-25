// What takes a while in the made-up Docker (dev/demo-docker.ts), and the questions around it:
// images, builds, stacks and what is on the disk. The jobs are the daemon's own (src/docker/jobs.ts),
// the work in them is made up.
import { DockerError } from "../src/docker/engine";
import type { JobHandle } from "../src/docker/jobs";
import { envRows, hideSecrets } from "../src/docker/rows";
import type { ActionResult, BuildDetail, BuildRow, CacheRow, DiskPlan, DiskView, HubRow, HubTag, ImageDetail, ImageScan, JobRow, PruneRequest, RegistryRow, StackAction, StackCheck, StackFiles, StackGraph } from "../src/docker/types";
import { DAY, DOCKERFILE, GB, hex, HUB, lot, MB, MINUTE, portsOf, stackFiles, type ServiceFact, type StackFact } from "./demo-docker-data";
import { buildLog, MAX_WAIT_MS, pause, type Box, type Image, type World } from "./demo-docker-world";

export interface Ask { query: URLSearchParams; body: Record<string, unknown> }
export type Answers = Record<string, (world: World, ask: Ask) => unknown>;

export const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
/** What is named in a body: one thing or several. */
export const named = (value: unknown): string[] => [...new Set((Array.isArray(value) ? value : value ? [value] : []).map((entry) => String(entry).trim()).filter(Boolean))];
export const size = (bytes: number) => (bytes >= GB ? `${(bytes / GB).toFixed(1)} GB` : bytes >= MB ? `${Math.round(bytes / MB)} MB` : `${Math.round(bytes / 1000)} KB`);
export const sum = <T,>(rows: readonly T[], of: (row: T) => number) => rows.reduce((total, row) => total + of(row), 0);
export const start = (world: World, kind: JobRow["kind"], title: string, target: JobRow["target"], work: (job: JobHandle) => Promise<string | void>) => ({ job: world.jobs.start({ kind, title, target }, work).id });

const TAGGED = /:[^:/]+$/;
/** An image's whole name: without a tag it is the latest one. */
export function whole(given: unknown): string {
  const name = text(given);
  if (!/^[a-z0-9][\w.\-/:]*$/i.test(name)) throw new DockerError("An image's name has lower-case letters, digits, dots, dashes and slashes, and may end with :tag.");
  return TAGGED.test(name) ? name : `${name}:latest`;
}

// ---------------- fetching and building ----------------

/** Eight seconds of layers, as docker pull shows them. */
export async function pull(world: World, given: string, job: JobHandle): Promise<string> {
  const ref = whole(given);
  job.say(`${ref.split(":").at(-1)}: Pulling from ${ref.replace(/:[^:/]+$/, "")}`);
  await pause(600, job.signal);
  if (/missing/.test(ref)) throw new DockerError(`manifest for ${ref} not found: manifest unknown: manifest unknown`, 404);
  const known = world.images.some((image) => image.tags.includes(ref));
  const layers = Array.from({ length: 7 }, (_, n) => ({ id: hex(`${ref}-layer-${n}`).slice(0, 12), total: Math.round((2 + lot(`${ref}-${n}`) ** 3 * 240) * MB), here: known || n === 0 }));
  for (const layer of layers) job.layer({ id: layer.id, status: layer.here ? "Already there" : "Waiting", current: layer.here ? layer.total : 0, total: layer.here ? layer.total : 0 });
  for (let step = 1; !known && step <= 37; step++) {
    await pause(180, job.signal);
    for (const [n, layer] of layers.entries()) {
      if (layer.here) continue;
      // They are fetched three at a time and unpacked one after the other.
      const got = Math.max(0, Math.min(1, (step - n * 2) / (8 + lot(layer.id) * 10)));
      const out = Math.max(0, Math.min(1, (step - 16 - n * 2.6) / 3));
      const done = got === 1 && out === 1;
      job.layer({ id: layer.id, status: done ? "Done" : got === 1 ? (out > 0 ? "Extracting" : "Downloaded") : got > 0 ? "Downloading" : "Waiting", current: Math.round(layer.total * (got * 0.7 + out * 0.3)), total: got > 0 ? layer.total : 0 });
      if (got === 1 && step - n * 2 - 1 < 8 + lot(layer.id) * 10) job.say(`${layer.id}: Download complete`);
    }
  }
  job.say(`Digest: sha256:${hex(`digest-${ref}`)}`);
  job.say(`Status: ${known ? "Image is up to date for" : "Downloaded newer image for"} ${ref}`);
  if (known) return "Up to date";
  world.images.push({ id: `sha256:${hex(`image-${ref}`)}`, tags: [ref], digests: [`${ref.replace(/:[^:/]+$/, "")}@sha256:${hex(`digest-${ref}`)}`], createdAt: Date.now() - 20 * DAY * lot(ref), size: sum(layers, (layer) => layer.total) * 2 });
  world.event("image", "pull", ref, ref);
  world.redraw();
  return `Fetched ${ref}`;
}

/** Builds an image: its name goes to the new one, and the old one stays without a name. */
async function build(world: World, tag: string, job: JobHandle): Promise<string> {
  const ref = whole(tag);
  const lines = buildLog(ref, 12, 4, "completed");
  const at = Date.now();
  const row: World["builds"][number] = { ref: hex(`${ref}-${at}`).slice(0, 25), name: ref, status: "running", createdAt: at, duration: null, steps: 12, cached: 4, error: "", log: "" };
  world.builds.unshift(row);
  try {
    for (const [index, line] of lines.entries()) { job.say(line); row.log += `${line}\n`; job.progress(index / lines.length); await pause(/^#\d+ \d/.test(line) ? 700 : 90, job.signal); }
  } catch (err) {
    row.status = "canceled";
    row.duration = Date.now() - at;
    throw err;
  }
  row.status = "completed";
  row.duration = Date.now() - at;
  const old = world.images.find((image) => image.tags.includes(ref));
  if (old) old.tags = old.tags.filter((name) => name !== ref);
  world.images.push({ id: `sha256:${hex(`${ref}-${at}`)}`, tags: [ref], digests: [], createdAt: Date.now(), size: Math.round((old?.size ?? 420 * MB) * (0.98 + Math.random() * 0.04)) });
  world.event("builder", "build", row.ref, ref);
  world.redraw();
  return `Built ${ref} in ${Math.round(row.duration / 1000)} s`;
}

// ---------------- stacks ----------------

/** What compose says is wrong with a file; empty when nothing is. */
function problemIn(written: string): string {
  const lines = written.split("\n");
  const tab = lines.findIndex((line) => line.includes("\t"));
  if (tab >= 0) return `yaml: line ${tab + 1}: found character that cannot start any token`;
  const broken = lines.findIndex((line) => /\bbroken\b/.test(line));
  if (broken >= 0) return `yaml: line ${broken + 1}: did not find expected key`;
  return /^services:/m.test(written) ? "" : "no service selected";
}
/** The names under "services:", two spaces in. */
function servicesIn(written: string): string[] {
  const part = /^services:[^\n]*\n([\s\S]*?)(?=^[^\s#]|(?![\s\S]))/m.exec(written)?.[1] ?? "";
  return [...part.matchAll(/^ {2}([\w.-]+):\s*$/gm)].map((match) => match[1]!).sort();
}
function check(written: string): StackCheck {
  const problem = problemIn(written);
  if (problem) return { ok: false, problem, services: [] };
  return { ok: true, problem: "", services: servicesIn(written), warnings: [...new Set([...written.matchAll(/\$\{(\w+)\}/g)].map((match) => match[1]!))].map((name) => `The "${name}" variable is not set. Defaulting to a blank string.`) };
}

function stackNamed(world: World, given: unknown): StackFact {
  const name = text(given);
  if (!name) throw new DockerError("Name a stack.");
  const stack = world.known.some((entry) => entry.name === name) ? world.fact(name) : undefined;
  if (!stack) throw new DockerError(`There is no stack called ${name.slice(0, 80)}.`, 404);
  return stack;
}
function needsFiles(world: World, stack: StackFact): void {
  const gone = stackFiles(stack).filter((path) => !world.texts.has(path));
  if (gone.length) throw new DockerError(`The compose file of ${stack.name} is no longer there (${gone.join(", ")}). It can still be started, stopped and taken down, but not brought up anew.`, 409);
}

interface StackRequest { action: StackAction; services: string[]; profiles: string[]; volumes: boolean }
const TITLES: Record<StackAction, (what: string) => string> = { up: (what) => `Bring up ${what}`, start: (what) => `Start ${what}`, stop: (what) => `Stop ${what}`, restart: (what) => `Restart ${what}`, pull: (what) => `Fetch the images of ${what}`, build: (what) => `Build ${what}`, recreate: (what) => `Make ${what} anew`, down: (what) => `Take down ${what}` };

/** One thing at a time is done to a stack. */
function stackWork(world: World, stack: StackFact, title: string, work: (job: JobHandle) => Promise<string>): { job: string } {
  const running = world.jobs.running().find((job) => job.target?.type === "stack" && job.target.id === stack.name);
  if (running) throw new DockerError(`Something is being done to ${stack.name} already (${running.title}). Wait until it is finished, or stop it.`, 409);
  return start(world, "stack", title, { type: "stack", id: stack.name }, work);
}

export function stackAction(world: World, stack: StackFact, request: StackRequest): { job: string } {
  const { action, services } = request;
  if (request.volumes && action !== "down") throw new DockerError("Volumes are removed only when a stack is taken down.");
  const files = ["up", "pull", "build", "recreate"].includes(action);
  if (files) needsFiles(world, stack);
  world.need();
  if (!files && !world.boxesOf(stack.name).length && !(action === "down" && request.volumes)) throw new DockerError(action === "down" ? `${stack.name} is down already.` : `${stack.name} has no containers. Bring it up first.`, 409);
  const what = services.length ? `${services.slice(0, 3).join(", ")}${services.length > 3 ? ` and ${services.length - 3} more` : ""} of ${stack.name}` : stack.name;
  return stackWork(world, stack, TITLES[action](what), (job) => compose(world, stack, request, job));
}

const STEPS: Record<string, number> = { Created: 1, Starting: 1, Restarting: 1, Started: 3, Running: 3, Healthy: 3, Exited: 3, Stopping: 1, Stopped: 3, Removing: 2, Removed: 3 };

/** What docker compose does and says for each of its commands. */
async function compose(world: World, stack: StackFact, { action, services: named, profiles, volumes }: StackRequest, job: JobHandle): Promise<string> {
  const services = stack.services.filter((service) => (named.length ? named.includes(service.name) : !service.profile || profiles.includes(service.profile) || profiles.includes("*") || !["up", "recreate", "pull", "build"].includes(action)));
  const boxes = () => world.boxesOf(stack.name).filter((box) => services.includes(box.fact));
  const reached = new Map<Box, number>();
  /** Its line in the output, and one bar for each container, of three steps. */
  const say = (box: Box, word: string) => {
    const step = Math.max(reached.get(box) ?? 0, action === "down" && word === "Stopped" ? 1 : STEPS[word] ?? 0);
    reached.set(box, step);
    job.say(`Container ${box.row.name}  ${word}`);
    job.layer({ id: box.row.name.slice(stack.name.length + 1), status: word, current: step, total: 3 });
  };
  if (["up", "pull", "build", "recreate"].includes(action)) for (const path of stackFiles(stack)) { const problem = problemIn(world.texts.get(path) ?? ""); if (problem) throw new DockerError(problem); }

  const images = [...new Set(services.map((service) => service.image))];
  if (action === "pull") { for (const image of images.filter((entry) => !builtHere(entry))) { job.say(`Image ${image}  Pulling`); await pull(world, image, job); job.say(`Image ${image}  Pulled`); } return "Its images are as new as they get"; }
  if (action === "build") { const own = images.filter(builtHere); if (!own.length) job.say("No services to build"); for (const image of own) await build(world, image, job); return "Built"; }

  const each = (list: Box[], apart: number, words: [string, string], work: (box: Box) => Promise<void>) => Promise.all(list.map(async (box, index) => { await pause(index * apart, job.signal); say(box, words[0]); await work(box); say(box, words[1]); }));
  if (action === "stop" || action === "down") {
    // Those that wait for others end first.
    await each(boxes().filter((box) => action === "stop" || box.row.state === "running" || box.row.state === "restarting").reverse(), 120, ["Stopping", "Stopped"], (box) => world.act(box, "stop", {}, job.signal));
    if (action === "stop") return "Stopped";
    await each(boxes().reverse(), 60, ["Removing", "Removed"], (box) => world.act(box, "remove", { force: true }, job.signal));
    if (named.length) return "Removed";
    for (const network of world.networks.filter((entry) => entry.stack === stack.name)) { job.say(`Network ${network.name}  Removing`); await pause(250, job.signal); world.networks = world.networks.filter((entry) => entry !== network); world.event("network", "destroy", network.id, network.name, stack.name); job.say(`Network ${network.name}  Removed`); }
    for (const volume of volumes ? [...world.volumes.values()].filter((entry) => entry.stack === stack.name && !world.usersOf(entry.name).length) : []) { job.say(`Volume ${volume.name}  Removing`); await pause(200, job.signal); world.volumes.delete(volume.name); world.event("volume", "destroy", volume.name, volume.name, stack.name); job.say(`Volume ${volume.name}  Removed`); }
    return `Taken down${volumes ? ", with its volumes" : ""}`;
  }
  const running = () => { const all = world.boxesOf(stack.name); return `${all.filter((box) => box.row.state === "running").length} of ${all.length} containers running`; };
  if (action === "restart") { await each(boxes(), 150, ["Restarting", "Started"], (box) => world.act(box, "restart", {}, job.signal)); return running(); }

  // up, start and recreate: what is needed first, then what waits for it.
  if (action === "recreate") { for (const box of boxes()) await world.act(box, "remove", { force: true }, job.signal); reached.clear(); }
  if (action !== "start") {
    for (const network of world.addNetworks(stack)) { job.say(`Network ${network}  Creating`); await pause(200, job.signal); job.say(`Network ${network}  Created`); }
    for (const image of images) if (!world.images.some((entry) => entry.tags.includes(image))) await (builtHere(image) ? build(world, image, job) : pull(world, image, job));
    for (const service of services) if (!boxes().some((box) => box.fact === service)) for (let n = 1; n <= (service.replicas ?? 1); n++) await create(world, stack, service, n, job, say);
  }
  const brought = new Map<ServiceFact, Promise<void>>();
  const bring = async (service: ServiceFact): Promise<void> => {
    for (const [name, when] of Object.entries(service.needs ?? {})) {
      const needed = services.find((entry) => entry.name === name);
      if (!needed) continue;
      await begun(needed);
      for (const box of when === "started" ? [] : boxes().filter((entry) => entry.fact === needed)) {
        say(box, "Waiting");
        const met = () => box.row.oom || (when === "healthy" ? box.row.health === "healthy" || !box.fact.test : box.row.state === "exited");
        for (const end = Date.now() + 60_000; !met(); await pause(150, job.signal)) if (Date.now() > end) throw new DockerError(`dependency failed to start: container ${box.row.name} is unhealthy`);
        if (box.row.exitCode) throw new DockerError(`service "${name}" didn't complete successfully: exit ${box.row.exitCode}`);
        say(box, when === "healthy" ? "Healthy" : "Exited");
      }
    }
    await Promise.all(boxes().filter((box) => box.fact === service).map(async (box) => {
      if (box.row.state === "running") return say(box, "Running");
      say(box, "Starting");
      await world.act(box, box.row.state === "paused" ? "unpause" : "start", {}, job.signal);
      say(box, "Started");
    }));
  };
  const begun = (service: ServiceFact): Promise<void> => { const known = brought.get(service) ?? bring(service); brought.set(service, known); return known; };
  await Promise.all(services.map(begun));
  return running();
}
/** Images without a registry in front that no registry has: they come from the stack's own folder. */
const builtHere = (image: string) => /^(checkout|billing|search-lab|warehouse|media|legacy-reports)\/|^design-system-preview-/.test(image);

async function create(world: World, stack: StackFact, service: ServiceFact, n: number, job: JobHandle, say: (box: Box, word: string) => void): Promise<void> {
  const box = world.addBox(service, stack, n);
  say(box, "Creating");
  world.event("container", "create", box.row.id, box.row.name, stack.name);
  world.redraw();
  await pause(130, job.signal);
  say(box, "Created");
}

function scale(world: World, body: Record<string, unknown>): { job: string } {
  const stack = stackNamed(world, body.name);
  const service = stack.services.find((entry) => entry.name === body.service);
  const replicas = Number(body.replicas);
  if (!service) throw new DockerError(`"${text(body.service).slice(0, 80)}" is not the name of a service.`);
  if (!Number.isInteger(replicas) || replicas < 0 || replicas > 100) throw new DockerError("Say how many containers it should have, from 0 to 100.");
  needsFiles(world, stack);
  world.need();
  const words = `${replicas} container${replicas === 1 ? "" : "s"}`;
  return stackWork(world, stack, `${service.name} of ${stack.name}: ${words}`, async (job) => {
    const own = () => world.boxesOf(stack.name).filter((box) => box.fact === service).sort((a, b) => a.number - b.number);
    const say = (box: Box, word: string) => { job.say(`Container ${box.row.name}  ${word}`); job.layer({ id: box.row.name.slice(stack.name.length + 1), status: word, current: STEPS[word] ?? 0, total: 3 }); };
    for (const box of own().slice(replicas)) { say(box, "Stopping"); await world.act(box, "remove", { force: true }, job.signal); say(box, "Removed"); }
    for (let n = 1; own().length < replicas; n++) if (!own().some((box) => box.number === n)) await create(world, stack, service, n, job, say);
    for (const box of own()) if (box.row.state !== "running") { say(box, "Starting"); await world.act(box, "start", {}, job.signal); say(box, "Started"); }
    return `${words} of ${service.name}`;
  });
}

function graph(world: World, stack: StackFact): StackGraph {
  let problem = "";
  try { needsFiles(world, stack); problem = problemIn(world.texts.get(stackFiles(stack)[0]!) ?? ""); } catch (err) { problem = (err as Error).message; }
  const own = (key: string) => `${stack.name}_${key}`;
  const volumes = new Set<string>();
  const mounts = (service: ServiceFact) => (service.mounts ?? []).map(([source, target, locked]) => ({ source, target, writable: locked !== true }));
  return {
    name: stack.name, from: problem ? "labels" : "file", problem,
    services: stack.services.map((service) => ({
      name: service.name, image: service.image, build: builtHere(service.image), replicas: service.replicas ?? 1, profiles: service.profile ? [service.profile] : [],
      dependsOn: Object.entries(service.needs ?? {}).map(([name, condition]) => ({ service: name, condition })), networks: stack.missing ? ["bridge"] : (service.networks ?? ["default"]).map(own),
      volumes: mounts(service).filter((entry) => entry.source && entry.source !== "tmpfs" && !entry.source.includes("\\")).map(({ source, target, writable }) => { volumes.add(source); return { name: own(source), target, writable }; }),
      binds: mounts(service).filter((entry) => entry.source.includes("\\")), ports: portsOf(service.ports),
    })).sort((a, b) => a.name.localeCompare(b.name)),
    networks: stack.missing ? [{ key: "bridge", name: "bridge", driver: "bridge", external: true, internal: false }] : (stack.networks ?? [{ name: "default" }]).map((network) => ({ key: network.name, name: own(network.name), driver: "bridge", external: false, internal: "internal" in network && network.internal === true })),
    volumes: [...volumes].map((key) => ({ key, name: own(key), driver: "local", external: false })),
  };
}

/** Only the stack's own files are read or written, whatever is asked for. */
function fileAt(stack: StackFact, given: unknown): string {
  const path = stackFiles(stack).find((entry) => entry.toLowerCase() === text(given).toLowerCase());
  if (!path) throw new DockerError(`That is not one of the compose files of ${stack.name}.`, 403);
  return path;
}
const plainText = (given: unknown): string => { if (typeof given !== "string") throw new DockerError("The text of the file is missing."); return given; };

export const STACK_ANSWERS: Answers = {
  "POST /stacks/action": (world, { body }) => {
    const action = (Object.keys(TITLES) as StackAction[]).find((entry) => entry === body.action);
    const stack = stackNamed(world, body.name);
    if (!action) throw new DockerError("That is not something a stack can do.");
    return stackAction(world, stack, { action, services: named(body.services), profiles: named(body.profiles), volumes: body.volumes === true });
  },
  "POST /stacks/scale": (world, { body }) => scale(world, body),
  "GET /stacks/files": (world, { query }): StackFiles => ({ files: stackFiles(stackNamed(world, query.get("name"))).map((path) => ({ path, text: world.texts.get(path) ?? "", problem: world.texts.has(path) ? "" : "It is no longer there." })) }),
  // compose takes a moment to read a file.
  "POST /stacks/check": async (world, { body }) => { fileAt(stackNamed(world, body.name), body.path); await pause(350); return check(plainText(body.text)); },
  "POST /stacks/save": async (world, { body }): Promise<StackCheck & { backup: string }> => {
    const stack = stackNamed(world, body.name);
    const [path, next] = [fileAt(stack, body.path), plainText(body.text)];
    needsFiles(world, stack);
    await pause(350);
    const checked = check(next);
    if (!checked.ok && body.force !== true) throw new DockerError(`Not saved. ${checked.problem}`);
    const old = world.texts.get(path) ?? "";
    if (typeof body.was === "string" && body.was !== old) throw new DockerError("Not saved. The file was changed by something else since it was opened. Open it again to see how it is now.", 409);
    world.texts.set(path, next);
    return { ...checked, backup: next === old ? "" : `C:\\Users\\dev\\.switchyard\\docker\\compose-backups\\${stack.name}\\${path.split("\\").at(-1)}-${new Date().toISOString().replace(/[:.]/g, "-")}.yaml` };
  },
  "POST /stacks/add": async (world, { body }): Promise<{ name: string; services: string[] }> => {
    const path = text(body.path);
    if (!/^[a-z]:\\/i.test(path)) throw new DockerError("Say the whole path of a compose file, or of the folder it is in.");
    await pause(500);
    // A stack that was forgotten can be brought back; there are no other files on this made-up computer.
    const stack = world.stackAt(path);
    if (!stack) throw new DockerError("There is nothing at that place.", 404);
    return { name: stack.name, services: stack.services.map((service) => service.name).sort() };
  },
  "POST /stacks/forget": (world, { body }) => {
    const { name } = stackNamed(world, body.name);
    world.need();
    if (world.boxesOf(name).length) throw new DockerError(`${name} still has containers. Take it down first.`, 409);
    world.known = world.known.filter((entry) => entry.name !== name);
  },
  "GET /stacks/graph": (world, { query }) => graph(world, stackNamed(world, query.get("name"))),
};

// ---------------- images ----------------

function imageDetail(world: World, given: unknown): ImageDetail {
  const image = world.image(given);
  const name = image.tags[0] ?? "";
  const env = ["PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "NODE_VERSION=22.11.0", "BUILD_TOKEN=made-up-token-left-in-the-image"];
  const steps = ["/bin/sh -c #(nop) ADD file:5758b97d8301c84a in /", '/bin/sh -c #(nop)  CMD ["/bin/sh"]', "RUN /bin/sh -c apk add --no-cache libstdc++ ca-certificates tini # buildkit", "WORKDIR /app", "COPY package.json package-lock.json ./ # buildkit", "RUN /bin/sh -c npm ci --ignore-scripts --no-audit --no-fund && npm cache clean --force # buildkit", "COPY /app/dist ./dist # buildkit", "USER node", "EXPOSE map[4000/tcp:{}]", 'CMD ["node" "dist/server.js"]'];
  const share = [0.14, 0, 0.11, 0, 0.01, 0.6, 0.14, 0, 0, 0];
  const detail: Omit<ImageDetail, "raw"> = {
    ...image, os: "linux", arch: "amd64", author: "", command: ["node", "dist/server.js"], entrypoint: ["docker-entrypoint.sh"], workdir: "/app", user: "node", env: envRows(env), exposed: ["4000/tcp"], volumes: /postgres|mysql|minio|redis|valkey/.test(name) ? ["/data"] : [],
    labels: [{ name: "org.opencontainers.image.title", value: name || "untagged" }, { name: "org.opencontainers.image.created", value: new Date(image.createdAt).toISOString() }],
    layers: steps.map((command, index) => ({ id: index < 2 ? "<missing>" : `sha256:${hex(`${image.id}-${index}`)}`, createdAt: image.createdAt - (steps.length - index) * 4 * MINUTE, command, size: Math.round(image.size * share[index]!), comment: index < 2 ? "" : "buildkit.dockerfile.v0" })).reverse(),
  };
  return { ...detail, raw: hideSecrets({ Id: image.id, RepoTags: image.tags, RepoDigests: image.digests, Os: "linux", Architecture: "amd64", Size: image.size, Config: { Env: env, Cmd: detail.command, WorkingDir: "/app" } }) as unknown };
}

const scans = new Map<string, ImageScan>();
async function scan(ref: string, id: string, job: JobHandle): Promise<string> {
  for (const line of ["Pulling the image's index", "Listing its packages", "Indexed 412 packages", "Comparing them with what is known"]) { job.say(line); await pause(900, job.signal); }
  const of = (what: string, most: number) => Math.floor(lot(`${ref}${what}`) * most);
  const packages = ([["openssl", "3.3.1-r0", "3.3.3-r0", 1, 2, 3, 0], ["libxml2", "2.12.7-r0", "2.12.10-r0", 0, 3, 1, 0], ["semver", "7.5.1", "7.5.2", 0, 1, 0, 0], ["busybox", "1.36.1-r29", "", 0, 0, 2, 1], ["zlib", "1.3.1-r1", "", 0, 0, 1, 2]] as const).slice(0, 2 + of("packages", 4)).map(([name, version, fixedIn, critical, high, medium, low]) => ({ name, version, fixedIn, critical, high, medium, low }));
  const found: ImageScan = { ref, id, at: Date.now(), critical: sum(packages, (row) => row.critical), high: sum(packages, (row) => row.high), medium: sum(packages, (row) => row.medium), low: sum(packages, (row) => row.low), unrated: of("unrated", 4), fixable: sum(packages.filter((row) => row.fixedIn), (row) => row.critical + row.high + row.medium + row.low), packages };
  scans.set(id, found);
  return `${found.critical} critical, ${found.high} high`;
}

/** Takes names away, or whole images; an image goes with its last name. One that a container is made from stays. */
function removeImages(world: World, ids: string[], force: boolean): ActionResult {
  world.need();
  if (!ids.length) throw new DockerError("Say which images.");
  const result: ActionResult = { done: [], failed: [], pending: [] };
  for (const id of ids) {
    const image = world.images.find((entry) => entry.id === id || entry.tags.includes(id));
    const name = image?.tags.includes(id) ? id : image?.tags[0] ?? id.replace("sha256:", "").slice(0, 12);
    const last = image && (image.id === id || image.tags.length === 1);
    const users = [...world.boxes.values()].filter((box) => box.row.imageId === image?.id);
    const running = users.filter((box) => ["running", "paused", "restarting"].includes(box.row.state));
    if (!image) { result.failed.push({ id, name, error: `No such image: ${id}` }); continue; }
    if (last && (running.length || (users.length && !force))) { result.failed.push({ id, name, error: `${(running[0] ?? users[0])!.row.name} ${running.length ? "is running from it" : "was made from it"}${users.length > 1 ? `, and ${users.length - 1} more` : ""}.` }); continue; }
    if (last) world.images = world.images.filter((entry) => entry !== image); else image.tags = image.tags.filter((tag) => tag !== id);
    world.event("image", last ? "delete" : "untag", image.id, name);
    result.done.push(id);
  }
  return result;
}

const imageJob = (world: World, kind: "pull" | "push" | "scan", title: string, ref: string, work: (job: JobHandle) => Promise<string>) => {
  // Asked for twice it is the same job.
  const running = world.jobs.running().find((job) => job.kind === kind && job.target?.id === ref);
  return running ? { job: running.id } : start(world, kind, title, { type: "image", id: ref }, work);
};
/** Something that is written or sent piece by piece. */
export async function moving(job: JobHandle, words: string, bytes: number, ms: number): Promise<void> {
  const steps = Math.max(1, Math.round(ms / 200));
  for (let step = 1; step <= steps; step++) { await pause(200, job.signal); job.progress(step / steps); if (step % 4 === 0 || step === steps) job.say(`${words} ${size((bytes * step) / steps)} of ${size(bytes)}`); }
}
export const DOWNLOADS = "C:\\Users\\dev\\Downloads";
let registries: RegistryRow[] = [{ registry: "https://index.docker.io/v1/", name: "Docker Hub", user: "demo-user" }, { registry: "registry.example.com", name: "registry.example.com", user: "" }];

export const IMAGE_ANSWERS: Answers = {
  "GET /images/detail": (world, { query }) => imageDetail(world, query.get("id")),
  "POST /images/pull": (world, { body }) => { world.need(); const ref = whole(body.ref); return imageJob(world, "pull", `Pull ${ref}${text(body.platform) ? ` for ${text(body.platform)}` : ""}`, ref, (job) => pull(world, ref, job)); },
  "POST /images/push": (world, { body }) => {
    const ref = whole(body.ref);
    const image = world.image(ref);
    return imageJob(world, "push", `Push ${ref}`, ref, async (job) => {
      job.say(`Sending ${ref} to ${ref.includes(".") && ref.includes("/") ? ref.split("/")[0] : "Docker Hub"}`);
      const total = Math.round(image.size / 4);
      for (let step = 1; step <= 20; step++) { await pause(200, job.signal); for (let n = 0; n < 4; n++) { const part = Math.min(1, Math.max(0, (step - n * 3) / 11)); job.layer({ id: hex(`${ref}-layer-${n}`).slice(0, 12), status: part === 1 ? "Done" : part ? "Uploading" : "Waiting", current: Math.round(total * part), total }); } }
      if (!ref.startsWith("registry.example.com/")) throw new DockerError(`You may not push to ${ref.replace(TAGGED, "")}. Log in with an account that may.`, 403);
      return `Pushed ${size(image.size)}`;
    });
  },
  "POST /images/tag": (world, { body }) => {
    const ref = whole(body.ref);
    const image = world.image(body.id);
    for (const other of world.images) other.tags = other.tags.filter((tag) => tag !== ref);
    image.tags = [...image.tags, ref];
    world.event("image", "tag", image.id, ref);
  },
  "POST /images/remove": (world, { body }) => removeImages(world, named(body.ids ?? body.id), body.force === true),
  "POST /images/save": (world, { body }) => {
    const refs = named(body.refs ?? body.ref);
    if (!refs.length) throw new DockerError("Say which images.");
    const images = refs.map((ref) => world.image(ref));
    const path = `${text(body.folder) || DOWNLOADS}\\${(text(body.name) || refs[0]!).replace(/[^\w.-]+/g, "-")}.tar`;
    return start(world, "save", refs.length > 1 ? `Save ${refs.length} images` : `Save ${refs[0]}`, { type: "image", id: refs[0]! }, async (job) => { await moving(job, "Written", sum(images, (image) => image.size), 4000); return path; });
  },
  "POST /images/load": (world, { body }) => {
    world.need();
    const path = text(body.file);
    if (!path) throw new DockerError("That file is not there.");
    const name = path.split(/[\\/]/).at(-1)!;
    return start(world, "load", `Load ${name}`, null, async (job) => {
      await moving(job, "Read", 310 * MB, 3000);
      const ref = whole(name.replace(/\.tar(\.gz)?$/, "").toLowerCase());
      if (!world.images.some((image) => image.tags.includes(ref))) world.images.push({ id: `sha256:${hex(`loaded-${ref}`)}`, tags: [ref], digests: [], createdAt: Date.now() - 3 * DAY, size: 310 * MB });
      world.event("image", "load", ref, ref);
      return `Loaded ${ref}`;
    });
  },
  "GET /images/search": async (_world, { query }): Promise<{ results: HubRow[] }> => {
    const term = (query.get("q") ?? "").trim().toLowerCase();
    await pause(500);
    return { results: term ? HUB.filter(([name, about]) => `${name} ${about}`.toLowerCase().includes(term)).map(([name, description, stars, official = false]) => ({ name, description, stars, official })) : [] };
  },
  "GET /images/tags": async (world, { query }): Promise<{ tags: HubTag[] }> => {
    const repo = (query.get("repo") ?? "").replace(TAGGED, "");
    await pause(600);
    if (/^(checkout|billing|warehouse|media|search-lab|legacy|registry\.)/.test(repo)) throw new DockerError(/^registry\./.test(repo) ? "Only images of Docker Hub can be asked for their versions." : `${repo} was made on this computer, so Docker Hub has no versions of it.`);
    const here = world.images.flatMap((image) => image.tags).filter((tag) => tag.replace(TAGGED, "") === repo).map((tag) => tag.split(":").at(-1)!);
    return { tags: [...new Set(["latest", "alpine", "18.1-alpine", "18-alpine", "17.7-alpine", "17-alpine", "17.7", "17", "16.11-alpine", "16", "15-bookworm", ...here])].map((name, index) => ({ name, size: Math.round((30 + lot(`${repo}${name}`) * 180) * MB), updatedAt: Date.now() - (index * 3 + lot(name) * 2) * DAY })) };
  },
  "POST /images/scan": (world, { body }) => { const image = world.image(body.ref); const name = image.tags.includes(text(body.ref)) ? text(body.ref) : image.tags[0] ?? image.id; return imageJob(world, "scan", `Scan ${name.replace("sha256:", "").slice(0, 80)}`, name, (job) => scan(name, image.id, job)); },
  "GET /images/scan": (world, { query }): { scan: ImageScan | null } => ({ scan: scans.get(world.image(query.get("ref")).id) ?? null }),
  "GET /registries": (): { registries: RegistryRow[] } => ({ registries }),
  "POST /registries/logout": (_world, { body }) => { if (!registries.some((row) => row.registry === body.registry)) throw new DockerError("There is no login for that registry.", 404); registries = registries.filter((row) => row.registry !== body.registry); },

  "GET /builds": async (world): Promise<{ builds: BuildRow[] }> => { world.need(); await pause(400); return { builds: world.builds.map(({ log: _log, error: _error, ...row }) => row).sort((a, b) => b.createdAt - a.createdAt) }; },
  "GET /builds/detail": (world, { query }): BuildDetail => {
    world.need();
    const row = world.builds.find((entry) => entry.ref === (query.get("ref") ?? "").split("/").at(-1));
    if (!row) throw new DockerError("That build is no longer known.", 404);
    const context = `C:\\Users\\dev\\Projects\\${row.name.split(/[/:]/).at(-2) ?? row.name}`;
    return { ref: row.ref, name: row.name, context, dockerfile: "Dockerfile", platforms: ["linux/amd64"], error: row.error, log: row.log, raw: { Ref: row.ref, Name: row.name, Context: context, Status: row.status, Duration: row.duration, NumTotalSteps: row.steps, NumCachedSteps: row.cached, Dockerfile: DOCKERFILE } };
  },
  "POST /builds/start": (world, { body }) => {
    world.need();
    const folder = text(body.folder);
    if (!/^[a-z]:\\/i.test(folder)) throw new DockerError("That folder is not there.");
    const tag = text(body.tag) ? whole(body.tag) : "";
    return start(world, "build", `Build ${tag || folder.split("\\").at(-1)}`, tag ? { type: "image", id: tag } : { type: "build", id: folder }, (job) => build(world, tag || folder.split("\\").at(-1)!.toLowerCase(), job));
  },
  "POST /builds/remove": (world, { body }): ActionResult => {
    const refs = named(body.refs ?? body.ref).map((ref) => ref.split("/").at(-1)!);
    if (!refs.length) throw new DockerError("Say which builds.");
    const known = refs.filter((ref) => world.builds.some((row) => row.ref === ref));
    world.builds = world.builds.filter((row) => !refs.includes(row.ref));
    return { done: known, failed: refs.filter((ref) => !known.includes(ref)).map((ref) => ({ id: ref, name: ref, error: "That build is no longer known." })), pending: [] };
  },
  "GET /builds/cache": async (world): Promise<{ cache: CacheRow[] }> => { world.need(); await pause(700); return { cache: [...world.cache].sort((a, b) => b.size - a.size) }; },
};


// ---------------- disk ----------------

const BUILTIN = ["bridge", "host", "none"];
const isOn = (box: Box) => ["running", "paused", "restarting"].includes(box.row.state);
const idleNetworks = (world: World) => world.networks.filter((network) => !BUILTIN.includes(network.name) && ![...world.boxes.values()].some((box) => isOn(box) && box.row.networks.includes(network.name)));

/** What each kind of cleaning takes away while `boxes` are there, by the rules of src/docker/disk.ts. */
function cleanable(world: World, boxes: Box[]) {
  const images = world.images.filter((image) => !boxes.some((box) => box.row.imageId === image.id || image.tags.includes(box.row.image)));
  const volumes = [...world.volumes.values()].filter((volume) => !boxes.some((box) => box.row.mounts.some((entry) => entry.type === "volume" && entry.name === volume.name)));
  const cacheAll = world.cache.filter((row) => !row.inUse);
  return { containers: boxes.filter((box) => !isOn(box)), images, dangling: images.filter((image) => !image.tags.length), volumes, anonymous: volumes.filter((volume) => volume.anonymous), cacheAll, cache: cacheAll.filter((row) => !row.shared && row.kind !== "frontend") };
}
const counted = <T,>(rows: T[], of: (row: T) => number) => ({ count: rows.length, size: sum(rows, of) });
function planOf(world: World, boxes: Box[]): DiskPlan {
  const { containers, images, dangling, volumes, anonymous, cache } = cleanable(world, boxes);
  return { containers: counted(containers, (box) => box.sizeRw), dangling: counted(dangling, (image) => image.size), unused: counted(images, (image) => image.size), anonymous: counted(anonymous, (volume) => volume.bytes), volumes: counted(volumes, (volume) => volume.bytes), networks: { count: idleNetworks(world).length }, cache: counted(cache, (row) => row.size) };
}

const measured = new WeakMap<World, { at: number; busy: boolean }>();
async function disk(world: World, fresh: boolean): Promise<DiskView> {
  world.need();
  const known = measured.get(world) ?? { at: 0, busy: false };
  measured.set(world, known);
  if (!known.busy && Date.now() - known.at > (fresh ? 3000 : 60_000)) { known.busy = true; setTimeout(() => { known.busy = false; known.at = Date.now(); world.wake(); }, 3000).unref(); }
  if (fresh) await world.until(() => (known.busy ? undefined : true), MAX_WAIT_MS);
  const boxes = [...world.boxes.values()];
  const plan = planOf(world, boxes);
  const { cacheAll } = cleanable(world, boxes);
  const volumes = [...world.volumes.values()];
  const all = { count: cacheAll.length, size: sum(cacheAll.filter((row) => !row.shared), (row) => row.size) };
  return {
    at: known.at, measuring: known.busy, plan, afterContainers: planOf(world, boxes.filter(isOn)), cacheAll: all,
    images: { count: world.images.length, active: world.images.filter((image) => boxes.some((box) => box.row.imageId === image.id)).length, size: sum(world.images, (image) => image.size), reclaimable: plan.unused.size },
    // How much containers wrote is known only once it was measured.
    containers: { count: boxes.length, active: boxes.filter(isOn).length, size: known.at ? sum(boxes, (box) => box.sizeRw) : 0, reclaimable: known.at ? plan.containers.size : 0 },
    volumes: { count: volumes.length, active: volumes.length - plan.volumes.count, size: sum(volumes, (volume) => volume.bytes), reclaimable: plan.volumes.size },
    cache: { count: world.cache.length, active: world.cache.filter((row) => row.inUse).length, size: sum(world.cache, (row) => row.size), reclaimable: all.size },
    file: { path: "C:\\Users\\dev\\AppData\\Local\\Docker\\wsl\\disk\\docker_data.vhdx", size: world.diskFile, free: 118_400_000_000 },
  };
}

/** Every word is checked, as the daemon does. */
function pruneRequest(body: Record<string, unknown>): PruneRequest {
  const one = <T extends string>(value: unknown, allowed: T[]): T | undefined => { if (value === undefined || value === false) return undefined; const found = allowed.find((entry) => entry === value); if (!found) throw new DockerError("That is not something that can be cleaned."); return found; };
  const request: PruneRequest = { containers: body.containers === true, networks: body.networks === true, images: one(body.images, ["dangling", "unused"]), volumes: one(body.volumes, ["anonymous", "all"]), cache: one(body.cache, ["unused", "all"]) };
  if (!Object.values(request).some(Boolean)) throw new DockerError("Say what to clean.");
  return request;
}

async function prune(world: World, what: PruneRequest, job: JobHandle): Promise<string> {
  let freed = 0;
  let done = 0;
  const removed: string[] = [];
  const steps = Object.values(what).filter(Boolean).length;
  // What goes is asked for when its turn comes: a container's image is free once the container has gone.
  const step = async <T,>(words: string, one: string, many: string, rows: () => T[], bytes: (row: T) => number, remove: (row: T) => void) => {
    job.progress(done++ / steps);
    job.say(words);
    await pause(900, job.signal);
    const gone = rows();
    for (const row of gone) remove(row);
    const amount = sum(gone, bytes);
    freed += amount;
    if (gone.length) removed.push(`${gone.length} ${gone.length === 1 ? one : many}`);
    job.say(gone.length ? `${removed.at(-1)} removed${amount ? `, ${size(amount)}` : ""}` : "Nothing to remove");
    world.redraw();
    await pause(500, job.signal);
  };
  const now = () => cleanable(world, [...world.boxes.values()]);
  if (what.containers) await step("Removing stopped containers", "container", "containers", () => now().containers, (box) => box.sizeRw, (box) => world.drop(box, false));
  if (what.images) await step(what.images === "unused" ? "Removing images no container uses" : "Removing untagged images", "image", "images", () => (what.images === "unused" ? now().images : now().dangling), (image) => image.size, (image) => { world.images = world.images.filter((entry) => entry !== image); world.event("image", "delete", image.id, image.tags[0] ?? image.id.slice(7, 19)); });
  if (what.networks) await step("Removing networks nothing is on", "network", "networks", () => idleNetworks(world), () => 0, (network) => { world.networks = world.networks.filter((entry) => entry !== network); world.event("network", "destroy", network.id, network.name, network.stack); });
  if (what.volumes) await step(what.volumes === "all" ? "Removing volumes no container uses" : "Removing volumes without a name", "volume", "volumes", () => (what.volumes === "all" ? now().volumes : now().anonymous), (volume) => volume.bytes, (volume) => { world.volumes.delete(volume.name); world.event("volume", "destroy", volume.name, volume.name, volume.stack); });
  if (what.cache) await step("Emptying the build cache", "cache entry", "cache entries", () => (what.cache === "all" ? now().cacheAll : now().cache), (row) => (row.shared ? 0 : row.size), (row) => { world.cache = world.cache.filter((entry) => entry !== row); });
  return freed ? `Freed ${size(freed)}` : removed.length ? `Removed ${removed.join(", ")}` : "There was nothing to clean";
}

export const DISK_ANSWERS: Answers = {
  "GET /disk": (world, { query }) => disk(world, query.has("fresh") && query.get("fresh") !== "0"),
  "POST /prune": (world, { body }) => {
    const request = pruneRequest(body);
    world.need();
    if (world.jobs.running().some((job) => job.kind === "prune")) throw new DockerError("Docker is being cleaned already.", 409);
    return start(world, "prune", "Clean up Docker", { type: "engine", id: "engine" }, (job) => prune(world, request, job));
  },
};
