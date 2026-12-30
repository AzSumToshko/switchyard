// What keeps the daemon's memory from growing over a long day: copies of pieces of big texts,
// Workers and helper processes that are kept instead of made again, and one line in daemon.log an
// hour that says where the memory is, so growth in the field can be traced without a debugger.
import type { ChildProcess } from "node:child_process";
import { spawn } from "./files";

/**
 * A copy of a string that shares nothing with the text it was cut from. In Bun (JSC) a slice, a
 * substring or a regular expression's match keeps the whole string it came from alive: a
 * 100-character piece of a 20 MB tool output holds all 20 MB for as long as the piece is kept.
 * Measured on Bun 1.3.14: JSON round trip and a Buffer copy both let the big string go, while
 * slice and string concatenation do not. JSON keeps every UTF-16 unit as it was (a Buffer copy
 * would turn a lone surrogate into U+FFFD).
 */
export function detach(text: string): string {
  return text.length ? (JSON.parse(JSON.stringify(text)) as string) : "";
}

// ---------------- Workers ----------------

/**
 * Bun does not give a Worker's memory back to Windows when it ends: each one costs 30 to 40 MB
 * that stays for the life of the process (measured on Bun 1.3.11 and 1.3.14). So Workers are
 * kept and reused, and only one that has to be stopped (it ran too long or failed) is ended.
 * These counts go into the hourly memory line.
 */
let made = 0;
let ended = 0;

/**
 * When each Worker's thread has really stopped. Ending a Worker does not stop code that is running
 * in it (Bun 1.3.14: a regular expression runs on to its end), and its "close" event comes only
 * then, so this tells an ended Worker that still keeps a core busy from one that is gone.
 */
const stopped = new WeakMap<Worker, Promise<void>>();

/** A new Worker, counted. It does not keep the process alive while it waits for work. */
export function newWorker(url: string): Worker {
  const worker = new Worker(url);
  made++;
  stopped.set(worker, new Promise<void>((done) => worker.addEventListener("close", () => done(), { once: true })));
  (worker as unknown as { unref?: () => void }).unref?.();
  return worker;
}

/** Ends a Worker, counted. Settles when its thread has stopped, which may be long after. */
export function endWorker(worker: Worker): Promise<void> {
  ended++;
  worker.terminate();
  return stopped.get(worker) ?? Promise.resolve();
}

/** How many Workers this process has made and ended so far. */
export function workerCounts(): { made: number; ended: number } {
  return { made, ended };
}

/** How long a new Worker may take to load its code. */
const START_MS = 15_000;

/** Why a job in a KeptWorker or a KeptProcess did not get its answer. */
export class WorkerStopped extends Error {
  constructor(
    readonly why: "timeout" | "failed",
    message: string,
    /** For a job that ran out of time and was left to finish: settles when the Worker is free again (its late answer came, or it was ended). */
    readonly settled?: Promise<void>,
  ) {
    super(message);
  }
}

/**
 * One Worker kept for the life of the daemon and given jobs by id. Its code must post
 * `{ ready: true }` once it is listening, and answer each `{ id, ... }` with a message that carries
 * the same id. A job's time is counted from when the Worker is ready, so starting it does not eat
 * into the first job's time. A job that runs out of time ends the Worker (in JS the only way to
 * stop code that runs on), every job in it fails, and the next job starts a new one.
 */
export class KeptWorker {
  private worker: Worker | undefined;
  private ready: Promise<Worker> | undefined;
  private waiting = new Map<number, { done: (answer: unknown) => void; fail: (error: Error) => void; timer?: ReturnType<typeof setTimeout> }>();
  private seq = 0;

  constructor(private readonly url: () => string) {}

  /** Jobs sent and not answered yet. */
  get load(): number {
    return this.waiting.size;
  }

  private start(): Promise<Worker> {
    const worker = newWorker(this.url());
    this.worker = worker;
    return new Promise<Worker>((resolve, reject) => {
      // A Worker that never gets ready (its code hangs while loading) is not waited for forever.
      const startTimer = setTimeout(() => {
        reject(new WorkerStopped("failed", "the worker did not start"));
        if (this.worker === worker) this.end();
      }, START_MS);
      worker.onmessage = (event: MessageEvent) => {
        const data = event.data as { ready?: boolean; id?: number } | null;
        if (data?.ready) {
          clearTimeout(startTimer);
          return resolve(worker);
        }
        const job = data?.id === undefined ? undefined : this.waiting.get(data.id);
        if (!job) return;
        this.waiting.delete(data!.id!);
        clearTimeout(job.timer);
        job.done(data);
      };
      worker.onerror = (event) => {
        const error = new WorkerStopped("failed", (event as ErrorEvent).message || "the worker failed");
        clearTimeout(startTimer);
        // Before it was ready nothing has been sent; the caller of send is told through reject.
        reject(error);
        if (this.worker === worker) this.end(error);
      };
    });
  }

