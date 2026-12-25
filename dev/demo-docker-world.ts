// A Docker that exists only here: containers that start, stop, get ill and well, use memory, talk
// and end, over the facts of dev/demo-docker-data.ts. dev/demo-docker.ts answers questions from it.
import { DockerError } from "../src/docker/engine";
import { Jobs, type JobHandle } from "../src/docker/jobs";
import { LABEL, networkRow, problemOf, stackRows, type KnownStack } from "../src/docker/rows";
import type { CacheRow, BuildRow, ContainerAction, ContainerRow, DockerState, EngineState, EngineView, EventRow, ImageRow, LogLine, NetworkRow, StackRow, StatePart, Stat, StatSample, VolumeRow } from "../src/docker/types";
import { BUILDS, CACHE, DAY, filesOf, GB, hex, HOUR, IMAGES, LOOSE, lot, MB, MINUTE, OLD_IMAGE, portsOf, SLOW_VOLUME, SPARE_ANONYMOUS, SPARE_VOLUMES, STACKS, stackFiles, STUBBORN, UNTAGGED, VOLUME_MB, type Load, type ServiceFact, type StackFact } from "./demo-docker-data";
import { containerFiles, find, lastWords, mount, PACE_MS, saying, volumeFiles, type Node } from "./demo-docker-inside";

export type Look = "" | "stopped" | "starting" | "missing" | "unreachable" | "empty";
export const LOOKS: Look[] = ["", "stopped", "starting", "missing", "unreachable", "empty"];
const PARTS: StatePart[] = ["engine", "containers", "stacks", "images", "volumes", "networks", "jobs"];
export const MAX_WAIT_MS = 20_000;
const KEEP_SAMPLES = 120;
const KEEP_LINES = 5000;

type Said = Pick<LogLine, "at" | "err" | "level" | "text">;
/** A container, with what its row does not say. */
export interface Box {
  row: ContainerRow;
  fact: ServiceFact;
  stack: StackFact | undefined;
  number: number;
  restart: string;
  /** The memory it may use, in bytes; 0 is no limit. */
  limit: number;
  cpus: number;
  sizeRw: number;
  removeAfter: boolean;
  /** Grows with every start and end, so what was planned for an earlier run of it does not happen in this one. */
  turn: number;
  heat: number;
  used: number;
  log: Said[] | undefined;
  /** When it says the next thing. */
  next: number;
  files: Node | undefined;
}
export interface Image extends Omit<ImageRow, "usedBy" | "dangling"> {}
export interface Volume extends Omit<VolumeRow, "usedBy" | "size"> { bytes: number; measured: boolean; files: Node | undefined }
export interface Network { id: string; name: string; driver: string; internal: boolean; subnet: string; createdAt: number; stack: string }
interface Stream { id: string; boxes: Set<string>; lines: LogLine[]; seq: number; ended: Set<string>; readAt: number }

export const pause = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(new Error("stopped"));
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("stopped")); }, { once: true });
});

/** Usual processor use in percent, how often it jumps and how far, bytes a second in and out, read and written, processes. */
const LOADS: Record<Load, { cpu: number; jump: number; to: number; rx: number; tx: number; read: number; write: number; pids: number }> = {
  idle: { cpu: 0.2, jump: 0.01, to: 3, rx: 300, tx: 200, read: 0, write: 0, pids: 9 },
  web: { cpu: 2.4, jump: 0.05, to: 28, rx: 21_000, tx: 160_000, read: 0, write: 2000, pids: 23 },
  api: { cpu: 7, jump: 0.08, to: 64, rx: 88_000, tx: 210_000, read: 1000, write: 9000, pids: 12 },
  worker: { cpu: 4, jump: 0.045, to: 310, rx: 34_000, tx: 12_000, read: 40_000, write: 120_000, pids: 19 },
  database: { cpu: 0.7, jump: 0.03, to: 22, rx: 26_000, tx: 64_000, read: 12_000, write: 90_000, pids: 11 },
  cache: { cpu: 0.4, jump: 0.01, to: 4, rx: 9000, tx: 14_000, read: 0, write: 1500, pids: 6 },
  metrics: { cpu: 3.1, jump: 0.07, to: 46, rx: 120_000, tx: 31_000, read: 6000, write: 480_000, pids: 17 },
  full: { cpu: 58, jump: 0.2, to: 165, rx: 11_000, tx: 9000, read: 300_000, write: 4000, pids: 61 },
};

/** "6 days", as Docker says it. */
function span(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 1) return "Less than a second";
  if (seconds < 60) return seconds === 1 ? "1 second" : `${seconds} seconds`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return minutes === 1 ? "About a minute" : `${minutes} minutes`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return hours === 1 ? "About an hour" : `${hours} hours`;
  if (hours < 24 * 14) return `${Math.floor(hours / 24)} days`;
  if (hours < 24 * 60) return `${Math.floor(hours / 24 / 7)} weeks`;
  return hours < 24 * 730 ? `${Math.floor(hours / 24 / 30)} months` : `${Math.floor(hours / 24 / 365)} years`;
}

function statusOf(row: ContainerRow): string {
  const up = () => `Up ${span(Date.now() - (row.startedAt ?? Date.now()))}`;
  if (row.state === "running") return `${up()}${row.health ? ` (${row.health === "starting" ? "health: starting" : row.health})` : ""}`;
  if (row.state === "paused") return `${up()} (Paused)`;
  if (row.state === "created") return "Created";
  return `${row.state === "restarting" ? "Restarting" : "Exited"} (${row.exitCode ?? 0}) ${span(Date.now() - (row.finishedAt ?? Date.now())).toLowerCase().replace(/^about/, "About")} ago`;
}

