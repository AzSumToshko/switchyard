// What the Docker page knows: the daemon's reading of Docker (src/docker), kept fresh by asking
// with "tell me when something changed", the figures of running containers, and what the user has
// open. It stays between visits, so the page shows the last reading at once and is where it was.
import { useEffect } from "react";
import type { ContainerRow, DockerState, EngineView, ImageRow, JobRow, NetworkRow, StackRow, StatePart, Stat, StatsAnswer, VolumeRow } from "../../../../src/docker/types";
import { bridge } from "../../lib/bridge";
import { saved } from "../../lib/storage";
import { createStore, useStore } from "../../lib/store";
import { windowHidden } from "../../lib/visible";

export type * from "../../../../src/docker/types";

export type ViewName = "containers" | "stacks" | "logs" | "images" | "volumes" | "networks" | "builds" | "disk" | "events";
/** What the inspector beside a list shows. */
export type OpenType = "container" | "image" | "volume" | "network" | "build";

export interface DockerUi {
  /** False until the daemon has answered once. */
  loaded: boolean;
  /** Why it could not be read; empty when it can. What was read before stays on the page. */
  error: string;
  readAt: number;
  revs: Partial<Record<StatePart, number>>;
  engine: EngineView | null;
  containers: ContainerRow[];
  stacks: StackRow[];
  images: ImageRow[];
  volumes: VolumeRow[];
  networks: NetworkRow[];
  jobs: JobRow[];

  view: ViewName;
  /** What is typed in each page's search. */
  query: Partial<Record<ViewName, string>>;
  filter: Partial<Record<ViewName, string>>;
  /** What is open in the inspector, by page. */
  open: Partial<Record<ViewName, { type: OpenType; id: string }>>;
  /** The inspector's part that is shown, by kind of thing. */
  tab: Partial<Record<OpenType | "stack", string>>;
  /** Ticked rows, by page. */
  picked: Partial<Record<ViewName, string[]>>;
  /** Stacks folded in the containers list. */
  folded: string[];
  /** The stack that is open on the Stacks page. */
  stack: string;
}

const remembered = saved.get<{ view?: ViewName; filter?: DockerUi["filter"]; folded?: string[]; stack?: string; tab?: DockerUi["tab"] }>("docker", {});

export const docker = createStore<DockerUi>({
  loaded: false, error: "", readAt: 0, revs: {}, engine: null, containers: [], stacks: [], images: [], volumes: [], networks: [], jobs: [],
  view: remembered.view ?? "containers", query: {}, filter: remembered.filter ?? {}, open: {}, tab: remembered.tab ?? {}, picked: {}, folded: remembered.folded ?? [], stack: remembered.stack ?? "",
});
export const useDocker = <R,>(select: (state: DockerUi) => R): R => useStore(docker, select);

docker.subscribe(() => {
  const { view, filter, folded, stack, tab } = docker.get();
  saved.set("docker", { view, filter, folded, stack, tab });
});

// ---------------- where the user is ----------------

/** Changes one page's entry in a field that is kept by page. */
const put = <K extends "query" | "filter" | "open" | "picked">(field: K, view: ViewName, value: DockerUi[K][ViewName]) => docker.set((state) => ({ [field]: { ...state[field], [view]: value } }) as Partial<DockerUi>);
export const setQuery = (view: ViewName, value: string) => put("query", view, value);
export const setFilter = (view: ViewName, value: string) => put("filter", view, value);
export const setPicked = (view: ViewName, value: string[]) => put("picked", view, value);
export const setTab = (type: OpenType | "stack", id: string) => docker.set((state) => ({ tab: { ...state.tab, [type]: id } }));
export const openRow = (view: ViewName, type: OpenType, id: string, tab?: string) => { put("open", view, { type, id }); if (tab) setTab(type, tab); };
export const closeRow = (view: ViewName) => put("open", view, undefined);
export const showView = (view: ViewName) => docker.set({ view });

/** Goes to a thing from anywhere: a container named in a stack, a volume named in a container. */
export function goTo(type: OpenType | "stack", id: string, tab?: string): void {
  if (type === "stack") { docker.set({ view: "stacks", stack: id }); if (tab) setTab("stack", tab); return; }
  const view: ViewName = type === "container" ? "containers" : type === "image" ? "images" : type === "volume" ? "volumes" : type === "network" ? "networks" : "builds";
  // A filter that hides it would open the inspector beside a list it is not in.
  setQuery(view, "");
  if (type === "container" && docker.get().containers.find((row) => row.id === id)?.state !== "running") setFilter(view, "all");
  if (type === "image" || type === "volume" || type === "network" || type === "build") setFilter(view, "all");
  docker.set({ view });
  openRow(view, type, id, tab);
}

