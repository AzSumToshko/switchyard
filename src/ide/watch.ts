// What changes in the open folders, told to the editor as it happens: an agent writes a file,
// git moves to another branch, a build makes a folder. The editor asks "what is new since
// number N" and is answered at once, or as soon as something is.
import { watch, type FSWatcher } from "node:fs";
import { EXCLUDED } from "./files";

export interface IdeEvent {
  seq: number;
  /**
   * "fs": files changed. "git": the repository's own state did (a commit, a branch, the index).
   * "roots": the open folders changed. "show": an agent asks the editor to show the user a file.
   */
  type: "fs" | "git" | "roots" | "show";
  root?: string;
  /** For "show": the file, the line to go to, whether to show its changes, who asks and when. */
  show?: { path: string; line?: number; changes?: boolean; from: string; taskId?: string; at: number };
  /** Changed paths with "/" between folders, relative to `root`. Missing when too many changed at once: look at everything again. */
  paths?: string[];
}

const KEEP = 400;
const MAX_PATHS = 300;
const SETTLE_MS = 120;

export class Watcher {
  private watchers = new Map<string, FSWatcher>();
  private pending = new Map<string, { paths: Set<string>; git: boolean; timer?: ReturnType<typeof setTimeout> }>();
  private events: IdeEvent[] = [];
  private seq = 0;
  private waiting = new Set<() => void>();
  /** Told about every batch, for services that keep something in step with the files (the file finder). */
  onChange: (root: string) => void = () => {};

  /** Watches exactly `roots`: new ones are started, ones no longer open are stopped. */
  sync(roots: string[]): void {
    for (const [root, watcher] of this.watchers) {
      if (roots.includes(root)) continue;
      watcher.close();
      this.watchers.delete(root);
    }
    for (const root of roots) {
      if (this.watchers.has(root)) continue;
      try {
        const watcher = watch(root, { recursive: true }, (_event, file) => this.saw(root, typeof file === "string" ? file : ""));
        // A folder that is deleted while open ends its watcher; that is not a fault of the daemon's.
        watcher.on("error", () => {
          watcher.close();
          this.watchers.delete(root);
        });
        this.watchers.set(root, watcher);
      } catch {
        // The folder cannot be watched (gone, or no permission). The editor still works; it just does not see changes by itself.
      }
    }
    this.push({ type: "roots" });
  }

  private saw(root: string, file: string): void {
    const rel = file.split("\\").join("/");
    const parts = rel.split("/");
    const batch = this.pending.get(root) ?? { paths: new Set<string>(), git: false };
    this.pending.set(root, batch);
    if (parts[0] === ".git") {
      // Git's own files: only what says the repository's state moved is of interest, not every object written.
      if (/^\.git\/(HEAD|index|MERGE_HEAD|REBASE_HEAD|ORIG_HEAD|refs\/|packed-refs)/.test(rel) && !rel.endsWith(".lock")) batch.git = true;
      else if (!batch.timer) return;
    } else if (parts.some((part) => EXCLUDED.has(part))) {
      return;
    } else if (rel) {
      batch.paths.add(rel);
    }
    // Writes come in bursts (a save is several events, a checkout thousands): one event per burst.
    clearTimeout(batch.timer);
    batch.timer = setTimeout(() => this.flush(root), SETTLE_MS);
  }

  private flush(root: string): void {
    const batch = this.pending.get(root);
    if (!batch) return;
    this.pending.delete(root);
    if (batch.paths.size) {
      this.push({ type: "fs", root, ...(batch.paths.size > MAX_PATHS ? {} : { paths: [...batch.paths] }) });
      this.onChange(root);
    }
    if (batch.git) this.push({ type: "git", root });
  }

  /** When the editor last asked for news. An editor that is open asks again within seconds. */
  private askedAt = 0;
  /** Whether an editor is there to hear an event. */
  heard(): boolean {
    return Date.now() - this.askedAt < 45_000;
  }

  /** Tells the editor something that did not come from the files themselves. */
  announce(event: Omit<IdeEvent, "seq">): void {
    this.push(event);
  }

  private push(event: Omit<IdeEvent, "seq">): void {
    this.events.push({ seq: ++this.seq, ...event });
    if (this.events.length > KEEP) this.events.splice(0, this.events.length - KEEP);
    for (const wake of this.waiting) wake();
    this.waiting.clear();
  }

  /**
   * Events after number `after`, waiting up to `waitMs` for the first one. `reset` is set when
   * the caller is too far behind (or the daemon restarted) to be told what it missed.
   */
  async since(after: number, waitMs: number): Promise<{ next: number; events: IdeEvent[]; reset?: true }> {
    this.askedAt = Date.now();
    if (after > this.seq || (this.events.length && after < this.events[0]!.seq - 1)) return { next: this.seq, events: [], reset: true };
    if (after === this.seq && waitMs > 0) {
      await new Promise<void>((done) => {
        const wake = () => {
          clearTimeout(timer);
          done();
        };
        const timer = setTimeout(() => {
          this.waiting.delete(wake);
          done();
        }, waitMs);
        this.waiting.add(wake);
      });
    }
    return { next: this.seq, events: this.events.filter((event) => event.seq > after) };
  }

  stop(): void {
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
    for (const batch of this.pending.values()) clearTimeout(batch.timer);
    this.pending.clear();
    for (const wake of this.waiting) wake();
    this.waiting.clear();
  }
}