/** Codes a service gives when it was asked to stop: a program that listens to that ends well, others are ended. */
const asked = (style: ServiceFact["log"]) => (style === "java" || style === "python" ? 143 : 0);
const levelOf = (text: string): LogLine["level"] => {
  const plain = text.replace(/\x1b\[[\d;]*m/g, "").slice(0, 240);
  const word = /(?:"level":"|\blevel=|^|[\s[])(error|fatal|panic|warn|warning|info|log|debug|notice)(?=["\s:\]]|$)/i.exec(plain)?.[1]?.toLowerCase();
  return !word ? null : /error|fatal|panic/.test(word) ? "error" : /warn/.test(word) ? "warn" : word === "debug" ? "debug" : "info";
};

export class World {
  engine: EngineView;
  readonly boxes = new Map<string, Box>();
  images: Image[] = [];
  readonly volumes = new Map<string, Volume>();
  networks: Network[] = [];
  builds: (BuildRow & { log: string; error: string })[] = [];
  cache: CacheRow[] = [];
  known: KnownStack[] = [];
  /** What is written in compose files, by path. */
  readonly texts = new Map<string, string>();
  withSwitchyard = false;
  /** The virtual disk on this computer grows with what is in it and does not shrink by itself. */
  diskFile = 0;
  readonly jobs = new Jobs(() => { this.bump("jobs"); this.redraw(); });

  private rows: { containers: ContainerRow[]; stacks: StackRow[]; images: ImageRow[]; volumes: VolumeRow[]; networks: NetworkRow[] } = { containers: [], stacks: [], images: [], volumes: [], networks: [] };
  private revs = Object.fromEntries(PARTS.map((part) => [part, 1])) as Record<StatePart, number>;
  private waiting = new Set<() => void>();
  private eventSeq = 0;
  private events: EventRow[] = [];
  private sampleSeq = 0;
  private samples: StatSample[] = [];
  private streams = new Map<string, Stream>();
  private made = 0;

  constructor(look: Look) {
    const context = look === "unreachable" ? "test-machine" : "desktop-linux";
    this.engine = {
      state: "running", problem: "", version: "28.5.1", api: "1.51", os: "Docker Desktop", arch: "x86_64", kernel: "6.6.87.2-microsoft-standard-WSL2", cpus: 12, memory: 16_615_000_000, context,
      contexts: ([["default", "The engine this computer's docker command finds by itself", "npipe:////./pipe/docker_engine", ""], ["desktop-linux", "Docker Desktop", "npipe:////./pipe/dockerDesktopLinuxEngine", ""], ["test-machine", "The small machine under the desk", "tcp://192.0.2.10:2375", ""], ["build-server", "Builds for other processors", "ssh://builder@build.example.com", "This one is reached over ssh, which Switchyard does not do yet. Use a terminal for it."]] as const)
        .map(([name, description, endpoint, problem]) => ({ name, description, endpoint, current: name === context, problem })),
      desktop: { version: "4.48.0", running: true, window: true, quiet: false, autostart: false }, since: Date.now() - 6 * DAY,
    };
    for (const name of ["bridge", "host", "none"]) this.networks.push({ id: hex(`network-${name}`), name, driver: name === "none" ? "null" : name, internal: false, subnet: name === "bridge" ? "172.17.0.0/16" : "", createdAt: Date.now() - 300 * DAY, stack: "" });
    if (look !== "empty") this.fill();
    if (look === "stopped") this.engine = { ...this.engine, state: "stopped", since: Date.now() - 2 * HOUR, desktop: { ...this.engine.desktop!, running: false, window: false } };
    if (look === "starting") this.engine = { ...this.engine, state: "starting", since: Date.now() - 8000 };
    if (look === "missing") { this.engine = { ...this.engine, state: "missing", version: "", api: "", os: "", arch: "", kernel: "", cpus: 0, memory: 0, context: "default", contexts: [{ ...this.engine.contexts[0]!, current: true }], desktop: null }; this.known = []; }
    if (look === "unreachable") this.engine = { ...this.engine, state: "unreachable", problem: "192.0.2.10:2375 did not answer within 8 seconds.", since: Date.now() - 40_000 };
    this.redraw();
    this.prefill();
    // The dev server ends when it is told to, not when these have run out.
    setInterval(() => this.tick(), 1000).unref();
    setInterval(() => this.talk(), 250).unref();
  }

  get on(): boolean { return this.engine.state === "running"; }
  /** Fails in words when the engine is not running. */
  need(): void { if (!this.on) throw new DockerError("Docker's engine is not running.", 503); }

  // ---------------- how it begins ----------------

