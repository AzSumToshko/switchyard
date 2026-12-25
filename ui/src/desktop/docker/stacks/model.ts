// A stack as its page shows it: what its compose file says of each service, put together with the
// containers there are now. And what the page remembers of each stack while the window is open.
import { useEffect, useMemo } from "react";
import { bridge } from "../../../lib/bridge";
import { formatAgo } from "../../../lib/format";
import { saved } from "../../../lib/storage";
import { createStore, useStore } from "../../../lib/store";
import { stats, useDocker, type ContainerRow, type JobRow, type PortRow, type StackGraph, type StackGraphService, type StackRow } from "../data";
import { plural, stateText } from "../format";
import type { When } from "./topology";

// ---------------- what is remembered ----------------

interface StacksUi {
  /** How each stack is put together, as last read. */
  graphs: Record<string, StackGraph>;
  /** The chosen service of each stack, on the topology. */
  service: Record<string, string>;
  /** How large each topology is drawn: 0 makes all of it fit. Without one it fits too, but stays large enough to be read. */
  zoom: Record<string, number>;
  /** Whether networks are drawn; null as long as nobody chose: then where there is more than one. */
  networks: boolean | null;
  /** Compose files with changes that are not saved, by stack. */
  unsaved: Record<string, string[]>;
  /** Raised when a file was saved, so what is worked out from it is read again. */
  written: number;
  /** Jobs whose end has been read and put away. */
  seen: string[];
}
export const stacksUi = createStore<StacksUi>({ graphs: {}, service: {}, zoom: {}, networks: saved.get<boolean | null>("dockerNetworks", null), unsaved: {}, written: 0, seen: [] });
export const useStacks = <R,>(select: (state: StacksUi) => R): R => useStore(stacksUi, select);
export const chooseService = (stack: string, service: string): void => stacksUi.set((state) => ({ service: { ...state.service, [stack]: service } }));
export const setZoom = (stack: string, zoom: number): void => stacksUi.set((state) => ({ zoom: { ...state.zoom, [stack]: zoom } }));
export const showNetworks = (on: boolean): void => { stacksUi.set({ networks: on }); saved.set("dockerNetworks", on); };

// ---------------- services ----------------

export interface Service {
  name: string;
  image: string;
  build: boolean;
  /** How many containers its file asks for. */
  wanted: number;
  profiles: string[];
  needs: { id: string; when: When }[];
  networks: string[];
  volumes: StackGraphService["volumes"];
  binds: StackGraphService["binds"];
  ports: PortRow[];
  rows: ContainerRow[];
  /** Its containers are there and its file no longer names it. */
  orphan: boolean;
  /** Something waits for it to end well, or it was only asked for once and did: having ended is what it is for. */
  once: boolean;
}

/** Each port once: Docker names the same one for IPv4 and for IPv6. */
const portsOnce = (ports: PortRow[]): PortRow[] => ports.filter((port, index) => ports.findIndex((other) => other.host === port.host && other.container === port.container && other.proto === port.proto) === index);