  /**
   * Sends one job and waits up to `ms` for its answer, counted from when the Worker is ready. When
   * it runs out of time the Worker is ended, unless `lateMs` is given: then the job fails at once,
   * the Worker is left to finish it and ended only if it is still at it `lateMs` later (never, with
   * Infinity: then whoever sent it decides when to end it).
   * Ending a Worker does not stop a regular expression that runs in it (Bun 1.3.14: its core stays
   * busy until the search ends by itself, and its memory is never given back), so for work that
   * ends by itself, waiting for it costs less than ending it.
   */
  async send<T>(message: Record<string, unknown>, ms: number, lateMs?: number): Promise<T> {
    let worker: Worker;
    try {
      worker = await (this.ready ??= this.start());
    } catch (error) {
      this.ready = undefined;
      throw error;
    }
    const id = ++this.seq;
    return new Promise<T>((done, fail) => {
      const timer = setTimeout(() => {
        if (this.worker !== worker) return;
        if (lateMs === undefined) return this.end(new WorkerStopped("timeout", "it took too long"));
        // The job stays in the list until its answer comes, so the Worker counts as busy.
        let settle!: () => void;
        const settled = new Promise<void>((resolve) => (settle = resolve));
        const last = Number.isFinite(lateMs)
          ? setTimeout(() => {
              if (this.worker === worker) this.end();
            }, lateMs)
          : undefined;
        this.waiting.set(id, { done: settle, fail: settle, timer: last });
        fail(new WorkerStopped("timeout", "it took too long", settled));
      }, ms);
      this.waiting.set(id, { done: done as (answer: unknown) => void, fail, timer });
      try {
        worker.postMessage({ ...message, id });
      } catch (error) {
        this.waiting.delete(id);
        clearTimeout(timer);
        fail(new WorkerStopped("failed", String((error as Error)?.message ?? error)));
      }
    });
  }

  /**
   * Ends the Worker and fails every job waiting in it. The next job starts a new one. Settles when
   * the ended Worker's thread has stopped (endWorker).
   */
  end(error: Error = new WorkerStopped("failed", "the worker was stopped")): Promise<void> {
    const worker = this.worker;
    this.worker = undefined;
    this.ready = undefined;
    let gone = Promise.resolve();
    if (worker) {
      worker.onmessage = null;
      worker.onerror = null;
      gone = endWorker(worker);
    }
    const waiting = [...this.waiting.values()];
    this.waiting.clear();
    for (const job of waiting) {
      clearTimeout(job.timer);
      job.fail(error);
    }
    return gone;
  }
}

// ---------------- helper processes ----------------

/** Helper processes started and stopped so far, for the hourly line. */
let processesStarted = 0;
let processesStopped = 0;

/** How many helper processes this process has started and stopped so far. */
export function processCounts(): { started: number; stopped: number } {
  return { started: processesStarted, stopped: processesStopped };
}

/** The most an answer line may be before the helper is taken to be broken. */
const MAX_ANSWER = 4 * 1024 * 1024;

/**
 * What a helper process is started with: only what Windows needs to start a program. Nothing of the
 * user's (no BUN_OPTIONS or NODE_OPTIONS, which could load code into it).
 */
function helperEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of ["SystemRoot", "windir", "TEMP", "TMP"]) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

/**
 * One helper process kept for the life of the daemon and given jobs by id, as KeptWorker gives a
 * Worker: it must print `{"ready":true}` on a line once it reads its input, and answer each
 * `{ id, ... }` line with a line that carries the same id. Unlike a Worker, a process can be stopped
 * while its code runs (Bun 1.3.14: terminate leaves a Worker's regular expression running, while
 * killing a process ends it at once and gives back its core and memory), so a job that runs out of
 * time stops the process, every job in it fails, and the next job starts a new one. On Windows Bun
 * also ends its child processes when it ends itself, even when it is killed, so none is left behind.
 */
