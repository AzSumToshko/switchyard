// The Blenders agents work in. Each agent has one of its own, without a window unless it asks for
// one: a process that stays open between calls, so a scene is built step by step. Requests go in
// through its standard input and answers come back as files (py/bridge.py), so there is no port
// and nothing else can reach it. A finished picture is rendered by another Blender, from a copy of
// the scene, and the agent goes on working meanwhile.
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { guardTree, type ProcessTree } from "../procguard";
import { ToolError } from "../toolbox/outputs";
import { findBlenders, OLDEST, type BlenderInstall } from "./find";
import BRIDGE from "./py/bridge.py" with { type: "text" };
import MAKE from "./py/make.py" with { type: "text" };
import PAINT from "./py/paint.py" with { type: "text" };
import RENDER from "./py/render_job.py" with { type: "text" };
import SEE from "./py/see.py" with { type: "text" };
import SY from "./py/sy.py" with { type: "text" };
import { copyFileSync, existsSync, rmSync } from "../files";

const SCRIPTS: Record<string, string> = { "bridge.py": BRIDGE, "sy.py": SY, "see.py": SEE, "make.py": MAKE, "paint.py": PAINT, "render_job.py": RENDER };
const START_MS = 90_000;
/** What a call gets after its time ran out, to stop by itself before Blender is ended. */
const GRACE_MS = 20_000;
/** A Blender nobody used for this long is closed; its scene is kept and opened again on the next call. */
const IDLE_MS = 90 * 60_000;
const MAX_LOG = 400;
const MAX_SESSIONS = 6;
const MAX_JOBS = 40;

export interface Answer {
  ok: boolean;
  text: string;
  images?: { path: string; small?: string; caption?: string }[];
  changed?: string[];
  took?: number;
  file?: string;
  dirty?: boolean;
  objects?: number;
  version?: number[];
  trace?: string;
  /** What Blender itself complained about while it worked. */
  said?: string[];
  [key: string]: unknown;
}

/** Who a Blender belongs to. */
export interface Owner {
  key: string;
  label: string;
  taskId?: string;
  /** The folder its files are kept in. */
  dir: string;
}

export interface SessionView {
  key: string;
  owner: string;
  taskId?: string;
  state: "starting" | "ready" | "working" | "closed";
  window: boolean;
  version: string;
  file: string;
  unsaved: boolean;
  objects: number;
  /** What it is doing right now, and since when. */
  doing?: string;
  since?: number;
  usedAt: number;
  /** The last picture taken of its scene. */
  picture?: string;
}

export interface JobView {
  id: string;
  key: string;
  owner: string;
  taskId?: string;
  name: string;
  what: string;
  state: "waiting" | "rendering" | "done" | "failed" | "stopped";
  total: number;
  done: number;
  /** How far the picture being made is, 0 to 1. */
  part: number;
  /** Seconds Blender thinks the picture being made still takes. */
  left?: number;
  files: string[];
  video?: string;
  device?: string;
  queuedAt: number;
  startedAt?: number;
  endedAt?: number;
  error?: string;
}

interface Session extends SessionView {
  dir: string;
  mark: string;
  process?: Bun.Subprocess<"pipe", "pipe", "pipe">;
  tree?: ProcessTree;
  log: string[];
  /** Where in the log the call that runs now began. */
  logFrom: number;
  waiting: Map<string, (answer: Answer | Error) => void>;
  queue: Promise<unknown>;
  seq: number;
  install?: BlenderInstall;
  /** The file the scene belongs to, when it had to be opened from its recovery copy. */
  origin?: string;
  /** Said with the next answer. */
  notice?: string;
  /** It was ended on purpose, so its end is no crash. */
  closing?: boolean;
}

interface Job extends JobView {
  dir: string;
  spec: Record<string, unknown>;
  install: BlenderInstall;
  tree?: ProcessTree;
  log: string[];
  /** Runs when it is over, however it ended. */
  over: Promise<void>;
  settle: () => void;
}

/** Splits what a process prints into lines; Blender ends its progress with either kind of line end. */
async function lines(stream: ReadableStream<Uint8Array>, take: (line: string) => void): Promise<void> {
  const decoder = new TextDecoder();
  let rest = "";
  try {
    for await (const chunk of stream) {
      const parts = (rest + decoder.decode(chunk, { stream: true })).split(/[\r\n]+/);
      rest = parts.pop() ?? "";
      for (const part of parts) if (part.trim()) take(part.trimEnd());
    }
  } catch {
    // the process was ended while it printed
  }
  if (rest.trim()) take(rest.trimEnd());
}

