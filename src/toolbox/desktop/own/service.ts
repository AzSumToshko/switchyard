// Agents' own desktops: a Windows Sandbox for one caller, started when it is first needed, driven by
// the same helper as the user's desktop (over TCP, link.ts), and ended with the caller's task.
//
// Windows runs one sandbox at a time, so one caller has it and another is told who.
import { randomBytes, randomInt } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { readJson, writeJson } from "../../../store";
import { inside } from "../../../shots";
import { TOOLS_DIR, ToolError, callerDir, projectPath, type Caller, type ToolResult } from "../../outputs";
import type { AreaRequest } from "../../tooldef";
import { HelperBackend, layHelper, type Link, type LinkEvents } from "../helper";
import { BackendError, type DesktopBackend } from "../protocol";
import type { DesktopMode } from "../service";
import { copyTree, noLinks } from "./files";
import guest from "./guest.ps1.txt";
import type { OwnHealth } from "./health";
import { Refused, dial, isPrivate } from "./link";
import { GUEST, configXml, windowsSandbox, type SandboxHost } from "./sandbox";
import { copyFileSync, existsSync, rmSync } from "../../../files";

export interface OwnHooks {
  log(message: string): void;
  /** The reason agents are stopped now, if they are. */
  frozen(): string | undefined;
  settings(): { memory_mb: number; vgpu: boolean };
  setMode(key: string, mode: DesktopMode): void;
  mode(caller: Caller): DesktopMode;
  /** The desktop the user chose for a caller. Their "own" binds: an agent cannot move itself to their screen. */
  userMode?(caller: Caller): DesktopMode;
}

export interface OwnTimes {
  /** How long one call waits for the sandbox before it says "still starting". Below what an agent's client allows a call. */
  patienceMs: number;
  /** How long Windows and the helper may take to be up. */
  bootMs: number;
  /** How long to look for a helper whose connection was lost. */
  returnMs: number;
  /** A session (it has no end to go by) that has not called for this long gives its desktop up. */
  idleMs: number;
  /** The port the helper listens on inside. Another one each time; below the range Windows hands out and reserves by itself. */
  port(): number | Promise<number>;
}

const TIMES: OwnTimes = { patienceMs: 70_000, bootMs: 240_000, returnMs: 15_000, idleMs: 60 * 60_000, port: () => randomInt(20_000, 49_000) };

export type OwnState = "starting" | "running" | "stopping" | "closed" | "failed";

export interface OwnView {
  key: string;
  label: string;
  state: OwnState;
  /** Since when it is in that state (ms). */
  since: number;
  startedAt: number;
  /** Why it closed or failed. */
  why?: string;
  /** The folder on this computer that is C:\Switchyard\files inside. */
  files: string;
}

interface Own extends OwnView {
  id?: string;
  /** Its folder here: helper/ (what the sandbox runs) and state/ (what it says). */
  folder: string;
  port: number;
  token: string;
  backend: HelperBackend;
  abort: AbortController;
  /** Done when it runs; fails with why it does not. */
  booted: Promise<void>;
  stopped?: Promise<void>;
  usedAt: number;
}

const HOME_DIR = join(TOOLS_DIR, "desktop");
/** The sandbox this daemon has open, for the next daemon to end when this one is not there to do it. */
const RECORD = join(HOME_DIR, "own.json");
const LOST = `Its programs, and files outside ${GUEST.files}, are gone.`;
const live = (own: Own | undefined) => own !== undefined && (own.state === "starting" || own.state === "running" || own.state === "stopping");
const told = (err: unknown) => (err instanceof Error ? err.message : String(err));

