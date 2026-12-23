// What Jarvis is doing, moment by moment, for the picture of Jarvis in the app
// (ui/src/components/jarvis-avatar). Jarvis.state says where it is; this adds what that one word
// leaves out: when the name was heard, what is being said and how loud, an action being carried
// out and how it ended, and when something last went wrong.
//
// Nothing here is recorded: it is the current moment only, and it is forgotten with the daemon.
// The interface imports the types from this file, so it must not import anything of the daemon's.

/** Something being said. */
export interface Speech {
  text: string;
  at: number;
  /** When the sound itself began; null while the voice is still being made. */
  playAt: number | null;
  /** How loud it is, one digit (0 to 9) for every stepMs from playAt. Null when the voice cannot tell. */
  levels: string | null;
  stepMs: number;
}

/** Something Jarvis did, or is doing, through the daemon: starting a task, stopping one, sleep. */
export interface Deed {
  kind: string;
  at: number;
  /** Null while it is still going on. */
  endedAt: number | null;
  ok: boolean;
}

export interface JarvisSignals {
  /** The daemon's clock when this was read; every other time here is on the same clock. */
  now: number;
  /** When the state or the listening mode last changed. */
  changedAt: number;
  wokeAt: number | null;
  speech: Speech | null;
  deed: Deed | null;
  failedAt: number | null;
}

type Call<R> = (method: "GET" | "POST", path: string, body?: unknown) => Promise<R>;

/** The longest wait for news in one request. Shorter than the 30 seconds the app gives a call. */
const WAIT_MS = 20_000;

export class Signals {
  /** Goes up with every change; a reader that names the one it has seen is answered at the next. */
  rev = 1;
  private changedAt = Date.now();
  private wokeAt: number | null = null;
  private speech: Speech | null = null;
  private deed: Deed | null = null;
  private failedAt: number | null = null;
  private waiting = new Set<() => void>();

  read(): JarvisSignals {
    return { now: Date.now(), changedAt: this.changedAt, wokeAt: this.wokeAt, speech: this.speech, deed: this.deed, failedAt: this.failedAt };
  }

  /** Something about Jarvis changed: whoever waits for news is answered. */
  touch(): void {
    this.rev++;
    this.changedAt = Date.now();
    const waiting = [...this.waiting];
    this.waiting.clear();
    for (const answer of waiting) answer();
  }

  /** Resolves at the next change after `seen`, or after a while without one. */
  changed(seen: number, ms = WAIT_MS): Promise<void> {
    // A number this daemon never gave out is from one that ran before it: that reader is out of date.
    if (seen !== this.rev) return Promise.resolve();
    return new Promise((resolve) => {
      const answer = () => {
        clearTimeout(timer);
        this.waiting.delete(answer);
        resolve();
      };
      const timer = setTimeout(answer, ms);
      this.waiting.add(answer);
    });
  }

  woke(): void {
    this.wokeAt = Date.now();
  }

  speaking(text: string): void {
    this.speech = { text, at: Date.now(), playAt: null, levels: null, stepMs: 50 };
  }

  /** The sound begins now, this loud. */
  loudness(levels: string, stepMs: number): void {
    if (this.speech) this.speech = { ...this.speech, playAt: Date.now(), levels, stepMs };
  }

  silent(): void {
    this.speech = null;
  }

  failed(): void {
    this.failedAt = Date.now();
  }

  /**
   * The daemon's API as Jarvis's actions call it, noting when an action starts something and how
   * it ends. Reading is not doing: only a POST counts.
   */
  watch<R extends { status: number }>(kind: string, call: Call<R>): Call<R> {
    return async (method, path, body) => {
      if (method !== "POST") return call(method, path, body);
      this.deed = { kind, at: Date.now(), endedAt: null, ok: false };
      this.touch();
      let ok = false;
      try {
        const answer = await call(method, path, body);
        ok = answer.status < 400;
        return answer;
      } finally {
        this.deed = { ...this.deed, endedAt: Date.now(), ok };
        this.touch();
      }
    };
  }
}