/** Lines of Blender's that tell nothing: its memory manager's greeting, progress, saved files. */
const NOISE = /^(TBBmalloc|Fra:|Saved:|Time:|Info: (Saved|Total files|Applied|Removed|Deleted|Joined)|Blender \d|Read blend|Read prefs|unknown argument|\s*$)/;
/** Blender's own remark about its own data; nobody who uses it can do anything about it. */
const OWN = /bpy\.rna\)|matches no enum/;
const COMPLAINT = /^(Warning|Error|WARN|ERROR|RuntimeError|EXCEPTION_)|\bERROR\b|cannot open|out of memory/i;

export const sceneFolder = (owner: Pick<Owner, "dir">) => join(owner.dir, "blender");

export class BlenderService {
  private sessions = new Map<string, Session>();
  private opening = new Map<string, Promise<Session>>();
  /** The last call of each owner to reach its session, so calls made at once keep their order. */
  private turn = new Map<string, Promise<unknown>>();
  private jobs: Job[] = [];
  private jobSeq = 0;
  private idle: ReturnType<typeof setInterval> | undefined;
  /** Called when a picture or video of a job is ready. */
  onRendered: (job: JobView, path: string) => void = () => {};

  constructor(private log: (message: string) => void = () => {}, private find: () => BlenderInstall[] = findBlenders) {}

  installs(): BlenderInstall[] {
    return this.find();
  }

  /** The Blender to use: the version asked for, or the newest. */
  private pick(version?: string): BlenderInstall {
    const all = this.find();
    if (!all.length) throw new ToolError("Blender is not installed on this computer. software_change can install it (winget id BlenderFoundation.Blender); a copy that is somewhere else is named in the environment variable SWITCHYARD_BLENDER.");
    const wanted = version ? all.find((one) => one.version === version || one.version.startsWith(`${version}.`)) : all[0]!;
    if (!wanted) throw new ToolError(`Blender ${version} is not installed. There is: ${all.map((one) => one.version || one.path).join(", ")}.`);
    if (wanted.version && Number(wanted.version) < OLDEST) throw new ToolError(`These tools need Blender ${OLDEST} or newer; installed is ${wanted.version}.`);
    return wanted;
  }

  private scripts(dir: string): string {
    const folder = join(dir, "py");
    mkdirSync(folder, { recursive: true });
    for (const [name, text] of Object.entries(SCRIPTS)) writeFileSync(join(folder, name), text);
    return folder;
  }

  private command(install: BlenderInstall, window: boolean, script: string, file: string | undefined, args: string[]): string[] {
    return [
      install.path, ...(install.before ?? []),
      ...(window ? ["--no-window-focus", "--window-geometry", "80", "80", "1400", "900"] : ["--background"]),
      // Nobody's add-ons or start-up file: a scene comes out the same on every computer. And no
      // script that hides in a .blend is run, nor anything fetched.
      "--factory-startup", "--disable-autoexec",
      ...(Number(install.version) >= 4.2 ? ["--offline-mode"] : []),
      ...(file ? [file] : []),
      "--python-exit-code", "3", "--python", script, "--", ...args,
    ];
  }

  get(key: string): SessionView | undefined {
    return this.sessions.get(key);
  }

  running(key: string): boolean {
    const session = this.sessions.get(key);
    return Boolean(session?.process && session.state !== "closed");
  }

  logOf(key: string): string[] {
    return this.sessions.get(key)?.log ?? [];
  }

  /** Starts the agent's Blender, or gives the one that runs. Two calls at once start one. */
  async open(owner: Owner, options: { window?: boolean; version?: string } = {}): Promise<Session> {
    const already = this.opening.get(owner.key);
    if (already) return await already;
    const opening = this.start(owner, options);
    this.opening.set(owner.key, opening);
    try {
      return await opening;
    } finally {
      this.opening.delete(owner.key);
    }
  }

