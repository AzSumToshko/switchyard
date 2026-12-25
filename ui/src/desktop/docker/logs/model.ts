// One view of logs: the stream it reads, what the user looks for in it, and where they are in it.
// It lives beside the components, so the larger view shows the same thing at the same place, and
// a hundred new lines are one redraw.
import { useEffect, useState, useSyncExternalStore } from "react";
import { saved } from "../../../lib/storage";
import { createStore, useStore } from "../../../lib/store";
import { docker } from "../data";
import { arrange, extend, indexAmong, indexIn, indexOfPlace, stack, type Arranged, type Entry, type Layout, type Selected, type Want } from "./lay";
import { LogStream, type News } from "./stream";
import { searchFor, type LevelFilter, type Search, type Times } from "./text";

/** How lines are drawn is one choice for every log. */
export const looks = createStore<{ wrap: boolean; times: Times; brief: boolean }>({ wrap: true, times: "time", brief: true, ...saved.get("dockerLogs", {}) });
looks.subscribe(() => saved.set("dockerLogs", looks.get()));
export const useLooks = () => useStore(looks, (state) => state);

/** Containers follow each other in and out of a stack while it is brought up: one new stream for all of them. */
const SETTLE_MS = 250;
const NOTHING: Arranged = { view: [], hits: [], lines: 0, warnings: 0, errors: 0, longest: 0, slow: false, today: 0, dayEnd: Infinity };

export class LogModel {
  stream: LogStream | null = null;
  /** One that is being opened for other containers; the lines there are stay until it has its own. */
  private next: LogStream | null = null;
  private ids: string[] = [];

  query = "";
  search: Search = { find: null, problem: "" };
  level: LevelFilter = "all";
  only = false;
  container = "";
  after: Entry | null = null;

  arranged = NOTHING;
  tops: Float64Array = new Float64Array(1);
  layout: Layout = { number: 1, letters: 0, brief: false };

  following = true;
  /** The mouse is down on the lines: they stand still until it is known what it wants. */
  held = false;
  /** Following stopped because text was selected, and goes on when it is not any more. */
  private forSelection = false;
  /** The last line there was when following stopped: what is after it is new. */
  private left: Entry | null = null;
  /** Which line stays where it is on the screen while lines come and go around it. */
  anchor: { entry: Entry; y: number } | null = null;
  selected: Selected | null = null;
  /** The line that is opened, the one the keyboard is at, and the found one that was jumped to. */
  open: Entry | null = null;
  cursor: Entry | null = null;
  /** Just opened: all of it is brought into sight once it is known how high it is. */
  reveal: Entry | null = null;
  current: Entry | null = null;

  /** Set by the list: where a line is on the screen, and how many fit on it. */
  yOf: (entry: Entry) => number | null = () => null;
  high = 0;
  /** Told what is in sight, by time, whenever that changes (the strip). */
  onSight: ((from: number, to: number) => void) | null = null;

