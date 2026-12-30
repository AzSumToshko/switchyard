// Docker, as the desktop's Docker page and the agents' tools see it. This file keeps what is true
// right now (the engine, containers, stacks, images, volumes, networks, jobs) and hands each
// question to the part that answers it.
//
// Nothing runs while nobody looks: the first question opens the engine's stream of events, and a
// minute and a half after the last one it is closed again. In between the state follows the
// events, so a container started in a terminal shows up as fast as one started here.
import { join } from "node:path";
import { HOME } from "../config";
import { readJson, writeJson } from "../store";
import { dockerProgram } from "./cli";
import { containerAction, routes as containerRoutes } from "./containers";
import { contexts, currentContext, DESKTOP_ENDPOINT } from "./contexts";
import { desktopInstalled, desktopView } from "./desktop";
import { DockerError, Engine, parseEndpoint, rowsOf, unreachable } from "./engine";
import { routes as engineRoutes } from "./engineroutes";
import { installImages } from "./images";
import { Jobs, type JobHandle } from "./jobs";
import { modules } from "./modules";
import { containerRow, imageRow, inspected, knownFrom, LABEL, localStack, networkRow, stackRows, volumeRow, type Inspected, type KnownStack } from "./rows";
import { Stats } from "./stats";
import type { ContainerAction, ContainerRow, DockerState, EngineState, EngineView, EventRow, ImageRow, NetworkRow, StackRow, StatePart, VolumeRow } from "./types";
import { existsSync } from "../files";

export { DockerError } from "./engine";

export interface DockerRequest {
  method: string;
  /** The path after "/docker", starting with "/". */
  path: string;
  query: URLSearchParams;
  body: any;
  /** Who asks: nothing for the user, else the agent's name, which the jobs it starts then carry. */
  by?: string;
}
export type Route = (docker: DockerService, req: DockerRequest) => unknown;
/** "GET /logs/read" and what answers it. */
export type Routes = Record<string, Route>;

/** How long a question that waits for news may be held. The app gives up on a call after 30 seconds. */
export const MAX_WAIT_MS = 20_000;
const IDLE_MS = 90_000;
const PARTS: StatePart[] = ["engine", "containers", "stacks", "images", "volumes", "networks", "jobs"];
const KEEP_EVENTS = 1000;

interface Saved { context?: string; stacks?: KnownStack[]; /** Start Docker's engine with Switchyard. */ startEngine?: boolean }

export class DockerService {
  readonly jobs = new Jobs(() => {
    this.changed("jobs");
    // A build says thousands of lines, and none of them is news about a stack: its files are not looked for each time.
    const busy = this.jobs.running().filter((job) => job.target?.type === "stack").map((job) => job.id).join();
    if (busy !== this.busyStacks) { this.busyStacks = busy; this.stacksChanged(); }
  });
  private busyStacks = "";
  readonly stats = new Stats(this);
  private readonly path: string;
  private saved: Saved;
  private engineAt: { key: string; engine: Engine } | undefined;

  private revs = Object.fromEntries(PARTS.map((part) => [part, 1])) as Record<StatePart, number>;
  private view: EngineView;
  private raws: any[] = [];
  private rows: ContainerRow[] = [];
  private stackList: StackRow[] = [];
  private rawImages: any[] = [];
  private imageList: ImageRow[] = [];
  private rawVolumes: any[] = [];
  private volumeList: VolumeRow[] = [];
  private volumeSizes = new Map<string, number>();
  private rawNetworks: any[] = [];
  private networkList: NetworkRow[] = [];
  private more = new Map<string, { key: string; read: Inspected }>();
  private doing = new Map<string, ContainerAction>();
  private waiting = new Set<() => void>();
  private eventSeq = 0;
  private eventList: EventRow[] = [];

