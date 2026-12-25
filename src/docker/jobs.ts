// What takes a while: a pull, a build, bringing a stack up, cleaning. A job belongs to the daemon,
// so it goes on when the window is closed, can be watched from anywhere and can be stopped.
import { AsyncLocalStorage } from "node:async_hooks";
import { DockerError } from "./engine";
import type { JobKind, JobLayer, JobOutput, JobRow } from "./types";

const KEEP_LINES = 4000;
const KEEP_JOBS = 40;

/** What the code of a job has in hand to say how it goes. */
export interface JobHandle {
  readonly id: string;
  readonly signal: AbortSignal;
  /** A line of its output. */
  say(line: string): void;
  /** What it is doing now, in place of its last line; not part of its output. */
  status(text: string): void;
  /** 0 to 1, or null when there is no telling. */
  progress(value: number | null): void;
  /** One layer of an image. With layers, the progress is worked out from them. */
  layer(layer: JobLayer): void;
}

interface Job { row: JobRow; stop: AbortController; lines: string[]; first: number; layers: Map<string, JobLayer>; wake: Set<() => void> }

export class Jobs {
  private jobs = new Map<string, Job>();
  private seq = 0;
  private readonly asking = new AsyncLocalStorage<string>();
  /** Called whenever something about a job changed. */
  constructor(private readonly changed: () => void) {}

  /** Whatever `work` starts is `by`'s. */
  as<T>(by: string, work: () => T): T { return this.asking.run(by, work); }

  /** Starts one and returns its row at once. `work` gives back what came of it, in words, or nothing. */
  start(what: { kind: JobKind; title: string; target?: JobRow["target"]; by?: string }, work: (job: JobHandle) => Promise<string | void>): JobRow {
    const id = `j${Date.now().toString(36)}${(this.seq++).toString(36)}`;
    const stop = new AbortController();
    const row: JobRow = { id, kind: what.kind, title: what.title, state: "running", startedAt: Date.now(), endedAt: null, progress: null, line: "", layers: [], target: what.target ?? null, error: "", result: "", by: what.by ?? this.asking.getStore() ?? "" };
    const job: Job = { row, stop, lines: [], first: 1, layers: new Map(), wake: new Set() };
    this.jobs.set(id, job);
    const tell = () => { this.changed(); for (const wake of [...job.wake]) wake(); };
    const say = (line: string) => {
      job.lines.push(line.slice(0, 4000));
      if (job.lines.length > KEEP_LINES) { const over = job.lines.length - KEEP_LINES; job.lines.splice(0, over); job.first += over; }
      row.line = line.slice(0, 300);
      tell();
    };
    const handle: JobHandle = {
      id, signal: stop.signal, say,
      status: (text) => { row.line = text.slice(0, 300); tell(); },
      progress: (value) => { row.progress = value === null ? null : Math.max(0, Math.min(1, value)); tell(); },
      layer: (layer) => {
        job.layers.set(layer.id, layer);
        row.layers = [...job.layers.values()];
        const sized = row.layers.filter((one) => one.total > 0);
        const total = sized.reduce((sum, one) => sum + one.total, 0);
        row.progress = total ? sized.reduce((sum, one) => sum + Math.min(one.current, one.total), 0) / total : null;
        tell();
      },
    };
    void (async () => {
      try {
        const result = await work(handle);
        row.state = "done";
        row.progress = 1;
        row.result = result ?? "";
      } catch (err) {
        row.state = stop.signal.aborted ? "cancelled" : "failed";
        row.error = stop.signal.aborted ? "" : String((err as Error)?.message ?? err);
        if (row.error) say(row.error);
      } finally {
        row.endedAt = Date.now();
        this.prune();
        tell();
      }
    })();
    this.changed();
    return row;
  }

  /** Resolves when the job has ended; with its row. */
  async ended(id: string, timeoutMs = Infinity, signal?: AbortSignal): Promise<JobRow> {
    const job = this.find(id);
    const until = Date.now() + timeoutMs;
    while (job.row.state === "running" && Date.now() < until && !signal?.aborted) await this.news(job, Math.min(until - Date.now(), 20_000), signal);
    return job.row;
  }

  private news(job: Job, ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); job.wake.delete(done); signal?.removeEventListener("abort", done); resolve(); };
      const timer = setTimeout(done, Math.max(0, ms));
      job.wake.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  private find(id: string): Job {
    const job = this.jobs.get(id);
    if (!job) throw new DockerError("That job is no longer known.", 404);
    return job;
  }

  /** Newest first. */
  list(): JobRow[] { return [...this.jobs.values()].map((job) => job.row).reverse(); }
  running(): JobRow[] { return this.list().filter((row) => row.state === "running"); }

  async output(id: string, after: number, waitMs: number): Promise<JobOutput> {
    const job = this.find(id);
    const last = () => job.first + job.lines.length - 1;
    if (last() <= after && job.row.state === "running" && waitMs > 0) await this.news(job, waitMs);
    return { seq: last(), lines: job.lines.slice(Math.max(0, after + 1 - job.first)), state: job.row.state };
  }

  cancel(id: string): void { this.find(id).stop.abort(); }

  /** Takes the ended ones off the list: one, or all of them. */
  clear(id?: string): void {
    for (const [key, job] of this.jobs) if (job.row.state !== "running" && (!id || key === id)) this.jobs.delete(key);
    this.changed();
  }

  private prune(): void {
    const ended = [...this.jobs].filter(([, job]) => job.row.state !== "running");
    for (const [id] of ended.slice(0, Math.max(0, ended.length - KEEP_JOBS))) this.jobs.delete(id);
  }

  stop(): void { for (const job of this.jobs.values()) job.stop.abort(); }
}
