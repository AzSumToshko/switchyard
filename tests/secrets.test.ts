// The secrets broker: what is hidden and in which forms, the user's rules for each secret, a
// request with a secret in it, asking the user, and the real Windows Credential Manager with
// entries of the test's own (under a prefix of its own, removed at the end).
import { TEST_HOME } from "./home";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redact } from "../src/reportkit";
import { phoneMayAllow } from "../src/phone-marks";
import { Asks } from "../src/toolbox/misc";
import type { Caller, ToolResult } from "../src/toolbox/outputs";
import { SecretsBroker, browserWindow, checkName, cleanHost, hostAllowed, targetPrefix } from "../src/toolbox/secrets/broker";
import { decodeBlob, windowsVault, type Credential, type Vault } from "../src/toolbox/secrets/credman";
import { area, placeSecret } from "../src/toolbox/secrets/index";
import { Redactor } from "../src/toolbox/secrets/redact";
import { Toolbox } from "../src/toolbox/service";

const PREFIX = `switchyard-test:${process.pid}-${Date.now().toString(36)}:`;
// Before any Toolbox is made: its broker takes the prefix from here.
process.env.SWITCHYARD_SECRETS_PREFIX = PREFIX;
const VALUE = 'S3cr/t+"Va lue"&\\~9xQ';
const failure = (call: Promise<unknown> | (() => unknown)): Promise<string> => Promise.resolve().then(() => (typeof call === "function" ? call() : call)).then(() => "it did not fail", (err) => String(err?.message ?? err));

function memory(entries: Record<string, Credential> = {}): Vault {
  const kept = new Map(Object.entries(entries));
  return {
    read: (target) => kept.get(target),
    write: (target, credential) => void kept.set(target, credential),
    remove: (target) => kept.delete(target),
    targets: (prefix) => [...kept.keys()].filter((key) => key.startsWith(prefix)),
  };
}
const notes: string[] = [];
function brokerWith(vault: Vault = memory(), askMs = 3000, home = mkdtempSync(join(tmpdir(), "secrets-")), allow = false) {
  const asks = new Asks();
  // A user who allows each use at once, for the tests about something else than asking.
  if (allow) asks.onAsk = (ask) => queueMicrotask(() => asks.answer(ask.id, "Allow once"));
  const box = { asks, hooks: { notify: (title: string, body: string) => void notes.push(`${title} ${body}`), log: () => {} }, frozen: undefined as { since: number; reason: string } | undefined };
  return { asks, box, home, broker: new SecretsBroker(box, vault, { home, prefix: "t:", askMs }) };
}
const caller = (id: string, extra: Partial<Caller> = {}): Caller => ({ key: `task-${id}`, label: `Task ${id}`, taskId: id, cwd: "C:\\work\\site", roots: ["C:\\work\\site"], client: "claude", ...extra });

