// Working with settings by name, as the desktop's Settings and the phone's both do: reading one out
// of the config by its path, saying its value in words, finding settings by what was typed, and
// putting a change of one's own over what somebody else changed meanwhile. No DOM and no React here.
import type { Setting, SettingValue, SettingView } from "../../../src/settings";

const plain = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
export const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** The value a path names ("budget.enabled"), or undefined when nothing is there. */
export function valueAt(from: unknown, key: string): unknown {
  let at: unknown = from;
  for (const part of key.split(".")) {
    if (!plain(at) || !Object.hasOwn(at, part)) return undefined;
    at = at[part];
  }
  return at;
}

/** Puts a value at a path of `into`, which is changed. Paths come from the daemon's list of settings, never from a text field. */
export function putAt(into: object, key: string, value: unknown): void {
  const path = key.split(".");
  if (path.some((part) => part === "__proto__" || part === "constructor" || part === "prototype")) return;
  const last = path.pop()!;
  let at = into as Record<string, unknown>;
  for (const part of path) {
    if (!plain(at[part])) at[part] = {};
    at = at[part] as Record<string, unknown>;
  }
  // An agent's option with no value is one the agent decides itself: it is not written down at all.
  if (path.at(-1) === "options" && value === "") delete at[last]; else at[last] = value;
}

/** A setting's value as it is said in a sentence or a list. */
export function showValue(setting: Pick<Setting, "type" | "choices" | "unit" | "zero">, value: SettingValue | undefined): string {
  if (typeof value === "boolean") return value ? "On" : "Off";
  if (setting.choices) return setting.choices.find((choice) => choice.value === value)?.label ?? (value ? String(value) : "Not set");
  if (value === undefined || value === "" || (Array.isArray(value) && !value.length)) return setting.type === "words" ? "None" : "Not set";
  if (value === 0 && setting.zero) return setting.zero;
  if (Array.isArray(value)) return value.join(", ");
  return setting.unit === "%" ? `${value}%` : `${value}${setting.unit ? ` ${setting.unit}` : ""}`;
}

export const isChanged = (setting: Pick<SettingView, "value" | "default">): boolean => !sameValue(setting.value, setting.default);

/**
 * What to save when the settings may have been changed elsewhere since they were read: `now` as it
 * is, with the differences between `before` and `mine` put over it. A list counts as one value.
 */
export function mergeChanges<T>(before: T, mine: T, now: T): T {
  if (sameValue(before, mine)) return now;
  if (!plain(mine) || !plain(now)) return mine;
  const was = plain(before) ? (before as Record<string, unknown>) : {};
  const merged: Record<string, unknown> = {};
  for (const key of new Set([...Object.keys(now), ...Object.keys(mine)])) {
    // Taken out here, or added elsewhere since: the one is left out, the other stays.
    if (!Object.hasOwn(mine, key)) { if (!Object.hasOwn(was, key)) merged[key] = (now as Record<string, unknown>)[key]; continue; }
    if (!Object.hasOwn(now, key)) { if (!Object.hasOwn(was, key) || !sameValue(was[key], mine[key])) merged[key] = mine[key]; continue; }
    merged[key] = mergeChanges(was[key], mine[key], (now as Record<string, unknown>)[key]);
  }
  return merged as T;
}

/**
 * How well a text answers what was typed; 0 when it does not. Every word typed has to be in it
 * somewhere: in the title counts most, at the start of a word more than inside one.
 */
export function matchScore(query: string, title: string, rest: string): number {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return 0;
  const head = title.toLowerCase(), body = rest.toLowerCase();
  let score = 0;
  for (const word of words) {
    const at = head.indexOf(word);
    if (at === 0) score += 8;
    else if (at > 0) score += /[\s(/-]/.test(head[at - 1]!) ? 6 : 3;
    else if (body.includes(word)) score += new RegExp(`(^|[\\s(/-])${word.replace(/[^\p{L}\p{N}]/gu, "\\$&")}`, "u").test(body) ? 2 : 1;
    else return 0;
  }
  return score + (head === query.toLowerCase().trim() ? 10 : 0);
}
