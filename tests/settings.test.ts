import "./home";
import { beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { CONFIG_PATH, defaultConfig, loadConfig, saveConfig, type Config } from "../src/config";
import { desktopRules, inQuietHours, mayNotify, phoneWords, topicOfEvent } from "../src/notify-rules";
import { SETTING_GROUPS, changeSettings, describeChanges, settingsOf, settingsView, valueAt } from "../src/settings";
import { configBefore, configText, keepBefore, settingsHistory } from "../src/settings-history";

const agents = [{ id: "claude", choices: [{ id: "model", name: "Model", values: [{ value: "opus", name: "Opus" }] }, { id: "mode", name: "Mode", values: [{ value: "bypass", name: "Bypass" }] }] }];
let config: Config;
beforeEach(() => { config = saveConfig(defaultConfig()); });

describe("the new settings", () => {
  test("are filled in for a file from before them, and round-trip", () => {
    writeFileSync(CONFIG_PATH, "max_concurrent = 6\n");
    const old = loadConfig();
    expect(old.notifications).toEqual(defaultConfig().notifications!);
    expect(old.notifications!.hide_details).toBe("ntfy");
    expect(old.tasks!.history).toBe(300);
    expect(old.remote.settings).toBe(true);
    old.notifications!.topics.finished = "phone";
    old.notifications!.quiet_from = "22:30";
    old.tasks!.reserve_percent = 15;
    old.reports!.written = false;
    old.remote.settings = false;
    const saved = saveConfig(old);
    expect(loadConfig()).toEqual(saved);
    expect(saved).toEqual(old);
  });

  test("wrong values in the file become defaults or the nearest allowed one", () => {
    writeFileSync(CONFIG_PATH, '[notifications]\nwarn_percent = 90\nalarm_percent = 40\nquiet_from = "25:00"\n[notifications.topics]\nfinished = "everywhere"\n[tasks]\nrounds = 99\nisolate = 4\n');
    const read = loadConfig();
    expect(read.notifications).toMatchObject({ warn_percent: 90, alarm_percent: 90, quiet_from: "" });
    expect(read.notifications!.topics.finished).toBe("both");
    expect(read.tasks).toMatchObject({ rounds: 5, isolate: "last" });
    // "off" was the name for showing everything; a file that kept it now has ntfy told less, like a new one.
    writeFileSync(CONFIG_PATH, '[notifications]\nhide_details = "off"\n');
    expect(loadConfig().notifications!.hide_details).toBe("ntfy");
  });
});

describe("the list of settings", () => {
  test("names each once, in a group there is, and something the config has", () => {
    const all = settingsOf(config, agents);
    expect(new Set(all.map((one) => one.key)).size).toBe(all.length);
    for (const one of all) {
      expect(SETTING_GROUPS.some((group) => group.id === one.group)).toBe(true);
      if (!one.key.includes(".options.")) expect({ key: one.key, there: valueAt(config, one.key) !== undefined }).toEqual({ key: one.key, there: true });
    }
  });

  test("every default is a value the setting takes", () => {
    for (const one of settingsView(config, agents).settings) {
      if (one.key === "notify_url") continue;
      expect(() => changeSettings(config, agents, [{ key: one.key, value: one.default }])).not.toThrow();
    }
  });

  test("a change survives being saved", () => {
    const next = changeSettings(config, agents, [{ key: "max_concurrent", value: 9 }, { key: "agents.claude.options.model", value: "opus" }, { key: "budget.keep_kinds", value: ["Review", "docs "] }]);
    const saved = saveConfig(next);
    expect(saved.max_concurrent).toBe(9);
    expect(saved.agents.claude!.options.model).toBe("opus");
    expect(saved.budget.keep_kinds).toEqual(["review", "docs"]);
    expect(config.max_concurrent).toBe(4); // the config given is left as it was
    expect(changeSettings(saved, agents, [{ key: "agents.claude.options.model", value: "" }]).agents.claude!.options.model).toBeUndefined();
  });

  test("refuses what is not listed, not allowed, or not a value", () => {
    for (const [key, value] of [["__proto__.polluted", true], ["agents.claude.command", "calc"], ["agents.ghost.enabled", true], ["max_concurrent", "4"], ["max_concurrent", 0], ["max_concurrent", 2.5], ["default_agent", "nobody"], ["voice.quiet_from", "9"], ["budget.keep_kinds", [1]]] as const)
      expect(() => changeSettings(config, agents, [{ key, value }])).toThrow();
    expect(() => changeSettings(config, agents, [])).toThrow();
  });
});

describe("a phone", () => {
  const phone = (key: string, value: unknown, from = config) => changeSettings(from, agents, [{ key, value }], true);
  test("is not shown what guards the computer, and cannot change it", () => {
    const keys = settingsView(config, agents, true).settings.map((one) => one.key);
    for (const key of ["port", "remote.enabled", "remote.settings", "remote.port", "notify_url", "desktop.mode"]) {
      expect(keys).not.toContain(key);
      expect(() => phone(key, valueAt(config, key))).toThrow(/no setting/);
    }
    expect(keys.some((key) => key.includes("command") || key.includes("token") || key.endsWith("options.mode"))).toBe(false);
  });

  test("may take freedom back and not grant it", () => {
    expect(() => phone("agents.claude.permissions", "allow")).toThrow(/at the computer/);
    config.agents.claude!.permissions = "allow";
    expect(phone("agents.claude.permissions", "ask").agents.claude!.permissions).toBe("ask");
    expect(() => phone("voice.enabled", true)).toThrow(/at the computer/);
    expect(() => phone("remote.screen", true)).toThrow(/at the computer/);
    expect(phone("remote.screen", false).remote.screen).toBe(false);
    expect(() => phone("voice.confirm_tasks", false)).toThrow(/at the computer/);
  });

  test("may only make the two timeouts shorter, never take them away", () => {
    config.stuck_minutes = 15;
    config.turn_timeout_minutes = 0;
    expect(phone("stuck_minutes", 10).stuck_minutes).toBe(10);
    expect(() => phone("stuck_minutes", 20)).toThrow(/only be made shorter/);
    expect(() => phone("stuck_minutes", 0)).toThrow(/only be made shorter/);
    // No limit yet: any limit is stricter than none, but "none" stays the computer's to choose.
    expect(phone("turn_timeout_minutes", 120).turn_timeout_minutes).toBe(120);
    expect(() => phone("turn_timeout_minutes", 0)).toThrow(/only be made shorter/);
    config.turn_timeout_minutes = 60;
    expect(() => changeSettings(config, agents, [{ key: "turn_timeout_minutes", value: 45 }, { key: "turn_timeout_minutes", value: 90 }], true)).toThrow(/only be made shorter/);
    // The computer itself sets them as it likes.
    expect(changeSettings(config, agents, [{ key: "turn_timeout_minutes", value: 0 }, { key: "stuck_minutes", value: 0 }]).turn_timeout_minutes).toBe(0);
  });

  test("changes nothing when one change of several is refused, or when it is turned off", () => {
    expect(() => changeSettings(config, agents, [{ key: "max_concurrent", value: 2 }, { key: "port", value: 5000 }], true)).toThrow();
    config.remote.settings = false;
    expect(() => phone("max_concurrent", 2)).toThrow(/turned off/);
    expect(settingsView(config, agents, true).editable).toBe(false);
  });
});

describe("notifications", () => {
  const at = (clock: string) => new Date(`2026-05-04T${clock}:00`);
  test("quiet hours may pass midnight", () => {
    expect([inQuietHours("22:00", "08:00", at("23:10")), inQuietHours("22:00", "08:00", at("07:59")), inQuietHours("22:00", "08:00", at("08:00"))]).toEqual([true, true, false]);
    expect([inQuietHours("13:00", "14:00", at("13:30")), inQuietHours("13:00", "14:00", at("12:59")), inQuietHours("", "08:00", at("03:00"))]).toEqual([true, false, false]);
  });

  test("follow the main switches, the place and the quiet hours", () => {
    const noon = at("12:00"), night = at("23:00");
    const rules = config.notifications!;
    expect(mayNotify(config, "finished", "phone", noon)).toBe(true);
    rules.topics.finished = "desktop";
    expect([mayNotify(config, "finished", "phone", noon), mayNotify(config, "finished", "desktop", noon)]).toEqual([false, true]);
    rules.quiet_from = "22:00"; rules.quiet_to = "07:00";
    expect([mayNotify(config, "finished", "desktop", night), mayNotify(config, "approval", "phone", night)]).toEqual([false, true]);
    rules.quiet_urgent = false;
    expect(mayNotify(config, "approval", "phone", night)).toBe(false);
    rules.phone = false;
    expect(mayNotify(config, "failed", "phone", noon)).toBe(false);
    expect(mayNotify(config, topicOfEvent({ kind: "test" }), "phone", night)).toBe(true);
    expect(desktopRules(config, night).topics).toMatchObject({ finished: false, failed: false });
  });

  test("a session's report counts as an agent started elsewhere", () => {
    expect(topicOfEvent({ kind: "finished", taskId: "out-abc" })).toBe("outside");
    expect(topicOfEvent({ kind: "finished", taskId: "t1" })).toBe("finished");
    expect(topicOfEvent({ kind: "alert", alert: "collision" })).toBe("conflicts");
  });

  test("without details an approval names nothing and cannot be answered from the notification", () => {
    const event = { kind: "approval" as const, title: "Claude needs your approval", body: "rm -rf secrets", task: "Clean the secrets", taskId: "t1", askId: "a1" };
    expect(phoneWords(config, event)).toEqual(event);
    // By default the app over the tailnet is told everything and an ntfy server only what kind of thing happened.
    expect(config.notifications!.hide_details).toBe("ntfy");
    const viaNtfy = phoneWords(config, event, "ntfy");
    expect(JSON.stringify(viaNtfy)).not.toContain("secrets");
    expect(viaNtfy.askId).toBeUndefined();
    config.notifications!.hide_details = "show";
    expect(phoneWords(config, event, "ntfy")).toEqual(event);
    config.notifications!.hide_details = "phone";
    expect(JSON.stringify(phoneWords(config, event, "ntfy"))).not.toContain("secrets");
    const said = phoneWords(config, event);
    expect(JSON.stringify(said)).not.toContain("secrets");
    expect(said.askId).toBeUndefined();
    expect(said.taskId).toBe("t1");
    // A plain notice of the same topic, which the Android app shows without Allow and Deny and does not take back.
    expect(said).toMatchObject({ kind: "alert", alert: "agent" });
    expect(topicOfEvent(said)).toBe("approval");
    expect(desktopRules(config).hide).toBe(false);
  });
});

describe("the history of changes", () => {
  test("says what changed in words, and never quotes an address or a token", () => {
    const after = structuredClone(config);
    after.max_concurrent = 6;
    after.agents.claude!.permissions = "allow";
    after.notify_url = "https://ntfy.sh/my-secret-topic";
    after.notify_token = "tk_secret";
    const lines = describeChanges(config, after);
    expect(lines).toContain("Tasks at the same time: 4 → 6");
    expect(lines).toContain("Claude, when it asks for permission: Ask me each time → Approve automatically");
    expect(lines.join("\n")).not.toContain("secret");
    expect(lines).toHaveLength(4);
    expect(describeChanges(config, structuredClone(config))).toEqual([]);
  });

  test("keeps the file from before a change, joins changes made together, and forgets the oldest", () => {
    const start = 1_700_000_000_000;
    keepBefore("port = 1111\n", "Pixel", ["a"], start);
    keepBefore("port = 2222\n", "Pixel", ["b"], start + 5000);
    const [entry] = settingsHistory();
    expect(entry).toMatchObject({ by: "Pixel", changes: ["a", "b"] });
    expect(configBefore(entry!.id)).toBe("port = 1111\n");
    for (let i = 1; i <= 40; i++) keepBefore(configText(), "This computer", [`c${i}`], start + i * 120_000);
    expect(settingsHistory()).toHaveLength(30);
    expect(() => configBefore(entry!.id)).toThrow(/no longer kept/);
    expect(() => configBefore("../config")).toThrow();
  });
});