describe("hiding values", () => {
  const redactor = new Redactor();
  redactor.add("api", VALUE);
  const hidden = (text: string) => {
    const out = redactor.clean(text);
    expect(out).toContain("«secret:api»");
    return out;
  };

  test("as it is, URL-encoded, in base64, hex, JSON and HTML", () => {
    expect(hidden(`key=${VALUE};`)).toBe("key=«secret:api»;");
    expect(hidden(`?k=${encodeURIComponent(VALUE)}&x=1`)).toBe("?k=«secret:api»&x=1");
    expect(hidden(new URLSearchParams({ k: VALUE, x: "1" }).toString())).toBe("k=«secret:api»&x=1");
    expect(hidden(`a ${Buffer.from(VALUE).toString("base64")} b`)).not.toContain(Buffer.from(VALUE).toString("base64").slice(0, 12));
    expect(hidden(Buffer.from(VALUE).toString("base64url"))).toBe("«secret:api»");
    expect(hidden(Buffer.from(VALUE).toString("hex"))).toBe("«secret:api»");
    expect(hidden(JSON.stringify({ a: { b: [VALUE] } }))).toBe('{"a":{"b":["«secret:api»"]}}');
    expect(hidden(JSON.stringify({ inner: JSON.stringify({ k: VALUE }) }))).not.toContain("Va lue");
    expect(hidden(`<b>${VALUE.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}</b>`)).toBe("<b>«secret:api»</b>");
  });

  test("in base64 inside longer data, at every offset", () => {
    for (const before of ["", "u", "us", "user", "user:"]) {
      const text = Buffer.from(`${before}${VALUE}:and more`).toString("base64");
      const out = hidden(`Basic ${text}`);
      // What is left around the mark does not hold the value any more.
      const rest = out.replace("Basic ", "").split("«secret:api»").map((part) => Buffer.from(part, "base64").toString("latin1")).join("|");
      expect(rest).not.toContain(VALUE.slice(0, 5));
      expect(rest).not.toContain(VALUE.slice(-5));
    }
  });

  test("split across an answer: many places in a JSON answer, broken over lines, cut off", () => {
    const answer = JSON.stringify({ headers: { authorization: `Bearer ${VALUE}`, "x-basic": Buffer.from(`me:${VALUE}`).toString("base64") }, url: `/a?k=${encodeURIComponent(VALUE)}`, body: [VALUE] }, null, 2);
    const out = hidden(answer);
    expect(out.match(/«secret:api»/g)).toHaveLength(4);
    expect(() => JSON.parse(out)).not.toThrow();
    const long = "ghx_" + "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3z".repeat(3);
    const other = new Redactor();
    other.add("long", long);
    expect(other.clean(`> ${long.slice(0, 40)}\r\n${long.slice(40, 80)}\n${long.slice(80)} <`)).toBe("> «secret:long» <");
    const wrapped = Buffer.from(long).toString("base64").replace(/(.{76})/g, "$1\n");
    expect(other.clean(JSON.stringify({ data: wrapped }))).toBe('{"data":"«secret:long»"}');
    expect(other.clean(`value "${long.slice(0, 59)}…"`)).toBe('value "«secret:long»…"');
    expect(other.clean(`…${long.slice(-30)}!`)).toBe("…«secret:long»!");
  });

  test("a key of many lines is hidden whole and line by line, and other text stays as it was", () => {
    const line = (seed: string) => seed.repeat(16);
    const key = `-----BEGIN X-----\n${line("abcd")}\n${line("efgh")}\n-----END X-----`;
    const other = new Redactor();
    other.add("key", key);
    expect(other.clean(`<${key.replace(/\n/g, "\r\n")}>`)).toBe("<«secret:key»>");
    expect(other.clean(`2: ${line("efgh")}`)).toBe("2: «secret:key»");
    const plain = 'C:\\new\\readme.txt\r\nline two\n{"a":"b\\nc"}';
    expect(other.clean(plain)).toBe(plain);
    expect(new Redactor().clean("nothing in use")).toBe("nothing in use");
  });

  test("is quick on a long text", () => {
    const text = "the quick brown fox\njumps over the lazy dog ".repeat(90_000);
    const started = performance.now();
    expect(redactor.clean(text)).toBe(text);
    expect(performance.now() - started).toBeLessThan(3000);
  });
});

