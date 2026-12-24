// What the user has chosen on the map, and what the map keeps between redraws and between visits.
// The page is unmounted when another one is opened, so everything that must still be there on the
// way back lives here, at module level, as the old interface kept it in a global.
import { bridge } from "../../lib/bridge";
import { saved } from "../../lib/storage";
import { createStore, useStore } from "../../lib/store";
import type { LiveAgent } from "../../lib/types";
import { setView } from "../navigate";
import { loadSessionReports } from "../tasks/session-reports";
import { app } from "../state";
import { MAP_RANGES, type MapDigest, type MapNode, type MapRange, type MapSchedule, type ShownProject } from "./model";

export interface MapView {
  query: string;
  /** The kind of agent the map is narrowed to; empty for any. */
  agent: string;
  /** "working", "needs", or empty for all. */
  only: string;
  /** The key of the only project shown; empty for all. */
  focus: string;
  range: MapRange;
  /** 0 = fit the window by itself, across and down; anything else is a zoom the user chose. */
  zoom: number;
  collapsed: ReadonlySet<string>;
  order: string[];
  /** The id of the selected card. */
  selected: string | null;
  /** The day's summary and the schedules, fetched now and then. */
  digest: MapDigest | null;
  schedules: MapSchedule[];
  /** A card to scroll to and focus once it is drawn. `n` makes asking twice for the same one count. */
  reveal: { id: string; n: number } | null;
}

// What was chosen last time.
const savedRange = saved.get<string>("mapRange", "now");
export const mapView = createStore<MapView>({
  query: "", agent: "", only: "", focus: "",
  range: MAP_RANGES.find(([id]) => id === savedRange)?.[0] ?? "now",
  zoom: Number(saved.get<unknown>("mapZoom", 0)) || 0,
  collapsed: new Set(saved.get<string[]>("mapCollapsed", [])),
  order: saved.get<string[]>("mapOrder", []),
  selected: null,
  digest: null, schedules: [],
  reveal: null,
});

/** Reads part of the map's choices and redraws when it changes. */
export const useMapView = <R,>(select: (view: MapView) => R): R => useStore(mapView, select);

/** The folder that stands on top of a project's agents. */
export interface HubEntry { hub: true; project: ShownProject }

/**
 * What the map last drew, for the event handlers and the actions that need to look something up:
 * the cards by their key and their elements, the projects in the order shown, and the size it
 * was drawn at. The page writes it as it draws.
 */
export const drawn = {
  projects: [] as ShownProject[],
  byKey: new Map<string, MapNode | HubEntry>(),
  els: new Map<string, HTMLElement>(),
  /** The cards that have been on the map: one that was not fades in. */
  known: new Set<string>(),
  /** The order the cards first appeared in, which is the order they keep in the page. */
  rank: new Map<string, number>(),
  nextRank: 0,
  /** The last request to show a card that was carried out. */
  revealed: 0,
  scale: undefined as number | undefined,
  /** The size that fits the window, and what it was worked out for (fitScale in MapPage.tsx). */
  fit: null as { key: string; scale: number } | null,
  /** How far the surface was scrolled when the page was left. */
  scroll: { left: 0, top: 0 },
  /** The follow-up being written in the panel, and for which card. */
  draft: { key: "", text: "" },
};

export function saveMapChoices(): void {
  const view = mapView.get();
  saved.set("mapCollapsed", [...view.collapsed]);
  saved.set("mapOrder", view.order);
  saved.set("mapRange", view.range);
  saved.set("mapZoom", view.zoom);
}

let revealCount = 0;

/** Selects a card (null lets go of it). With `reveal` the card is scrolled to and focused. */
export function selectOnMap(id: string | null, reveal = false): void {
  // A follow-up that was being written belongs to the card it was written for.
  if (drawn.draft.key !== id) drawn.draft = { key: "", text: "" };
  mapView.set({ selected: id, ...(reveal && id ? { reveal: { id, n: ++revealCount } } : {}) });
}

let extrasAt = 0;

/** The day's summary and the schedules change slowly; they are fetched now and then, not with every state. */
export function loadMapExtras(force = false): void {
  // Reports of outside sessions come more often: one is made shortly after a turn ends.
  loadSessionReports(force);
  if (!force && Date.now() - extrasAt < 60_000) return;
  extrasAt = Date.now();
  void Promise.all([
    bridge.get<MapDigest | null>("/digest").catch(() => mapView.get().digest),
    bridge.get<MapSchedule[]>("/schedules").catch(() => mapView.get().schedules),
  ]).then(([digest, schedules]) => {
    mapView.set({ digest, schedules: Array.isArray(schedules) ? schedules : [] });
  });
}

/** Details of an agent Switchyard did not start. Kept for the places that still open one by name: it selects it on the map. */
export function openLiveAgent(agent: LiveAgent | null | undefined): void {
  if (!agent) return;
  if (app.get().view !== "map") setView("map");
  selectOnMap(agent.id, true);
}