export class KeptProcess {
  private child: ChildProcess | undefined;
  private ready: Promise<ChildProcess> | undefined;
  private waiting = new Map<number, { done: (answer: unknown) => void; fail: (error: Error) => void; timer?: ReturnType<typeof setTimeout> }>();
  private seq = 0;
  /** The process that said it is ready. */
  private readyChild: ChildProcess | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * `command` gives the program and its arguments, and the folder it starts in: its own, so that
   * nothing in an agent's folder is read. With `idleMs`, a process given no job for that long is
   * stopped, and the next job starts a new one: on Windows every Bun process holds 55 to 80 MB in
   * use (and about 220 MB committed), so one is kept only while there is work for it.
   */
  constructor(
    private readonly command: () => { argv: string[]; cwd: string },
    private readonly options: { idleMs?: number } = {},
  ) {}

  /** Stops the process once it has had no job for idleMs. */
  private restLater(child: ChildProcess): void {
    clearTimeout(this.idleTimer);
    if (this.options.idleMs === undefined || this.waiting.size) return;
    this.idleTimer = setTimeout(() => {
      if (this.child === child && !this.waiting.size) this.end();
    }, this.options.idleMs);
    // The wait does not keep a command alive by itself.
    (this.idleTimer as { unref?: () => void }).unref?.();
  }

  /** Jobs sent and not answered yet. */
  get load(): number {
    return this.waiting.size;
  }

  /** Whether its process is started. */
  get running(): boolean {
    return this.child !== undefined;
  }

  /** Whether its process is started and has said it is ready for jobs. */
  get listening(): boolean {
    return this.child !== undefined && this.child === this.readyChild;
  }

  /** Its process's id, while it is started. */
  get pid(): number | undefined {
    return this.child?.pid;
  }

  private start(): Promise<ChildProcess> {
    const { argv, cwd } = this.command();
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env: helperEnv(), stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    processesStarted++;
    this.child = child;
    // Not unref'd: on Bun 1.3.14 for Windows that does not let the process end anyway while the
    // pipes are open, and unref'ing the pipes stops their data. The daemon and every command end with
    // process.exit, and Bun ends its child processes with it.
    return new Promise<ChildProcess>((resolve, reject) => {
      const startTimer = setTimeout(() => {
        reject(new WorkerStopped("failed", "the helper did not start"));
        if (this.child === child) this.end();
      }, START_MS);
      const failed = (why: string) => {
        clearTimeout(startTimer);
        const error = new WorkerStopped("failed", why);
        // Before it was ready nothing has been sent; the caller of send is told through reject.
        reject(error);
        if (this.child === child) this.end(error);
      };
      let buffer = "";
      child.stdout!.setEncoding("utf8");
      child.stdout!.on("data", (chunk: string) => {
        if (this.child !== child) return;
        buffer += chunk;
        for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          let data: { ready?: boolean; id?: number } | null;
          try {
            data = JSON.parse(line) as { ready?: boolean; id?: number } | null;
          } catch {
            return failed("the helper answered something that is not JSON");
          }
          if (data?.ready) {
            clearTimeout(startTimer);
            this.readyChild = child;
            this.restLater(child);
            resolve(child);
            continue;
          }
          const job = data?.id === undefined ? undefined : this.waiting.get(data.id);
          if (!job) continue;
          this.waiting.delete(data!.id!);
          clearTimeout(job.timer);
          job.done(data);
          this.restLater(child);
        }
        if (buffer.length > MAX_ANSWER) failed("the helper's answer was too long");
      });
      child.stdin!.on("error", () => failed("the helper stopped reading"));
      child.on("error", (error: Error) => failed(error.message || "the helper could not be started"));
      child.on("exit", () => failed("the helper ended"));
    });
  }

  /** Starts its process now, if it is not started, so that the next job does not wait for it. */
  warm(): void {
    if (this.ready) return;
    this.ready = this.start();
    this.ready.catch(() => {
      this.ready = undefined;
    });
  }

  /**
   * Sends one job and waits up to `ms` for its answer, counted from when the process is ready, so
   * starting it does not eat into the first job's time. When the time is over the process is
   * stopped (end) and the job fails with why "timeout".
   */
  async send<T>(message: Record<string, unknown>, ms: number): Promise<T> {
    let child: ChildProcess;
    try {
      child = await (this.ready ??= this.start());
    } catch (error) {
      this.ready = undefined;
      throw error;
    }
    const id = ++this.seq;
    clearTimeout(this.idleTimer);
    return new Promise<T>((done, fail) => {
      const timer = setTimeout(() => {
        if (this.child === child) this.end(new WorkerStopped("timeout", "it took too long"));
      }, ms);
      this.waiting.set(id, { done: done as (answer: unknown) => void, fail, timer });
      try {
        child.stdin!.write(`${JSON.stringify({ ...message, id })}\n`);
      } catch (error) {
        this.waiting.delete(id);
        clearTimeout(timer);
        fail(new WorkerStopped("failed", String((error as Error)?.message ?? error)));
      }
    });
  }

  /** Stops the process, at once, and fails every job waiting in it. The next job starts a new one. */
  end(error: Error = new WorkerStopped("failed", "the helper was stopped")): void {
    clearTimeout(this.idleTimer);
    const child = this.child;
    this.child = undefined;
    this.ready = undefined;
    if (child) {
      processesStopped++;
      child.kill();
    }
    const waiting = [...this.waiting.values()];
    this.waiting.clear();
    for (const job of waiting) {
      clearTimeout(job.timer);
      job.fail(error);
    }
  }
}