  private async start(owner: Owner, options: { window?: boolean; version?: string }): Promise<Session> {
    const old = this.sessions.get(owner.key);
    if (old?.process && old.state !== "closed") {
      if (options.window === undefined || options.window === old.window) return old;
      // With a window instead of without, or the other way: the scene moves over through its copy.
      // Asked of the session itself: a call would wait for the start this is part of.
      await this.ask(old, "file_save", { path: join(old.dir, "recovery.blend"), copy: true }, { label: "moving to another window" });
      old.origin = old.file || old.origin;
      await this.end(old);
    }
    const live = [...this.sessions.values()].filter((one) => one.process && one.state !== "closed");
    if (live.length >= MAX_SESSIONS) throw new ToolError(`${live.length} Blenders are open already, by ${live.map((one) => one.owner).join(", ")}. One has to be closed first.`);
    const install = this.pick(options.version);
    const dir = sceneFolder(owner);
    mkdirSync(join(dir, "answers"), { recursive: true });
    const scripts = this.scripts(dir);
    const mark = `@@sy-${crypto.randomUUID().slice(0, 8)}@@`;
    const window = options.window ?? old?.window ?? false;
    const session: Session = {
      key: owner.key, owner: owner.label, taskId: owner.taskId, state: "starting", window, version: install.version, file: old?.file ?? "", unsaved: false, objects: 0, usedAt: Date.now(), picture: old?.picture,
      dir, mark, log: [], logFrom: 0, waiting: new Map(), queue: Promise.resolve(), seq: Date.now() % 1_000_000, install, origin: old?.origin, notice: old?.notice, doing: "starting", since: Date.now(),
    };
    rmSync(join(dir, "answers", "ready.json"), { force: true });
    const started = Bun.spawn(this.command(install, window, join(scripts, "bridge.py"), undefined, [dir, mark]), { cwd: dir, stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsHide: !window });
    session.process = started;
    session.tree = guardTree(started.pid, "Blender");
    this.sessions.set(owner.key, session);
    const take = (line: string) => this.heard(session, line);
    void lines(started.stdout, take);
    void lines(started.stderr, take);
    void started.exited.then((code) => this.ended(session, code));
    this.idle ??= setInterval(() => this.closeIdle(), 60_000);
    (this.idle as { unref?: () => void }).unref?.();
    try {
      const ready = await this.wait(session, "ready", START_MS);
      session.version = (ready.version as number[] | undefined)?.join(".") ?? install.version;
    } catch (err) {
      const said = session.log.slice(-6).join("\n");
      await this.end(session);
      throw new ToolError(`Blender did not start: ${(err as Error).message}${said ? `\n${said}` : ""}`);
    }
    session.state = "ready";
    session.doing = session.since = undefined;
    const recovery = join(dir, "recovery.blend");
    if (existsSync(recovery) && (old || Date.now() - statSync(recovery).mtimeMs < 7 * 86_400_000)) {
      // The scene it had when it was closed, or when Blender crashed. The copy is copied: this
      // Blender writes the next ones over it.
      const back = join(dir, "recovered.blend");
      copyFileSync(recovery, back);
      const opened = await this.send(session, "file_open", { path: back }, 120_000);
      if (opened.ok) {
        session.origin = old?.origin || old?.file || "";
        session.objects = Number(opened.objects ?? 0);
        session.notice = [old?.notice, `Blender was started again with your scene as it last was${session.origin ? ` (it belongs to ${session.origin})` : ""}; for an empty one use blender_file new.`].filter(Boolean).join(" ");
      }
    }
    return session;
  }

  private heard(session: Session, line: string): void {
    if (line.startsWith(session.mark)) {
      const id = line.slice(session.mark.length).trim();
      this.arrived(session, id);
      return;
    }
    if (NOISE.test(line) || OWN.test(line)) return;
    session.log.push(line.slice(0, 500));
    if (session.log.length > MAX_LOG) {
      session.log.shift();
      session.logFrom = Math.max(0, session.logFrom - 1);
    }
  }

  private arrived(session: Session, id: string): void {
    const settle = session.waiting.get(id);
    if (!settle) return;
    const path = join(session.dir, "answers", `${id}.json`);
    try {
      const body = JSON.parse(readFileSync(path, "utf8")) as Answer;
      rmSync(path, { force: true });
      session.waiting.delete(id);
      settle(body);
    } catch {
      // not there yet, or torn: looked for again
    }
  }

  private wait(session: Session, id: string, ms: number): Promise<Answer> {
    return new Promise((resolve, reject) => {
      // The marked line can get lost among what a driver prints; the file is looked for as well.
      const look = setInterval(() => existsSync(join(session.dir, "answers", `${id}.json`)) && this.arrived(session, id), 250);
      const timer = setTimeout(() => settle(new ToolError(`no answer within ${Math.round(ms / 1000)} seconds`)), ms);
      const settle = (answer: Answer | Error) => {
        clearInterval(look);
        clearTimeout(timer);
        session.waiting.delete(id);
        if (answer instanceof Error) reject(answer);
        else resolve(answer);
      };
      session.waiting.set(id, settle);
      if (!session.process || session.process.exitCode !== null) settle(new ToolError("Blender has ended"));
    });
  }