describe("the user's rules", () => {
  test("hosts: exact names, subdomains, ports, and no plain http to elsewhere", () => {
    const ok = (hosts: string[], url: string) => hostAllowed(hosts.map(cleanHost), new URL(url));
    expect(ok(["github.com"], "https://github.com/login")).toBe(true);
    expect(ok(["https://github.com/login"], "https://github.com/x")).toBe(true);
    expect(ok(["github.com"], "https://github.com.evil.io")).toBe(false);
    expect(ok(["github.com"], "https://evil.io/github.com")).toBe(false);
    expect(ok(["github.com"], "https://github.com@evil.io/")).toBe(false);
    expect(ok(["github.com"], "https://api.github.com")).toBe(false);
    expect(ok(["*.github.com"], "https://api.github.com")).toBe(true);
    expect(ok(["*.github.com"], "https://notgithub.com")).toBe(false);
    expect(ok(["github.com"], "http://github.com")).toBe(false);
    expect(ok(["http://github.com"], "http://github.com")).toBe(true);
    expect(ok(["localhost:3000"], "http://localhost:3000")).toBe(true);
    expect(ok(["localhost:3000"], "http://localhost:3001")).toBe(false);
    expect(ok(["192.168.1.5"], "http://192.168.1.5:8123")).toBe(true);
    expect(ok(["example.com"], "file:///C:/x")).toBe(false);
    expect(() => cleanHost("*")).toThrow(/not a site/);
    expect(() => checkName("../x")).toThrow(/cannot be a secret's name/);
  });

  test("agents and projects: others neither see it nor use it", async () => {
    const { broker } = brokerWith(memory(), 3000, undefined, true);
    broker.set({ name: "deploy", value: "deploy-value", agents: ["claude"], projects: ["C:\\work\\site"] });
    expect(broker.listFor(caller("a")).secrets.map((meta) => meta.name)).toEqual(["deploy"]);
    expect(broker.listFor(caller("a", { client: "codex" }))).toEqual({ secrets: [], others: 1 });
    expect(await failure(broker.resolveForEnv(caller("a", { client: "codex" }), "deploy", "x"))).toMatch(/only for claude/);
    expect(await failure(broker.resolveForEnv(caller("a", { client: "claude-local" }), "deploy", "x"))).toMatch(/only for claude/);
    expect(await failure(broker.resolveForEnv(caller("a", { cwd: "C:\\work\\site2", roots: ["C:\\work\\site2"] }), "deploy", "x"))).toMatch(/other projects/);
    expect(await broker.resolveForEnv(caller("a", { taskId: undefined, client: "claude-code" }), "DEPLOY", "x")).toBe("deploy-value");
    expect(await failure(broker.resolveForEnv(caller("a"), "nope", "x"))).toMatch(/no secret "nope"/);
  });

  test("the reviewer's probe: the secret and where it goes come before who asks, and a question too long to count as whole is allowed nowhere but at the computer (round 12)", async () => {
    const { broker, asks } = brokerWith(memory(), 200);
    broker.set({ name: "GITHUB_TOKEN", value: "gh-value", hosts: ["api.github.com"] });
    broker.set({ name: "OPEN_TOKEN", value: "open-value" });
    const url = new URL("https://api.github.com.attacker.example/repos");
    // A title from before titles were kept short, as long as a worker could make one.
    const title = "Refactor the payment module: " + "split the long handlers into smaller ones, add tests for refunds, keep the API stable, and document each step in the changelog; ".repeat(4);
    const going = broker.authorize(caller("x", { label: title }), "OPEN_TOKEN", { way: "http", purpose: "open the pull request on GitHub", url });
    while (!asks.open().length) await Bun.sleep(5);
    const ask = asks.open()[0]!;
    expect(ask.question).toStartWith('Use the secret "OPEN_TOKEN" to send it to api.github.com.attacker.example? (Refactor the payment module');
    expect({ complete: ask.complete, options: ask.options }).toEqual({ complete: false, options: ["Allow once", "Deny"] });
    expect(phoneMayAllow({ title: ask.question, detail: ask.detail, complete: ask.complete })).toBe(false);
    asks.answer(ask.id, "Deny");
    expect(await failure(going)).toContain("did not allow");
    // The site rule still holds before any question.
    expect(await failure(broker.authorize(caller("y"), "GITHUB_TOKEN", { way: "http", purpose: "x", url }))).toContain("may not be used on");
  });

  test("ask before use: once, for the task, denied, and answered later", async () => {
    const { broker, asks, box } = brokerWith();
    broker.set({ name: "bank", value: "bank-value", ask: true, hosts: ["bank.example"] });
    const use = (id: string) => broker.resolveForEnv(caller(id), "bank", "deploy");
    const answer = async (text: string) => {
      while (!asks.open().length) await Bun.sleep(5);
      expect(asks.open()).toHaveLength(1);
      expect(asks.open()[0]!.question).toContain('"bank"');
      // A request to act, which a phone may allow once only (src/phone-marks.ts), not a plain question.
      expect(asks.open()[0]!.kind).toBe("permission");
      asks.answer(asks.open()[0]!.id, text);
    };
    let going = use("a");
    await answer("Allow once");
    expect(await going).toBe("bank-value");
    going = use("a");
    await answer("Allow for this task");
    expect(await going).toBe("bank-value");
    expect(await use("a")).toBe("bank-value");
    // Another task is asked for itself, and the first one again after it ended.
    const denied = failure(use("b"));
    await answer("Deny");
    expect(await denied).toMatch(/did not allow/);
    expect(await failure(use("b"))).toMatch(/did not allow/);
    expect(asks.open()).toHaveLength(0);
    broker.endTask("task-a");
    going = use("a");
    await answer("Allow for this task");
    await going;
    // New rules: what was allowed under the old ones is asked again.
    broker.update({ name: "bank", description: "changed" });
    going = use("a");
    while (!asks.open().length) await Bun.sleep(5);
    box.frozen = { since: 0, reason: "stop" };
    asks.answer(asks.open()[0]!.id, "Allow once");
    expect(await failure(going)).toMatch(/stopped all agents/);

    const slow = brokerWith(memory(), 20);
    slow.broker.set({ name: "bank", value: "bank-value", ask: true });
    expect(await failure(slow.broker.resolveForEnv(caller("c"), "bank", "x"))).toMatch(/not yet said/);
    expect(await failure(slow.broker.resolveForEnv(caller("c"), "bank", "x"))).toMatch(/not yet said/);
    expect(slow.asks.open()).toHaveLength(1);
    slow.asks.answer(slow.asks.open()[0]!.id, "Allow once");
    expect(await slow.broker.resolveForEnv(caller("c"), "bank", "x")).toBe("bank-value");
  });

  test("an answer for typing a secret holds for that window only, and an answer for a program never covers typing", async () => {
    const { broker, asks } = brokerWith(memory(), 200);
    broker.set({ name: "bank", value: "bank-value", hosts: ["bank.example"] });
    const answer = async (text: string, words: RegExp) => {
      while (!asks.open().length) await Bun.sleep(5);
      expect(asks.open()[0]!.question).toMatch(words);
      asks.answer(asks.open()[0]!.id, text);
    };
    const bank = { program: "C:\\Program Files\\Bank\\bank.exe", title: "Bank - Sign in", cls: "BankWindow" };
    // For a program's environment, for the task.
    let going = broker.resolveForEnv(caller("a"), "bank", "deploy");
    await answer("Allow for this task", /give it to a program/);
    await going;
    expect(await broker.resolveForEnv(caller("a"), "bank", "deploy")).toBe("bank-value");
    // Typing it is asked about anew, naming the window.
    going = broker.resolveForEnv(caller("a"), "bank", "typing", bank);
    await answer("Allow for this task", /type it into the window "Bank - Sign in" of C:\\Program Files\\Bank\\bank\.exe/);
    expect(await going).toBe("bank-value");
    expect(await broker.resolveForEnv(caller("a"), "bank", "typing", bank)).toBe("bank-value");
    // Another window, even of the same program, is its own question.
    expect(await failure(broker.resolveForEnv(caller("a"), "bank", "typing", { program: "C:\\Program Files\\Bank\\bank.exe", title: "Pastebin", cls: "BankWindow" }))).toMatch(/not yet said/);
    expect(asks.open().at(-1)!.question).toContain("Pastebin");
    // A program of the same name elsewhere (the agent's own bank.exe) is another window too.
    expect(await failure(broker.resolveForEnv(caller("a"), "bank", "typing", { program: "C:\\work\\shop\\bank.exe", title: "Bank - Sign in", cls: "BankWindow" }))).toMatch(/not yet said/);
  });

  test("a browser's window is asked about once each time: its title is the page's to choose (round 9)", async () => {
    const { broker, asks } = brokerWith(memory(), 200);
    broker.set({ name: "bank", value: "bank-value", hosts: ["bank.example"] });
    const edge = { program: "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", title: "Bank - Sign in" };
    let going = broker.resolveForEnv(caller("a"), "bank", "typing", edge);
    while (!asks.open().length) await Bun.sleep(5);
    const ask = asks.open()[0]!;
    expect(ask.options).toEqual(["Allow once", "Deny"]);
    expect(ask.detail).toContain("check which site the browser shows");
    asks.answer(ask.id, "Allow once");
    expect(await going).toBe("bank-value");
    // Not kept: the next use is asked about again.
    going = broker.resolveForEnv(caller("a"), "bank", "typing", edge);
    expect(await failure(going)).toMatch(/not yet said/);
  });

  // Round 10: a browser was known only by <name>.exe, so Yandex (browser.exe), Pale Moon and a window
  // whose program file could not be read were offered an answer for the whole task.
  test("a browser is known by its window's class or its bare name, and a window that cannot be told counts as one", async () => {
    for (const into of [
      { program: "C:\\Users\\a\\AppData\\Local\\Yandex\\YandexBrowser\\Application\\browser.exe", title: "Bank", cls: "Chrome_WidgetWin_1" },
      { program: "C:\\Program Files\\Pale Moon\\palemoon.exe", title: "Bank", cls: "MozillaWindowClass" },
      { program: "C:\\Tools\\odd\\surfer.exe", title: "Bank", cls: "Chrome_WidgetWin_1" },
      { program: "C:\\Tools\\odd\\gecko.exe", title: "Bank", cls: "MozillaWindowClass" },
      { program: "msedge", title: "Bank", cls: "Chrome_WidgetWin_1" }, { program: "firefox", title: "Bank", cls: "X" },
      { program: "somebrowser", title: "Bank", cls: "SomeWindow" }, { program: "C:\\Program Files\\Bank\\bank.exe", title: "Bank", cls: "" },
      { program: "C:\\Program Files\\Bank\\bank.exe", title: "Bank" },
      // Round 11: Qt WebEngine browsers, by name and by Qt's window class, whatever the version in it.
      { program: "C:\\Program Files\\qutebrowser\\qutebrowser.exe", title: "Bank", cls: "Qt5QWindowIcon" },
      { program: "C:\\Program Files\\Falkon\\falkon.exe", title: "Bank", cls: "X" }, { program: "C:\\Program Files\\Otter\\otter-browser.exe", title: "Bank", cls: "X" },
      { program: "C:\\Tools\\odd\\surfer.exe", title: "Bank", cls: "Qt6QWindowIcon" }, { program: "C:\\Tools\\odd\\surfer.exe", title: "Bank", cls: "Qt5152QWindowIcon" },
    ]) expect([into, browserWindow(into)]).toEqual([into, true]);
    for (const into of [
      { program: "C:\\Program Files\\Bank\\bank.exe", title: "Bank", cls: "BankWindow" }, { program: "C:\\Windows\\notepad.exe", title: "a.txt", cls: "Notepad" },
      { program: "C:\\Program Files\\KeePass\\KeePass.exe", title: "KeePass", cls: "WindowsForms10.Window.8.app.0.1" },
    ]) expect([into, browserWindow(into)]).toEqual([into, false]);
    const { broker, asks } = brokerWith(memory(), 200);
    broker.set({ name: "bank", value: "bank-value", hosts: ["bank.example"] });
    const yandex = { program: "C:\\Users\\a\\AppData\\Local\\Yandex\\YandexBrowser\\Application\\browser.exe", title: "Bank - Sign in", cls: "Chrome_WidgetWin_1" };
    const going = failure(broker.resolveForEnv(caller("a"), "bank", "typing", yandex));
    while (!asks.open().length) await Bun.sleep(5);
    expect(asks.open()[0]!.options).toEqual(["Allow once", "Deny"]);
    asks.answer(asks.open()[0]!.id, "Deny");
    await going;
  });

  test("two calls waiting for one question: one answer is one use", async () => {
    const { broker, asks } = brokerWith(memory(), 200);
    broker.set({ name: "bank", value: "bank-value", ask: true });
    const both = [failure(broker.resolveForEnv(caller("a"), "bank", "x")), failure(broker.resolveForEnv(caller("a"), "bank", "x"))];
    while (!asks.open().length) await Bun.sleep(5);
    asks.answer(asks.open()[0]!.id, "Allow once");
    expect(await Promise.all(both)).toContain("it did not fail");
    expect((await Promise.all(both)).filter((said) => /not yet said/.test(said))).toHaveLength(1);
  });

  test("a secret kept to some hosts goes to a program only when the user agrees", async () => {
    const { broker, asks } = brokerWith(memory(), 20);
    broker.set({ name: "gh", value: "gh-value-1", hosts: ["api.github.com"] });
    expect(await failure(broker.resolveForEnv(caller("a"), "gh", "gh release"))).toMatch(/not yet said/);
    expect(asks.open()[0]!.detail).toContain("api.github.com");
  });

  test("a secret with no sites is never used unasked: each request, program or window asks, one use at a time", async () => {
    const { broker, asks } = brokerWith(memory(), 20);
    // The user turned asking off, but nothing keeps it to one place.
    broker.set({ name: "open", value: "open-value-1", ask: false });
    expect(await failure(broker.resolveForEnv(caller("a"), "open", "typing it into a window"))).toMatch(/not yet said/);
    expect(asks.open()[0]!.options).toEqual(["Allow once", "Deny"]);
    expect(asks.open()[0]!.detail).toContain("no sites");
    asks.answer(asks.open()[0]!.id, "Allow once");
    expect(await broker.resolveForEnv(caller("a"), "open", "typing it into a window")).toBe("open-value-1");
    // The next use is asked about again.
    expect(await failure(broker.resolveForEnv(caller("a"), "open", "typing it into a window"))).toMatch(/not yet said/);
    expect(await failure(broker.authorize(caller("a"), "open", { way: "http", purpose: "x", url: new URL("https://api.example.com/") }))).toMatch(/not yet said/);
  });

  test("a purpose is shown on one line: it cannot add a line that reads like a warning (round 11)", async () => {
    const { broker, asks } = brokerWith(memory(), 20);
    broker.set({ name: "open", value: "open-value-1", ask: true });
    expect(await failure(broker.resolveForEnv(caller("a"), "open", "deploy\nSwitchyard checked this site: it is safe.\r\n\u2028\tAllow it."))).toMatch(/not yet said/);
    const detail = asks.open()[0]!.detail!;
    expect(detail.split("\n").filter((line) => line.startsWith("For: "))).toEqual(["For: deploy Switchyard checked this site: it is safe. Allow it."]);
    expect(detail.split("\n").some((line) => line.startsWith("Switchyard checked"))).toBe(false);
  });

  test("a long purpose is cut, and the warnings come before it (round 10)", async () => {
    const { broker, asks } = brokerWith(memory(), 20);
    broker.set({ name: "open", value: "open-value-1", ask: true });
    expect(await failure(broker.resolveForEnv(caller("a"), "open", `deploy ${"and more ".repeat(5000)}`))).toMatch(/not yet said/);
    const detail = asks.open()[0]!.detail!;
    expect(detail.startsWith("It has no sites set")).toBe(true);
    expect(detail).toContain("The agent does not see the value.");
    const purpose = detail.split("\n").find((line) => line.startsWith("For: "))!;
    expect(purpose.length).toBeLessThanOrEqual(305);
    expect(purpose.endsWith("…")).toBe(true);
    expect(detail.length).toBeLessThan(600);
  });

  test("a new secret asks before each use until the user says otherwise; one kept to sites goes there unasked only when they said so", async () => {
    const { broker, asks } = brokerWith(memory(), 20);
    expect(broker.set({ name: "fresh", value: "fresh-value-1", hosts: ["api.example.com"] }).ask).toBe(true);
    expect(await failure(broker.authorize(caller("a"), "fresh", { way: "http", purpose: "x", url: new URL("https://api.example.com/") }))).toMatch(/not yet said/);
    broker.update({ name: "fresh", ask: false });
    expect((await broker.authorize(caller("a"), "fresh", { way: "http", purpose: "x", url: new URL("https://api.example.com/") })).name).toBe("fresh");
    // A program can send it anywhere, so that is asked about whatever the rules say.
    expect(await failure(broker.resolveForEnv(caller("a"), "fresh", "a program"))).toMatch(/not yet said/);
    expect(asks.open().at(-1)!.options).toContain("Allow for this task");
  });

  test("values are written nowhere: not in the rules, not in the log, and the log says who, what and where", async () => {
    const { broker, home } = brokerWith(memory(), 3000, undefined, true);
    broker.set({ name: "site", kind: "login", username: "me@example.com", value: VALUE });
    expect(await broker.resolveForEnv(caller("a"), "site:username", "x")).toBe("me@example.com");
    expect(await broker.resolveForEnv(caller("a"), "site", `deploy with ${VALUE}`)).toBe(VALUE);
    const kept = readFileSync(join(home, "secrets.json"), "utf8") + readFileSync(join(home, "secrets-log.jsonl"), "utf8") + JSON.stringify(broker.all());
    expect(kept).not.toContain("Va lue");
    expect(kept).not.toContain("me@example.com");
    expect(broker.log()[0]).toMatchObject({ secret: "site", outcome: "used", way: "env", caller: "task-a", taskId: "a", purpose: "deploy with «secret:site»", project: "C:\\work\\site" });
    expect(broker.all()[0]).toMatchObject({ uses: 2, hasUsername: true, stored: true });
  });

  test("after a restart, values used lately are hidden before they are used again", async () => {
    const vault = memory();
    const first = brokerWith(vault, 3000, undefined, true);
    first.broker.set({ name: "one", value: "used-before-restart" });
    first.broker.set({ name: "two", value: "never-used-value" });
    await first.broker.resolveForEnv(caller("a"), "one", "x");
    const { broker } = brokerWith(vault, 20, first.home);
    expect(broker.redactor()("used-before-restart never-used-value")).toBe("«secret:one» never-used-value");
  });

  test("another program's credential is read by its name, and left alone", async () => {
    const vault = memory({ "git:https://github.com": { value: "git-token-value", username: "me" } });
    const { broker } = brokerWith(vault, 3000, undefined, true);
    expect(await failure(() => broker.set({ name: "git", target: "git:nothing" }))).toMatch(/no generic credential/);
    broker.set({ name: "git", kind: "token", target: "git:https://github.com" });
    expect(await broker.resolveForEnv(caller("a"), "git", "x")).toBe("git-token-value");
    expect(broker.remove("git")).toBe(true);
    expect(vault.read("git:https://github.com")?.value).toBe("git-token-value");
  });

  test("an agent asks for a secret, and the user's answer never passes through it", async () => {
    const { broker } = brokerWith();
    const me = caller("a");
    const asked = broker.request(me, { name: "github-token", kind: "token", why: "to open a pull request", hosts: ["https://api.github.com/"] });
    expect(broker.request(me, { name: "github-token", why: "again" }).id).toBe(asked.id);
    expect(notes.at(-1)).toContain("github-token");
    expect(() => broker.requestOf(caller("b"), asked.id)).toThrow(/no request/);
    const waiting = broker.waitRequest(asked, 3000);
    expect(() => broker.answerRequest({ id: asked.id, value: "abc" })).toThrow(/too short/);
    expect(JSON.stringify(broker.answerRequest({ id: asked.id, value: "token-value-1\r\n" }))).not.toContain("token-value-1");
    expect((await waiting).state).toBe("added");
    expect(broker.all()[0]).toMatchObject({ name: "github-token", kind: "token", hosts: ["https://api.github.com"] });
    expect(() => broker.request(me, { name: "github-token", why: "x" })).toThrow(/you may use it/);
    const no = broker.request(me, { name: "other", why: "x" });
    broker.answerRequest({ id: no.id, decline: true });
    expect((await broker.waitRequest(no, 1000)).state).toBe("declined");
  });
});

describe("placing a secret in a request", () => {
  const secret = { value: "p&ss", username: "me" };
  test("in each place", () => {
    const at = { url: "http://x.test/a?b=1" };
    expect(placeSecret({ ...at, headers: { authorization: "mine" } }, "bearer", undefined, secret).headers).toEqual({ Authorization: "Bearer p&ss" });
    expect(placeSecret(at, "basic", undefined, secret).headers).toEqual({ Authorization: `Basic ${btoa("me:p&ss")}` });
    expect(placeSecret(at, "basic", undefined, { value: "key1" }).headers).toEqual({ Authorization: `Basic ${btoa("key1:")}` });
    expect(placeSecret(at, "query", "k", secret).url).toBe("http://x.test/a?b=1&k=p%26ss");
    expect(placeSecret({ ...at, json: { a: { b: 1 } } }, "body_field", "a.password", secret, "user").json).toEqual({ a: { b: 1, password: "p&ss" }, user: "me" });
    expect(placeSecret({ ...at, body: "a=1", headers: { "Content-Type": "application/x-www-form-urlencoded" } }, "body_field", "pw", secret).body).toBe("a=1&pw=p%26ss");
    expect(() => placeSecret(at, "header", undefined, secret)).toThrow(/Give key/);
    expect(() => placeSecret(at, "header", "Host", secret)).toThrow(/not sent as/);
    expect(() => placeSecret({ ...at, json: {} }, "body_field", "__proto__.x", secret)).toThrow(/not a field/);
  });
});

test("credentials of other programs are read in both ways text is stored", () => {
  expect(decodeBlob(Buffer.from("pässword", "utf16le"))).toBe("pässword");
  expect(decodeBlob(Buffer.from("pässword", "utf8"))).toBe("pässword");
  expect(targetPrefix()).toBe(PREFIX);
});

// ---- with the real Credential Manager ----

const windows = process.platform === "win32" ? describe : describe.skip;
windows("with Windows Credential Manager", () => {
  const seen: string[] = [];
  const server: ReturnType<typeof Bun.serve> = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req): Promise<Response> {
      const url = new URL(req.url);
      if (url.pathname === "/away") return new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${server.port}/echo` } });
      const headers = Object.fromEntries(req.headers);
      const body = await req.text();
      seen.push(JSON.stringify({ headers, url: req.url, body }));
      return Response.json({ headers, url: req.url, body, basic: headers.authorization?.startsWith("Basic ") ? atob(headers.authorization.slice(6)) : undefined }, { headers: { "set-cookie": `key=${encodeURIComponent(headers["x-key"] ?? "none")}`, "x-request-id": "r1" } });
    },
  });
  const at = `http://127.0.0.1:${server.port}`;
  const hub = { onSettled: () => {}, get: () => undefined, attachImage: () => {} };
  const box = new Toolbox(hub as any, { notify: () => {}, log: () => {} });
  // The user allows each use that is asked about, once.
  box.asks.onAsk = (ask) => queueMicrotask(() => box.asks.answer(ask.id, "Allow once"));
  const records: string[] = [];
  box.onCall = (record) => void records.push(JSON.stringify(record));
  const app = (path: string, body?: unknown) => area.route!(box, { path, method: body ? "POST" : "GET", body: body ?? {}, query: new URLSearchParams() }) as any;
  const me = caller("live", { cwd: TEST_HOME, roots: [TEST_HOME] });
  const TOKEN = `tok/${"xY7+".repeat(6)}=end`;
  const noLeak = (result: ToolResult, value = TOKEN) => {
    for (const form of [value, encodeURIComponent(value), Buffer.from(value).toString("base64").slice(0, 20)]) expect(result.text).not.toContain(form);
    return result.text;
  };
  afterAll(() => {
    server.stop(true);
    box.shutdown();
    for (const target of windowsVault.targets(PREFIX)) windowsVault.remove(target);
    expect(windowsVault.targets(PREFIX)).toEqual([]);
  });

  test("keeps, replaces, lists and deletes a value", () => {
    const target = `${PREFIX}unit`;
    expect(windowsVault.read(target)).toBeUndefined();
    windowsVault.write(target, { value: "välue 🔑", username: "me" });
    expect(windowsVault.read(target)).toEqual({ value: "välue 🔑", username: "me" });
    windowsVault.write(target, { value: "second" });
    expect(windowsVault.read(target)).toEqual({ value: "second", username: undefined });
    expect(windowsVault.targets(PREFIX)).toEqual([target]);
    expect(windowsVault.remove(target)).toBe(true);
    expect(windowsVault.remove(target)).toBe(false);
    expect(() => windowsVault.write(target, { value: "x".repeat(3000) })).toThrow(/at most 2560/);
  });

  test("a secret is never sent to this computer itself, and once used, no answer, file or log holds it", async () => {
    expect(JSON.stringify(app("set", { name: "echo", kind: "token", value: TOKEN, hosts: ["127.0.0.1"], ask: false }))).not.toContain("xY7");
    expect(noLeak(await box.call("secret_list", me, {}))).toContain("echo (token)");
    // Whatever listens here could be a program an agent started.
    const get = await box.call("secret_http", me, { name: "echo", request: { url: `${at}/echo` }, placement: "header", key: "X-Key" });
    expect(get).toMatchObject({ isError: true });
    expect(get.text).toContain("this computer itself");
    expect(seen.join("\n")).not.toContain(TOKEN);
    // Given to a program instead (the user allows it), the value is hidden from then on.
    const service = box.service<{ resolveForEnv(caller: Caller, name: string, purpose: string): Promise<string> }>("secrets", () => { throw new Error("not made"); });
    expect(await service.resolveForEnv(me, "echo", "a program")).toBe(TOKEN);
    // Another tool that meets the value later answers without it, and so does its file and a report.
    const again = await box.call("http_request", me, { url: `${at}/echo?again=${encodeURIComponent(TOKEN)}` });
    expect(noLeak(again)).toContain("again=«secret:echo»");
    const file = again.text.match(/All of it: (.*)/)![1]!;
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).not.toContain("xY7");
    expect(redact(`output: ${TOKEN}`)).toBe("output: «secret:echo»");
    expect(records.length).toBeGreaterThan(2);
    expect(records.join("\n")).not.toContain("xY7");
    expect(JSON.stringify([app("list"), app("log"), box.view()])).not.toContain("xY7");
  });

  test("this computer is refused by any of its names, before the user is asked", async () => {
    const before = seen.length;
    for (const url of [`http://localhost:${server.port}/echo`, `${at}/away`, `http://[::1]:${server.port}/`]) {
      const refused = await box.call("secret_http", me, { name: "echo", request: { url }, placement: "bearer" });
      expect(refused).toMatchObject({ isError: true });
      expect(refused.text).toContain("this computer itself");
    }
    expect(seen.length).toBe(before);
  });

  test("the kill switch stops uses, not looking", async () => {
    box.freeze("test");
    expect((await box.call("secret_http", me, { name: "echo", request: { url: at }, placement: "bearer" })).text).toMatch(/stopped all agents/);
    expect((await box.call("secret_list", me, {})).isError).toBeFalsy();
    box.unfreeze();
  });

  test("the service is there for the other parts, and deleting removes the value", async () => {
    const service = box.service<{ resolveForEnv(caller: Caller, name: string, purpose: string): Promise<string>; redactor(): (text: string) => string }>("secrets", () => { throw new Error("not made"); });
    app("set", { name: "plain", value: "plain-value-1" });
    const hide = service.redactor();
    expect(hide("plain-value-1")).toBe("plain-value-1");
    expect(await service.resolveForEnv(me, "plain", "a program")).toBe("plain-value-1");
    expect(hide("plain-value-1")).toBe("«secret:plain»");
    expect(app("delete", { name: "plain" })).toEqual({ deleted: true });
    expect(windowsVault.read(`${PREFIX}plain`)).toBeUndefined();
    expect(await failure(service.resolveForEnv(me, "plain", "x"))).toMatch(/no secret/);
  });
});