  /** When Switchyard itself stopped the engine. */
  private stoppedAt = 0;
  private lastAsked = 0;
  private watching: AbortController | undefined;
  private ready: Promise<void> | undefined;
  /** Ends listening to the engine's events, after which everything is read anew. */
  private following: AbortController | undefined;
  /** Whether the containers have been read since the engine was last found; and why not, when it refused. */
  private listed = false;
  private refused = "";
  /** The first reading of everything, images included, since the engine was last found. */
  private reading: Promise<void> | undefined;
  private closed = false;
  /** The daemon ends: unlike when nobody looks, nothing may be left open. */
  get stopped(): boolean { return this.closed; }
  /** Things that end when nobody looks any more, or when the engine goes: log streams, terminals, helpers. */
  readonly onIdle = new Set<() => void>();

  /** `engine` replaces the computer's own, for tests. */
  constructor(private readonly options: { path?: string; engine?: Engine } = {}) {
    this.path = options.path ?? join(HOME, "docker.json");
    this.saved = readJson<Saved>(this.path, {});
    // Stacks saved by an earlier version may name a file on another computer, or one far too long: those are dropped here, before anything looks at them.
    if (Array.isArray(this.saved.stacks)) this.saved = { ...this.saved, stacks: this.saved.stacks.map(localStack) };
    this.view = { state: "stopped", problem: "", version: "", api: "", os: "", arch: "", kernel: "", cpus: 0, memory: 0, context: "", contexts: [], desktop: null, since: Date.now() };
    installImages(this);
  }

  // ---------------- the engine ----------------

  /** The engine that is asked: the context chosen in Switchyard, else the one the docker command uses. */
  engine(): Engine {
    if (this.options.engine) return this.options.engine;
    const context = currentContext(this.saved.context);
    if (!context.endpoint) throw new DockerError("The chosen Docker context cannot be reached from here.", 503);
    if (this.engineAt?.key !== context.text) this.engineAt = { key: context.text, engine: new Engine(context.endpoint) };
    return this.engineAt.engine;
  }
  /** Its name, for the docker command. */
  context(): string { return currentContext(this.saved.context).name; }

  get settings(): Readonly<Saved> { return this.saved; }
  save(change: Partial<Saved>): void {
    this.saved = { ...this.saved, ...change };
    writeJson(this.path, this.saved, { pretty: true });
  }

  setContext(name: string): void {
    const row = contexts(name).find((entry) => entry.name === name);
    if (!row) throw new DockerError("There is no context of that name.", 404);
    if (row.problem) throw new DockerError(row.problem);
    this.save({ context: name });
    this.restartWatch();
  }

  /** Says what the engine is doing, when Switchyard itself made it do so ("starting") and it cannot say it. */
  engineIs(state: EngineState, problem = ""): void {
    this.stoppedAt = state === "stopped" ? Date.now() : 0;
    if (this.view.state !== state) this.view = { ...this.view, state, problem, since: Date.now() };
    else this.view = { ...this.view, problem };
    this.changed("engine");
    if (state !== "running") this.forget();
  }
  get engineState(): EngineState { return this.view.state; }

  private forget(): void {
    this.listed = false;
    this.refused = "";
    // What is still being read is of the engine as it was.
    for (const part of PARTS) this.newest[part] = ++this.begun;
    this.raws = []; this.rows = []; this.rawImages = []; this.imageList = []; this.rawVolumes = []; this.volumeList = []; this.rawNetworks = []; this.networkList = [];
    this.more.clear();
    this.stats.stop();
    this.stackList = stackRows([], [], this.saved.stacks ?? [], existsSync, (name) => this.jobOn("stack", name));
    for (const part of ["containers", "stacks", "images", "volumes", "networks"] as const) this.changed(part);
  }

