// What Docker takes on the disk and what may go: the last measuring, what is ticked, how far a
// cleaning is, and which things each kind of cleaning takes, by name.
import { useEffect } from "react";
import { bridge } from "../../../lib/bridge";
import { createStore } from "../../../lib/store";
import type { ContainerRow, DiskPlan, DiskView, ImageRow, NetworkRow, PruneRequest, VolumeRow } from "../data";

export type Part = "images" | "volumes" | "cache" | "containers";
/** cacheAll and volumes and unused each take in what the smaller one beside them takes. */
export interface Ticks { containers: boolean; dangling: boolean; unused: boolean; cache: boolean; cacheAll: boolean; networks: boolean; anonymous: boolean; volumes: boolean }
/** What is ticked to begin with is what nobody misses. Volumes never are: they are data. */
export const FIRST: Ticks = { containers: false, dangling: true, unused: false, cache: true, cacheAll: false, networks: false, anonymous: false, volumes: false };

interface DiskState {
  view: DiskView | null;
  error: string;
  ticks: Ticks;
  step: "choose" | "review" | "work" | "done";
  /** The job that cleans, and how the disk was when it began. */
  job: string;
  before: DiskView | null;
}
/** Kept between visits: a cleaning goes on while another page is open. */
export const disk = createStore<DiskState>({ view: null, error: "", ticks: FIRST, step: "choose", job: "", before: null });
export const tick = (change: Partial<Ticks>): void => disk.set((state) => ({ ticks: { ...state.ticks, ...change } }));

let round = 0;
/** Reads what is known at once, and then waits for the figures when Docker is still adding them up. */
export async function measure(fresh = false): Promise<void> {
  const mine = ++round;
  try {
    let view = await bridge.get<DiskView>("/docker/disk");
    if (mine !== round) return;
    // Known counts with no sizes would take the place of sizes that are a minute old.
    disk.set((state) => ({ view: view.at || !state.view?.at ? view : { ...state.view, measuring: view.measuring }, error: "" }));
    while (view.measuring || fresh) {
      fresh = false;
      view = await bridge.get<DiskView>("/docker/disk?fresh=1");
      if (mine !== round) return;
      disk.set((state) => ({ view: view.at || !state.view?.at ? view : { ...state.view, measuring: view.measuring } }));
    }
  } catch (err) {
    if (mine === round) disk.set((state) => ({ error: String((err as Error)?.message ?? err), view: state.view && { ...state.view, measuring: false } }));
  }
}
export function useDisk(): void { useEffect(() => { void measure(); return () => { round++; }; }, []); }

/**
 * Whether Docker has added it up. Until then the figures are worked out from the lists, and they
 * are wrong in the direction that matters: images share layers, and each of them counts its own,
 * so they look larger, and look to free more, than they do. Containers and the cache are not known.
 */
export const isMeasured = (view: DiskView): boolean => view.at > 0;

/** What each kind takes as things are ticked: with the stopped containers gone, what only they used can go too. */
export const planFor = (view: DiskView, ticks: Ticks): DiskPlan => (ticks.containers && view.afterContainers ? { ...view.afterContainers, containers: view.plan.containers } : view.plan);

export interface Chosen { size: number; by: Record<Part, number>; count: number }
/** How much goes with what is ticked, in all and of each part. */
export function chosen(view: DiskView, ticks: Ticks): Chosen {
  const plan = planFor(view, ticks);
  const none = { count: 0, size: 0 };
  const [images, volumes, containers] = [ticks.unused ? plan.unused : ticks.dangling ? plan.dangling : none, ticks.volumes ? plan.volumes : ticks.anonymous ? plan.anonymous : none, ticks.containers ? plan.containers : none];
  const cache = !ticks.cache ? none : ticks.cacheAll && view.cacheAll ? view.cacheAll : plan.cache;
  return { size: images.size + volumes.size + containers.size + cache.size, by: { images: images.size, volumes: volumes.size, containers: containers.size, cache: cache.size }, count: images.count + volumes.count + containers.count + cache.count + (ticks.networks ? plan.networks.count : 0) };
}
/** What is ticked without the kinds that have nothing in them: only what is shown before a cleaning is asked for. */
export function worth(view: DiskView, ticks: Ticks): Ticks {
  const plan = planFor(view, ticks);
  const on = (id: Exclude<keyof Ticks, "cache" | "cacheAll">) => ticks[id] && plan[id].count > 0;
  const cache = ticks.cache && (ticks.cacheAll && view.cacheAll ? view.cacheAll : plan.cache).count > 0;
  return { containers: on("containers"), dangling: on("dangling"), unused: on("unused"), cache, cacheAll: cache && ticks.cacheAll, networks: on("networks"), anonymous: on("anonymous"), volumes: on("volumes") };
}
export const contents = (view: DiskView): number => view.images.size + view.volumes.size + view.containers.size + view.cache.size;