  private fill(): void {
    const now = Date.now();
    for (const [index, [mb, days]] of UNTAGGED.entries()) this.images.push({ id: `sha256:${hex(`untagged-${index}`)}`, tags: [], digests: [], createdAt: now - days * DAY, size: mb * MB });
    for (const [tag, [mb, days]] of Object.entries(IMAGES)) this.images.push({ id: `sha256:${hex(`image-${tag}`)}`, tags: [tag], digests: [`${tag.replace(/:[^:/]+$/, "")}@sha256:${hex(`digest-${tag}`)}`], createdAt: now - days * DAY, size: mb * MB });
    for (const [name, mb, days] of SPARE_VOLUMES) this.addVolume(name, mb, now - days * DAY, name.startsWith("design-system-preview_") ? "design-system-preview" : "");
    for (const [index, [mb, days]] of SPARE_ANONYMOUS.entries()) this.addVolume(hex(`anonymous-${index}`), mb, now - days * DAY, "");
    this.networks.push({ id: hex("network-migration-sandbox"), name: "migration-sandbox", driver: "bridge", internal: false, subnet: "10.80.0.0/24", createdAt: now - 33 * DAY, stack: "" });
    for (const stack of STACKS) {
      this.addStack(stack);
      if (stack.down) continue;
      this.addNetworks(stack, now - stack.ago * HOUR);
      for (const service of stack.services) for (let n = 1; n <= (service.replicas ?? 1); n++) this.asItWas(this.addBox(service, stack, n, now - (service.ago ?? stack.ago) * HOUR));
    }
    for (const fact of LOOSE) this.asItWas(this.addBox(fact, undefined, 1, now - (fact.ago ?? 1) * HOUR));
    // The image it runs from has lost its name to a newer build.
    for (const box of this.boxes.values()) if (box.fact.outdated) box.row.imageId = `sha256:${OLD_IMAGE}`;
    this.builds = BUILDS.map(([name, status, ago, seconds, steps, cached], index) => ({
      ref: hex(`build-${index}`).slice(0, 25), name, status, createdAt: now - ago * MINUTE, duration: seconds * 1000, steps, cached,
      error: status === "error" ? "failed to solve: process \"/bin/sh -c npm run build\" did not complete successfully: exit code: 2" : "",
      log: buildLog(name, steps, cached, status).join("\n"),
    }));
    this.cache = CACHE.map(([kind, description, mb, days, inUse = false, shared = false], index) => ({ id: hex(`cache-${index}`).slice(0, 25), kind, description, size: Math.round(mb * MB), createdAt: now - (days + 3) * DAY, lastUsedAt: now - days * DAY, inUse, shared }));
    this.diskFile = Math.round(this.images.reduce((sum, image) => sum + image.size, 0) + [...this.volumes.values()].reduce((sum, volume) => sum + volume.bytes, 0) + this.cache.reduce((sum, row) => sum + row.size, 0) + 21.4 * GB);
    // What happened in the last hour.
    for (let ago = 58; ago > 0; ago -= 2) this.dailyEvent(now - ago * MINUTE - lot(`event-${ago}`) * MINUTE);
    setTimeout(() => { const slow = this.volumes.get(SLOW_VOLUME); if (slow) { slow.measured = true; this.redraw(); } }, 12_000).unref();
  }

  /** A container as the facts say it is when the demo begins. */
  private asItWas(box: Box): void {
    const { row, fact, stack } = box;
    const is = fact.is ?? stack?.is ?? "running";
    const at = Date.now() - (fact.ago ?? stack?.ago ?? 1) * HOUR;
    row.restarts = fact.restarts ?? 0;
    if (is === "created") return;
    row.startedAt = at;
    row.oom = fact.oom ?? false;
    if (typeof is === "number") Object.assign(row, { state: "exited", exitCode: is, finishedAt: at, startedAt: at - (fact.fate?.after ?? 3 * 3600) * 1000 });
    else row.state = is;
    if (is === "running") row.health = fact.test ? fact.health ?? "healthy" : null;
    if (is === "restarting") { Object.assign(row, { exitCode: fact.fate?.code ?? 1, finishedAt: at }); this.later(box, 9000, () => this.begin(box)); }
  }

  private prefill(): void {
    for (let ago = KEEP_SAMPLES; ago > 0 && this.on; ago--) this.sample(Date.now() - ago * 1000);
  }

  // ---------------- making things ----------------

  addVolume(name: string, mb: number, createdAt = Date.now(), stack = "", labels: { name: string; value: string }[] = []): Volume {
    const known = this.volumes.get(name);
    if (known) return known;
    const anonymous = /^[0-9a-f]{64}$/.test(name);
    const volume: Volume = { name, driver: "local", createdAt, bytes: Math.round(mb * MB), measured: name !== SLOW_VOLUME, anonymous, stack, labels: stack ? [{ name: LABEL.project, value: stack }, { name: LABEL.volume, value: name.slice(stack.length + 1) }] : anonymous ? [{ name: "com.docker.volume.anonymous", value: "" }] : labels, files: undefined };
    this.volumes.set(name, volume);
    return volume;
  }

  addNetwork(name: string, more: Partial<Network> = {}): Network {
    const known = this.networks.find((network) => network.name === name);
    if (known) return known;
    const network: Network = { id: hex(`network-${name}-${this.made++}`), name, driver: "bridge", internal: false, subnet: `172.${18 + this.networks.length}.0.0/16`, createdAt: Date.now(), stack: "", ...more };
    this.networks.push(network);
    return network;
  }
  /** The networks of a stack as it needs them; gives back the ones that are new. */
  addNetworks(stack: StackFact, createdAt = Date.now()): string[] {
    // This one was started on Docker's own network.
    if (stack.missing) return [];
    const wanted = (stack.networks ?? [{ name: "default" }]).map((network) => ({ name: `${stack.name}_${network.name}`, internal: "internal" in network && network.internal === true })).filter((network) => !this.networks.some((known) => known.name === network.name));
    for (const network of wanted) this.addNetwork(network.name, { internal: network.internal, createdAt, stack: stack.name });
    return wanted.map((network) => network.name);
  }

