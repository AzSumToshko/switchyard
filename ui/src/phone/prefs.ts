// How this phone shows the page: light or dark, the size of the text, motion, the clock, the tab it
// opens on and how often it asks the computer. Kept on this phone, not in the computer's settings;
// every change takes effect at once. The desktop's own are in lib/prefs.ts.
import { setClock } from "../lib/format";
import { saved } from "../lib/storage";
import { createStore, useStore } from "../lib/store";
import type { PhoneState } from "./api";
import type { Draft, Tab } from "./state";

export const THEMES = ["system", "light", "dark"] as const;
export const SIZES = ["small", "normal", "large", "largest"] as const;
export const TABS = ["now", "map", "new", "usage", "more"] as const satisfies readonly Tab[];
/**
 * Seconds between two readings of the computer's state while the page is looked at. "auto": every
 * 8 s while the Android app's live connection is up (the computer tells it at once of anything
 * that needs the user), every 4 s otherwise.
 */
export const REFRESH = ["auto", 4, 10, 30] as const;
/** The seconds "auto" stands for now. */
export const autoRefresh = (connected: boolean): number => (connected ? 8 : 4);

export interface PhonePrefs {
  theme: (typeof THEMES)[number];
  size: (typeof SIZES)[number];
  rows: "comfortable" | "compact";
  motion: "system" | "off";
  clock: "system" | "24" | "12";
  start: Tab;
  refresh: (typeof REFRESH)[number];
}
export const DEFAULTS: PhonePrefs = { theme: "system", size: "normal", rows: "comfortable", motion: "system", clock: "system", start: "now", refresh: "auto" };

const KEY = "phonePrefs";

/** What is remembered, with anything it should not be put back to the default. */
export function cleanPhonePrefs(input: unknown): PhonePrefs {
  const given = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const one = <T,>(value: unknown, allowed: readonly T[], fallback: T): T => (allowed.includes(value as T) ? (value as T) : fallback);
  return {
    theme: one(given.theme, THEMES, DEFAULTS.theme),
    size: one(given.size, SIZES, DEFAULTS.size),
    rows: one(given.rows, ["comfortable", "compact"] as const, DEFAULTS.rows),
    motion: one(given.motion, ["system", "off"] as const, DEFAULTS.motion),
    clock: one(given.clock, ["system", "24", "12"] as const, DEFAULTS.clock),
    start: one<Tab>(given.start, TABS, DEFAULTS.start),
    // 4 was the default before "auto" was: a phone that never chose gets the new default.
    refresh: given.refresh === 4 && given.poll !== 2 ? DEFAULTS.refresh : one(given.refresh, REFRESH, DEFAULTS.refresh),
  };
}

export const phonePrefs = createStore<PhonePrefs>(cleanPhonePrefs(saved.get<unknown>(KEY, null)));
export const usePhonePrefs = (): PhonePrefs => useStore(phonePrefs, (state) => state);

// The colour the browser gives its own bars, as index.html has it for each scheme.
const BARS = { light: "#f4f4f5", dark: "#0e0e10" };

function put(): void {
  const { theme, size, rows, motion, clock } = phonePrefs.get();
  const root = document.documentElement;
  Object.assign(root.dataset, { theme, size, rows, motion });
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) meta.content = BARS[theme === "system" ? (meta.media.includes("dark") ? "dark" : "light") : theme];
  setClock(clock);
}

export function setPhonePrefs(change: Partial<PhonePrefs>): void {
  phonePrefs.set(change);
  // poll: 2 marks a record written since "auto" came, so a refresh of 4 in it was chosen.
  saved.set(KEY, { ...phonePrefs.get(), poll: 2 });
  put();
}

/** Puts the preferences on the page. Called before it draws anything. */
export const startPhonePrefs = (): void => put();

/** Where the switches of a new task stand, as chosen under Settings, New tasks. The review goes to the first agent there is besides the one chosen. */
export function taskDefaults(state: PhoneState): Partial<Draft> {
  const defaults = state.defaults;
  if (!defaults) return {};
  const others = state.agents.filter((agent) => agent.available);
  return {
    isolate: defaults.isolate === "last" ? saved.get("isolate", false) : defaults.isolate === "on",
    capture: defaults.capture,
    rounds: defaults.rounds,
    after: defaults.review && others.length > 1 ? `review:${others.at(-1)!.id}` : "",
  };
}