export class OwnDesktops {
  private desktops = new Map<string, Own>();
  private times: OwnTimes;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly hooks: OwnHooks, private readonly host: SandboxHost = windowsSandbox(), times: Partial<OwnTimes> = {}) {
    this.times = { ...TIMES, ...times };
    // A daemon that crashed left its sandbox open, with the memory it takes.
    if (existsSync(RECORD)) void this.reap().catch((err) => hooks.log(`own desktop: ${told(err)}`));
  }

  health(): Promise<OwnHealth> {
    return this.host.health();
  }

  // ---- for the desktop tools ----

  /** The desktop of a caller. Started when one of its calls needs it; without `caller`, only one that runs. */
  async backend(key: string, caller?: Caller): Promise<DesktopBackend> {
    let own = this.desktops.get(key);
    if (!caller) {
      if (own?.state !== "running") throw new BackendError("gone");
      return own.backend;
    }
    if (own?.state === "closed" || own?.state === "failed") throw new ToolError(`${own.why} desktop_own with action "start" opens a new one.${this.toShared(caller)}`);
    if (!live(own) || own!.state === "stopping") own = await this.begin(caller);
    own!.usedAt = Date.now();
    await this.patiently(own!);
    return own!.backend;
  }

  private async patiently(own: Own): Promise<void> {
    if (own.state === "running") return;
    const late = Symbol();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = await Promise.race([own.booted, new Promise<symbol>((done) => (timer = setTimeout(() => done(late), this.times.patienceMs)))]).finally(() => clearTimeout(timer));
    if (waited === late) throw new ToolError(`Your own desktop is still starting (${Math.round((Date.now() - own.startedAt) / 1000)} s so far). Do something else for a moment and call again.`);
  }

  // ---- starting ----

  /** Refuses where there is no sandbox to be had, in words the agent can pass on to the user. */
  private async possible(caller: Caller): Promise<void> {
    const health = await this.host.health();
    if (health.ready) return;
    const steps = health.steps.map((step, index) => `${index + 1}. ${step}`).join("\n");
    const how = steps ? `\nOnly the user can change that:\n${steps}${health.command ? `\nOr, in a PowerShell opened as administrator: ${health.command}` : ""}\nTo ask them, call ask_user with: "I need a desktop of my own for this. Please turn on Windows Sandbox (Start > Turn Windows features on or off > Windows Sandbox) and restart." and the options "I will turn it on", "Do it without".` : "";
    throw new ToolError(`A desktop of your own cannot be started: ${health.message}${how}${this.toShared(caller)}`);
  }

  private async begin(caller: Caller): Promise<Own> {
    for (;;) {
      const why = this.hooks.frozen();
      if (why) throw new ToolError(`Not started: ${why}.`);
      const mine = this.desktops.get(caller.key);
      if (live(mine) && mine!.state !== "stopping") return mine!;
      const other = [...this.desktops.values()].find(live);
      if (!other) {
        await this.possible(caller);
        if ([...this.desktops.values()].some(live) || this.hooks.frozen()) continue;
        return this.create(caller);
      }
      if (other.state !== "stopping") throw new ToolError(`Windows runs one sandbox at a time, and ${other.label} has it (since ${new Date(other.startedAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}). Try again when that work is done.${this.toShared(caller)}`);
      await other.stopped;
    }
  }

  private create(caller: Caller): Own {
    const now = Date.now();
    const folder = join(HOME_DIR, `own-${randomBytes(6).toString("hex")}`);
    const files = join(callerDir(caller), "desktop-files");
    const own: Own = {
      key: caller.key, label: caller.label, state: "starting", since: now, startedAt: now, usedAt: now, files, folder,
      port: 0, token: randomBytes(32).toString("hex"), abort: new AbortController(),
      backend: undefined as unknown as HelperBackend, booted: Promise.resolve(),
    };
    own.backend = this.helper(own);
    this.desktops.set(caller.key, own);
    own.booted = this.boot(own);
    own.booted.catch(() => {});
    this.timer ??= setInterval(() => this.idle(), 60_000);
    this.timer.unref?.();
    return own;
  }

  private async boot(own: Own): Promise<void> {
    const { signal } = own.abort;
    try {
      await this.reap();
      signal.throwIfAborted();
      const open = await this.host.list();
      if (open.length) throw new ToolError("Windows runs one sandbox at a time, and one is open that no agent started. The user can close it (ask_user); then try again.");
      signal.throwIfAborted();
      const helper = join(own.folder, "helper");
      const state = join(own.folder, "state");
      for (const dir of [helper, state, own.files]) mkdirSync(dir, { recursive: true });
      layHelper(helper);
      writeFileSync(join(helper, "guest.ps1"), guest);
      own.port = await this.times.port();
      writeFileSync(join(helper, "config.json"), JSON.stringify({ token: own.token, port: own.port, listen: "0.0.0.0", firewall: true, overlay: "1", borrow: "1", run: GUEST.run, state: GUEST.state }));
      const { memory_mb, vgpu } = this.hooks.settings();
      own.id = await this.host.start(configXml({ helper, state, files: own.files, memoryMb: memory_mb, vgpu }), own.folder);
      writeJson(RECORD, { id: own.id, key: own.key, startedAt: own.startedAt });
      signal.throwIfAborted();
      await this.host.show(own.id);
      // The first question brings the line up; it is answered once the helper is compiled and runs.
      await own.backend.screens();
      signal.throwIfAborted();
      this.enter(own, "running");
      this.hooks.log(`own desktop: ${own.label} has one, ${Math.round((Date.now() - own.startedAt) / 1000)} s after it was asked for`);
    } catch (err) {
      if (signal.aborted) throw signal.reason;
      this.hooks.log(`own desktop: it did not start for ${own.label}: ${told(err)}`);
      const why = err instanceof ToolError ? told(err) : `Your own desktop did not start: ${told(err)}`;
      await this.clear(own);
      if (!signal.aborted) this.enter(own, "failed", why);
      throw new ToolError(why);
    }
  }

  private enter(own: Own, state: OwnState, why?: string): void {
    own.state = state;
    own.since = Date.now();
    own.why = why;
  }

  /** The helper in the sandbox, as a desktop like any other. */
  private helper(own: Own): HelperBackend {
    const backend = new HelperBackend({ log: (text) => this.hooks.log(`own ${text}`), onHotkey: () => {} }, (events) => this.reach(own, events));
    // The picture is written in there, so it is taken over from the folder both sides see.
    const take = backend.screenshot;
    backend.screenshot = async (what) => {
      const name = `shot-${randomBytes(6).toString("hex")}.jpg`;
      const from = join(own.folder, "state", name);
      const shot = await take({ ...what, path: `${GUEST.state}\\${name}` });
      try {
        noLinks(own.folder, from);
        if (!lstatSync(from).isFile()) throw new Error("it is no file");
        copyFileSync(from, what.path);
      } catch (err) {
        throw new BackendError(`The picture could not be taken out of the sandbox: ${told(err)}`);
      } finally {
        rmSync(from, { force: true });
      }
      return shot;
    };
    return backend;
  }

  /** Connects to the helper: waits for it while the sandbox starts, and for a moment when the line was lost. */
  private async reach(own: Own, events: LinkEvents): Promise<Link> {
    const starting = own.state === "starting";
    const until = Date.now() + (starting ? this.times.bootMs : this.times.returnMs);
    const state = join(own.folder, "state");
    let last = "nothing was heard from inside it";
    for (;;) {
      if (own.abort.signal.aborted) throw new BackendError(told(own.abort.signal.reason));
      const failed = this.said(join(state, "failed.txt"));
      if (failed) throw new BackendError(`The helper in the sandbox did not start: ${failed.trim().slice(0, 600)}`);
      const at = this.address(own);
      if (at) {
        try {
          return await dial(at, own.token, { line: events.line, ended: (why) => {
            events.ended(why);
            if (own.state === "running") void this.lost(own).catch(() => {});
          } });
        } catch (err) {
          if (err instanceof Refused) throw err;
          last = told(err);
        }
      }
      if (!starting && (await this.lost(own))) throw new BackendError(own.why!);
      if (Date.now() >= until) throw new BackendError(`The sandbox did not answer in ${Math.round((starting ? this.times.bootMs : this.times.returnMs) / 1000)} s: ${last}.`);
      await Bun.sleep(300);
    }
  }

  /** A small text the sandbox left in its state folder. */
  private said(path: string): string | undefined {
    try {
      noLinks(dirname(dirname(path)), path);
      const stat = lstatSync(path);
      return stat.isFile() && stat.size < 100_000 ? readFileSync(path, "utf8").replace(/^\uFEFF/, "") : undefined;
    } catch {
      return undefined;
    }
  }

  private address(own: Own): { address: string; port: number } | undefined {
    const text = this.said(join(own.folder, "state", "ready.json"));
    if (!text) return undefined;
    let address = "";
    try {
      address = String(JSON.parse(text).address);
    } catch {
      return undefined;
    }
    // The port is the one it was given, whatever is written there.
    if (!isPrivate(address)) throw new BackendError(`The sandbox gave an address that is not on this computer's own network (${address.slice(0, 60)}).`);
    return { address, port: own.port };
  }

  /** Whether the sandbox itself is gone, as when the user closed its window. */
  private async lost(own: Own): Promise<boolean> {
    if (own.state === "closed") return true;
    if (own.state !== "running" || !own.id) return false;
    const list = await this.host.list().catch(() => undefined);
    if (own.state !== "running" || !list || this.among(list, own.id)) return false;
    this.enter(own, "closed", `Your own desktop was closed, by the user or by Windows. ${LOST}`);
    own.backend.close();
    this.forget(own);
    this.hooks.log(`own desktop: the sandbox of ${own.label} was closed from outside`);
    return true;
  }

  private among(list: string[], id: string): boolean {
    if (!id.startsWith("window-")) return list.includes(id);
    // Opened without a command line, it is known by its processes, some of which come and go.
    const pids = new Set(list.flatMap((entry) => entry.split("-").slice(1)));
    return id.split("-").slice(1).some((pid) => pids.has(pid));
  }

  // ---- ending ----

  /** Ends a caller's desktop. False when it has none. */
  async stop(key: string, why = "it was stopped"): Promise<boolean> {
    const own = this.desktops.get(key);
    if (!own) return false;
    if (!live(own)) {
      this.desktops.delete(key);
      return false;
    }
    own.stopped ??= (async () => {
      this.enter(own, "stopping");
      own.abort.abort(new ToolError(`Your own desktop was closed: ${why}.`));
      own.backend.close();
      // A start under way first says which sandbox it made.
      await own.booted.catch(() => {});
      await this.clear(own);
      if (this.desktops.get(key) === own) this.desktops.delete(key);
      this.hooks.log(`own desktop: closed for ${own.label}: ${why}`);
    })();
    await own.stopped;
    return true;
  }

  private async clear(own: Own): Promise<void> {
    own.backend.close();
    if (own.id) {
      try {
        await this.host.stop(own.id);
      } catch (err) {
        // Its record stays, so the next start tries again.
        return this.hooks.log(`own desktop: the sandbox of ${own.label} could not be ended: ${told(err)}`);
      }
    }
    this.forget(own);
  }

  /** Removes what was kept for a sandbox that is gone. The files that went in and out stay. */
  private forget(own: Own): void {
    try {
      if (own.id) rmSync(RECORD, { force: true });
      rmSync(own.folder, { recursive: true, force: true });
    } catch {
      // still held for a moment; the next start clears it
    }
  }

  /** Ends the sandbox a daemon before this one left open, and clears its folders. */
  private async reap(): Promise<void> {
    const left = readJson<{ id?: string } | undefined>(RECORD, undefined);
    if (left?.id && ![...this.desktops.values()].some((own) => own.id === left.id)) {
      if ((await this.host.list()).includes(left.id)) {
        await this.host.stop(left.id);
        this.hooks.log("own desktop: ended the sandbox an earlier Switchyard left open");
      }
      rmSync(RECORD, { force: true });
    }
    const used = new Set([...this.desktops.values()].map((own) => basename(own.folder)));
    for (const name of existsSync(HOME_DIR) ? readdirSync(HOME_DIR) : []) {
      if (!/^own-[0-9a-f]{12}$/.test(name) || used.has(name)) continue;
      try {
        rmSync(join(HOME_DIR, name), { recursive: true, force: true });
      } catch {
        // next time
      }
    }
  }

  private idle(): void {
    for (const own of this.desktops.values()) if (own.state === "running" && own.key.startsWith("session-") && Date.now() - own.usedAt > this.times.idleMs) void this.stop(own.key, "nothing was done on it for an hour");
    if (![...this.desktops.values()].some(live)) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** The kill switch: nothing acts in there either. The sandbox stays, with what is open in it. */
  freeze(on: boolean): void {
    for (const own of this.desktops.values()) if (live(own)) void own.backend.freeze(on);
  }

  shutdown(): void {
    clearInterval(this.timer);
    for (const own of this.desktops.values()) {
      if (!live(own)) continue;
      own.abort.abort(new ToolError("Switchyard is closing."));
      own.backend.close();
      if (own.id) {
        try {
          this.host.stopNow(own.id);
        } catch {
          // its record is there for the next daemon
        }
      }
    }
  }

  // ---- the tools ----

  /** Where an agent may go instead of its own desktop: the user's screen, unless the user chose "own" for it. */
  private toShared(caller: Caller): string {
    return this.hooks.userMode?.(caller) === "own" ? " The user chose a desktop of your own for you; only they can let you work on their screen, in Switchyard." : ' desktop_mode "shared" works on the user\'s desktop beside them.';
  }

  async setMode(caller: Caller, mode: DesktopMode): Promise<ToolResult> {
    if (mode === "own") return this.start(caller);
    // The user's choice of a desktop of its own is binding: an agent does not move itself onto the user's screen.
    if (this.hooks.userMode?.(caller) === "own") throw new ToolError("The user chose a desktop of your own for you, so you cannot switch to their screen. If the work needs their desktop, tell them why; only they can change it, in Switchyard.");
    this.hooks.setMode(caller.key, "shared");
    return { text: `You work on the user's desktop now, beside them.${live(this.desktops.get(caller.key)) ? ' Your own desktop stays open: desktop_mode "own" goes back to it, desktop_own "stop" closes it.' : ""}` };
  }

  private async start(caller: Caller): Promise<ToolResult> {
    const before = this.desktops.get(caller.key);
    if (before && !live(before)) this.desktops.delete(caller.key);
    const running = before?.state === "running";
    const own = await this.begin(caller);
    own.usedAt = Date.now();
    this.hooks.setMode(caller.key, "own");
    // Asked for once more, its window is opened again: the user may have closed it.
    if (running && own === before) await this.host.show(own.id!);
    await this.patiently(own);
    return { text: `${running ? "Your own desktop is running" : "Your own desktop is ready"}, and every desktop tool works there now: a fresh Windows with its own pointer and keyboard, shown to the user as the window "Windows Sandbox". It has a network, and none of this computer's programs or files. desktop_own "copy_in" brings files to ${GUEST.files}; save results there and "copy_out" takes them to your project. It is closed, with everything in it, when your work ends.` };
  }

  async tool(caller: Caller, args: { action: "status" | "start" | "stop" | "copy_in" | "copy_out"; path?: string; to?: string }): Promise<ToolResult> {
    if (args.action === "start") return this.start(caller);
    if (args.action === "stop") {
      const had = await this.stop(caller.key, "you closed it");
      return { text: `${had ? `Closed. ${LOST}` : "You have no desktop of your own open."}${this.hooks.mode(caller) === "own" ? ` Your next desktop call opens a new one.${this.toShared(caller)}` : ""}` };
    }
    if (args.action === "copy_in") return this.copyIn(caller, args);
    if (args.action === "copy_out") return this.copyOut(caller, args);
    return this.status(caller);
  }

  private async status(caller: Caller): Promise<ToolResult> {
    const own = this.desktops.get(caller.key);
    const mode = `Your desktop tools work on ${this.hooks.mode(caller) === "own" ? "a desktop of your own" : "the user's desktop"}.`;
    if (own) {
      const seconds = Math.round((Date.now() - own.since) / 1000);
      return { text: `${mode}\nYour own desktop: ${own.state} for ${seconds} s.${own.why ? ` ${own.why}` : ""}\nFiles: ${GUEST.files} in it is ${own.files} here.` };
    }
    const other = [...this.desktops.values()].find(live);
    if (other) return { text: `${mode}\nYour own desktop: none. ${other.label} has the one sandbox Windows runs at a time.` };
    const health = await this.health();
    return { text: `${mode}\nYour own desktop: none open. ${health.message}${health.steps.length ? `\nFor the user to do:\n${health.steps.map((step, index) => `${index + 1}. ${step}`).join("\n")}` : health.ready ? ' "start" opens one; it takes about a minute.' : ""}` };
  }

  /** A path in the shared folder, given from there or as it is called inside the sandbox. */
  private shared(files: string, given: string): string {
    const guestPath = given.replace(/\//g, "\\");
    const path = guestPath.toLowerCase().startsWith(`${GUEST.files.toLowerCase()}\\`) ? guestPath.slice(GUEST.files.length + 1) : given;
    const full = resolve(files, path);
    const outside = () => new ToolError(`Only ${GUEST.files} is shared with your sandbox: give a path in it.`);
    const within = relative(files, full);
    if (isAbsolute(path) || within.startsWith("..") || isAbsolute(within)) throw outside();
    // Links first, so a link is refused as one; then where the path really leads, for anything else.
    noLinks(files, full);
    if (!inside(full, files)) throw outside();
    return full;
  }

  private copyIn(caller: Caller, args: { path?: string; to?: string }): ToolResult {
    if (!args.path) throw new ToolError("Give the path of the file or folder in your project to copy in.");
    const from = projectPath(caller, args.path);
    if (!existsSync(from)) throw new ToolError(`There is no ${from}.`);
    const files = join(callerDir(caller), "desktop-files");
    if (inside(files, from)) throw new ToolError("That folder holds the files of your own desktop itself; name a part of your project.");
    mkdirSync(files, { recursive: true });
    const name = args.to ?? basename(from);
    const copied = copyTree(from, this.shared(files, name), files);
    const at = args.to?.toLowerCase().startsWith(GUEST.files.toLowerCase()) ? args.to : `${GUEST.files}\\${name.replace(/\//g, "\\")}`;
    return { text: `${this.count(copied)} to ${at} in your own desktop${live(this.desktops.get(caller.key)) ? "" : ", where they are when it opens"}.` };
  }

  private copyOut(caller: Caller, args: { path?: string; to?: string }): ToolResult {
    const files = join(callerDir(caller), "desktop-files");
    const have = () => (existsSync(files) ? readdirSync(files).slice(0, 30).join(", ") : "") || "nothing";
    if (!args.path) throw new ToolError(`Give the path, in ${GUEST.files}, of what to copy out. There is: ${have()}.`);
    const from = this.shared(files, args.path);
    if (!existsSync(from)) throw new ToolError(`There is no ${args.path} in ${GUEST.files}. There is: ${have()}. Save what you want to keep into that folder first.`);
    const target = projectPath(caller, args.to ?? basename(from));
    // Replacing something of the project is done only when it was named.
    if (!args.to && existsSync(target)) throw new ToolError(`${target} is there already. Say where to copy it with to (the same path replaces it).`);
    return { text: `${this.count(copyTree(from, target, files))} to ${target}.` };
  }

  private count({ files, bytes, skipped }: ReturnType<typeof copyTree>): string {
    const size = bytes < 1024 ? `${bytes} bytes` : bytes < 1024 ** 2 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;
    return `Copied ${files} file${files === 1 ? "" : "s"} (${size}${skipped.length ? `; left out ${skipped.slice(0, 5).join(", ")}${skipped.length > 5 ? ` and ${skipped.length - 5} more` : ""}` : ""})`;
  }

  // ---- for the app ----

  view(): OwnView[] {
    return [...this.desktops.values()].map(({ key, label, state, since, startedAt, why, files }) => ({ key, label, state, since, startedAt, why, files }));
  }

  /** What the app shows live. Starts nothing: undefined when that caller has no desktop running. */
  async picture(key: string): Promise<{ dataUrl: string; width: number; height: number; at: number } | undefined> {
    const own = this.desktops.get(key);
    if (own?.state !== "running") return undefined;
    const path = join(own.folder, `view-${randomBytes(4).toString("hex")}.jpg`);
    try {
      const shot = await own.backend.screenshot({ path, inline: 1280 });
      return { dataUrl: `data:image/jpeg;base64,${shot.data ?? readFileSync(path).toString("base64")}`, width: shot.size[0], height: shot.size[1], at: Date.now() };
    } finally {
      rmSync(path, { force: true });
    }
  }

  async route(req: AreaRequest): Promise<unknown> {
    const key = String(req.body?.key ?? req.query.get("key") ?? "");
    if (req.path === "own" && req.method === "GET") return { desktops: this.view(), health: await this.health() };
    if (req.path === "own/stop" && req.method === "POST") return { stopped: await this.stop(key, "the user closed it") };
    if (req.path === "own/screenshot" && req.method === "GET") return this.picture(key);
    if (req.path === "own/show" && req.method === "POST") {
      const own = this.desktops.get(key);
      if (own?.state !== "running") return { shown: false };
      await this.host.show(own.id!);
      return { shown: true };
    }
    return undefined;
  }
}
