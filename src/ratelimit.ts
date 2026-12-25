// How often one caller may do something costly: at most `max` times in `windowMs`, and at most
// `parallel` at once. Each caller is counted on its own, so one that asks too much does not hold
// up the others.

export class RateLimit {
  private times = new Map<string, number[]>();
  private running = new Map<string, number>();

  constructor(private max: number, private windowMs: number, private parallel = Infinity, private now: () => number = Date.now) {}

  /**
   * Counts one more for `key` and returns what to call when it is done, or undefined when the
   * caller has had its share for now.
   */
  take(key: string): (() => void) | undefined {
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
    return () => {
      if (done) return;
      done = true;
      const left = (this.running.get(key) ?? 1) - 1;
      if (left > 0) this.running.set(key, left);
      else this.running.delete(key);
    };
  }
}