// ---------------- the hourly line ----------------

interface Kernel {
  GetCurrentProcess(): unknown;
  K32GetProcessMemoryInfo(process: unknown, counters: unknown, size: number): number;
  GetProcessHandleCount(process: unknown, count: unknown): number;
}
let kernel: Kernel | undefined;
let kernelTried = false;
let pointer: ((view: Uint8Array) => unknown) | undefined;

/** Private bytes (what Windows has committed for the process) and the handle count, where Windows says. */
function windowsFigures(): { privateMB?: number; handles?: number } {
  if (!kernelTried) {
    kernelTried = true;
    if (process.platform === "win32") {
      try {
        // Loaded lazily: bun:ffi is only needed, and only present, where this runs.
        const { dlopen, FFIType, ptr } = require("bun:ffi") as typeof import("bun:ffi");
        kernel = dlopen("kernel32.dll", {
          GetCurrentProcess: { args: [], returns: FFIType.ptr },
          K32GetProcessMemoryInfo: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
          GetProcessHandleCount: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
        }).symbols as unknown as Kernel;
        pointer = (view) => ptr(view);
      } catch {
        kernel = undefined;
      }
    }
  }
  if (!kernel || !pointer) return {};
  try {
    const self = kernel.GetCurrentProcess();
    // PROCESS_MEMORY_COUNTERS_EX is 80 bytes on x64; PrivateUsage is its last field, at 72.
    const counters = new Uint8Array(80);
    const view = new DataView(counters.buffer);
    view.setUint32(0, 80, true);
    const out: { privateMB?: number; handles?: number } = {};
    if (kernel.K32GetProcessMemoryInfo(self, pointer(counters), 80)) out.privateMB = mb(Number(view.getBigUint64(72, true)));
    const count = new Uint8Array(4);
    if (kernel.GetProcessHandleCount(self, pointer(count))) out.handles = new DataView(count.buffer).getUint32(0, true);
    return out;
  } catch {
    return {};
  }
}

const mb = (bytes: number) => Math.round(bytes / 1048576);

/**
 * One line about the process's memory, for daemon.log: the sizes Windows and the JS engine give,
 * the Workers made and ended, the helper processes started and stopped, and how many of each kind
 * of thing the daemon keeps (`counts`).
 * Only numbers go in it, never a name, a path or a text.
 */
export function memoryLine(counts: Record<string, number | undefined>): string {
  const usage = process.memoryUsage();
  // The heap figures come from process.memoryUsage, which takes well under a millisecond. bun:jsc's
  // heapStats walks the whole heap (about half a second with 3 million objects) and would hold up
  // every request meanwhile.
  const figures: Record<string, number | undefined> = { rssMB: mb(usage.rss), ...windowsFigures(), heapUsedMB: mb(usage.heapUsed), heapTotalMB: mb(usage.heapTotal), externalMB: mb(usage.external) };
  const workers = workerCounts();
  figures.workersMade = workers.made;
  figures.workersEnded = workers.ended;
  const helpers = processCounts();
  figures.helpersStarted = helpers.started;
  figures.helpersStopped = helpers.stopped;
  const all = { ...figures, ...counts };
  return Object.entries(all)
    .filter(([, value]) => typeof value === "number" && Number.isFinite(value))
    .map(([name, value]) => `${name}=${value}`)
    .join(" ");
}
