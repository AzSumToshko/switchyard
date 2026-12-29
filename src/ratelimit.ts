// How often one caller may do something costly: at most `max` times in `windowMs`, and at most
// `parallel` at once. Each caller is counted on its own, so one that asks too much does not hold
// up the others.

export class RateLimit {
  private times = new Map<string, number[]>();
  private running = new Map<string, number>();

  constructor(private max: number, private windowMs: number, private parallel = Infinity, private now: () => number = Date.now) {}

  /**
   * Counts one more for `key` and returns what to call when it is done, or undefined when the
   * caller has had its share for now. Done with `undone`, it never happened: it is taken off the
   * count of its while too (another share it also needed refused it).
   */
  take(key: string): ((undone?: boolean) => void) | undefined {
    const now = this.now();
    const recent = (this.times.get(key) ?? []).filter((at) => now - at < this.windowMs);
    const busy = this.running.get(key) ?? 0;
    if (recent.length >= this.max || busy >= this.parallel) {
      this.times.set(key, recent);
      return undefined;
    }
    recent.push(now);
    this.times.set(key, recent);
    this.running.set(key, busy + 1);
    // Callers that went quiet are forgotten, so the table stays small.
    if (this.times.size > 200) for (const [one, list] of this.times) if (!list.some((at) => now - at < this.windowMs) && !this.running.get(one)) this.times.delete(one);
    let done = false;
    return (undone = false) => {
      if (done) return;
      done = true;
      const left = (this.running.get(key) ?? 1) - 1;
      if (left > 0) this.running.set(key, left);
      else this.running.delete(key);
      if (undone) {
        const times = this.times.get(key) ?? [];
        const at = times.lastIndexOf(now);
        if (at >= 0) times.splice(at, 1);
      }
    };
  }
}

/** Who asks one of the user's own models a question: a holder of the daemon's token, or a worker by its task. */
export type Asker = "full" | { scope: string };

/**
 * The shares of questions to the user's own models (POST /custom-models/ask), which every holder of
 * the token and every worker may ask, each occupying the user's model server: everything that
 * holds the token together, and each worker on its own, a smaller share, with all the workers
 * together held to one more, so a worker that delegates cannot multiply its own. The app, proven
 * by its proof, is not counted (src/daemon.ts). Returns what to call when the question is done, or
 * undefined when the caller is over its share; a question refused by one share is not counted in
 * another.
 */
export function askShares(now: () => number = Date.now): (who: Asker) => (() => void) | undefined {
  const token = new RateLimit(40, 10 * 60_000, 3, now);
  const worker = new RateLimit(20, 10 * 60_000, 2, now);
  const workers = new RateLimit(60, 10 * 60_000, 4, now);
  return (who) => {
    if (who === "full") return token.take("token");
    const own = worker.take(who.scope);
    if (!own) return undefined;
    const all = workers.take("workers");
    if (!all) {
      own(true);
      return undefined;
    }
    return () => {
      own();
      all();
    };
  };
}
