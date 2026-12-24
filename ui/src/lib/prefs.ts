// How this window looks and starts: the size of everything, how close rows stand, the accent
// colour, motion, the clock, the page it opens on and what the sidebar lists. Kept on this
// computer's screen side (lib/storage.ts), not in the daemon's config: it is about the window,
// takes effect at once, and every open window follows it.
import { bridge } from "./bridge";
import { setClock } from "./format";
import { saved } from "./storage";
import { createStore, useStore } from "./store";

export const ACCENTS = ["theme", "blue", "teal", "green", "amber", "orange", "red", "pink", "violet"] as const;
export type Accent = (typeof ACCENTS)[number];
export const SCALES = [80, 90, 100, 110, 125, 150] as const;

export interface Prefs {
  /** How large everything in the main window is drawn, in percent. */
  scale: number;
  density: "comfortable" | "compact";
  accent: Accent;
  motion: "system" | "off";
  clock: "system" | "24" | "12";
  /** The page the window opens on, by its id; "last" for the one it was left on. */
  start: string;
  /** Pages left out of the sidebar, by id. */
  hidden: string[];
  sideAgents: boolean;
  sideLimits: boolean;
  sideBudget: boolean;
}
export const DEFAULT_PREFS: Prefs = { scale: 100, density: "comfortable", accent: "theme", motion: "system", clock: "system", start: "tasks", hidden: [], sideAgents: true, sideLimits: true, sideBudget: true };

const KEY = "prefs";

/** What is remembered, or was brought in from a file, with anything it should not be put back to the default. */
export function cleanPrefs(input: unknown): Prefs {
  const given = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const one = <T,>(value: unknown, allowed: readonly T[], fallback: T): T => (allowed.includes(value as T) ? (value as T) : fallback);
  const on = (value: unknown, fallback: boolean) => (typeof value === "boolean" ? value : fallback);
  return {
    scale: one(given.scale, SCALES as readonly number[], 100),
    density: one(given.density, ["comfortable", "compact"] as const, "comfortable"),
    accent: one(given.accent, ACCENTS, "theme"),
    motion: one(given.motion, ["system", "off"] as const, "system"),
    clock: one(given.clock, ["system", "24", "12"] as const, "system"),
    start: typeof given.start === "string" && /^[a-z]{1,20}$/.test(given.start) ? given.start : "tasks",
    hidden: Array.isArray(given.hidden) ? given.hidden.filter((id): id is string => typeof id === "string" && /^[a-z]{1,20}$/.test(id) && id !== "settings").slice(0, 30) : [],
    sideAgents: on(given.sideAgents, true), sideLimits: on(given.sideLimits, true), sideBudget: on(given.sideBudget, true),
  };
}

export const prefs = createStore<Prefs>(cleanPrefs(saved.get<unknown>(KEY, null)));
export const usePrefs = <R,>(select: (state: Prefs) => R): R => useStore(prefs, select);

function putPrefs(): void {
  const { accent, density, motion, clock } = prefs.get();
  const root = document.documentElement;
  root.dataset.accent = accent;
  root.dataset.density = density;
  root.dataset.motion = motion;
  setClock(clock);
}

export function setPrefs(change: Partial<Prefs>): void {
  prefs.set(change);
  saved.set(KEY, prefs.get());
}

/** Puts the preferences on the page and keeps them there, as they are changed here or in another window. Called before a window draws anything. */
export function startPrefs(options: { /** The main window: it is also drawn at the size that was chosen. */ main?: boolean } = {}): void {
  putPrefs();
  let scale = 100;
  // The web view's own zoom, as a browser's: menus and editors keep measuring in the same pixels they draw in.
  const zoom = () => { if (options.main && prefs.get().scale !== scale) { scale = prefs.get().scale; void bridge.invoke("window_zoom", { percent: scale }).catch(() => {}); } };
  zoom();
  prefs.subscribe(() => { putPrefs(); zoom(); });
  window.addEventListener("storage", (event) => { if (event.key === KEY) prefs.set(cleanPrefs(saved.get<unknown>(KEY, null))); });
}