  addBox(fact: ServiceFact, stack: StackFact | undefined, number: number, createdAt = Date.now()): Box {
    const name = stack ? `${stack.name}-${fact.name}-${number}` : fact.name;
    const id = hex(`container-${name}${this.made ? `-${this.made++}` : ""}`);
    const row: ContainerRow = {
      id, name, image: fact.image, imageId: this.images.find((image) => image.tags.includes(fact.image))?.id ?? "", command: fact.command ?? "docker-entrypoint.sh", createdAt, state: "created", status: "", health: null, exitCode: null, startedAt: null, finishedAt: null, restarts: 0, oom: false,
      ports: portsOf(fact.ports), stack: stack?.name ?? "", service: stack ? fact.name : "", doing: null, problem: "",
      networks: !stack ? ["bridge"] : stack.missing ? ["bridge"] : (fact.networks ?? ["default"]).map((network) => `${stack.name}_${network}`),
      mounts: (fact.mounts ?? []).map(([source, target, locked], index) => {
        const writable = locked !== true;
        if (source === "tmpfs") return { type: "tmpfs", name: "", source: "", target, writable };
        if (/[\\/]/.test(source)) return { type: "bind", name: "", source, target, writable };
        const volume = source ? (stack ? `${stack.name}_${source}` : source) : hex(`${id}-volume-${index}`);
        this.addVolume(volume, VOLUME_MB[volume] ?? (source ? 0 : 20 + Math.round(lot(volume) * 200)), createdAt, source ? stack?.name ?? "" : "");
        return { type: "volume", name: volume, source: `/var/lib/docker/volumes/${volume}/_data`, target, writable };
      }),
    };
    const box: Box = { row, fact, stack, number, restart: fact.restart ?? (stack ? "unless-stopped" : "no"), limit: (fact.limit ?? 0) * MB * 1.048576, cpus: 0, sizeRw: Math.round((0.02 + lot(name) ** 4 * 380) * MB), removeAfter: false, turn: 0, heat: 0, used: 0, log: undefined, next: 0, files: undefined };
    this.boxes.set(id, box);
    return box;
  }

  // ---------------- living ----------------

  private later(box: Box, ms: number, then: () => void): void {
    const turn = ++box.turn;
    setTimeout(() => { if (box.turn === turn && this.boxes.get(box.row.id) === box && this.on) { then(); this.redraw(); } }, ms).unref();
  }

  /** It runs from now on, and what is in the facts about it happens later. */
  begin(box: Box): void {
    const { row, fact } = box;
    const again = row.state === "restarting";
    this.catchUp(box, Date.now());
    Object.assign(row, { state: "running", startedAt: Date.now(), finishedAt: null, exitCode: null, oom: false, health: fact.test ? "starting" : null, restarts: again ? row.restarts : 0 });
    box.heat = 0;
    this.write(box, Date.now(), [{ err: false, text: `starting ${fact.name}` }]);
    this.event("container", "start", row.id, row.name, row.stack);
    const fate = fact.fate;
    if (fact.test) this.later(box, 4000 + lot(row.name) * 3000, () => {
      this.health(box, "healthy");
      if (fate) this.later(box, fate.after * 1000, () => this.finish(box, fate.code, fate.oom));
      // The one that is ill at the beginning gets ill again after a while: restarting it is no cure.
      else if (fact.health === "unhealthy") this.later(box, 90_000, () => this.health(box, "unhealthy"));
    });
    else if (fate) this.later(box, fate.after * 1000, () => this.finish(box, fate.code, fate.oom));
  }

  private health(box: Box, health: "healthy" | "unhealthy"): void {
    box.row.health = health;
    this.event("container", "health_status", box.row.id, box.row.name, box.row.stack, health);
  }

  /** It ends by itself or because it was told to (`told`): only then it stays ended whatever its restart rule says. */
  finish(box: Box, code: number, oom = false, told = false): void {
    const { row, fact } = box;
    const now = Date.now();
    this.catchUp(box, now);
    box.turn++;
    this.write(box, now, told ? [{ err: false, text: code === 137 ? "" : "asked to stop, closing connections" }] : lastWords(fact.name, now));
    if (oom) this.event("container", "oom", row.id, row.name, row.stack);
    this.event("container", "die", row.id, row.name, row.stack, `code ${code}`);
    const again = !told && !oom && code !== 0 && box.restart !== "no";
    Object.assign(row, { state: again ? "restarting" : "exited", exitCode: code, finishedAt: now, health: null, oom });
    for (const stream of this.streams.values()) if (stream.boxes.has(row.id)) stream.ended.add(row.id);
    for (const end of [...this.onEnd]) end(row.id);
    if (again) { row.restarts++; this.later(box, 20_000, () => this.begin(box)); } else if (box.removeAfter) this.drop(box, true);
    this.wake();
  }
  /** Terminals want to know when their container ends. */
  readonly onEnd = new Set<(id: string) => void>();

  drop(box: Box, volumes: boolean): void {
    this.boxes.delete(box.row.id);
    this.event("container", "destroy", box.row.id, box.row.name, box.row.stack);
    // Docker takes the volumes it named itself along when it is asked to; those with a name stay.
    if (volumes) for (const { name } of box.row.mounts) if (this.volumes.get(name)?.anonymous && !this.usersOf(name).length) this.volumes.delete(name);
  }
  usersOf(volume: string): Box[] { return [...this.boxes.values()].filter((box) => box.row.mounts.some((entry) => entry.name === volume && entry.type === "volume")); }