  /** Asks the engine how it is, and Docker Desktop. Returns whether it answers. */
  async look(): Promise<boolean> {
    const list = contexts(this.saved.context);
    const context = list.find((entry) => entry.current)!;
    const desktop = this.options.engine ? null : await desktopView().catch(() => null);
    const base = { context: context.name, contexts: list, desktop };
    try {
      const engine = this.engine();
      const [hello, info] = [await engine.hello(), await engine.get("/info", {}, { timeoutMs: 8000 })];
      const was = this.view.state;
      // "docker context use" in a terminal: the lists and the events are still the other engine's.
      if (was === "running" && this.view.context && this.view.context !== context.name) { this.forget(); this.following?.abort(); }
      // It was only busy for a moment and its events never stopped, but the lists were thrown away.
      if (was !== "running") this.following?.abort();
      const next: EngineView = { ...base, state: "running", problem: "", version: String(hello.Version ?? ""), api: String(hello.ApiVersion ?? ""), os: String(info.OperatingSystem ?? hello.Os ?? ""), arch: String(info.Architecture ?? ""), kernel: String(info.KernelVersion ?? ""), cpus: Number(info.NCPU ?? 0), memory: Number(info.MemTotal ?? 0), since: was === "running" ? this.view.since : Date.now() };
      if (JSON.stringify(next) !== JSON.stringify(this.view)) { this.view = next; this.changed("engine"); }
      return true;
    } catch (err) {
      // An engine that is coming up answers with 500s for a while; one that is not there does not answer.
      const own = context.endpoint === DESKTOP_ENDPOINT || context.name === "default";
      const waiting = ["starting", "stopping"].includes(this.view.state) && Date.now() - this.view.since < 180_000;
      const state = engineStateOf({ own, was: waiting ? this.view.state : undefined, installed: Boolean(desktop || dockerProgram()), backend: desktop?.running === true, justStopped: Date.now() - this.stoppedAt < STOP_SETTLES_MS });
      const problem = context.problem || (state === "unreachable" ? (err as Error).message : "");
      const next = { ...this.view, ...base, state, problem, since: state === this.view.state ? this.view.since : Date.now() };
      const left = this.view.state === "running";
      if (JSON.stringify(next) !== JSON.stringify(this.view)) { this.view = next; this.changed("engine"); }
      if (left) this.forget();
      return false;
    }
  }

  // ---------------- following it ----------------

  /** Somebody asked. Starts following the engine when nobody was looking, and resolves once there is something to say. */
  private wanted(): Promise<void> {
    this.lastAsked = Date.now();
    if (this.closed) return Promise.resolve();
    if (!this.watching) {
      const stop = (this.watching = new AbortController());
      let first = () => {};
      this.ready = new Promise<void>((resolve) => (first = resolve));
      void this.watch(stop.signal, first).catch((err) => console.error("docker: following the engine stopped:", err)).finally(() => { first(); if (this.watching === stop) this.watching = undefined; });
    }
    return this.ready ?? Promise.resolve();
  }

  private restartWatch(): void {
    this.watching?.abort();
    this.watching = undefined;
    // Volumes of the same name on the other engine have sizes of their own.
    this.volumeSizes.clear();
    this.engineIs("stopped");
    void this.wanted();
  }

