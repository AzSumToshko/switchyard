// What running containers use, about once a second, with the last two minutes kept for the small
// charts. The engine is listened to only while somebody looks: one stream for each container.
import { statOf, type Counters } from "./rows";
import type { DockerService } from "./service";
import type { Stat, StatsAnswer, StatSample } from "./types";

const KEEP = 120;
const EVERY_MS = 1000;
/** Nobody asked for this long: the streams are closed. */
const IDLE_MS = 15_000;

interface Watch { stop: AbortController; before?: Counters; last?: Stat; at: number }

export class Stats {
  private watches = new Map<string, Watch>();
  private samples: StatSample[] = [];
  private seq = 0;
  private asked = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  constructor(private readonly docker: DockerService) {}

  async read(after: number, wait: boolean): Promise<StatsAnswer> {
    this.asked = Date.now();
    this.start();
    const newer = () => { const found = this.samples.filter((sample) => sample.seq > after); return found.length ? found : undefined; };
    const samples = (await this.docker.until(newer, wait ? 10_000 : 0)) ?? [];
    this.asked = Date.now();
    return { seq: this.seq, samples };
  }

  /** The newest figures of each container, for a caller that asks once. Waits for the first ones. */
  async once(): Promise<Record<string, Stat>> {
    const have = this.samples.at(-1);
    if (have && Date.now() - have.at < 3000) return have.by;
    const running = this.docker.containers().filter((row) => row.state === "running").length;
    if (!running) return {};
    const from = this.seq;
    this.asked = Date.now();
    this.start();
    // The engine measures over a second, so the first sample may hold only some of them.
    const full = await this.docker.until(() => { const last = this.samples.at(-1); return last && last.seq > from && Object.keys(last.by).length >= running ? last : undefined; }, 5000);
    return (full ?? this.samples.at(-1))?.by ?? {};
  }

  private start(): void {
    if (this.timer) return;
    this.sync();
    this.timer = setInterval(() => this.tick(), EVERY_MS);
  }

  private tick(): void {
    if (Date.now() - this.asked > IDLE_MS) return this.stop();
    this.sync();
    const by: Record<string, Stat> = {};
    for (const [id, watch] of this.watches) if (watch.last && Date.now() - watch.at < 5000) by[id] = watch.last;
    this.samples.push({ seq: ++this.seq, at: Date.now(), by });
    if (this.samples.length > KEEP) this.samples.shift();
    this.docker.wake();
  }

  /** A stream for every running container, and none for the others. */
  private sync(): void {
    const running = new Set(this.docker.containers().filter((row) => row.state === "running").map((row) => row.id));
    for (const [id, watch] of this.watches) if (!running.has(id)) { watch.stop.abort(); this.watches.delete(id); }
    for (const id of running) {
      if (this.watches.has(id)) continue;
      const watch: Watch = { stop: new AbortController(), at: 0 };
      this.watches.set(id, watch);
      void this.follow(id, watch).catch(() => {}).finally(() => { if (this.watches.get(id) === watch) this.watches.delete(id); });
    }
  }

  private async follow(id: string, watch: Watch): Promise<void> {
    for await (const raw of this.docker.engine().lines("GET", `/containers/${id}/stats`, { query: { stream: true }, signal: watch.stop.signal })) {
      const { stat, counters } = statOf(raw, watch.before);
      // The first reading has nothing to compare with: its rates would be zero and its processor share wrong.
      if (watch.before) { watch.last = stat; watch.at = Date.now(); }
      watch.before = counters;
    }
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    for (const watch of this.watches.values()) watch.stop.abort();
    this.watches.clear();
    this.samples = [];
  }
}
