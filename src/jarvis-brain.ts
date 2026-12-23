// Jarvis's brain, kept open between commands.
//
// Starting Claude Code takes longer than its answer to a short command does. So one process is
// started ahead of time and given one command after another (`--input-format stream-json`).
//
// Such a process remembers the commands it was given, and Jarvis promises to remember a
// conversation for five minutes only. So it is replaced once its first command is that old, by a
// fresh one that knows nothing. When it does not answer, for whatever reason, the caller asks
// Claude the slow way (askClaude in src/jarvis.ts): the worst that can happen is the old speed.

/** One running Claude Code that takes commands on stdin; its lines go to the callback it was started with. */
export interface BrainProcess {
  write(line: string): void;
  kill(): void;
  exited: Promise<number>;
}

export type BrainStarter = (model: string, onLine: (line: string) => void) => BrainProcess;

export interface KeptBrainOptions {
  /** How long after its first command a process is replaced: the length of a conversation. */
  conversationMs: number;
  /** How long one that was never asked anything stays before it is replaced (sign-ins and updates go stale). */
  unusedMs: number;
  /** How long an answer may take before the caller goes the slow way. */
  answerMs: number;
}

interface Kept {
  model: string;
  process: BrainProcess;
  firstAskedAt?: number;
  waiting?: { done: (result: any) => void; fail: (err: Error) => void };
  retire?: ReturnType<typeof setTimeout>;
  /** Its time came while it was answering. */
  overdue?: boolean;
}

export class KeptBrain {
  private kept: Kept | undefined;
  private readonly opts: KeptBrainOptions;
  /** Processes started so far, for the tests. */
  started = 0;

  constructor(private readonly start: BrainStarter, opts: Partial<KeptBrainOptions> = {}) {
    this.opts = { conversationMs: 5 * 60_000, unusedMs: 6 * 3_600_000, answerMs: 20_000, ...opts };
  }

  /** Has a process ready for this model, so the next command does not wait for one to start. Never throws. */
  warm(model: string): void {
    try {
      this.ready(model);
    } catch {
      // Claude Code is missing: the slow way says so when a command comes
    }
  }

  /** Asks, and returns Claude Code's result message. Fails when the process does; it is then gone. */
  async ask(prompt: string, model: string): Promise<any> {
    const kept = this.ready(model);
    if (kept.waiting) throw new Error("It is still answering.");
    if (kept.firstAskedAt === undefined) {
      kept.firstAskedAt = Date.now();
      this.retireIn(kept, this.opts.conversationMs);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<any>((done, fail) => {
        kept.waiting = { done, fail };
        timer = setTimeout(() => fail(new Error("Claude took too long.")), this.opts.answerMs);
        kept.process.write(JSON.stringify({ type: "user", message: { role: "user", content: prompt } }));
      });
    } catch (err) {
      // One that failed, or may still answer the last command, is not asked the next one.
      this.drop(kept);
      throw err;
    } finally {
      clearTimeout(timer);
      kept.waiting = undefined;
      if (kept.overdue) this.replace(kept);
    }
  }

  /** Ends the process: Jarvis was muted or turned off, or the daemon stops. */
  close(): void {
    if (this.kept) this.drop(this.kept);
  }

  get running(): boolean {
    return this.kept !== undefined;
  }

  private ready(model: string): Kept {
    const now = this.kept;
    const old = now?.firstAskedAt !== undefined && Date.now() - now.firstAskedAt >= this.opts.conversationMs;
    if (now && now.model === model && !old) return now;
    if (now) this.drop(now);
    const kept: Kept = { model, process: undefined as unknown as BrainProcess };
    kept.process = this.start(model, (line) => this.line(kept, line));
    this.started++;
    this.kept = kept;
    this.retireIn(kept, this.opts.unusedMs);
    void kept.process.exited.then(() => {
      kept.waiting?.fail(new Error("Claude Code ended."));
      this.drop(kept);
    });
    return kept;
  }

  private line(kept: Kept, line: string): void {
    let message: any;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message?.type === "result") kept.waiting?.done(message);
  }

  private retireIn(kept: Kept, ms: number): void {
    clearTimeout(kept.retire);
    kept.retire = setTimeout(() => {
      if (kept.waiting) kept.overdue = true;
      else this.replace(kept);
    }, ms);
    kept.retire.unref?.();
  }

  private replace(kept: Kept): void {
    if (this.kept !== kept) return;
    this.drop(kept);
    this.warm(kept.model);
  }

  private drop(kept: Kept): void {
    clearTimeout(kept.retire);
    if (this.kept === kept) this.kept = undefined;
    kept.process.kill();
  }
}