  private async watch(signal: AbortSignal, first: () => void): Promise<void> {
    const idle = setInterval(() => {
      if (Date.now() - this.lastAsked < IDLE_MS || this.jobs.running().length) return;
      this.watching?.abort();
      // Whoever asks from now on starts anew, also while this one is still ending.
      this.watching = undefined;
      this.stats.stop();
      for (const end of [...this.onIdle]) end();
    }, 5000);
    // Its window and settings change without the engine saying so.
    // An engine that is being stopped answers to the end, which would make it a running one again.
    const again = setInterval(() => { if (Date.now() - this.lastAsked < 30_000 && this.view.state !== "stopping") void this.look(); }, 10_000);
    try {
      while (!signal.aborted) {
        if (!(await this.look())) { first(); await pause(this.view.state === "starting" || this.view.state === "stopping" ? 1000 : 2500, signal); continue; }
        const following = (this.following = new AbortController());
        const either = AbortSignal.any([signal, following.signal]);
        try {
          // Listening begins before the lists are read, so what happens in between is not missed. An
          // engine that says nothing until something happens is not waited for.
          const opening = this.engine().stream("GET", "/events", { signal: either, timeoutMs: 10_000 });
          await Promise.race([opening.catch(() => {}), pause(1000, either)]);
          const reading = (this.reading = this.readAll(first, either).catch(() => {}));
          for await (const event of rowsOf(await opening)) this.heard(event);
          following.abort();
          await reading;
        } catch (err) {
          if (!either.aborted && !unreachable(err) && !(err instanceof DockerError)) console.error("docker:", err);
        } finally {
          following.abort();
          if (this.following === following) this.following = undefined;
        }
        if (!signal.aborted) await pause(500, signal);
      }
    } finally {
      clearInterval(idle);
      clearInterval(again);
    }
  }

  /** Everything once. The containers are what is looked at first and are read in a moment; the images take seconds, so nobody waits for them. */
  private async readAll(first: () => void, signal: AbortSignal): Promise<void> {
    // A busy engine may refuse its first question. It is asked again, or the list would stay empty until something happens.
    for (let turn = 1; ; turn++) {
      try { await this.readContainers(first); break; } catch (err) {
        this.refused = (err as Error).message;
        first();
        await pause(Math.min(turn, 5) * 1000, signal);
        if (signal.aborted) return;
      }
    }
    first();
    const rest: [string, () => Promise<void>][] = [["networks", () => this.readNetworks()], ["volumes", () => this.readVolumes()], ["images", () => this.readImages()]];
    await Promise.all(rest.map(([what, read]) => read().catch((err) => { console.error("docker:", (err as Error).message); this.reread(what, read, 3000); })));
    void this.measureVolumes();
  }

  /** At most one reading of a kind at a time, a moment after it was asked for, and once more when it was asked for meanwhile. */
  private soon = new Map<string, { timer?: ReturnType<typeof setTimeout>; busy: boolean; again: boolean; failed: number }>();
  private reread(what: string, read: () => Promise<void>, delay: number): void {
    const entry = this.soon.get(what) ?? { busy: false, again: false, failed: 0 };
    this.soon.set(what, entry);
    if (entry.busy) { entry.again = true; return; }
    if (entry.timer) return;
    entry.timer = setTimeout(async () => {
      entry.timer = undefined;
      entry.busy = true;
      let late = false;
      try { await read(); entry.failed = 0; } catch (err) {
        if (!unreachable(err)) console.error("docker:", (err as Error).message);
        // Nothing else would bring what was missed: it is tried a few times more.
        late = !unreachable(err) && !(err instanceof DockerError && err.status === 503) && ++entry.failed <= 3;
      }
      entry.busy = false;
      if (entry.again) { entry.again = false; this.reread(what, read, delay); }
      else if (late && !this.closed) this.reread(what, read, 2000 * entry.failed);
    }, delay);
  }

