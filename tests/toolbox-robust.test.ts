// Patterns and wildcards agents write run in the daemon: the ones that could search for ever are
// refused or stopped, wildcards match in time that grows with the name, and a call that was given
// up stops waiting.
import { TEST_HOME } from "./home";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Caller } from "../src/toolbox/outputs";
import { MAX_LINE, agentPattern, agentRegex, riskyPattern, wildcard } from "../src/toolbox/saferegex";
import { workerCounts } from "../src/memuse";
import { ServeService, looseRegex } from "../src/toolbox/serve";
import { globRule } from "../src/toolbox/system/files";

void TEST_HOME;

const failure = (call: Promise<unknown>): Promise<string> => call.then(() => "it did not fail", (err) => String(err?.message ?? err));

describe("patterns agents write", () => {
  test("shapes that backtrack without end are refused, with the reason", () => {
    for (const risky of ["(a+)+$", "(a|a)*", "(\\w+\\s?)*", "(a)\\1", "(?<x>a)\\k<x>", "(a{1,3})+", "x".repeat(501)]) {
      expect(riskyPattern(risky)).toBeString();
      expect(() => agentRegex(risky)).toThrow(/refused/);
    }
  });

  // Repeats in a row that can trade characters take time that grows as a power of the line: these
  // used to pass, and a search with one kept a core busy for minutes after its worker was ended.
  test("repeats in a row that can match the same text are refused", () => {
    const risky = [".*.*.*.*.*x", "\\w*\\w*\\w*\\w*z", "a*a*a*a*a*b", ".*.*x", ".*a.*x", "foo.*bar.*baz", "\\w+\\w+x", "\\w+\\s?\\w+x", "\\d+x?\\d+y", ".*\\d+.*x", "(.*)(.*)x", "(?:ab)+(?:ab)+x", ".{0,1000}.{0,1000}x", `${".?".repeat(16)}x`, ".*(?=.*a)b", "[a\\u4e01]*[\\u4e01b]*x"];
    for (const pattern of risky) {
      expect(riskyPattern(pattern)).toBeString();
      expect(() => agentRegex(pattern)).toThrow(/refused/);
    }
    // Each choice with a repeat costs a search of its own.
    expect(riskyPattern(".*b|.*c")).toMatch(/choices/);
    expect(riskyPattern(".*.*x")).toMatch(/same text/);
  });

  // Agents' patterns run without the u flag, where \c, \u, \x and \p are read loosely: \u{0,4000}
  // is the letter u repeated, and \c( is a backslash, a c and a group. These used to be misread,
  // and a pattern that could not be read was taken; one took 10 s on 500 characters.
  test("escapes are read as JavaScript reads them without the u flag", () => {
    const risky = ["\\c(.*.*.*.*x)", "\\u(.*.*.*.*x)", "\\x(.*.*.*.*x)", "\\p{(.*.*.*.*x)}", "\\u{0,4000}\\u{0,4000}\\u{0,4000}x", "\\P{(.*.*x)}", "\\c1(.*.*x)", "\\c_(.*.*x)", "\\u1(.*.*x)", "\\x4(.*.*x)", "\\x{0,4000}\\x{0,4000}x", "\\p{0,4000}\\p{0,4000}x", "\\c{0,40}c{0,40}x", "\\u{2,}u+x", "\\012(.*.*x)", "(?i:\\d*)\\d*x", "\\d*(?-i:\\d*x)"];
    for (const pattern of risky) {
      expect([pattern, riskyPattern(pattern, "i")]).toEqual([pattern, expect.stringContaining("same text")]);
      expect(() => agentRegex(pattern)).toThrow(/refused/);
    }
    // The same escapes where they name one character, or stand alone, are taken.
    for (const fine of ["\\cA.*x", "\\u0041.*x", "\\x41.*x", "\\p.*x", "\\u{3}abc", "\\c+\\c+x", "\\012x", "(?i:ready)|done", "[\\c_]x", "\\u{110000}x"]) {
      expect([fine, riskyPattern(fine, "i")]).toEqual([fine, undefined]);
    }
    // With u, \u{...} and \p{...} are one character each.
    expect(riskyPattern("\\u{1F600}+x", "u")).toBeUndefined();
    expect(riskyPattern("(\\p{L}\\d)+", "u")).toBeUndefined();
    expect(riskyPattern("\\p{L}*\\p{L}*x", "u")).toMatch(/same text/);
    // What cannot be read as a pattern is refused, not taken.
    expect(riskyPattern("a)")).toMatch(/could not be read/);
  });

  test("repeats that cannot trade characters, or that end the pattern, are taken", () => {
    const fine = ["listening on .*:\\d+", "\\d+\\.\\d+\\.\\d+", "Compiled.*in \\d+(\\.\\d+)?s", "error.*:.*", "(?:http|https)://[^\\s/]+(?::\\d+)?/\\S*", "[^,]*,[^,]*,[^,]*x", "[a-z]*\\d+[a-z]*x", "\\w+\\s+\\w+", "^\\s*$", "^(?:INFO|WARN|ERROR)\\b.*", "\\[\\d{2}:\\d{2}:\\d{2}\\] .*done", "ready in \\d+ ?ms", "\\bport\\s*[:=]\\s*\\d+"];
    for (const pattern of fine) expect([pattern, riskyPattern(pattern, "i")]).toEqual([pattern, undefined]);
  });

  test("everyday patterns are taken as they are", () => {
    for (const fine of ["ready|listening", "Local:\\s+http", "(foo|bar)?", "(ab){2,5}", "[(]+", "\\(a+\\)+", "compiled (successfully|with warnings)"]) {
      expect(riskyPattern(fine)).toBeUndefined();
      expect(agentRegex(fine).source).toBe(new RegExp(fine).source);
    }
  });

  test("text that is not a pattern is matched as written", async () => {
    const loose = looseRegex("price (in $");
    expect(await loose.test("the price (in $) went up")).toBe(true);
    expect(await loose.test("price in")).toBe(false);
    expect(() => agentRegex("price (in $")).toThrow(/not a regular expression/);
  });

  // What passes the shape check ends by itself, in well under a second on the worst text; a search
  // is given 5 ms here so that it runs out of time.
  const longest = Array.from({ length: 16 }, () => "a".repeat(MAX_LINE));
  test("a search that takes too long is answered as such, and the daemon goes on", async () => {
    const slow = agentPattern(".*x", "", { ms: 5 });
    const started = Date.now();
    expect(await failure(slow.find(longest))).toMatch(/took too long/);
    expect(Date.now() - started).toBeLessThan(5000);
    // Refused at once from then on, and other searches still work.
    expect(await failure(slow.test("x"))).toMatch(/took too long/);
    const fine = agentPattern("ready", "i");
    expect(await fine.find(["starting", "READY on 3000"])).toMatchObject({ index: 1, at: 0, text: "READY" });
  });

  test("one agent's slow search does not hold up another's: each has a queue of its own", async () => {
    const slow = agentPattern(".*y", "", { lane: "session-slow", ms: 5 });
    const going = failure(slow.find(longest));
    await Bun.sleep(50);
    const started = Date.now();
    expect(await agentPattern("ready", "i", { lane: "session-quick" }).test("READY")).toBe(true);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(await going).toMatch(/took too long/);
    // What one lane found slow is refused in every lane.
    expect(await failure(agentPattern(".*y", "", { lane: "session-other" }).test("y"))).toMatch(/took too long/);
  });

  // A worker whose search ran out of time is not held for the other agents' searches: when one
  // waits for a worker, the late one is ended and a fresh one started.
  test("a search waiting for a worker gets a fresh one when the pool's are past their time", async () => {
    const before = workerCounts().ended;
    const slowOnes = [agentPattern(".*q", "", { lane: "late-a", ms: 5 }), agentPattern(".*z", "", { lane: "late-b", ms: 5 })].map((one) => failure(one.find(longest)));
    await Bun.sleep(1);
    const waiting = agentPattern("ready", "i", { lane: "late-c" }).test("READY");
    expect(await waiting).toBe(true);
    expect(await Promise.all(slowOnes)).toEqual([expect.stringMatching(/took too long/), expect.stringMatching(/took too long/)]);
    expect(workerCounts().ended).toBeGreaterThan(before);
  });

  test("only the end of a long output is searched, and lines are cut", async () => {
    const lines = Array.from({ length: 50_000 }, (_, n) => `line ${n}`);
    const found = await agentPattern("line 49999$", "").find(lines);
    expect(found?.index).toBe(49_999);
    expect(await agentPattern("line 3$", "").find(lines)).toBeUndefined();
    expect(await agentPattern("tail", "").find([`${"a".repeat(MAX_LINE)}tail`])).toBeUndefined();
    // test() reads line by line too.
    expect(await agentPattern("tail", "").test(`${"a".repeat(MAX_LINE)}tail`)).toBe(false);
    expect(await agentPattern("^tail$", "m").test(`${"a".repeat(MAX_LINE)}\ntail`)).toBe(true);
  });
});

