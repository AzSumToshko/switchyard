// The settings as they were before each of the last changes, so a change can be taken back: a copy
// of config.toml beside a line on who changed what. Kept in the state folder, readable by the user
// alone like the config itself (the copies hold the notification token, as it does).
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_PATH, HOME } from "./config";
import { readJson, writeJson, writeText } from "./store";
import { existsSync, rmSync } from "./files";

const DIR = join(HOME, "settings-history");
const INDEX = join(DIR, "index.json");
const KEEP = 30;
/** Changes by the same hand within this time are one entry: a phone sends each switch on its own. */
const TOGETHER_MS = 60_000;

export interface SettingsEntry {
  id: string;
  at: number;
  /** "This computer", or the phone's name. */
  by: string;
  /** What was changed, a line each. */
  changes: string[];
}

export const settingsHistory = (): SettingsEntry[] => {
  const list = readJson<SettingsEntry[]>(INDEX, [], () => {});
  return Array.isArray(list) ? list.filter((entry) => /^[a-z0-9]{6,20}$/.test(entry?.id) && Array.isArray(entry.changes)) : [];
};

const fileOf = (id: string) => join(DIR, `${id}.toml`);

/** Keeps the config file as it is now, before a change is written over it. Never gets in the way of the change. */
export function keepBefore(before: string, by: string, changes: string[], now = Date.now()): void {
  if (!changes.length) return;
  try {
    if (!existsSync(DIR)) mkdirSync(DIR, { recursive: true });
    const list = settingsHistory();
    const last = list[0];
    if (last && last.by === by && now - last.at < TOGETHER_MS && last.changes.length < 20) {
      // The copy that is there is from before the first of them, which is where taking it back leads.
      list[0] = { ...last, at: now, changes: [...last.changes, ...changes].slice(0, 40) };
    } else {
      const id = `${now.toString(36)}${Math.random().toString(36).slice(2, 6).padEnd(4, "0")}`;
      writeText(fileOf(id), before, 0o600);
      list.unshift({ id, at: now, by, changes: changes.slice(0, 40) });
    }
    for (const old of list.splice(KEEP)) rmSync(fileOf(old.id), { force: true });
    writeJson(INDEX, list, { mode: 0o600 });
  } catch (err) {
    console.error("the settings from before the change could not be kept:", err);
  }
}

/** The config file as it was before that change. */
export function configBefore(id: string): string {
  const entry = settingsHistory().find((one) => one.id === id);
  if (!entry || !existsSync(fileOf(entry.id))) throw new Error("Those settings are no longer kept.");
  return readFileSync(fileOf(entry.id), "utf8");
}

export const configText = (): string => {
  try { return readFileSync(CONFIG_PATH, "utf8"); } catch { return ""; }
};
/** Writes a config file as it was. The caller reads it back and checks it. */
export const putConfigText = (text: string): void => { writeText(CONFIG_PATH, text); };
