// What changes in the open folders, told to the editor as it happens: an agent writes a file,
// git moves to another branch, a build makes a folder. The editor asks "what is new since
// number N" and is answered at once, or as soon as something is.
import { lstatSync, readdirSync, type FSWatcher } from "node:fs";
import { join } from "node:path";
import { watchFolder } from "../files";
import { EXCLUDED, SAVE_TEMP } from "./files";

export interface IdeEvent {
  seq: number;
  /**
   * "fs": files changed. "git": the repository's own state did (a commit, a branch, the index).
   * "roots": the open folders changed.
   */
  type: "fs" | "git" | "roots";
  root?: string;
  /** Changed paths with "/" between folders, relative to `root`. Missing when too many changed at once: look at everything again. */
  paths?: string[];
}

/** An agent asks the editor to show the user a file: the file, the line to go to, whether to show its changes, who asks and when. */
export interface ShowRequest { path: string; line?: number; changes?: boolean; from: string; taskId?: string; at: number }

/** What the editor is told when it asks for news. */
export interface IdeNews {
  next: number;
  events: IdeEvent[];
  reset?: true;
  /** Files agents asked to show that no editor has taken yet. Each is given out once. */
  shows?: ShowRequest[];
}

const KEEP = 400;
/**
 * A request to show a file waits this long for an editor to take it, and at most this many wait.
 * They are kept apart from the other events, which a busy folder can push out of the list before
 * the page that shows the file has loaded.
 */
const SHOW_WAITS_MS = 10 * 60_000;
const MAX_SHOWS = 20;
const MAX_PATHS = 300;
const SETTLE_MS = 120;
/** A folder's files written this recently count as written when only the folder was named. */
const FRESH_MS = 3_000;
/** The most entries of one folder looked at for that. */
const MAX_LOOKED = 2_000;

export class Watcher {
  private watchers = new Map<string, FSWatcher>();
  private pending = new Map<string, { paths: Set<string>; git: boolean; timer?: ReturnType<typeof setTimeout> }>();
  private events: IdeEvent[] = [];
  private shows: ShowRequest[] = [];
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
        // A folder that is deleted or renamed while open ends its watcher; that is not a fault of
        // the daemon's. The editor is told to look at the whole folder again, and finds it gone.
        const watcher = watchFolder(root, { recursive: true }, (_event, file) => this.saw(root, file), () => {
          if (this.watchers.get(root) !== watcher) return;
          this.watchers.delete(root);
          clearTimeout(this.pending.get(root)?.timer);
          this.pending.delete(root);
          this.push({ type: "fs", root });
          this.onChange(root);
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
    } else if (parts.some((part) => EXCLUDED.has(part)) || SAVE_TEMP.test(parts.at(-1) ?? "")) {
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
    // Bun 1.3.14 on Windows often names only the folder when a file in it is written for the first
    // time in a while ("css", never "css/a.css"; 9 of 20 measured): the editor then neither read the
    // open file again nor showed a new one. A folder named with nothing in it named is looked into.
    for (const rel of [...batch.paths]) {
      if (batch.paths.size > MAX_PATHS) break;
      if ([...batch.paths].some((one) => one.startsWith(`${rel}/`))) continue;
      for (const file of this.written(root, rel)) batch.paths.add(file);
    }
    if (batch.paths.size) {
      this.push({ type: "fs", root, ...(batch.paths.size > MAX_PATHS ? {} : { paths: [...batch.paths] }) });
      this.onChange(root);
    }
    if (batch.git) this.push({ type: "git", root });
  }

  /** The files directly in folder `rel` written in the last FRESH_MS; none when `rel` is not a folder (a link is not followed). */
  private written(root: string, rel: string): string[] {
    const folder = join(root, ...rel.split("/"));
    try {
      if (!lstatSync(folder).isDirectory()) return [];
      const since = Date.now() - FRESH_MS;
      const found: string[] = [];
      for (const entry of readdirSync(folder, { withFileTypes: true }).slice(0, MAX_LOOKED)) {
        if (!entry.isFile() || EXCLUDED.has(entry.name) || SAVE_TEMP.test(entry.name)) continue;
        const stat = lstatSync(join(folder, entry.name), { throwIfNoEntry: false });
        if (stat && stat.mtimeMs >= since) found.push(`${rel}/${entry.name}`);
      }
      return found;
    } catch {
      return [];
    }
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

  /** Asks the editor to show a file. It waits until an editor takes it (see `since`). */
  show(request: ShowRequest): void {
    this.shows = [...this.shows, request].slice(-MAX_SHOWS);
    for (const wake of this.waiting) wake();
    this.waiting.clear();
  }

  /** The requests to show a file that are still fresh, given out once: the next editor to ask does not see them again. */
  private takeShows(): { shows?: ShowRequest[] } {
    const fresh = this.shows.filter((show) => Date.now() - show.at < SHOW_WAITS_MS);
    this.shows = [];
    return fresh.length ? { shows: fresh } : {};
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
  async since(after: number, waitMs: number): Promise<IdeNews> {
    this.askedAt = Date.now();
    if (after > this.seq || (this.events.length && after < this.events[0]!.seq - 1)) return { next: this.seq, events: [], reset: true, ...this.takeShows() };
    if (after === this.seq && waitMs > 0 && !this.shows.length) {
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
    return { next: this.seq, events: this.events.filter((event) => event.seq > after), ...this.takeShows() };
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
