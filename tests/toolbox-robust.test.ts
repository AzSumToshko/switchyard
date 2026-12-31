// Patterns and wildcards agents write run in the daemon: the ones that could search for ever are
// refused or stopped, wildcards match in time that grows with the name, and a call that was given
// up stops waiting.
import { TEST_HOME } from "./home";
import { afterAll, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Caller } from "../src/toolbox/outputs";
import { MAX_LINE, Outage, agentPattern, agentRegex, plainSearch, regexPool, riskyPattern, wildcard } from "../src/toolbox/saferegex";
import { processCounts } from "../src/memuse";
import { charsOf, rangesOf } from "../src/toolbox/regexchars";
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

  // Under i a negated class also leaves out what folds into it: [^\0-Ⓩ] leaves out ⓐ-ⓩ, whose
  // capitals are in the range, so its run starts at U+24EA. The sample of characters missed that
  // edge, and these were taken; the three-repeat one runs for hours on a line of "─".
  test("repeats that share characters only past an edge made by case folding are refused", () => {
    const risky: [string, string][] = [
      ["[^\\0-\\u24cf]*[^\\0-@B-`b-\\u24cf\\u2c30-\\uffff]*!", "i"],
      ["[^\\0-\\u24cf]*[^\\0-@B-`b-\\u24cf\\u2c30-\\uffff]*[^\\0-AC-ac-\\u24cf\\u2c30-\\uffff]*!", "i"],
      ["[^\\0-\\u24cf]+[^\\0-@B-`b-\\u24cf\\u2c30-\\uffff]+!", "i"],
      ["(?i:[^\\0-\\u24cf])*(?i:[^\\0-@B-`b-\\u24cf\\u2c30-\\uffff])*!", ""],
      ["[^\\0-\\u24cf]*(?i:[^\\0-@B-`b-\\u24cf\\u2c30-\\uffff])*!", "i"],
      // The same around other letters with a case: Roman numerals, fullwidth Latin, Cyrillic, Greek.
      ["[^\\0-\\u216f]*[^\\0-\\u216f\\u2190-\\uffff]*!", "i"],
      ["[^\\0-\\uff3a]*[^\\0-\\uff40\\uff60-\\uffff]*!", "i"],
      ["[^\\0-\\u042f]*[^\\0-\\u03ff\\u0410-\\u042f\\u0480-\\uffff]*!", "i"],
      ["[^\\0-\\u03a9]*[^\\0-\\u03a9\\u03d0-\\uffff]*!", "i"],
    ];
    for (const [pattern, flags] of risky) {
      expect([pattern, flags, riskyPattern(pattern, flags)]).toEqual([pattern, flags, expect.stringContaining("same text")]);
      expect(() => agentRegex(pattern, flags)).toThrow(/refused/);
    }
    // Without i the folding leaves nothing out, and these share nothing.
    expect(riskyPattern("[^\\0-\\u24cf]*[\\u24b6-\\u24cf]*!", "")).toBeUndefined();
    expect(riskyPattern("[^\\0-\\u24cf]*[\\u24b6-\\u24cf]*!", "i")).toBeUndefined();
  });

  // With u, the escapes of a surrogate pair are one character, U+1F600, and a repeat after them
  // repeats all of it; they were read as two, so the repeat seemed apart from [\u{1F600}]*. Without
  // u a pair is two characters, and a repeat after it repeats the second half only.
  test("a character past FFFF is read as JavaScript reads it, with and without u", () => {
    expect(riskyPattern("\\uD83D\\uDE00*[\\u{1F600}]*x", "u")).toMatch(/same text/);
    expect(riskyPattern("😀*[\\u{1F600}]*x", "u")).toMatch(/same text/);
    expect(riskyPattern(".*.*😀*", "")).toMatch(/same text/);
    expect(riskyPattern("😀+[\\uDE00]+x", "")).toMatch(/same text/);
    expect(riskyPattern("😀+[\\uDE00]+x", "u")).toBeUndefined();
    expect(riskyPattern("\\uD83D\\uDE00+[a]*x", "u")).toBeUndefined();
  });

  // Each piece's characters, against JavaScript's own answer for every one of the 65,536 units, as
  // the agents' patterns run (without u): letters, escapes, classes and the dot, with and without i.
  test("the characters each piece matches are exactly those JavaScript matches", () => {
    let seed = 29;
    const random = (below: number) => ((seed = (seed * 1103515245 + 12345) % 2147483648), seed % below);
    const hex = (n: number) => `\\u${n.toString(16).padStart(4, "0")}`;
    const near = [0x41, 0x7a, 0x3000, 0x1680, 0x0400, 0x0130, 0x0131, 0x017f, 0x212a, 0x24b6, 0x24d0, 0x2c00, 0x03c2, 0x1fbe, 0x0390, 0xfb05, 0xff21, 0xab70, 0x13a0, 0xdf, 0x1e9e, 0xd800, 0xfeff];
    const escapes = ["\\d", "\\D", "\\w", "\\W", "\\s", "\\S", "\\t", "\\cA", "\\x41", "\\012", "\\0", "\\b", "\\-", "\\]", "\\c_", "\\c1", "\\8", "\\u"];
    const one = () => (random(4) ? escapes[random(escapes.length)]! : hex(random(3) ? Math.max(0, near[random(near.length)]! - 2 + random(5)) : random(0x10000)));
    const somePiece = (): string => {
      if (random(8) === 0) return ".";
      if (random(4) === 0) return random(2) ? hex(Math.max(0, near[random(near.length)]! - 2 + random(5))) : ["\\d", "\\W", "\\s", "\\x41", "\\cZ"][random(5)]!;
      const parts = Array.from({ length: 1 + random(3) }, () => {
        const from = one();
        if (!from.startsWith("\\u") || from.length !== 6 || random(2)) return from;
        return `${from}-${hex(Math.min(0xffff, parseInt(from.slice(2), 16) + random(random(3) ? 6 : 900)))}`;
      });
      return `[${random(3) ? "" : "^"}${parts.join("")}]`;
    };
    const units = Array.from({ length: 0x10000 }, (_, code) => String.fromCharCode(code));
    let tried = 0;
    for (let round = 0; round < 70; round++) {
      const piece = somePiece();
      for (const flags of piece === "." ? ["", "s"] : ["", "i"]) {
        let regex: RegExp;
        try {
          regex = new RegExp(`^(?:${piece})$`, flags);
        } catch {
          continue;
        }
        tried++;
        const pairs: number[] = [];
        for (let code = 0; code <= 0xffff; code++) if (regex.test(units[code]!)) pairs.push(code, code);
        expect([piece, flags, charsOf(piece, flags)]).toEqual([piece, flags, rangesOf(pairs)]);
      }
    }
    expect(tried).toBeGreaterThan(100);
  });

  // The check runs on the daemon's one thread when a tool call starts: deep nesting used to take a
  // second there, as every group's characters were worked out again for each group around it. It is
  // measured twice when slow, so that a busy computer does not fail it.
  test("the check takes milliseconds, deep nesting and long patterns included", () => {
    riskyPattern("ready", "i");
    const patterns: [string, string][] = [
      [`${"(|".repeat(166)}${")".repeat(166)}`, "i"],
      [`${"(a|".repeat(124)}${")".repeat(124)}`, "i"],
      [`${"(a|".repeat(100)}${")x".repeat(100)}`, "i"],
      [`${"(|".repeat(166)}${")".repeat(166)}`, ""],
      ["\\[\\d{2}:\\d{2}:\\d{2}\\] (?:INFO|WARN|ERROR) [a-z]+=\\d+ ".repeat(9).slice(0, 498), "i"],
      [Array.from({ length: 40 }, (_, n) => `ready${n}`).join("|").slice(0, 490), "i"],
      [`${"[^\\0-\\u24cf]x".repeat(38)}!`, "i"],
    ];
    for (const [pattern, flags] of patterns) {
      const time = () => {
        const started = performance.now();
        riskyPattern(pattern, flags);
        return performance.now() - started;
      };
      let ms = time();
      if (ms >= 100) ms = time();
      expect([pattern.slice(0, 30), ms < 100]).toEqual([pattern.slice(0, 30), true]);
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
        // Mostly near the characters that are spaces, cased (and what case folding takes out of a
        // negated class next to them) or wide, sometimes anywhere.
        const near = [0x3000, 0x1680, 0x2000, 0x0400, 0x0100, 0x4e00, 0xfeff, 0xd800, 0x10a0, 0x1e00, 0x24b6, 0x24d0, 0x24ea, 0x2c00, 0x2c30, 0xff21, 0xff41, 0x017f, 0x212a][random(19)]!;
        const lo = random(4) ? Math.max(0, near - 40 + random(80)) : random(0x10000);
        return [lo, Math.min(0xffff, lo + random(random(4) ? 4 : 600))];
      });
      return `[${random(3) ? "" : "^"}${ranges.map(([lo, hi]) => `${hex(lo!)}-${hex(hi!)}`).join("")}${random(6) ? "" : "\\s"}]`;
    };
    let shared = 0;
    const rounds = 160;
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
    // Refused at once from then on in the same lane, and other searches still work.
    expect(await failure(slow.test("x"))).toMatch(/took too long/);
    const fine = agentPattern("ready", "i");
    expect(await fine.find(["starting", "READY on 3000"])).toMatchObject({ index: 1, at: 0, text: "READY" });
  });

  test("one agent's slow search does not hold up another's: each has a queue of its own", async () => {
    // Both helpers started first: this is about the queues, not how long a process takes to start.
    await Promise.all([agentPattern("a", "", { lane: "session-warm-1" }), agentPattern("b", "", { lane: "session-warm-2" })].map((one) => one.test("ab")));
    const slow = agentPattern(".*y", "", { lane: "session-slow", ms: 5 });
    const going = failure(slow.find(longest));
    await Bun.sleep(50);
    const started = Date.now();
    expect(await agentPattern("ready", "i", { lane: "session-quick" }).test("READY")).toBe(true);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(await going).toMatch(/took too long/);
    // Round 19: what one lane found slow once is refused in that lane, and searched again in another
    // (once may be a busy computer, or one agent's own text); found slow in two lanes, it is refused
    // in every lane; and ten minutes after the last time, it is tried again.
    expect(await failure(slow.test("y"))).toMatch(/took too long/);
    expect(await agentPattern(".*y", "", { lane: "session-other" }).test("y")).toBe(true);
    expect(await failure(agentPattern(".*y", "", { lane: "session-slow-2", ms: 5 }).find(longest))).toMatch(/took too long/);
    expect(await failure(agentPattern(".*y", "", { lane: "session-third" }).test("y"))).toMatch(/took too long/);
    try {
      setSystemTime(new Date(Date.now() + 11 * 60_000));
      expect(await agentPattern(".*y", "", { lane: "session-slow" }).test("y")).toBe(true);
    } finally {
      setSystemTime();
    }
  });

  // A search that runs out of time stops its helper process at once, so no core is left busy with
  // it, and the next search starts a new one.
  test("a search that runs out of time stops its helper, and the next search starts a new one", async () => {
    const before = { pool: regexPool(), helpers: processCounts() };
    // Patterns of this test alone: one that ran out of time in two lanes anywhere in the process (all
    // test files share one in CI) is refused at once for a while, and not counted as stopped again.
    const slowOnes = [agentPattern(".*late-a-q", "", { lane: "late-a", ms: 5 }), agentPattern(".*late-b-z", "", { lane: "late-b", ms: 5 })].map((one) => failure(one.find(longest)));
    await Bun.sleep(1);
    const waiting = agentPattern("ready", "i", { lane: "late-c" }).test("READY");
    expect(await waiting).toBe(true);
    expect(await Promise.all(slowOnes)).toEqual([expect.stringMatching(/took too long/), expect.stringMatching(/took too long/)]);
    expect(regexPool().stopped).toBe(before.pool.stopped + 2);
    expect(processCounts().stopped).toBe(before.helpers.stopped + 2);
    expect(regexPool().running).toBeLessThanOrEqual(2);
  });

  // The 17th review's probe, shortened: two agents send search after search that runs past its
  // time (each a new pattern, given 50 ms on text that takes about half a second), while a third
  // waits for "ready". Ended Workers used to keep running, and once a cap on them was reached, every other
  // agent's wait failed as "busy" for as long as the searches ran. Now each is stopped at its
  // deadline, and the third agent's waits all succeed.
  test("searches that never end by themselves do not make another agent's waits fail", async () => {
    const before = processCounts();
    const attack = async (lane: string) => {
      const said: string[] = [];
      for (let n = 0; n < 4; n++) said.push(await failure(agentPattern(`.*${lane}${n}`, "", { lane, ms: 50 }).find(longest)));
      return said;
    };
    const attackers = Promise.all([attack("attack-a"), attack("attack-b")]);
    const waits: Promise<boolean>[] = [];
    for (let n = 0; n < 6; n++) {
      await Bun.sleep(150);
      waits.push(agentPattern("ready", "i", { lane: "victim" }).test(`starting\nREADY ${n}`));
    }
    expect(await Promise.all(waits)).toEqual(Array(6).fill(true));
    expect((await attackers).flat().every((said) => /took too long/.test(said))).toBe(true);
    // Every one of them was stopped, and at most the two helpers run now.
    expect(processCounts().stopped - before.stopped).toBe(8);
    expect(regexPool().running).toBeLessThanOrEqual(2);
    expect(regexPool().waiting).toBe(0);
  }, 120_000);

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

