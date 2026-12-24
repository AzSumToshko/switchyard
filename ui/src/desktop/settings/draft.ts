// What the Settings page edits: a working copy of the config and the projects, what was loaded
// (to count how many settings differ from it), and what the sections need from the page.
import { createContext, useContext } from "react";
import { valueAt } from "../../lib/settings";
import type { Config, SettingsEntry, SettingsView, SettingValue, SettingView, StorageView } from "../../lib/types";

/** A project's profile, as GET /projects lists it (src/projects.ts). */
export interface Project { path: string; name: string; notes: string; check: string; agent: string; isolate: boolean; preview: string }

/** GET /doctor: what the daemon found on this computer. */
export interface Doctor {
  version: string;
  port: number;
  home: string;
  configError: string | null;
  zed: { installed: boolean; configured: boolean; current?: boolean; snippet: string; settingsPath?: string };
  git: boolean;
  processGuard?: string;
  readUsage?: boolean;
  remote?: { url?: string; reason?: string; tailscale?: boolean; paired?: number };
  agents: { id: string; label: string; enabled: boolean; ok: boolean; detail: string }[];
  usage: { provider: string; status: string; note?: string; fetchedAt?: number }[];
  /** The user's own model servers, as the last check found them. A service older than this window does not say. */
  customModels?: { id: string; label: string; enabled: boolean; base_url: string; model: string; state: "ok" | "down" | "unknown"; checkedAt: number | null; latencyMs: number | null; error: string | null }[];
}

export interface Settings { config: Config; projects: Project[] }

export interface SettingsPageContext {
  /** The working copy. Never changed in place: go through `edit`. */
  draft: Settings;
  /** What the daemon sent. A section drawn from it shows what is in force, whatever has been switched since. */
  loaded: Settings;
  doctor: Doctor | null;
  /** Every plain setting by name (GET /settings): what it is called, what it may be, its default. Null from a service older than this window. */
  catalogue: SettingsView | null;
  /** The last changes, newest first, and how much room Switchyard's files take. Null while neither has answered. */
  history: SettingsEntry[] | null;
  storage: StorageView | null;
  /** Changes the working copy: the function gets a copy of its own to change as the old code changed the config. */
  edit(change: (draft: Settings) => void): void;
  /** Reads everything again and draws the page from it, keeping the scroll position. Unsaved changes are dropped. */
  reload(): void;
  /** Puts settings back to their defaults in the working copy, and draws the page anew so that every field shows it. */
  reset(keys: string[]): void;
}

/** One setting as the working copy has it: its description, the value now, and whether it differs from a new installation's. */
export function settingIn(context: Pick<SettingsPageContext, "catalogue" | "draft">, key: string): (SettingView & { changed: boolean }) | null {
  const setting = context.catalogue?.settings.find((one) => one.key === key);
  if (!setting) return null;
  const value = (valueAt(context.draft.config, key) as SettingValue | undefined) ?? setting.default;
  return { ...setting, value, changed: countChanges(value, setting.default) > 0 };
}

export const SettingsContext = createContext<SettingsPageContext | null>(null);

export function useSettings(): SettingsPageContext {
  const context = useContext(SettingsContext);
  if (!context) throw new Error("A settings section was drawn outside the Settings page.");
  return context;
}

const plain = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** How many settings differ between two copies of them. A list counts once, however many of its entries changed. */
export function countChanges(before: unknown, after: unknown): number {
  if (!plain(before) || !plain(after)) {
    // A setting that is absent and one that is switched off or empty are the same setting.
    const empty = (value: unknown) => value == null || value === "" || (Array.isArray(value) && !value.length) || (plain(value) && !Object.keys(value).length);
    return (empty(before) && empty(after)) || JSON.stringify(before) === JSON.stringify(after) ? 0 : 1;
  }
  let count = 0;
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) count += countChanges(before[key], after[key]);
  return count;
}