  private async send(session: Session, op: string, args: Record<string, unknown>, limitMs: number): Promise<Answer> {
    const id = String(++session.seq);
    session.logFrom = session.log.length;
    const answer = this.wait(session, id, limitMs + GRACE_MS);
    answer.catch(() => {});
    this.write(session, { id, op, args, limit: limitMs / 1000 });
    return await answer;
  }

  /** Writes to Blender's standard input. One that has just ended refuses it, which its end already tells whoever waits. */
  private write(session: Session, body: object): void {
    const failed = (err: unknown) => this.log(`Blender of ${session.key} could not be written to: ${(err as Error)?.message ?? err}`);
    try {
      const input = session.process!.stdin;
      void Promise.resolve(input.write(`${JSON.stringify(body)}\n`)).catch(failed);
      void Promise.resolve(input.flush()).catch(failed);
    } catch (err) {
      failed(err);
    }
  }

  /** One request to the agent's Blender, after those before it. Starts Blender when it is not open. */
  async call(owner: Owner, op: string, args: Record<string, unknown> = {}, options: { limitMs?: number; label?: string; signal?: AbortSignal } = {}): Promise<Answer> {
    const mine = (this.turn.get(owner.key) ?? Promise.resolve()).then(() => this.opening.get(owner.key) ?? (this.sessions.get(owner.key)?.process ? this.sessions.get(owner.key)! : this.open(owner)));
    this.turn.set(owner.key, mine.catch(() => {}));
    return await this.ask(await mine, op, args, options);
  }

  /** One request to a session that is open, in its turn. */
  private async ask(session: Session, op: string, args: Record<string, unknown>, options: { limitMs?: number; label?: string; signal?: AbortSignal }): Promise<Answer> {
    const work = session.queue.then(async () => {
      if (!session.process || session.state === "closed") throw new ToolError("Blender was closed meanwhile. Call again to start it with your scene.");
      options.signal?.throwIfAborted();
      session.state = "working";
      session.doing = options.label ?? op;
      session.since = session.usedAt = Date.now();
      // The agent gave the call up, or its task ended: what runs is stopped and taken back.
      const quit = () => this.cancel(session.key);
      options.signal?.addEventListener("abort", quit, { once: true });
      try {
        const answer = await this.send(session, op, args, options.limitMs ?? 120_000);
        session.usedAt = Date.now();
        if (answer.file !== undefined) {
          const recovered = join(session.dir, "recovered.blend").toLowerCase();
          const file = String(answer.file);
          session.file = file.toLowerCase() === recovered ? session.origin ?? "" : file;
          if (file && file.toLowerCase() !== recovered) session.origin = undefined;
        }
        session.unsaved = Boolean(answer.dirty);
        session.objects = Number(answer.objects ?? session.objects);
        if (answer.images?.length) session.picture = answer.images[0]!.small ?? answer.images[0]!.path;
        const said = session.log.slice(session.logFrom).filter((line) => COMPLAINT.test(line));
        if (said.length) answer.said = [...new Set(said)].slice(0, 6);
        if (session.notice) {
          answer.text = `${session.notice}\n${answer.text}`;
          session.notice = undefined;
        }
        return answer;
      } catch (err) {
        if (session.process && session.process.exitCode === null) {
          // It did not even stop when told to: whatever holds it is inside Blender itself.
          this.crashed(session, `it did not stop ${options.label ?? op} in time`);
          await this.end(session);
          throw new ToolError(`${options.label ?? op} took longer than ${Math.round((options.limitMs ?? 120_000) / 1000)} seconds and could not be interrupted, so Blender was closed. ${this.kept(session)} Do it in smaller steps, or give timeout_seconds.`);
        }
        const said = session.log.slice(-5).join("\n");
        throw new ToolError(`Blender ended while it worked on ${options.label ?? op}. ${this.kept(session)}${said ? `\nIts last words:\n${said}` : ""}`);
      } finally {
        options.signal?.removeEventListener("abort", quit);
        if (session.state === "working") session.state = "ready";
        session.doing = session.since = undefined;
      }
    });
    session.queue = work.catch(() => {});
    return await work;
  }

  private kept(session: Session): string {
    return existsSync(join(session.dir, "recovery.blend")) ? "Your scene is kept as it was after the last change that worked; the next call opens it again." : "Nothing had been made yet.";
  }