export function servicesOf(stack: StackRow, graph: StackGraph | undefined, containers: ContainerRow[]): Service[] {
  const by = new Map(containers.map((row) => [row.id, row]));
  const found = new Map<string, Service>();
  for (const one of graph?.services ?? []) found.set(one.name, { name: one.name, image: one.image, build: one.build, wanted: one.replicas, profiles: one.profiles, needs: one.dependsOn.map((need) => ({ id: need.service, when: need.condition })), networks: one.networks, volumes: one.volumes, binds: one.binds, ports: one.ports, rows: [], orphan: false, once: false });
  for (const one of stack.services) {
    const rows = one.containers.map((id) => by.get(id)).filter((row): row is ContainerRow => Boolean(row)).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    const have = found.get(one.name);
    // The ports there really are; the file may leave their choice to Docker.
    const live = rows.flatMap((row) => row.ports).filter((port) => port.host !== null);
    if (have) { have.rows = rows; if (live.length) have.ports = live; if (!have.image) have.image = one.image; continue; }
    const mounts = rows[0]?.mounts ?? [];
    found.set(one.name, {
      name: one.name, image: one.image, build: false, wanted: Math.max(1, rows.length), profiles: [], needs: one.dependsOn.map((need) => ({ id: need.service, when: need.condition })), networks: one.networks,
      volumes: mounts.filter((mount) => mount.type === "volume").map((mount) => ({ name: mount.name, target: mount.target, writable: mount.writable })), binds: mounts.filter((mount) => mount.type === "bind").map((mount) => ({ source: mount.source, target: mount.target, writable: mount.writable })),
      ports: one.ports, rows, orphan: graph?.from === "file" && rows.length > 0, once: false,
    });
  }
  const list = [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
  const waited = new Set(list.flatMap((one) => one.needs.filter((need) => need.when === "completed").map((need) => need.id)));
  for (const one of list) { one.once = waited.has(one.name) || (one.profiles.length > 0 && one.rows.length > 0 && one.rows.every((row) => row.state === "exited" && row.exitCode === 0)); one.ports = portsOnce(one.ports); }
  return list;
}

/** none: it has no container. finished: it ran once and ended well, as it should. */
export type ServiceState = "none" | "busy" | "running" | "partial" | "paused" | "restarting" | "finished" | "stopped" | "failed" | "created";
const isUp = (row: ContainerRow): boolean => row.state === "running";
export function stateOf(service: Service): ServiceState {
  const { rows } = service;
  if (!rows.length) return "none";
  if (rows.some((row) => row.doing)) return "busy";
  if (rows.some((row) => row.state === "restarting")) return "restarting";
  if (rows.every(isUp)) return "running";
  if (rows.some(isUp)) return "partial";
  if (rows.some((row) => row.state === "paused")) return "paused";
  if (rows.some((row) => row.state === "dead" || (row.state === "exited" && row.problem))) return "failed";
  if (rows.every((row) => row.state === "created")) return "created";
  return service.once && rows.every((row) => row.exitCode === 0) ? "finished" : "stopped";
}
export function serviceWords(service: Service, now = Date.now()): string {
  const state = stateOf(service);
  const [first] = service.rows;
  if (!first) return service.profiles.length ? `Only with the profile ${service.profiles.join(" or ")}` : "Not made yet";
  if (state === "partial") return `${service.rows.filter(isUp).length} of ${service.rows.length} running`;
  if (state === "finished") return first.finishedAt ? `Finished ${formatAgo(first.finishedAt, now)}` : "Finished";
  // Several that do the same are said as the one that has most to say.
  return stateText(service.rows.find((row) => row.doing) ?? service.rows.find((row) => row.problem) ?? first, now);
}
export const troubled = (service: Service): ContainerRow | undefined => service.rows.find((row) => row.problem);

/** Whether what a service waits for has come about. */
export function met(need: Service | undefined, when: When): boolean {
  if (!need?.rows.length) return false;
  if (when === "completed") return need.rows.every((row) => row.state === "exited" && row.exitCode === 0);
  if (when === "healthy") return need.rows.every((row) => row.state === "running" && row.health === "healthy");
  return need.rows.every((row) => row.startedAt !== null && (row.state === "running" || (row.state === "exited" && row.exitCode === 0)));
}
/** Which of its needs a service that is not up yet still waits for. */
export const waitsFor = (service: Service, by: ReadonlyMap<string, Service>): Service["needs"] => (service.rows.some(isUp) ? [] : service.needs.filter((need) => !met(by.get(need.id), need.when)));

/** What a stack is called by its networks and volumes: "shop_backend" is "backend" on its own page. */
export const shortName = (stack: string, full: string): string => (full.startsWith(`${stack}_`) ? full.slice(stack.length + 1) : /^[0-9a-f]{64}$/.test(full) ? "unnamed" : full);

export function useServices(stack: StackRow): { graph: StackGraph | undefined; services: Service[] } {
  const graph = useGraph(stack);
  const containers = useDocker((state) => state.containers);
  return { graph, services: useMemo(() => servicesOf(stack, graph, containers), [stack, graph, containers]) };
}

/** Reads how a stack is put together: when it is shown, when its file was saved, and after something was done to it. */
function useGraph(stack: StackRow): StackGraph | undefined {
  const { name } = stack;
  const graph = useStacks((state) => state.graphs[name]);
  const written = useStacks((state) => state.written);
  const busy = Boolean(stack.job);
  const down = stack.state === "down";
  useEffect(() => {
    if (busy && stacksUi.get().graphs[name]) return;
    let over = false;
    // Docker's own command works it out, so going through the list with the arrow keys does not ask for each.
    const timer = setTimeout(() => void bridge.get<StackGraph>(`/docker/stacks/graph?name=${encodeURIComponent(name)}`).then((read) => { if (!over) stacksUi.set((state) => ({ graphs: { ...state.graphs, [name]: read } })); }).catch(() => { /* what the containers say of it stays */ }), stacksUi.get().graphs[name] ? 250 : 80);
    return () => { over = true; clearTimeout(timer); };
  }, [name, busy, down, written, stack.fileMissing]);
  return graph;
}

/** What some containers use together, once a second. Null when none of them runs. */
export function useUse(rows: ContainerRow[]): { cpu: number; memory: number } | null {
  const ids = rows.filter(isUp).map((row) => row.id);
  const [cpu, memory] = useStore(stats, (state) => {
    let [percent, bytes, seen] = [0, 0, false];
    for (const id of ids) { const last = state.of[id]?.at(-1); if (last) { percent += last.cpu; bytes += last.mem; seen = true; } }
    return seen ? [Math.round(percent * 10) / 10, Math.round(bytes / 1_048_576) * 1_048_576] : [-1, 0];
  }) as [number, number];
  return cpu < 0 ? null : { cpu, memory };
}

/** Whether the name of a container's image has gone to a newer one since the container was made. */
export function outdated(rows: ContainerRow[], images: { id: string; tags: string[] }[]): boolean {
  return rows.some((row) => { const tag = /:[^/]+$/.test(row.image) ? row.image : `${row.image}:latest`; const image = images.find((one) => one.tags.includes(tag)); return Boolean(image && row.imageId && image.id !== row.imageId); });
}

// ---------------- the stack ----------------

export const hasTrouble = (stack: StackRow): boolean => stack.problems > 0;
export const isLive = (stack: StackRow): boolean => stack.state === "running" || stack.state === "partial" || Boolean(stack.job);
export const STATE_WORDS: Record<StackRow["state"], string> = { running: "Running", partial: "Partly running", stopped: "Stopped", down: "Down" };

/** "2 of 3 running". Of a whole one, what is not running has ended well: a migration, a seed. */
export function countWords(stack: StackRow): string {
  if (stack.state === "down") return stack.services.length ? `Down, ${plural(stack.services.length, "service")}` : "Down";
  if (stack.state === "running" && stack.running < stack.total) return `${stack.running} running, ${stack.total - stack.running} ended`;
  if (stack.state === "stopped") return `${plural(stack.total, "container")} stopped`;
  return stack.running === stack.total ? `${stack.running} running` : `${stack.running} of ${stack.total} running`;
}

export const jobOf = (jobs: JobRow[], stack: string): JobRow | undefined => jobs.find((job) => job.target?.type === "stack" && job.target.id === stack);
/**
 * The services a running job brings up, so that who waits for whom is worth showing; none when it
 * does something else. A job on some of them names those ("Restart api of shop"), and the others
 * wait for nothing. One that is only started on request is not waited for with the rest.
 */
export function comingUp(job: JobRow | undefined, stack: string, services: Service[]): Set<string> {
  if (job?.state !== "running" || /^(Stop|Take down|Fetch|Build)\b/.test(job.title)) return new Set();
  const some = job.title.includes(` of ${stack}`) ? ` ${job.title.split(` of ${stack}`)[0]!.replace(/,/g, " ")} ` : "";
  return new Set(services.filter((one) => (some ? some.includes(` ${one.name} `) : one.rows.length > 0 || !one.profiles.length)).map((one) => one.name));
}