  private heard(event: any): void {
    const type = String(event.Type ?? "");
    const action = String(event.Action ?? "");
    // A health check runs a command in its container every few seconds; only what it found is news.
    if (/^exec_|^top$|^archive-path$|^resize$|^attach$/.test(action)) return;
    const attributes = (event.Actor?.Attributes ?? {}) as Record<string, string>;
    if (attributes[LABEL.own]) return;
    if (type === "container") {
      // When it started, how it ended and how often are asked anew: a quick restart leaves the list as it was.
      if (/^(start|die|restart|oom|rename|update|unpause)/.test(action)) this.more.delete(String(event.Actor?.ID ?? ""));
      this.reread("containers", () => this.readContainers(), 120);
      if (["create", "destroy"].includes(action)) this.reread("volumes", () => this.readVolumes(), 600);
    } else if (type === "image") this.reread("images", () => this.readImages(), 800);
    else if (type === "volume") this.reread("volumes", () => this.readVolumes(), 300);
    else if (type === "network") {
      this.reread("networks", () => this.readNetworks(), 300);
      if (/connect$/.test(action)) this.reread("containers", () => this.readContainers(), 120);
    }
    if (!["container", "image", "volume", "network", "builder", "daemon"].includes(type) || (type === "volume" && /mount$/.test(action))) return;
    const [verb = "", found = ""] = action.split(": ");
    this.eventList.push({
      seq: ++this.eventSeq, at: event.timeNano ? Math.floor(event.timeNano / 1e6) : (event.time ?? 0) * 1000, type: type as EventRow["type"], action: verb, id: String(event.Actor?.ID ?? ""),
      name: attributes.name ?? (type === "container" ? String(event.Actor?.ID ?? "").slice(0, 12) : String(event.Actor?.ID ?? "")), stack: attributes[LABEL.project] ?? "",
      detail: found || (attributes.exitCode !== undefined ? `code ${attributes.exitCode}` : attributes.signal ? `signal ${attributes.signal}` : type === "network" && attributes.container ? this.rows.find((row) => row.id === attributes.container)?.name ?? "" : ""),
    });
    if (this.eventList.length > KEEP_EVENTS) this.eventList.splice(0, this.eventList.length - KEEP_EVENTS);
    this.wake();
  }

  /** Readings are numbered as they begin. One that began before another and ends after it would bring back what has gone since: it counts for nothing. */
  private begun = 0;
  private newest: Record<string, number> = {};
  private counts(part: StatePart, turn: number): boolean {
    if (turn < (this.newest[part] ?? 0)) return false;
    this.newest[part] = turn;
    return true;
  }

  /** `listed` is called as soon as there is a list to show; on the first reading that is before the containers have been asked one by one. */
  async readContainers(listed?: () => void): Promise<void> {
    const engine = this.engine();
    const turn = ++this.begun;
    const raws = ((await engine.get<any[]>("/containers/json", { all: true })) ?? []).filter((raw) => !raw.Labels?.[LABEL.own]);
    // The list leaves out when a container started and how often: those are asked one by one, and only when something about it changed.
    const stale = raws.filter((raw) => this.more.get(raw.Id)?.key !== keyOf(raw));
    const show = () => {
      if (!this.counts("containers", turn)) return false;
      this.raws = raws;
      this.refused = "";
      this.redraw();
      if (!this.listed) { this.listed = true; this.wake(); }
      return true;
    };
    if (listed) { show(); listed(); }
    await each(stale, 12, async (raw) => {
      try { this.more.set(raw.Id, { key: keyOf(raw), read: inspected(await engine.get(`/containers/${raw.Id}/json`)) }); } catch { /* it went away meanwhile */ }
    });
    if (!show()) return;
    const ids = new Set(raws.map((raw) => raw.Id));
    for (const id of this.more.keys()) if (!ids.has(id)) this.more.delete(id);
  }

  /** Works the rows out again from what was read last, and tells whoever waits when they differ. */
  private redraw(): void {
    const rows = this.raws.map((raw) => containerRow(raw, this.more.get(raw.Id)?.read, this.doing.get(raw.Id) ?? null)).sort((a, b) => a.name.localeCompare(b.name));
    if (JSON.stringify(rows) !== JSON.stringify(this.rows)) { this.rows = rows; this.changed("containers"); }
    this.remember(knownFrom(this.raws));
    this.stacksChanged();
    this.usersChanged();
  }