  private crashed(session: Session, why: string): void {
    this.log(`Blender of ${session.key}: ${why}`);
  }

  private ended(session: Session, code: number | null): void {
    if (!session.closing) this.crashed(session, `ended with code ${code}`);
    session.state = "closed";
    session.process = undefined;
    session.tree?.kill();
    for (const settle of [...session.waiting.values()]) settle(new ToolError("Blender has ended"));
    session.waiting.clear();
  }

  private async end(session: Session): Promise<void> {
    session.closing = true;
    const process = session.process;
    session.tree?.kill();
    if (process) await Promise.race([process.exited, Bun.sleep(4000)]);
    session.state = "closed";
    session.process = undefined;
  }

  /** Tells what runs now to stop. What it did until then is taken back. */
  cancel(key: string): boolean {
    const session = this.sessions.get(key);
    if (!session?.process || session.state !== "working") return false;
    this.write(session, { op: "cancel", call: String(session.seq) });
    return true;
  }

  /** Closes an agent's Blender. Its scene stays in the recovery copy unless `forget`. */
  async close(key: string, forget = false): Promise<boolean> {
    const session = this.sessions.get(key);
    if (!session) return false;
    const was = Boolean(session.process);
    await this.end(session);
    if (forget) {
      for (const name of ["recovery.blend", "recovery.blend1", "recovered.blend"]) rmSync(join(session.dir, name), { force: true });
      this.sessions.delete(key);
    }
    return was;
  }

  private closeIdle(): void {
    for (const session of this.sessions.values()) {
      // One with a window is the user's to look at, for as long as they like.
      if (session.process && session.state === "ready" && !session.window && Date.now() - session.usedAt > IDLE_MS) void this.end(session);
    }
  }

  // ---- finished pictures ----

  /** Puts a render of the scene as it is now in line. One runs at a time: two would share one graphics card. */
  async render(owner: Owner, spec: Record<string, unknown> & { name: string; folder: string }, label: string): Promise<JobView> {
    const session = await this.open(owner);
    const id = `r${++this.jobSeq}`;
    const dir = join(sceneFolder(owner), "renders", `${id}-${Date.now().toString(36)}`);
    mkdirSync(dir, { recursive: true });
    const scene = join(dir, "scene.blend");
    const ready = await this.call(owner, "prepare_render", { path: scene, cameras: spec.cameras, turntable: Boolean(spec.turntable) }, { label: "preparing a render", limitMs: 300_000 });
    if (!ready.ok) {
      rmSync(dir, { recursive: true, force: true });
      throw new ToolError(ready.text);
    }
    if (spec.animation && !spec.frames) spec.frames = [ready.start, ready.end];
    let settle = () => {};
    const over = new Promise<void>((resolve) => (settle = resolve));
    const job: Job = { id, key: owner.key, owner: owner.label, taskId: owner.taskId, name: spec.name, what: label, state: "waiting", total: 1, done: 0, part: 0, files: [], queuedAt: Date.now(), dir, spec, install: session.install!, log: [], over, settle };
    this.jobs.push(job);
    while (this.jobs.length > MAX_JOBS && this.jobs[0]!.endedAt) this.jobs.shift();
    this.next();
    return job;
  }

  private next(): void {
    if (this.jobs.some((job) => job.state === "rendering")) return;
    const job = this.jobs.find((one) => one.state === "waiting");
    if (!job) return;
    job.state = "rendering";
    job.startedAt = Date.now();
    void this.run(job).catch((err) => {
      job.state = "failed";
      job.error = (err as Error).message;
    }).finally(() => {
      job.endedAt = Date.now();
      rmSync(join(job.dir, "scene.blend"), { force: true });
      job.settle();
      this.next();
    });
  }