  /** One thing done to one container, in the time Docker takes for it. Fails as Docker does, in words. */
  async act(box: Box, action: ContainerAction, options: { force?: boolean; volumes?: boolean } = {}, signal?: AbortSignal): Promise<void> {
    const { row } = box;
    const up = () => row.state === "running" || row.state === "paused" || row.state === "restarting";
    const fail = (words: string) => { throw new DockerError(words, 409); };
    if (row.doing) fail(`${row.name} is busy: ${row.doing} is still being carried out.`);
    row.doing = action;
    this.redraw();
    try {
      const ending = async (ms: number, code: number) => {
        if (!up()) return;
        await pause(ms, signal);
        if (row.name === STUBBORN && action !== "kill" && action !== "remove") fail(`cannot ${action} container: ${STUBBORN}: tried to kill container, but did not receive an exit event`);
        this.event("container", "kill", row.id, row.name, row.stack, code === 137 ? "signal 9" : "signal 15");
        if (up()) this.finish(box, code, false, true);
      };
      const starting = async () => {
        await pause(500 + lot(row.name) * 500, signal);
        this.portsFree(box);
        // Cleaning takes a network that only stopped containers were on; they cannot start until compose has made it anew.
        const gone = row.networks.find((name) => !this.networks.some((network) => network.name === name));
        if (gone) fail(`failed to set up container networking: network ${gone} not found`);
        this.begin(box);
      };
      if (action === "start") { if (row.state === "paused") fail(`cannot start a paused container, try unpause instead`); if (row.state !== "running") await starting(); }
      if (action === "stop") { await ending(1500, asked(box.fact.log)); this.event("container", "stop", row.id, row.name, row.stack); }
      if (action === "restart") { await ending(1200, asked(box.fact.log)); await starting(); this.event("container", "restart", row.id, row.name, row.stack); }
      if (action === "kill") { if (!up()) fail(`cannot kill container: ${row.name}: container is not running`); await ending(200, 137); }
      if (action === "pause") { await pause(200, signal); if (row.state !== "running") fail(`Container ${row.name} is not running`); this.catchUp(box, Date.now()); row.state = "paused"; row.health = null; this.event("container", "pause", row.id, row.name, row.stack); }
      if (action === "unpause") { await pause(200, signal); if (row.state !== "paused") fail(`Container ${row.name} is not paused`); row.state = "running"; row.health = box.fact.test ? "healthy" : null; box.next = Date.now(); this.event("container", "unpause", row.id, row.name, row.stack); }
      if (action === "remove") {
        if (up() && !options.force) fail(`cannot remove container "${row.name}": container is running: stop the container before removing or force remove`);
        await ending(400, 137);
        await pause(500, signal);
        this.drop(box, options.volumes === true);
      }
    } finally {
      row.doing = null;
      this.redraw();
    }
  }

  private portsFree(box: Box): void {
    for (const port of box.row.ports) {
      if (port.host === null) continue;
      const other = [...this.boxes.values()].find((entry) => entry !== box && ["running", "paused", "restarting"].includes(entry.row.state) && entry.row.ports.some((taken) => taken.host === port.host && taken.proto === port.proto));
      if (other) throw new DockerError(`failed to set up container networking: driver failed programming external connectivity on endpoint ${box.row.name}: Bind for ${port.ip || "0.0.0.0"}:${port.host} failed: port is already allocated`, 500);
    }
  }

  // ---------------- the engine ----------------

  engineIs(state: EngineState, problem = ""): void {
    this.engine = { ...this.engine, state, problem, since: Date.now(), desktop: this.engine.desktop && { ...this.engine.desktop, running: state !== "stopped", window: state === "stopped" ? false : this.engine.desktop.window || (state === "running" && !this.engine.desktop.quiet) } };
    if (state !== "running") { this.samples = []; for (const box of this.boxes.values()) { box.turn++; if (["running", "paused", "restarting"].includes(box.row.state)) for (const end of [...this.onEnd]) end(box.row.id); } }
    this.bump("engine");
    this.redraw();
  }
  async startEngine(job: JobHandle): Promise<string> {
    this.engineIs("starting");
    for (const line of ["Starting Docker's engine", "Waiting for its virtual machine", "Waiting for the engine to answer"]) { job.say(line); await pause(1650, job.signal); }
    // Those that restart by themselves come back with the engine.
    for (const box of this.boxes.values()) if (["running", "paused", "restarting"].includes(box.row.state)) { if (box.restart !== "no") this.begin(box); else Object.assign(box.row, { state: "exited", exitCode: 255, finishedAt: Date.now(), health: null }); }
    this.engineIs("running");
    for (const box of this.boxes.values()) if (box.row.state === "running") this.begin(box);
    return "Running after 5 seconds";
  }
  async stopEngine(job: JobHandle): Promise<void> {
    this.engineIs("stopping");
    job.say("Stopping Docker's engine and its containers");
    await pause(2500, job.signal);
    this.engineIs("stopped");
  }

  // ---------------- figures ----------------