  /** Who uses an image, a volume or a network follows the containers. */
  private usersChanged(): void {
    const put = <T,>(part: StatePart, old: T, next: T, set: (value: T) => void) => { if (JSON.stringify(old) !== JSON.stringify(next)) { set(next); this.changed(part); } };
    put("images", this.imageList, this.rawImages.map((raw) => imageRow(raw, this.rows)).sort((a, b) => b.createdAt - a.createdAt), (value) => (this.imageList = value));
    put("volumes", this.volumeList, this.rawVolumes.map((raw) => volumeRow(raw, this.rows, this.volumeSizes.get(raw.Name) ?? null)).sort((a, b) => a.name.localeCompare(b.name)), (value) => (this.volumeList = value));
    put("networks", this.networkList, this.rawNetworks.map((raw) => networkRow(raw, this.rows)).sort((a, b) => a.name.localeCompare(b.name)), (value) => (this.networkList = value));
  }

  private stacksChanged(): void {
    const next = stackRows(this.raws, this.rows, this.saved.stacks ?? [], existsSync, (name) => this.jobOn("stack", name));
    if (JSON.stringify(next) !== JSON.stringify(this.stackList)) { this.stackList = next; this.changed("stacks"); }
  }
  private jobOn(type: string, id: string): string | null { return this.jobs.running().find((job) => job.target?.type === type && job.target.id === id)?.id ?? null; }

  /** A stack that was seen once is still listed after "down" took its containers away. */
  remember(found: KnownStack[]): void {
    const known = new Map((this.saved.stacks ?? []).map((stack) => [stack.name, stack]));
    let news = false;
    for (const stack of found) {
      const old = known.get(stack.name);
      const services = [...new Set([...this.rows.filter((row) => row.stack === stack.name && row.service).map((row) => row.service), ...(stack.services ?? [])])].sort();
      const next = { ...stack, services: services.length ? services : old?.services };
      if (old && JSON.stringify([old.files, old.folder, old.envFiles, old.services]) === JSON.stringify([next.files, next.folder, next.envFiles, next.services])) continue;
      known.set(stack.name, next);
      news = true;
    }
    if (news) { this.save({ stacks: [...known.values()] }); this.stacksChanged(); }
  }
  forgetStack(name: string): void { this.save({ stacks: (this.saved.stacks ?? []).filter((stack) => stack.name !== name) }); this.stacksChanged(); }
  knownStack(name: string): KnownStack {
    const stack = (this.saved.stacks ?? []).find((entry) => entry.name === name);
    if (!stack) throw new DockerError(`There is no stack called ${name}.`, 404);
    return stack;
  }

  async readImages(): Promise<void> {
    const turn = ++this.begun;
    const raws = (await this.engine().get<any[]>("/images/json", {}, { timeoutMs: 60_000 })) ?? [];
    if (this.counts("images", turn)) { this.rawImages = raws; this.usersChanged(); }
  }
  async readVolumes(): Promise<void> {
    const turn = ++this.begun;
    const raws = (await this.engine().get<{ Volumes: any[] | null }>("/volumes")).Volumes ?? [];
    if (this.counts("volumes", turn)) { this.rawVolumes = raws; this.usersChanged(); }
  }
  async readNetworks(): Promise<void> {
    const turn = ++this.begun;
    const raws = (await this.engine().get<any[]>("/networks")) ?? [];
    if (this.counts("networks", turn)) { this.rawNetworks = raws; this.usersChanged(); }
  }

  private measuring: Promise<void> | undefined;
  /** Docker adds up every file of every volume for this, which takes it seconds: done on its own, and its answer kept. */
  measureVolumes(): Promise<void> {
    return (this.measuring ??= (async () => {
      try {
        const answer = await this.engine().get("/system/df", { type: "volume" }, { timeoutMs: 180_000 });
        const list = (answer?.Volumes ?? answer?.VolumeUsage?.Items ?? []) as { Name: string; UsageData?: { Size?: number } }[];
        for (const volume of list) if ((volume.UsageData?.Size ?? -1) >= 0) this.volumeSizes.set(volume.Name, volume.UsageData!.Size!);
        this.usersChanged();
      } catch {
        // sizes stay unknown; the rest is there
      }
    })().finally(() => (this.measuring = undefined)));
  }