  private async run(job: Job): Promise<void> {
    const scripts = this.scripts(job.dir);
    const mark = `@@sy-${crypto.randomUUID().slice(0, 8)}@@`;
    const spec = join(job.dir, "job.json");
    writeFileSync(spec, JSON.stringify(job.spec));
    const started = Bun.spawn(this.command(job.install, false, join(scripts, "render_job.py"), join(job.dir, "scene.blend"), [spec, mark]), { cwd: job.dir, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true });
    job.tree = guardTree(started.pid, "Blender render");
    let finished = false;
    const take = (line: string) => {
      if (line.startsWith(mark)) {
        try {
          const news = JSON.parse(line.slice(mark.length)) as { state: string; total?: number; number?: number; path?: string; video?: boolean; device?: string };
          if (news.state === "started") [job.total, job.device] = [news.total ?? 1, news.device];
          if (news.state === "done" && news.path) {
            job.done = news.number ?? job.done + 1;
            job.part = 0;
            job.left = undefined;
            if (news.video) job.video = news.path;
            else job.files.push(news.path);
            // Of an animation only the video is worth showing; its pictures are many.
            if (news.video || !(job.spec.frames || job.spec.turntable)) this.onRendered(job, news.path);
          }
          if (news.state === "finished") finished = true;
        } catch {
          // torn by something printed in between
        }
        return;
      }
      const sample = /Sample (\d+)\/(\d+)/.exec(line);
      if (sample) job.part = Number(sample[1]) / Number(sample[2]);
      const left = /Remaining:(?:(\d+):)?(\d+):(\d+)/.exec(line);
      if (left) job.left = Number(left[1] ?? 0) * 3600 + Number(left[2]) * 60 + Number(left[3]);
      if (NOISE.test(line)) return;
      job.log.push(line.slice(0, 500));
      if (job.log.length > MAX_LOG) job.log.shift();
    };
    await Promise.all([lines(started.stdout, take), lines(started.stderr, take), started.exited]);
    job.tree?.kill();
    if (job.state === "stopped") return;
    if (finished) {
      job.state = "done";
      return;
    }
    job.state = "failed";
    job.error = job.log.filter((line) => COMPLAINT.test(line) || /^\w*(Error|Fix)\b/.test(line)).slice(-4).join("\n") || job.log.slice(-6).join("\n") || `Blender ended with code ${started.exitCode}.`;
  }

  job(key: string, id?: string): JobView | undefined {
    const mine = this.jobs.filter((job) => job.key === key);
    return id ? mine.find((job) => job.id === id) : mine.at(-1);
  }

  jobsOf(key: string): JobView[] {
    return this.jobs.filter((job) => job.key === key);
  }

  /** Waits until a render is over, or the time is. */
  async waitJob(key: string, id: string | undefined, ms: number, signal?: AbortSignal): Promise<JobView | undefined> {
    const job = this.job(key, id) as Job | undefined;
    const quit = new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
    if (job && !job.endedAt && !signal?.aborted) await Promise.race([job.over, Bun.sleep(ms), quit]);
    return job;
  }

  stopJob(id: string, key?: string): boolean {
    const job = this.jobs.find((one) => one.id === id && (!key || one.key === key));
    if (!job || job.endedAt) return false;
    const waiting = job.state === "waiting";
    job.state = "stopped";
    job.tree?.kill();
    if (waiting) {
      job.endedAt = Date.now();
      rmSync(join(job.dir, "scene.blend"), { force: true });
      job.settle();
    }
    return true;
  }

  // ---- for the daemon ----

  /** The task is over: its Blender closes and its renders stop. The scene stays for a follow-up. */
  async endOwner(key: string): Promise<boolean> {
    for (const job of this.jobs) if (job.key === key) this.stopJob(job.id);
    const session = this.sessions.get(key);
    // A window the user may be looking at stays until they close it.
    return session && !session.window ? await this.close(key) : false;
  }

  freeze(frozen: boolean): void {
    if (!frozen) return;
    for (const key of this.sessions.keys()) this.cancel(key);
    for (const job of this.jobs) this.stopJob(job.id);
  }

  shutdown(): void {
    clearInterval(this.idle);
    for (const job of this.jobs) job.tree?.kill();
    for (const session of this.sessions.values()) {
      session.closing = true;
      session.tree?.kill();
    }
  }

  view(): { installed: BlenderInstall[]; sessions: SessionView[]; jobs: JobView[] } {
    const plain = ({ key, owner, taskId, state, window, version, file, unsaved, objects, doing, since, usedAt, picture }: Session): SessionView => ({ key, owner, taskId, state, window, version, file, unsaved, objects, doing, since, usedAt, picture });
    const job = ({ id, key, owner, taskId, name, what, state, total, done, part, left, files, video, device, queuedAt, startedAt, endedAt, error }: Job): JobView => ({ id, key, owner, taskId, name, what, state, total, done, part, left, files: files.slice(-4), video, device, queuedAt, startedAt, endedAt, error });
    return { installed: this.find(), sessions: [...this.sessions.values()].filter((one) => one.state !== "closed").map(plain), jobs: this.jobs.slice(-12).reverse().map(job) };
  }
}
