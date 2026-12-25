// Sizes, rates and names as the Docker page writes them.
import { formatAgo } from "../../lib/format";
import type { ContainerRow, ImageRow, PortRow } from "./data";

/** Decimal, as docker counts: "92.2 GB". */
export function bytes(size: number | null | undefined): string {
  if (size === null || size === undefined || !Number.isFinite(size)) return "–";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let at = 0;
  let value = Math.max(0, size);
  while (value >= 999.5 && at < units.length - 1) { value /= 1000; at++; }
  return `${at === 0 || value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[at]}`;
}
/** Memory, counted as limits are given and as Windows counts: a limit of 512m is "512 MB". */
export function memory(size: number): string {
  const mb = Math.max(0, size) / 1_048_576;
  return mb >= 1000 ? `${(mb / 1024).toFixed(1)} GB` : `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}
export const rate = (perSecond: number): string => `${bytes(perSecond)}/s`;
export const cpu = (percent: number): string => `${percent >= 100 ? Math.round(percent) : percent.toFixed(1)}%`;
export const shortId = (id: string): string => id.replace(/^sha256:/, "").slice(0, 12);
export const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;

/** How long it has been in the state it is in: "6d 3h", "12m". */
export function span(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return `${Math.floor(Math.max(0, ms) / 1000)}s`;
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  const days = Math.floor(hours / 24);
  return days < 14 ? `${days}d ${hours % 24}h` : `${days}d`;
}

/** What a container is doing, in words. */
export function stateText(row: ContainerRow, now = Date.now()): string {
  if (row.doing) return ({ start: "Starting", stop: "Stopping", restart: "Restarting", pause: "Pausing", unpause: "Resuming", kill: "Ending", remove: "Removing" } as const)[row.doing];
  if (row.state === "running" && row.problem) return row.problem;
  if (row.state === "running") return row.startedAt ? `Up ${span(now - row.startedAt)}` : "Running";
  if (row.state === "exited") return row.problem || `Stopped${row.finishedAt ? ` ${formatAgo(row.finishedAt, now)}` : ""}`;
  return ({ paused: "Paused", restarting: "Keeps restarting", created: "Never started", dead: "Dead", removing: "Being removed" } as const)[row.state];
}

export const imageName = (row: ImageRow): string => row.tags[0] ?? row.digests[0]?.split("@")[0] ?? "Untagged";
/** Where a published port is opened from this computer; undefined for one that is not published over TCP. */
export const portUrl = (port: PortRow): string | undefined => (port.host && port.proto === "tcp" ? `${port.container === 443 || port.host === 443 ? "https" : "http"}://${!port.ip || port.ip === "0.0.0.0" || port.ip.includes(":") ? "localhost" : port.ip}:${port.host}` : undefined);
/** An image's name without its registry's address, for a narrow column. */
export const shortImage = (image: string): string => (/^sha256:/.test(image) ? shortId(image) : image.replace(/^[^/]+\.[^/]+\//, ""));