  private stat(box: Box): Stat {
    const load = LOADS[box.fact.load ?? "idle"];
    // It jumps now and then and calms down over some seconds: a job came in, then it is done.
    if (Math.random() < load.jump) box.heat = load.to * (0.4 + Math.random() * 0.6);
    box.heat *= 0.72;
    const cpu = Math.max(0, load.cpu * (0.6 + Math.random() * 0.8) + box.heat);
    const busy = 0.3 + cpu / (load.cpu + 6);
    const limit = box.limit || this.engine.memory;
    const usual = (box.fact.mem ?? 60) * MB * (box.fact.load === "full" ? 1.048576 : 1);
    if (!box.used) box.used = usual;
    // What it uses drifts around what is usual, and grows a little while it works.
    box.used += (usual * (1 + box.heat / 1500) - box.used) * 0.15 + (Math.random() - 0.5) * usual * 0.012;
    const rate = (usually: number) => Math.round(usually * busy * (0.4 + Math.random() * 1.2));
    return { cpu: Math.round(cpu * 10) / 10, mem: Math.round(Math.min(limit * 0.996, box.used)), limit, rx: rate(load.rx), tx: rate(load.tx), read: Math.random() < 0.3 ? rate(load.read) * 3 : 0, write: Math.random() < 0.5 ? rate(load.write) * 2 : 0, pids: load.pids + (box.heat > 20 ? 3 : 0) };
  }
  private sample(at: number): void {
    const by: Record<string, Stat> = {};
    for (const box of this.boxes.values()) if (box.row.state === "running") by[box.row.id] = this.stat(box);
    this.samples.push({ seq: ++this.sampleSeq, at, by });
    if (this.samples.length > KEEP_SAMPLES) this.samples.shift();
  }
  statsAfter(after: number): { seq: number; samples: StatSample[] } { return { seq: this.sampleSeq, samples: this.samples.filter((sample) => sample.seq > after) }; }

  private ticks = 0;
  private tick(): void {
    if (!this.on) return;
    this.ticks++;
    this.sample(Date.now());
    if (this.ticks % 25 === 0 && this.boxes.size) this.dailyEvent(Date.now());
    // "Up 5 minutes" becomes 6.
    if (this.ticks % 60 === 0) this.redraw();
    for (const [id, stream] of this.streams) if (Date.now() - stream.readAt > 60_000) this.streams.delete(id);
    this.wake();
  }

  // ---------------- events ----------------

  event(type: EventRow["type"], action: string, id: string, name: string, stack = "", detail = "", at = Date.now()): void {
    this.events.push({ seq: ++this.eventSeq, at, type, action, id, name, stack, detail });
    if (this.events.length > 1000) this.events.shift();
    this.wake();
  }
  /** Something that happens on any day without anybody doing it. */
  private dailyEvent(at: number): void {
    const boxes = [...this.boxes.values()].filter((box) => box.row.state === "running");
    const box = boxes[Math.floor(Math.random() * boxes.length)];
    if (!box) return;
    const network = this.networks.find((entry) => entry.name === box.row.networks[0]);
    const chance = Math.random();
    if (box.fact.test && chance < 0.55) this.event("container", "health_status", box.row.id, box.row.name, box.row.stack, box.row.health ?? "healthy", at);
    else if (chance < 0.7 && network) this.event("network", "connect", network.id, network.name, network.stack, box.row.name, at);
    else if (chance < 0.85) this.event("container", "exec_die", box.row.id, box.row.name, box.row.stack, "code 0", at);
    else this.event("image", "tag", this.images[0]?.id ?? "", this.images.find((image) => image.tags[0])?.tags[0] ?? "", "", "", at);
  }
  eventsAfter(after: number): { seq: number; events: EventRow[] } { return { seq: this.eventSeq, events: this.events.filter((event) => event.seq > after) }; }

  // ---------------- logs ----------------

  private write(box: Box, at: number, said: { err: boolean; text: string }[]): void {
    if (!box.log) return;
    for (const line of said) {
      if (!line.text) continue;
      const kept: Said = { at, err: line.err, level: levelOf(line.text), text: line.text };
      box.log.push(kept);
      for (const stream of this.streams.values()) if (stream.boxes.has(box.row.id)) { stream.ended.delete(box.row.id); stream.lines.push({ seq: ++stream.seq, c: box.row.id, ...kept }); if (stream.lines.length > KEEP_LINES) stream.lines.shift(); }
    }
    if (box.log.length > KEEP_LINES) box.log.splice(0, box.log.length - KEEP_LINES);
  }
  /** Writes down what it said since the last time, up to `until`. Nobody read it meanwhile, so nobody misses what is made up now. */
  private catchUp(box: Box, until: number): void {
    if (!box.log || (box.row.state !== "running" && box.next === Infinity)) return;
    const pace = PACE_MS[box.fact.log ?? "plain"];
    if (until - box.next > pace * 600) box.next = until - pace * 600;
    while (box.next <= until) {
      this.write(box, Math.round(box.next), saying(box.fact.log ?? "plain", Math.round(box.next), Math.random));
      box.next += pace * (Math.random() < 0.25 ? 0.05 : 0.3 + Math.random() * 1.6);
    }
  }
  logOf(box: Box): Said[] {
    if (!box.log) {
      const { row, fact } = box;
      box.log = [];
      if (row.state === "created") return box.log;
      const end = row.finishedAt ?? Date.now();
      const from = row.state === "running" || row.state === "paused" ? row.createdAt : Math.min(row.startedAt ?? end, end - 3000);
      box.next = Math.max(from, end - PACE_MS[fact.log ?? "plain"] * 1400);
      const pace = PACE_MS[fact.log ?? "plain"];
      while (box.next < end) { this.write(box, Math.round(box.next), saying(fact.log ?? "plain", Math.round(box.next), Math.random)); box.next += pace * (Math.random() < 0.25 ? 0.05 : 0.3 + Math.random() * 1.6); }
      if (row.finishedAt !== null) this.write(box, end, fact.fate || row.oom ? lastWords(fact.name, end) : [{ err: false, text: "asked to stop, closing connections" }]);
    }
    if (box.row.state === "running") this.catchUp(box, Date.now());
    return box.log;
  }
  private talk(): void {
    if (!this.on || !this.streams.size) return;
    const heard = new Set([...this.streams.values()].flatMap((stream) => [...stream.boxes]));
    const before = [...this.streams.values()].map((stream) => stream.seq).join();
    for (const id of heard) { const box = this.boxes.get(id); if (box?.row.state === "running") { box.next = Math.max(box.next, (box.row.startedAt ?? 0) + 1); this.catchUp(box, Date.now()); } }
    if ([...this.streams.values()].map((stream) => stream.seq).join() !== before) this.wake();
  }
  openLogs(boxes: Box[], tail: number, since: number): string {
    const lines = boxes.flatMap((box) => { const kept = this.logOf(box).filter((line) => line.at >= since); return kept.slice(Math.max(0, kept.length - tail)).map((line) => ({ c: box.row.id, ...line })); }).sort((a, b) => a.at - b.at);
    const id = `l${Date.now().toString(36)}${this.made++}`;
    this.streams.set(id, { id, boxes: new Set(boxes.map((box) => box.row.id)), lines: lines.map((line, index) => ({ seq: index + 1, ...line })), seq: lines.length, ended: new Set(boxes.filter((box) => !["running", "paused"].includes(box.row.state)).map((box) => box.row.id)), readAt: Date.now() });
    return id;
  }
  stream(id: string): Stream {
    const stream = this.streams.get(id);
    if (!stream) throw new DockerError("That log is no longer followed.", 404);
    stream.readAt = Date.now();
    return stream;
  }
  closeLogs(id: string): void { this.streams.delete(id); }

