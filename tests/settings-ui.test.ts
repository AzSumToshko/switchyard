// The settings as the interface handles them (ui/src/lib/settings.ts and the preferences of the
// window and the phone), and the phone's own route to them (src/remote.ts).
import "./home";
import { describe, expect, test } from "bun:test";
import { defaultConfig, type Config } from "../src/config";
import { Remote } from "../src/remote";
import { changeSettings, settingsView, type SettingChange } from "../src/settings";
import { isChanged, matchScore, mergeChanges, putAt, showValue, valueAt } from "../ui/src/lib/settings";

describe("a working copy put over what changed elsewhere", () => {
  const before = { a: 1, deep: { x: 1, y: 1 }, list: ["one"] };
  test("keeps both changes, and one's own where both touched the same", () => {
    expect(mergeChanges(before, { ...before, a: 2 }, { ...before, deep: { x: 1, y: 9 } })).toEqual({ a: 2, deep: { x: 1, y: 9 }, list: ["one"] });
    expect(mergeChanges(before, { ...before, a: 2 }, { ...before, a: 3 })).toMatchObject({ a: 2 });
    expect(mergeChanges(before, { ...before, list: ["one", "mine"] }, { ...before, list: ["theirs"] }).list).toEqual(["one", "mine"]);
  });
  test("what was taken out stays out, what was added elsewhere stays in", () => {
    const now: Record<string, unknown> = { a: 1, b: 2, c: 3 };
    expect(mergeChanges<Record<string, unknown>>({ a: 1, b: 2 }, { a: 1 }, now)).toEqual({ a: 1, c: 3 });
    expect(mergeChanges<Record<string, unknown>>({ a: 1, b: 2 }, { a: 5, b: 2 }, { a: 1 })).toEqual({ a: 5 });
  });
});

describe("a setting by its path", () => {
  test("is read, put, and never reaches a prototype", () => {
    const into = { budget: { enabled: false }, agents: { claude: { options: { model: "opus" } } } };
    putAt(into, "budget.enabled", true);
    putAt(into, "agents.claude.options.model", "");
    putAt(into, "__proto__.polluted", true);
    putAt(into, "constructor.prototype.polluted", true);
    expect(into).toEqual({ budget: { enabled: true }, agents: { claude: { options: {} } } } as any);
    expect(({} as any).polluted).toBeUndefined();
    expect([valueAt(into, "budget.enabled"), valueAt(into, "budget.nothing.at.all"), valueAt(into, "toString")]).toEqual([true, undefined, undefined]);
  });
  test("is said in words", () => {
    const number = { type: "number" as const, unit: "min", zero: "Never" };
    expect([showValue(number, 15), showValue(number, 0), showValue({ type: "number", unit: "%" }, 80), showValue({ type: "switch" }, false), showValue({ type: "words" }, []), showValue({ type: "time" }, "")]).toEqual(["15 min", "Never", "80%", "Off", "None", "Not set"]);
    expect(showValue({ type: "choice", choices: [{ value: "", label: "Unchanged" }] }, "")).toBe("Unchanged");
  });
  test("is found by every word typed, its title before its text", () => {
    expect(matchScore("quiet", "Quiet from", "")).toBeGreaterThan(matchScore("quiet", "An agent needs you", "Also in the quiet hours"));
    expect(matchScore("quiet zebra", "Quiet from", "hours")).toBe(0);
    expect(matchScore("  ", "Quiet from", "")).toBe(0);
    expect(matchScore("(", "Quiet from", "a (b")).toBeGreaterThan(0);
  });
});

describe("preferences of a window and of a phone", () => {
  test("anything unknown becomes the default", async () => {
    // By a path in a variable: these are written for a browser, whose types this side of the project does not have.
    const load = (path: string): Promise<any> => import(path);
    const { cleanPrefs, DEFAULT_PREFS } = await load("../ui/src/lib/prefs");
    const { cleanPhonePrefs, DEFAULTS } = await load("../ui/src/phone/prefs");
    expect(cleanPrefs(null)).toEqual(DEFAULT_PREFS);
    expect(cleanPrefs({ scale: 1000, accent: "url(x)", start: "<b>", hidden: ["map", "settings", 4, "../x"], clock: "24" })).toEqual({ ...DEFAULT_PREFS, hidden: ["map"], clock: "24" });
    expect(cleanPhonePrefs("nonsense")).toEqual(DEFAULTS);
    expect(cleanPhonePrefs({ theme: "dark", size: "huge", refresh: 0, start: "settings" })).toEqual({ ...DEFAULTS, theme: "dark" });
  });
});

describe("the phone's route", () => {
  let config: Config = defaultConfig();
  const by: (string | undefined)[] = [];
  const hub = { list: () => [], get: () => undefined, getProjects: () => [], getConfig: () => config, agents: () => [] } as any;
  const settings = (changes?: SettingChange[], device?: string) => { if (changes) { config = changeSettings(config, [], changes, true); by.push(device); } return settingsView(config, [], true); };
  const remote = new Remote(hub, { live: () => [], usage: () => [], alerts: () => [], settings } as any);
  const call = (post: boolean, body: object = {}, device?: string) => remote.api(new URL("http://phone/api/settings"), post, body, device) as Promise<any>;

  test("answers with what a phone may see, and takes a change under the phone's name", async () => {
    const view = await call(false);
    const keys = view.settings.map((one: any) => one.key);
    expect(keys).toContain("max_concurrent");
    for (const hidden of ["port", "remote.enabled", "remote.settings", "notify_url", "notify_token"]) expect(keys).not.toContain(hidden);
    // Fewer at once: a phone may lower it, never raise it.
    const after = await call(true, { changes: [{ key: "max_concurrent", value: 2 }] }, "Pixel 9");
    const one = after.settings.find((other: any) => other.key === "max_concurrent");
    expect([one.value, isChanged(one), by.at(-1)]).toEqual([2, true, "Pixel 9"]);
  });
  test("refuses to grant, and refuses everything once it is turned off", async () => {
    const refused = async (changes: unknown) => { try { await call(true, { changes }); return ""; } catch (err) { return String(err); } };
    expect(await refused([{ key: "agents.claude.permissions", value: "allow" }])).toContain("at the computer");
    expect(await refused([{ key: "remote.settings", value: true }])).toContain("no setting");
    expect(await refused([{ key: "max_concurrent", value: 7 }])).toContain("only be made lower");
    expect(await refused("everything")).not.toBe("");
    expect(await refused(undefined)).not.toBe("");
    config = { ...config, remote: { ...config.remote, settings: false } };
    expect((await call(false)).editable).toBe(false);
    expect(await refused([{ key: "max_concurrent", value: 1 }])).toContain("turned off");
    expect(config.max_concurrent).toBe(2);
  });
});
