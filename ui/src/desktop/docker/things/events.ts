// What happens in Docker as it happens. The stream is kept between visits, and what each event
// means is said in plain words.
import { useEffect } from "react";
import type { IconName } from "../../../components/icons";
import { bridge } from "../../../lib/bridge";
import { createStore } from "../../../lib/store";
import { docker, type EventRow, type EventsAnswer } from "../data";

const KEEP = 1000;
interface Stream { seq: number; /** Oldest first. */ rows: EventRow[]; loaded: boolean; error: string; /** The last event that is shown while the list stands still. */ until: number | null }
export const stream = createStore<Stream>({ seq: 0, rows: [], loaded: false, error: "", until: null });

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Follows the events while the page is on the screen. */
export function useEventFeed(): void {
  useEffect(() => {
    let over = false;
    void (async () => {
      while (!over) {
        if (document.hidden) { await pause(1000); continue; }
        const { seq, loaded } = stream.get();
        try {
          const read = await bridge.get<EventsAnswer>(`/docker/events?after=${seq}${loaded ? "&wait=1" : ""}`);
          if (over) return;
          // A service that started anew counts from one again: what was kept is of another count.
          if (read.seq < seq) { stream.set({ seq: 0, rows: [], loaded: false, until: null }); continue; }
          stream.set((state) => ({ seq: read.seq, loaded: true, error: "", rows: read.events.length ? [...state.rows, ...read.events].slice(-KEEP) : state.rows }));
        } catch (err) {
          if (over) return;
          stream.set({ error: String((err as Error)?.message ?? err) });
          await pause(3000);
        }
      }
    })();
    return () => { over = true; };
  }, []);
}

export const TYPE_ICONS: Record<EventRow["type"], IconName> = { container: "box", image: "image", volume: "disk", network: "network", builder: "hammer", daemon: "power" };
export const TYPE_WORDS: Record<EventRow["type"], string> = { container: "Container", image: "Image", volume: "Volume", network: "Network", builder: "Builder", daemon: "Engine" };

const WORDS: Record<string, string> = {
  create: "Made", destroy: "Removed", delete: "Removed", remove: "Removed", prune: "Cleaned up",
  "container.start": "Started", "container.stop": "Stopped", "container.die": "Ended", "container.kill": "Was sent a signal", "container.restart": "Restarted", "container.pause": "Paused", "container.unpause": "Goes on", "container.rename": "Renamed", "container.oom": "Ran out of memory", "container.update": "Its limits changed", "container.commit": "Made into an image", "container.exec_die": "A command in it ended", "container.export": "Saved to a file",
  "image.pull": "Fetched", "image.push": "Pushed", "image.tag": "Got a name", "image.untag": "Lost a name", "image.load": "Loaded from a file", "image.save": "Saved to a file", "image.import": "Made from a file",
  "volume.destroy": "Deleted with its data", "network.connect": "Joined by", "network.disconnect": "Left by", "builder.build": "Built an image", "daemon.reload": "Read its settings again",
};
/** A command or a program that was asked to stop ends with one of these. */
const FINE = ["code 0", "code 130", "code 143"];
/** What an event says: in words, with what goes with it, and whether something went wrong. */
export function eventWords(event: EventRow): { text: string; detail: string; bad: boolean } {
  if (event.action === "health_status") return event.detail === "unhealthy" ? { text: "Became unhealthy", detail: "", bad: true } : { text: event.detail === "healthy" ? "Healthy" : "Health checked", detail: event.detail === "healthy" ? "" : event.detail, bad: false };
  const text = WORDS[`${event.type}.${event.action}`] ?? WORDS[event.action] ?? event.action.replace(/_/g, " ").replace(/^./, (first) => first.toUpperCase());
  const bad = event.action === "oom" || (event.action === "die" && event.detail !== "" && !FINE.includes(event.detail));
  return { text, detail: event.detail.replace(/^code /, "with code "), bad };
}

/** Where a click on an event leads; undefined when the thing is gone. */
export function placeOf(event: EventRow): { type: "container" | "image" | "volume" | "network" | "build"; id: string } | undefined {
  const { containers, images, volumes, networks } = docker.get();
  if (event.type === "container") return containers.some((row) => row.id === event.id) ? { type: "container", id: event.id } : undefined;
  if (event.type === "image") { const row = images.find((entry) => entry.id === event.id || entry.tags.includes(event.id) || entry.tags.includes(event.name)); return row && { type: "image", id: row.id }; }
  if (event.type === "volume") return volumes.some((row) => row.name === event.name) ? { type: "volume", id: event.name } : undefined;
  if (event.type === "network") return networks.some((row) => row.id === event.id) ? { type: "network", id: event.id } : undefined;
  return undefined;
}

export interface Happening { event: EventRow; /** How often in a row the same was said within the minute. */ times: number }
export interface Minute { at: number; rows: Happening[]; count: number }
/** Newest first, by the minute. What repeats itself takes one line. */
export function byMinute(events: EventRow[]): Minute[] {
  const minutes: Minute[] = [];
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!;
    const at = Math.floor(event.at / 60_000) * 60_000;
    let minute = minutes.at(-1);
    if (minute?.at !== at) minutes.push((minute = { at, rows: [], count: 0 }));
    const last = minute.rows.at(-1);
    minute.count++;
    if (last && last.event.type === event.type && last.event.id === event.id && last.event.action === event.action && last.event.detail === event.detail) last.times++;
    else minute.rows.push({ event, times: 1 });
  }
  return minutes;
}