  // ---------------- files ----------------

  filesOf(box: Box): Node {
    if (!box.files) {
      const { row } = box;
      box.files = containerFiles(row.id.slice(0, 12), box.fact.log === "postgres" || box.fact.log === "redis" ? "/" : "/app");
      for (const entry of row.mounts) if (entry.type !== "volume" && !find(box.files, entry.target)) mount(box.files, entry.target, containerFiles("host", "/").children.get("app")!);
    }
    // A volume is the same files wherever it is mounted.
    for (const entry of box.row.mounts) if (entry.type === "volume") mount(box.files, entry.target, this.filesOfVolume(entry.name));
    return box.files;
  }
  filesOfVolume(name: string): Node {
    const volume = this.volumes.get(name);
    if (!volume) throw new DockerError(`There is no volume called ${name.slice(0, 80)}.`, 404);
    return (volume.files ??= volumeFiles(name));
  }

  // ---------------- finding, telling ----------------

  /** Something about the engine that is not its state: its window, its settings. */
  engineChanged(): void { this.bump("engine"); }

  box(given: unknown): Box {
    this.need();
    const text = String(given ?? "").trim().replace(/^\//, "");
    const box = text ? this.boxes.get(text) ?? [...this.boxes.values()].find((entry) => entry.row.name === text || (/^[0-9a-f]{6,}$/.test(text) && entry.row.id.startsWith(text))) : undefined;
    if (!box) throw new DockerError(`There is no container ${text ? `called ${text.slice(0, 80)}` : "of that name"}.`, 404);
    return box;
  }
  image(given: unknown): Image {
    this.need();
    const text = String(given ?? "").trim();
    const image = this.images.find((entry) => entry.id === text || entry.tags.includes(text) || entry.tags.includes(`${text}:latest`) || (/^[0-9a-f]{6,}$/.test(text) && entry.id.startsWith(`sha256:${text}`)));
    if (!image) throw new DockerError(`No such image: ${text.slice(0, 120)}`, 404);
    return image;
  }
  fact(name: string): StackFact | undefined { return STACKS.find((stack) => stack.name === name); }
  /** The stack whose folder or compose file is at a path, taken back into the list when it was forgotten. */
  stackAt(path: string): StackFact | undefined {
    const stack = STACKS.find((entry) => !entry.missing && [entry.folder, ...stackFiles(entry)].some((place) => place.toLowerCase() === path.toLowerCase()));
    if (stack && !this.known.some((entry) => entry.name === stack.name)) this.addStack(stack);
    return stack;
  }
  private addStack(stack: StackFact): void {
    this.known.push({ name: stack.name, files: stackFiles(stack), folder: stack.folder, services: stack.services.map((service) => service.name).sort(), seenAt: Date.now() });
    if (!stack.missing) for (const [path, text] of filesOf(stack)) if (!this.texts.has(path)) this.texts.set(path, text);
  }
  boxesOf(stack: string): Box[] { return [...this.boxes.values()].filter((box) => box.row.stack === stack); }

  private bump(part: StatePart): void { this.revs[part]++; this.wake(); }
  wake(): void { for (const wake of [...this.waiting]) wake(); }
  async until<T>(found: () => T | undefined, waitMs: number): Promise<T | undefined> {
    const end = Date.now() + Math.min(waitMs, MAX_WAIT_MS);
    for (;;) {
      const value = found();
      if (value !== undefined || Date.now() >= end) return value;
      await new Promise<void>((resolve) => { const done = () => { clearTimeout(timer); this.waiting.delete(done); resolve(); }; const timer = setTimeout(done, end - Date.now()); this.waiting.add(done); });
    }
  }

  private labels(box: Box): Record<string, string> {
    const { stack, fact, number } = box;
    if (!stack) return {};
    return { [LABEL.project]: stack.name, [LABEL.service]: fact.name, [LABEL.number]: String(number), [LABEL.files]: stackFiles(stack).join(","), [LABEL.folder]: stack.folder, [LABEL.oneoff]: "False", [LABEL.dependsOn]: Object.entries(fact.needs ?? {}).map(([name, when]) => `${name}:service_${when === "completed" ? "completed_successfully" : when}:false`).join(",") };
  }
  labelsOf(box: Box): { name: string; value: string }[] { return Object.entries(this.labels(box)).map(([name, value]) => ({ name, value })).sort((a, b) => a.name.localeCompare(b.name)); }

  /** Works the rows out again and raises the number of each part that is different now. */
  redraw(): void {
    const boxes = this.on ? [...this.boxes.values()] : [];
    const containers = boxes.map((box) => { box.row.status = statusOf(box.row); box.row.problem = problemOf(box.row); return structuredClone(box.row); }).sort((a, b) => a.name.localeCompare(b.name));
    const raws = boxes.map((box) => ({ Id: box.row.id, Labels: this.labels(box) }));
    const gone = new Set(STACKS.filter((stack) => stack.missing).flatMap(stackFiles));
    const jobOf = (name: string) => this.jobs.running().find((job) => job.target?.type === "stack" && job.target.id === name)?.id ?? null;
    const next: typeof this.rows = {
      containers,
      stacks: stackRows(raws, containers, this.known, (path) => !gone.has(path), jobOf),
      images: this.on ? this.images.map((image) => ({ ...image, usedBy: containers.filter((row) => row.imageId === image.id).map((row) => row.id), dangling: !image.tags.length })).sort((a, b) => b.createdAt - a.createdAt) : [],
      volumes: this.on ? [...this.volumes.values()].map(({ bytes, measured, files: _files, ...volume }) => ({ ...volume, size: measured ? bytes : null, usedBy: containers.filter((row) => row.mounts.some((entry) => entry.type === "volume" && entry.name === volume.name)).map((row) => row.id) })).sort((a, b) => a.name.localeCompare(b.name)) : [],
      networks: this.on ? this.networks.map((network) => networkRow({ Id: network.id, Name: network.name, Driver: network.driver, Scope: "local", Internal: network.internal, Created: new Date(network.createdAt).toISOString(), Labels: { [LABEL.project]: network.stack }, IPAM: { Config: network.subnet ? [{ Subnet: network.subnet, Gateway: network.subnet.replace(/\.0\/\d+$/, ".1") }] : [] } }, containers)).sort((a, b) => a.name.localeCompare(b.name)) : [],
    };
    for (const part of ["containers", "stacks", "images", "volumes", "networks"] as const) {
      if (JSON.stringify(next[part]) === JSON.stringify(this.rows[part])) continue;
      Object.assign(this.rows, { [part]: next[part] });
      this.bump(part);
    }
  }
  get list(): Readonly<typeof this.rows> { return this.rows; }

  async state(have: Record<string, number>, wait: boolean): Promise<DockerState> {
    const newer = () => PARTS.filter((part) => this.revs[part] !== have[part]);
    if (wait && (await this.until(() => (newer().length ? true : undefined), MAX_WAIT_MS))) await pause(40);
    const all = { engine: this.engine, ...this.rows, jobs: this.jobs.list() };
    return { revs: { ...this.revs }, ...Object.fromEntries(newer().map((part) => [part, all[part]])) } as DockerState;
  }
}

/** What a build says, as BuildKit writes it. */
export function buildLog(name: string, steps: number, cached: number, status: BuildRow["status"]): string[] {
  const out = ["#1 [internal] load build definition from Dockerfile", "#1 transferring dockerfile: 512B done", "#1 DONE 0.0s", ""];
  const words = ["FROM docker.io/library/node:22-alpine", "WORKDIR /app", "COPY package.json package-lock.json ./", "RUN npm ci --ignore-scripts", "COPY . .", "RUN npm run build", "RUN npm prune --omit=dev", "COPY --from=build /app/dist ./dist"];
  for (let step = 1; step <= steps; step++) {
    const n = step + 1;
    out.push(`#${n} [${step}/${steps}] ${words[(step - 1) % words.length]}`);
    if (step <= cached) out.push(`#${n} CACHED`);
    else if (status === "error" && step === steps) out.push(`#${n} 2.114 src/checkout/total.ts(48,11): error TS2322: Type 'string' is not assignable to type 'number'.`, `#${n} ERROR: process "/bin/sh -c npm run build" did not complete successfully: exit code: 2`, "------", "ERROR: failed to solve: process \"/bin/sh -c npm run build\" did not complete successfully: exit code: 2");
    else if (status === "canceled" && step === steps) out.push(`#${n} CANCELED`, "ERROR: failed to solve: Canceled: context canceled");
    else out.push(`#${n} ${(lot(`${name}${step}`) * 3).toFixed(3)} added 412 packages in 9s`, `#${n} DONE ${(lot(`${name}-${step}`) * 14).toFixed(1)}s`);
    out.push("");
  }
  if (status === "completed") out.push(`#${steps + 2} exporting to image`, `#${steps + 2} naming to docker.io/${name} done`, `#${steps + 2} DONE 0.8s`);
  return out;
}
