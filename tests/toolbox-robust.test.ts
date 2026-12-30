// Patterns and wildcards agents write run in the daemon: the ones that could search for ever are
// refused or stopped, wildcards match in time that grows with the name, and a call that was given
// up stops waiting.
import { TEST_HOME } from "./home";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Caller } from "../src/toolbox/outputs";
import { MAX_LINE, agentPattern, agentRegex, regexPool, riskyPattern, setRegexPoolLimits, wildcard } from "../src/toolbox/saferegex";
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

  // Which characters two repeats share used to be judged on a sample: ASCII and a few others. A class
  // that leaves out all but a character the sample missed (U+3000, which \s matches too), or a group
  // that turns a flag on ((?s:.*) matches \r), was judged apart from its neighbour; such patterns ran
  // for 38 s on one line, and the three-repeat form for hours.
  test("repeats that share a character outside ASCII, or under a group's own flags, are refused", () => {
    const risky: [string, string][] = [
      ["(?s:.*)\\r*!", ""],
      ["(?s:.*)\\r*!", "i"],
      ["\\s*[^\\x01-\\u2fff\\u3001-\\uffff]*!", "i"],
      ["\\s*[^\\x01-\\u2fff\\u3001-\\uffff]*[^\\x00\\x02-\\u2fff\\u3001-\\uffff]*!", "i"],
      ["\\s*[^\\x01-\\u2fff\\u3001-\\uffff]*\\s*[^\\x01-\\u2fff\\u3001-\\uffff]*!", ""],
      ["(?s:.)*\\u2028*x", ""],
      ["(?s:[^a])*\\n+x", ""],
      ["(?s-i:.)*\\n*x", "i"],
      ["(?-s:.*)\\x85*x", "s"],
      ["(?i:a)*A*x", ""],
      ["(?i:[\\u0400-\\u042f])*[\\u0450-\\u045f]*x", ""],
      ["[\\u0400-\\u042f]*[\\u0450-\\u045f]*x", "i"],
      ["(?i:[\\u0100])*\\u0101*y", ""],
      ["[^\\x00-\\u0500\\u0502-\\uffff]*[\\u0400-\\u0600]*x", ""],
      ["[\\u4e00-\\u4e10]*[\\u4e05-\\u4e20]+x", ""],
      ["\\S*[^\\x00-\\uffef]*x", ""],
      ["[^\\x00-\\ud7ff]*[\\ue000-\\uffff]*x", ""],
    ];
    // Every character \s matches past ASCII, alone in a negated class.
    for (const code of [0xa0, 0x1680, 0x2000, 0x2005, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff]) {
      const hex = (n: number) => n.toString(16).padStart(4, "0");
      risky.push([`\\s*[^\\x01-\\u${hex(code - 1)}\\u${hex(code + 1)}-\\uffff]*!`, "i"]);
      risky.push([`[\\s\\d]*[^\\x00-\\u${hex(code - 1)}\\u${hex(code + 1)}-\\uffff]+!`, ""]);
    }
    for (const [pattern, flags] of risky) {
      expect([pattern, flags, riskyPattern(pattern, flags)]).toEqual([pattern, flags, expect.stringContaining("same text")]);
      expect(() => agentRegex(pattern, flags)).toThrow(/refused/);
    }
    // Groups that turn a flag on or off where the repeats then share nothing, and classes that only
    // seem to meet, are taken.
    for (const [fine, flags] of [["(?-s:.*)\\n*x", "s"], ["(?i:ready)|done", ""], ["(?s:.*)done", ""], ["\\s*[^\\s]*!", "i"], ["[^\\x01-\\u2fff\\u3001-\\uffff]*x", ""], ["(?-i:a)*(?-i:A)*x", "i"], ["[\\u4e00-\\u4e10]*[\\u4e11-\\u4e20]+x", ""], ["(?i:k)*\\u212a*!", ""], ["\\d+(?i:[a-f])+x", ""]] as const) {
      expect([fine, flags, riskyPattern(fine, flags)]).toEqual([fine, flags, undefined]);
    }
  });

  // The sets two classes match, tried for every character of the plane against what the checker
  // says: two repeats that share one character must be refused, and two that share none taken.
  test("whether two classes share a character is judged as the whole plane says", () => {
    let seed = 17;
    const random = (below: number) => ((seed = (seed * 1103515245 + 12345) % 2147483648), seed % below);
    const hex = (n: number) => `\\u${n.toString(16).padStart(4, "0")}`;
    const someClass = (): string => {
      const ranges = Array.from({ length: 1 + random(3) }, () => {
        // Mostly near the characters that are spaces, cased or wide, sometimes anywhere.
        const near = [0x3000, 0x1680, 0x2000, 0x0400, 0x0100, 0x4e00, 0xfeff, 0xd800, 0x10a0, 0x1e00][random(10)]!;
        const lo = random(4) ? Math.max(0, near - 40 + random(80)) : random(0x10000);
        return [lo, Math.min(0xffff, lo + random(random(4) ? 4 : 600))];
      });
      return `[${random(6) ? "" : "^"}${ranges.map(([lo, hi]) => `${hex(lo!)}-${hex(hi!)}`).join("")}${random(6) ? "" : "\\s"}]`;
    };
    let shared = 0;
    const rounds = 80;
    for (let round = 0; round < rounds; round++) {
      const [a, b] = [someClass(), someClass()];
      const flags = random(2) ? "i" : "";
      const [one, two] = [new RegExp(`^${a}$`, flags), new RegExp(`^${b}$`, flags)];
      let meet = false;
      for (let code = 0; code <= 0xffff && !meet; code++) meet = one.test(String.fromCharCode(code)) && two.test(String.fromCharCode(code));
      if (meet) shared++;
      const said = riskyPattern(`${a}*${b}*!`, flags);
      expect([a, b, flags, said === undefined ? "taken" : "refused"]).toEqual([a, b, flags, meet ? "refused" : "taken"]);
    }
    // Both kinds were tried.
    expect(shared).toBeGreaterThan(10);
    expect(rounds - shared).toBeGreaterThan(10);
  });

  // Ordinary patterns, built at random from the parts agents write when they wait for output, are
  // all taken, and each is judged quickly.
  test("a fuzz of ordinary patterns is taken", () => {
    let seed = 7;
    const random = (below: number) => ((seed = (seed * 1103515245 + 12345) % 2147483648), seed % below);
    const pick = <T>(list: readonly T[]): T => list[random(list.length)]!;
    const words = ["ready", "listening", "Local", "compiled", "server", "port", "error", "done", "Started", "build", "\\[INFO\\]", "v\\d+\\.\\d+", "\\u2713", "\\u2728 ok", "(?:ok|OK)", "(?i:warn)", "\\bhttp"];
    // A repeat, and a character it cannot match that follows it.
    const repeats = [["\\d+", ":"], ["\\d+", " ms"], ["[a-z]+", "="], ["\\w+", " "], ["\\s+", "at"], ["[^,]*", ","], ["[^\\s]+", " "], ["\\d{2,4}", "-"], ["[0-9a-f]+", "\\)"], ["\\S+", "\\s"], ["[^\\u3000]*", "\\u3000"]] as const;
    for (let round = 0; round < 300; round++) {
      const parts: string[] = [];
      if (random(4) === 0) parts.push("^");
      const count = 1 + random(4);
      for (let n = 0; n < count; n++) {
        parts.push(pick(words));
        if (random(2)) {
          const [repeat, stop] = pick(repeats);
          parts.push(random(2) ? " " : "", repeat, stop);
        } else parts.push(pick([" ", ": ", "\\s*", " on "]));
      }
      if (random(3) === 0) parts.push(".*");
      if (random(5) === 0) parts.push("$");
      const pattern = parts.join("");
      const flags = pick(["", "i", "im"]);
      const started = performance.now();
      expect([pattern, flags, riskyPattern(pattern, flags)]).toEqual([pattern, flags, undefined]);
      expect(performance.now() - started).toBeLessThan(2000);
    }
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

  // Ending a worker does not stop its search, and costs its memory for good, so the pool ends at
  // most a few, and only so many may still be running at once. Past that, a waiting search is
  // refused after a while, and no new worker is started for it.
  test("past the pool's limit on ended workers, a waiting search is refused and nothing more is ended", async () => {
    const before = { pool: regexPool(), workers: workerCounts() };
    const old = setRegexPoolLimits({ mostEnded: before.pool.ended, waitMs: 50 });
    try {
      const slowOnes = [agentPattern(".*k", "", { lane: "capped-a", ms: 5 }), agentPattern(".*j", "", { lane: "capped-b", ms: 5 })].map((one) => failure(one.find(longest)));
      await Bun.sleep(1);
      expect(await failure(agentPattern("ready", "i", { lane: "capped-c" }).test("READY"))).toMatch(/busy/);
      expect(regexPool().ended).toBe(before.pool.ended);
      expect(workerCounts().ended).toBe(before.workers.ended);
      expect(await Promise.all(slowOnes)).toEqual([expect.stringMatching(/took too long/), expect.stringMatching(/took too long/)]);
      // The same with room in all, but as many ended workers still running as are allowed.
      setRegexPoolLimits({ mostEnded: 1000, mostEndedRunning: 0 });
      const more = [agentPattern(".*m", "", { lane: "capped-d", ms: 5 }), agentPattern(".*n", "", { lane: "capped-e", ms: 5 })].map((one) => failure(one.find(longest)));
      await Bun.sleep(1);
      expect(await failure(agentPattern("ready", "i", { lane: "capped-f" }).test("READY"))).toMatch(/busy/);
      expect(regexPool().ended).toBe(before.pool.ended);
      await Promise.all(more);
    } finally {
      setRegexPoolLimits(old);
    }
    // Once the late searches are done, the workers are free again.
    expect(await agentPattern("ready", "i", { lane: "capped-g" }).test("READY")).toBe(true);
  });

  test("an ended worker counts as running until its search is over", async () => {
    const until = Date.now() + 50_000;
    while (regexPool().endedRunning > 0 && Date.now() < until) await Bun.sleep(50);
    expect(regexPool().endedRunning).toBe(0);
    expect(regexPool().ended).toBeGreaterThan(0);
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