export function request(ticks: Ticks): PruneRequest {
  return {
    ...(ticks.containers ? { containers: true } : {}), ...(ticks.unused ? { images: "unused" as const } : ticks.dangling ? { images: "dangling" as const } : {}), ...(ticks.networks ? { networks: true } : {}),
    ...(ticks.volumes ? { volumes: "all" as const } : ticks.anonymous ? { volumes: "anonymous" as const } : {}), ...(ticks.cache ? { cache: ticks.cacheAll ? "all" as const : "unused" as const } : {}),
  };
}

// ---------------- by name ----------------

const isOn = (row: ContainerRow) => ["running", "paused", "restarting"].includes(row.state);
/** "alpine" and "docker.io/library/alpine:latest" are one name. As the daemon reads it (src/docker/disk.ts, fullName). */
function whole(image: string): string {
  const [named = "", digest] = image.split("@");
  const tagged = named.lastIndexOf(":") > named.lastIndexOf("/") ? named : digest ? named : `${named}:latest`;
  const first = tagged.split("/")[0]!;
  const full = !tagged.includes("/") ? `docker.io/library/${tagged}` : /[.:]|^localhost$/.test(first) ? tagged : `docker.io/${tagged}`;
  return `${full.replace(/^index\.docker\.io\//, "docker.io/")}${digest ? `@${digest}` : ""}`;
}

export interface Going { containers: ContainerRow[]; images: ImageRow[]; volumes: VolumeRow[]; networks: NetworkRow[] }
/**
 * What goes with what is ticked, by the rules the daemon counts by (src/docker/disk.ts, planOf):
 * the page lists it from what it knows now, so the names are seen before anything is taken away.
 */
export function going(ticks: Ticks, lists: { containers: ContainerRow[]; images: ImageRow[]; volumes: VolumeRow[]; networks: NetworkRow[] }): Going {
  const left = ticks.containers ? lists.containers.filter(isOn) : lists.containers;
  const names = new Set(left.flatMap(({ image }) => { const full = whole(image); return [full, ...(/:[\w.-]+@/.test(full) ? [full.split("@")[0]!] : [])]; }));
  const used = new Set(left.map((row) => row.imageId));
  const byId = new Set(left.filter(({ image, imageId }) => imageId.startsWith(`sha256:${image.replace(/^sha256:/, "")}`) || image.endsWith(`@${imageId}`)).map((row) => row.imageId));
  const held = new Set(left.flatMap((row) => row.mounts.filter((mount) => mount.type === "volume").map((mount) => mount.name)));
  const joined = new Set(left.filter(isOn).flatMap((row) => row.networks));
  return {
    containers: ticks.containers ? lists.containers.filter((row) => !isOn(row)) : [],
    images: !ticks.unused && !ticks.dangling ? [] : lists.images.filter(({ id, tags, digests }) => {
      const real = digests.filter((digest) => !digest.startsWith("<none>"));
      if (!tags.length && !real.length) return !used.has(id);
      return ticks.unused && !byId.has(id) && ![...tags, ...(tags.length ? [] : real)].some((name) => names.has(whole(name)));
    }),
    volumes: !ticks.volumes && !ticks.anonymous ? [] : lists.volumes.filter((row) => !held.has(row.name) && row.driver === "local" && (ticks.volumes || row.labels.some((label) => label.name === "com.docker.volume.anonymous"))),
    networks: ticks.networks ? lists.networks.filter((row) => !row.builtin && !joined.has(row.name)) : [],
  };
}