  // ---------------- what others here need ----------------

  containers(): readonly ContainerRow[] { return this.rows; }
  images(): readonly ImageRow[] { return this.imageList; }
  volumes(): readonly VolumeRow[] { return this.volumeList; }
  networks(): readonly NetworkRow[] { return this.networkList; }
  stacks(): readonly StackRow[] { return this.stackList; }
  events(after = 0): EventRow[] { return this.eventList.filter((event) => event.seq > after); }

  /** A container by its id, the beginning of it, or its name. */
  container(given: unknown): ContainerRow {
    const text = String(given ?? "").trim().replace(/^\//, "");
    const row = text ? this.rows.find((entry) => entry.id === text || entry.name === text) ?? (/^[0-9a-f]{6,}$/.test(text) ? this.rows.find((entry) => entry.id.startsWith(text)) : undefined) : undefined;
    if (!row) throw new DockerError(`There is no container ${text ? `called ${text.slice(0, 80)}` : "of that name"}.`, 404);
    return row;
  }

  /** The state, read, for a caller that does not follow it (an agent's tool); `whole`: with its images, volumes and networks. Fails in words when the engine is not running. */
  async now(whole = false): Promise<void> {
    await this.wanted();
    if (whole) await this.reading;
    // The engine came back a moment ago, or refused the first question: an empty list would be taken for the truth.
    if (this.view.state === "running" && !this.listed) await this.until(() => (this.listed || this.view.state !== "running" ? true : undefined), 6000);
    if (this.view.state === "running" && !this.listed) throw new DockerError(`Docker did not say which containers there are. ${this.refused}`.trim(), 502);
    if (this.view.state !== "running") throw new DockerError(this.view.state === "missing" ? "Docker is not on this computer." : `Docker's engine is ${this.view.state === "starting" ? "still starting" : "not running"}.`, 503);
  }

  /** Marks what is being done to a container, so every place that shows it says so. */
  mark(id: string, action: ContainerAction | null): void {
    if (action) this.doing.set(id, action); else this.doing.delete(id);
    this.redraw();
  }

  /** Fetches an image, telling a job how it goes (src/docker/images.ts puts itself here). */
  pull: (ref: string, job: JobHandle) => Promise<void> = () => Promise.reject(new DockerError("Fetching images is not available."));

  act(ids: string[], action: ContainerAction, options: { force?: boolean; volumes?: boolean } = {}) { return containerAction(this, ids, action, options); }

  // ---------------- telling whoever waits ----------------

  private changed(part: StatePart): void { this.revs[part]++; this.wake(); }
  wake(): void { for (const wake of [...this.waiting]) wake(); }
  /** Resolves when something changed, or after `ms`. */
  news(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); this.waiting.delete(done); resolve(); };
      const timer = setTimeout(done, ms);
      this.waiting.add(done);
    });
  }
  /** Waits until `found` gives something or the time is over; gives back its last answer. */
  async until<T>(found: () => T | undefined, waitMs: number): Promise<T | undefined> {
    const end = Date.now() + Math.min(waitMs, MAX_WAIT_MS);
    for (;;) {
      const value = found();
      if (value !== undefined || Date.now() >= end || this.closed) return value;
      await this.news(end - Date.now());
    }
  }

  async state(have: Record<string, number>, wait: boolean): Promise<DockerState> {
    await Promise.race([this.wanted(), pause(6000)]);
    const newer = () => PARTS.filter((part) => this.revs[part] !== have[part]);
    // Several things change within one moment when a stack starts: they are told together.
    if (wait && (await this.until(() => (newer().length ? true : undefined), MAX_WAIT_MS))) await pause(40);
    this.lastAsked = Date.now();
    const all = { engine: this.view, containers: this.rows, stacks: this.stackList, images: this.imageList, volumes: this.volumeList, networks: this.networkList, jobs: this.jobs.list() };
    return { revs: { ...this.revs }, ...Object.fromEntries(newer().map((part) => [part, all[part]])) } as DockerState;
  }

  // ---------------- questions ----------------

  private readonly routes: Routes = {
    "GET /state": (_docker, { query }) => this.state(Object.fromEntries((query.get("have") ?? "").split(",").filter(Boolean).map((entry) => { const [part = "", rev = "0"] = entry.split(":"); return [part, Number(rev)]; })), query.has("wait")),
    "GET /stats": async (_docker, { query }) => { await this.wanted(); return this.stats.read(Number(query.get("after")) || 0, query.has("wait")); },
    "GET /events": async (_docker, { query }) => {
      await this.wanted();
      const after = Number(query.get("after")) || 0;
      const events = (await this.until(() => { const found = this.events(after); return found.length ? found : undefined; }, query.has("wait") ? MAX_WAIT_MS : 0)) ?? [];
      return { seq: this.eventSeq, events };
    },
    "GET /jobs/output": (_docker, { query }) => this.jobs.output(query.get("id") ?? "", Number(query.get("after")) || 0, query.has("wait") ? MAX_WAIT_MS : 0),
    "POST /jobs/cancel": (_docker, { body }) => { this.jobs.cancel(String(body.id ?? "")); return { ok: true }; },
    "POST /jobs/clear": (_docker, { body }) => { this.jobs.clear(body.id ? String(body.id) : undefined); return { ok: true }; },
    ...containerRoutes, ...engineRoutes, ...(Object.assign({}, ...modules()) as Routes),
  };

  async handle(req: DockerRequest): Promise<unknown> {
    const route = this.routes[`${req.method} ${req.path}`];
    if (!route) throw new DockerError("not found", 404);
    this.lastAsked = Date.now();
    try {
      return (await this.jobs.as(req.by ?? "", async () => route(this, req))) ?? { ok: true };
    } catch (err) {
      if (err instanceof DockerError) throw err;
      if (unreachable(err)) throw new DockerError("Docker's engine is not running.", 503);
      throw err;
    }
  }

  /** When Switchyard starts: the engine too, if that was asked for. */
  async begin(): Promise<void> {
    if (!this.saved.startEngine || !desktopInstalled() || parseEndpoint(DESKTOP_ENDPOINT) === undefined) return;
    if (!(await this.look())) await this.handle({ method: "POST", path: "/engine/start", query: new URLSearchParams(), body: {} }).catch(() => {});
  }

  stop(): void {
    this.closed = true;
    this.watching?.abort();
    this.stats.stop();
    this.jobs.stop();
    for (const end of [...this.onIdle]) end();
    this.wake();
  }
}

/**
 * What an engine that does not answer is doing. Docker Desktop's backend runs for a while before
 * its engine answers, and for some seconds after it was told to stop: the first is starting, the
 * second is not.
 */
export function engineStateOf(about: { /** This computer's own Docker, not another context. */ own: boolean; /** What Switchyard made it do and still waits for. */ was?: EngineState; installed: boolean; backend: boolean; justStopped: boolean }): EngineState {
  if (about.was) return about.was;
  if (!about.own) return "unreachable";
  if (!about.installed) return "missing";
  return about.backend && !about.justStopped ? "starting" : "stopped";
}
const STOP_SETTLES_MS = 30_000;

/** Changes when a container started, stopped or was replaced; not with "Up 5 minutes". */
const keyOf = (raw: any): string => `${raw.State}|${/^Exited \(\d+\)/.exec(raw.Status)?.[0] ?? ""}|${raw.Names?.[0]}|${raw.Ports?.length ?? 0}`;

export const pause = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve) => {
  if (signal?.aborted) return resolve();
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});

/** Runs `work` over a list, a few at a time. */
export async function each<T>(list: T[], atOnce: number, work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...list];
  await Promise.all(Array.from({ length: Math.min(atOnce, queue.length) }, async () => { for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item); }));
}