/** From outside the page: "container:<name or id>", "stack:<name>", "images"… (navigate.ts). */
export function openDocker(target: string): void {
  const [kind = "", ...rest] = target.split(":");
  const id = rest.join(":");
  if (["containers", "stacks", "logs", "images", "volumes", "networks", "builds", "disk", "events"].includes(kind)) return showView(kind as ViewName);
  if (kind === "stack" && id) return goTo("stack", id);
  if (kind === "container" && id) {
    const find = () => docker.get().containers.find((row) => row.name === id || row.id.startsWith(id));
    const row = find();
    if (row) return goTo("container", row.id);
    // Asked for before the page has read anything: opened when it is there.
    showView("containers");
    const stop = docker.subscribe(() => { const found = find(); if (found) { stop(); goTo("container", found.id); } });
    setTimeout(stop, 15_000);
  }
}

// ---------------- following Docker ----------------

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Each visit starts a new round; an earlier one that still waits for its answer sees that it is over. */
let round = 0;

async function follow(mine: number): Promise<void> {
  let failures = 0;
  while (mine === round) {
    // Nobody sees a hidden window: it is brought up to date when it is shown again.
    if (windowHidden()) { await pause(1000); continue; }
    const { revs, loaded } = docker.get();
    const have = Object.entries(revs).map(([part, rev]) => `${part}:${rev}`).join(",");
    try {
      const { revs: next, ...parts } = await bridge.get<DockerState>(`/docker/state?${loaded && !failures ? "wait=1&" : ""}have=${have}`);
      if (mine !== round) return;
      failures = 0;
      docker.set({ ...parts, revs: next, loaded: true, error: "", readAt: Date.now() });
    } catch (err) {
      if (mine !== round) return;
      failures++;
      docker.set({ error: String((err as Error)?.message ?? err) });
      await pause(Math.min(10_000, 800 * failures));
    }
  }
}

/** Reads again at once, everything. */
export const refreshAll = (): void => { docker.set({ revs: {} }); start(); };
function start(): void { void follow(++round); }

/** Follows Docker while the page is on the screen. */
export function useDockerFeed(): void {
  useEffect(() => {
    start();
    return () => { round++; };
  }, []);
}

// ---------------- figures ----------------

const KEEP = 120;
export interface Point extends Stat { at: number }
interface StatsState { seq: number; /** By container, oldest first, at most two minutes. */ of: Record<string, Point[]> }
export const stats = createStore<StatsState>({ seq: 0, of: {} });
const NONE: Point[] = [];
/** One container's last two minutes. Redraws only what shows this container. */
export const useHistory = (id: string): Point[] => useStore(stats, (state) => state.of[id] ?? NONE);
export const useStat = (id: string): Point | undefined => useStore(stats, (state) => state.of[id]?.at(-1));

function takeStats(answer: StatsAnswer): void {
  if (!answer.samples.length) return;
  const of = { ...stats.get().of };
  const running = new Set(Object.keys(answer.samples.at(-1)!.by));
  for (const sample of answer.samples) for (const [id, stat] of Object.entries(sample.by)) of[id] = [...(of[id] ?? []), { ...stat, at: sample.at }].slice(-KEEP);
  for (const id of Object.keys(of)) if (!running.has(id)) delete of[id];
  stats.set({ seq: answer.seq, of });
}

let statRound = 0;
/** Follows what running containers use while `on`: the engine measures only while somebody looks. */
export function useStatsFeed(on: boolean): void {
  useEffect(() => {
    if (!on) return;
    const mine = ++statRound;
    void (async () => {
      while (mine === statRound) {
        if (windowHidden()) { await pause(1000); continue; }
        try {
          const answer = await bridge.get<StatsAnswer>(`/docker/stats?wait=1&after=${stats.get().seq}`);
          if (mine !== statRound) return;
          // The daemon counts from one again after a rest: what was kept is of another count.
          if (answer.seq < stats.get().seq) stats.set({ seq: 0, of: {} });
          takeStats(answer);
          if (!answer.samples.length) await pause(500);
        } catch {
          await pause(3000);
        }
      }
    })();
    return () => { statRound++; };
  }, [on]);
}