  version = 0;
  private listeners = new Set<() => void>();
  private frame = 0;
  /** The user asked for another place or for other lines: the list goes there. Otherwise nothing may move under their eyes. */
  anew = false;
  /** Everything is worked out anew, or only these lines are new. */
  private stale = true;
  private news: News = { added: 0, dropped: [] };
  private later: ReturnType<typeof setTimeout> | undefined;
  /** When it was last drawn, and how long that took. */
  private drawn = { at: 0, took: 0 };
  private settling: ReturnType<typeof setTimeout> | undefined;
  private leaveDocker = () => {};

  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => void this.listeners.delete(listener); };

  start(): void {
    this.leaveDocker = docker.subscribe(() => this.watch());
  }
  stop(): void {
    this.leaveDocker();
    clearTimeout(this.settling);
    clearTimeout(this.later);
    this.later = undefined;
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.stream?.close();
    this.next?.close();
    this.stream = this.next = null;
    this.ids = [];
  }
  private watch(): void {
    const { containers } = docker.get();
    this.stream?.watch(containers);
    this.next?.watch(containers);
  }

  /** Whose lines are shown. Those of before stay until the new ones are there. */
  show(ids: string[]): void {
    if (ids.join() === this.ids.join()) return;
    const first = !this.stream && !this.next;
    this.ids = ids;
    if (this.container && !ids.includes(this.container)) this.container = "";
    clearTimeout(this.settling);
    if (first) this.connect(); else this.settling = setTimeout(() => this.connect(), SETTLE_MS);
  }
  /** Opens the logs anew, after a failure as well. */
  connect(): void {
    this.next?.close();
    this.next = null;
    if (!this.ids.length) { this.stream?.close(); this.stream = null; this.forget(); this.after = null; this.changed(); return; }
    const made: LogStream = new LogStream(this.ids, (news) => {
      // Not with the first part of its past: what was being read may stand in a later one.
      if (made === this.next && (made.caught || made.state === "failed")) {
        this.stream?.close();
        this.stream = made;
        this.next = null;
        this.forget();
        this.after = this.left = null;
        this.changed();
      } else if (made === this.stream) { if (news) this.arrived(news); else this.happened(); }
    });
    if (this.stream?.entries.length) this.next = made; else { this.stream?.close(); this.stream = made; }
    this.watch();
    this.changed();
  }
  /** Other containers are being opened while the lines of before are still there. */
  get opening(): boolean { return this.next !== null || this.stream?.state === "opening"; }

  // ---------------- drawing ----------------

  /** Something changed: everything is worked out and drawn once, with the next picture on the screen. */
  changed(): void {
    this.anew = true;
    this.happened();
  }
  /** The same for what the user did not do: a container stopped, older lines came. */
  private happened(): void {
    this.stale = true;
    this.frame ||= requestAnimationFrame(() => { this.frame = 0; this.work(); });
  }
  /** New lines: only they are looked at. However many come, the page keeps most of its time for other things. */
  private arrived({ added, dropped }: News): void {
    this.news.added += added;
    for (const entry of dropped) this.news.dropped.push(entry);
    if (this.frame || this.later) return;
    const rest = this.drawn.at + Math.min(500, this.drawn.took * 4) - performance.now();
    this.later = setTimeout(() => { this.later = undefined; this.frame ||= requestAnimationFrame(() => { this.frame = 0; this.work(); }); }, Math.max(0, rest));
  }
  /** Only the places changed, from this shown line on: it was measured. */
  restack(from = 0): void {
    this.tops = stack(this.arranged.view, this.layout, from ? { tops: this.tops, gone: 0, same: from } : undefined);
  }
  private work(): void {
    const begun = performance.now();
    clearTimeout(this.later);
    this.later = undefined;
    const entries = this.stream?.entries ?? [];
    const want: Want = { level: this.level, find: this.search.find, only: this.only, container: this.container, after: this.after, days: looks.get().times === "time" };
    const { news } = this;
    this.news = { added: 0, dropped: [] };
    if (!this.stale && news.added + news.dropped.length < 4000 && news.added <= entries.length) {
      const before = this.arranged.view.length;
      const gone = extend(this.arranged, entries, news.added, news.dropped, want);
      this.tops = stack(this.arranged.view, this.layout, { tops: this.tops, gone, same: before - gone });
      if (this.open && gone && indexIn(this.arranged.view, this.open) < 0) this.close();
    } else {
      this.stale = false;
      this.arranged = arrange(entries, want);
      if (this.arranged.slow) this.search = { find: null, problem: "This expression takes too long on these lines." };
      if (this.open && indexIn(this.arranged.view, this.open) < 0) this.close();
      this.restack();
    }
    this.version++;
    for (const listener of [...this.listeners]) listener();
    // React draws right after this, in a microtask of its own.
    queueMicrotask(() => { this.drawn = { at: performance.now(), took: performance.now() - begun }; });
  }
  /** Lines are drawn another way: another width, wrapped or not. What was measured is forgotten. */
  setLayout(letters: number, brief: boolean): void {
    this.layout = { number: this.layout.number + 1, letters, brief };
    this.restack();
  }

  // ---------------- what is looked for ----------------

  setQuery(query: string): void {
    this.query = query;
    this.search = searchFor(query);
    this.current = null;
    this.keepSight();
    this.changed();
  }
  set(change: Partial<Pick<LogModel, "level" | "only" | "container">>): void {
    Object.assign(this, change);
    this.keepSight();
    this.changed();
  }
  get filtered(): boolean { return this.level !== "all" || this.container !== "" || (this.only && this.search.find !== null); }
  unfilter(): void {
    this.set({ level: "all", container: "", only: false });
  }
  /** Shows what was printed around a line that a filter had alone; the line stays where it is. */
  around(entry: Entry): void {
    this.pause();
    this.anchor = { entry, y: this.yOf(entry) ?? this.high / 3 };
    this.unfilter();
  }
  clear(): void {
    this.after = this.stream?.entries.at(-1) ?? null;
    this.forget();
    this.follow();
  }
  unclear(): void { this.after = null; this.changed(); }

  // ---------------- where the user is ----------------

  /** While something is looked at, a filter keeps it (or what is next to it) in sight. */
  private keepSight(): void {
    const at = this.open ?? this.current;
    const y = at && this.yOf(at);
    if (at && y !== null && y !== undefined && !this.following) this.anchor = { entry: at, y };
  }

  follow(): void {
    this.following = true;
    this.held = this.forSelection = false;
    this.left = null;
    this.changed();
  }
  pause(forSelection = false): void {
    if (!this.following) return;
    this.following = false;
    this.forSelection = forSelection;
    this.left = this.arranged.view.at(-1) ?? null;
    this.changed();
  }
  /** How many lines came since following stopped. */
  get came(): number {
    if (this.following || !this.left) return 0;
    const { view } = this.arranged;
    if (indexAmong(this.stream?.entries ?? [], this.left) < 0) return view.length;
    const at = indexOfPlace(view, this.left.i);
    return view.length - (view[at] === this.left ? at + 1 : at);
  }

  select(selected: Selected | null): void {
    const had = this.selected;
    this.selected = selected;
    if (selected) { if (this.following) this.pause(true); } else if (had && this.forSelection) this.follow();
  }

  /** Opens a line, or closes it. It stays where it is; what is under it moves. */
  toggle(entry: Entry): void {
    const y = this.yOf(entry);
    this.pause();
    // It goes on being read after the text in it was selected.
    this.forSelection = false;
    if (y !== null) this.anchor = { entry, y };
    const was = this.open;
    this.close();
    if (was !== entry) { this.open = this.reveal = entry; entry.layout = -1; }
    this.cursor = entry;
    this.changed();
  }
  shut(): void { if (this.open) this.toggle(this.open); }
  /** Its height was that of an open line: it is measured again. */
  private close(): void { if (this.open) this.open.layout = -1; this.open = null; }
  private forget(): void { this.close(); this.current = this.cursor = null; this.selected = null; }

  /** Puts a line in sight: at a third of the height, unless it can be seen already. */
  goTo(entry: Entry): void {
    this.pause();
    this.forSelection = false;
    const y = this.yOf(entry);
    this.anchor = { entry, y: y !== null && y >= 0 && y < this.high - 40 ? y : Math.round(this.high / 3) };
    this.changed();
  }
  /** The next found line, or the one before; the first time, the one nearest to what is in sight. */
  goHit(step: 1 | -1): void {
    const { hits } = this.arranged;
    if (!hits.length) return;
    const at = indexIn(hits, this.current);
    const near = () => {
      const top = this.anchor ? this.anchor.entry.i : 0;
      const inSight = hits.filter((entry) => { const y = this.yOf(entry); return y !== null && y > -20 && y < this.high; });
      if (inSight.length) return step > 0 && !this.following ? inSight[0]! : inSight.at(-1)!;
      const next = indexOfPlace(hits, top);
      return hits[step > 0 && next < hits.length ? next : Math.max(0, next - 1)]!;
    };
    this.current = at < 0 ? near() : hits[(at + step + hits.length) % hits.length]!;
    this.goTo(this.current);
  }
  /** Where a time begins. */
  goTime(at: number): void {
    const entry = this.arranged.view.find((line) => !line.note && line.at >= at) ?? this.arranged.view.at(-1);
    if (!entry) return;
    this.pause();
    this.forSelection = false;
    this.anchor = { entry, y: 8 };
    this.changed();
  }
  goStart(): void {
    const entry = this.arranged.view[0];
    if (!entry) return;
    this.pause();
    this.forSelection = false;
    this.anchor = { entry, y: 1e6 };
    this.changed();
  }
  /** Moves the keyboard's line. */
  step(by: number): void {
    const { view } = this.arranged;
    if (!view.length) return;
    let at = indexIn(view, this.cursor);
    // The first press begins at the newest line, or at the first one in sight.
    if (at < 0) at = this.following ? view.length : Math.max(0, indexOfPlace(view, this.anchor?.entry.i ?? 0) - 1);
    do at += by; while (view[at]?.note);
    const entry = view[at];
    if (!entry) return;
    this.cursor = entry;
    const y = this.yOf(entry);
    this.pause();
    this.forSelection = false;
    if (y === null || y < 0 || y > this.high - 40) this.anchor = { entry, y: by < 0 ? 8 : this.high - 48 };
    this.changed();
  }
}

/** A view of these containers' logs for as long as the component is there. */
export function useLogModel(ids: string[]): LogModel {
  const [model] = useState(() => new LogModel());
  useEffect(() => { model.start(); return () => model.stop(); }, [model]);
  const key = ids.join();
  // The list is a new array each time; whose logs they are is what counts.
  useEffect(() => { model.show(key ? key.split(",") : []); }, [model, key]);
  useEffect(() => looks.subscribe(() => model.changed()), [model]);
  return model;
}
/** Redraws the component when anything of the view changed. */
export const useVersion = (model: LogModel): number => useSyncExternalStore(model.subscribe, () => model.version);