describe("wildcards", () => {
  test("star and question mark, without case", () => {
    expect(wildcard("a*b?c").test("AxxbZc")).toBe(true);
    expect(wildcard("a*b?c").test("abc")).toBe(false);
    expect(globRule("*.config.ts").test("vite.config.ts")).toBe(true);
    expect(globRule("a?c.*").test("abbc.txt")).toBe(false);
    expect(globRule("*.TS").test("x.ts")).toBe(true);
    expect(wildcard("a.c").test("abc")).toBe(false); // a dot is a dot
  });

  test("many stars against a long name that does not match finish at once", () => {
    const started = Date.now();
    expect(wildcard(`${"*a".repeat(30)}*b`).test("a".repeat(10_000))).toBe(false);
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe("a call that was given up", () => {
  const dir = mkdtempSync(join(tmpdir(), "sy-robust-"));
  // A program that prints and never answers on a port, so serve_start waits for its log.
  writeFileSync(join(dir, "slow.ts"), "console.log('warming up'); setInterval(() => {}, 1000);\n");
  const serve = new ServeService();
  afterAll(() => serve.shutdown());

  test("serve_start stops waiting, and what it started goes", async () => {
    const control = new AbortController();
    const caller: Caller = { key: "task-robust1", label: "t", taskId: "robust1", cwd: dir, roots: [dir], signal: control.signal };
    setTimeout(() => control.abort(), 1500);
    const started = Date.now();
    const said = await failure(serve.start(caller, { command: `${JSON.stringify(process.execPath)} slow.ts`, name: "slow", ready_log: "never printed", timeout_seconds: 60 }));
    expect(said).toMatch(/cancelled/);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(serve.list().find((one) => one.name === "slow")?.state).toBe("stopped");
  });

  test("a ready pattern that could search for ever is refused before anything starts", async () => {
    const caller: Caller = { key: "task-robust2", label: "t", taskId: "robust2", cwd: dir, roots: [dir] };
    expect(await failure(serve.start(caller, { command: "echo hi", ready_log: "(a+)+$" }))).toMatch(/refused.*Nothing was started/s);
    expect(serve.list().some((one) => one.owner === "task-robust2")).toBe(false);
  });
});