// 19/2.2: a search helper that cannot be started made every search wait for it, up to 15 s each.
describe("when the search helper cannot be started", () => {
  test("after two failures in a row the helpers are left alone for a while, and one that works ends that", () => {
    const outage = new Outage(1000);
    outage.failed(0);
    expect(outage.now(10)).toBe(false);
    outage.failed(20);
    expect([outage.now(30), outage.now(1019), outage.now(1021)]).toEqual([true, true, false]);
    outage.worked();
    outage.failed(2000);
    expect(outage.now(2001)).toBe(false);
  });

  test("a plain word or phrase is still searched, as the helper would; a real pattern is not", () => {
    expect(plainSearch("Ready", "i", ["starting", "server is ready now"])).toEqual({ index: 1, at: 10, text: "ready" });
    expect(plainSearch("Ready", "", ["server is ready"])).toBeNull();
    expect(plainSearch(new RegExp("a/b").source, "", ["x a/b"])).toEqual({ index: 0, at: 2, text: "a/b" });
    expect(plainSearch("listening on port", "i", ["Listening on port 3000"])?.at).toBe(0);
    for (const pattern of ["ready|up", "a.*b", "^x", "x+", "(a)", "[ab]", "a{2}", "a\\d", "end$", "a?"]) expect([pattern, plainSearch(pattern, "", ["a"])]).toEqual([pattern, undefined]);
  });
});
