// The logs of the Docker page, without a page: colour codes, data in a line, searching, levels, the
// sums behind the list that draws only what is in sight, and a stream that goes on after the
// daemon has forgotten its session (ui/src/desktop/docker/logs).
import { expect, test } from "bun:test";
import type { LogLine, LogRead } from "../src/docker/types";
import { arrange, columnAt, density, entryOf, extend, heightOf, indexAmong, indexIn, lineAt, LINE, merge, number, selectedText, stack, type Entry, type Want } from "../ui/src/desktop/docker/logs/lay";
import { looksOf } from "../ui/src/desktop/docker/logs/Marker";
import { LogStream, MOST, Reader } from "../ui/src/desktop/docker/logs/stream";
import { agoOf, ansi, carried, continues, dress, labelsOf, levelPasses, nearest, pieces, plainOf, searchFor } from "../ui/src/desktop/docker/logs/text";

let seq = 0;
const line = (text: string, more: Partial<LogLine> = {}): LogLine => ({ seq: ++seq, c: "a", at: 1000 * seq, err: false, level: null, text, ...more });
const entries = (...lines: LogLine[]): Entry[] => { const reader = new Reader(); return number(lines.map((one) => reader.take(one))); };
const all: Want = { level: "all", find: null, only: false, container: "", after: null, days: false };
const shown = (kept: Entry[], want: Partial<Want> = {}) => arrange(kept, { ...all, ...want });
const said = (view: Entry[]) => view.map((entry) => entry.note?.text ?? entry.plain);

// ---------------- a line ----------------

test("colour codes become places with classes, and are gone from the text", () => {
  const text = "\x1b[2m12:00\x1b[0m \x1b[1;31mfailed\x1b[22m badly\x1b[39m, on \x1b[41;97m port \x1b[0m";
  expect(plainOf(text)).toBe("12:00 failed badly, on  port ");
  expect(ansi(text)).toEqual([
    { from: 0, to: 5, cls: "a-dim" }, { from: 6, to: 12, cls: "a-red a-bold" }, { from: 12, to: 18, cls: "a-red" }, { from: 23, to: 29, cls: "a-b-white on-red" },
  ]);
  // Joined again, the pieces are the text: nothing is lost where looks and finds overlap.
  const cut = pieces(plainOf(text), ansi(text), [[4, 8]]);
  expect(cut.map((piece) => piece.text).join("")).toBe(plainOf(text));
  expect(cut.filter((piece) => piece.hit).map((piece) => piece.text)).toEqual(["0", " ", "fa"]);
});

test("a colour written out is taken for the nearest the theme has, in every way of writing it", () => {
  const cls = (code: string) => ansi(`\x1b[${code}mx`)[0]?.cls;
  expect(cls("38;5;1")).toBe("a-red");
  expect(cls("38;5;208")).toMatch(/yellow/);
  expect(cls("38;2;80;200;120")).toMatch(/green/);
  expect(cls("38:2::80:200:120")).toMatch(/green/);
  expect(cls("48;2;10;20;200")).toMatch(/^on-.*blue/);
  expect(cls("38;5;244;1")).toBe("a-b-black a-bold");
  expect(cls("7")).toBe("on-ink");
  expect(cls("7;32")).toBe("on-green");
  expect(cls("38;5")).toBeUndefined();
  expect(cls("99999;;;")).toBeUndefined();
  expect(nearest(250, 250, 250)).toBe("b-white");
});

test("what steers a terminal and cannot be seen is not in the text", () => {
  expect(plainOf("\x1b]0;title\x07a\x1b[2Kb\x1b(Bc\x00d\te")).toBe("abcd\te");
  expect(ansi("no colours <b>here</b>")).toEqual([]);
});

test("a line of data keeps its text; names step back and the message comes forward", () => {
  const text = '{"level":"info","msg":"it said \\"yes\\"","ms":12}';
  const of = (cls: string) => dress(text).filter((run) => run.cls === cls).map((run) => text.slice(run.from, run.to));
  expect(of("j-said")).toEqual(['it said \\"yes\\"']);
  expect(of("j-name")).toEqual(['"msg":', '"ms":']);
  // The view says these itself. Only those of the line, not of something in it, and never the last one with its bracket.
  expect(of("j-skip")).toEqual(['"level":"info",']);
  const skipped = (whole: string) => dress(whole).filter((run) => run.cls === "j-skip").map((run) => whole.slice(run.from, run.to));
  expect(skipped('{"level":30,"time":1766620800000,"job":{"time":"5 s","n":1},"ts":1}')).toEqual(['"level":30,', '"time":1766620800000,']);
  expect(skipped('ts=2026-12-25T01:00:00Z level=info msg="up" n=1')).toEqual(["ts=2026-12-25T01:00:00Z ", "level=info "]);
  expect(dress("2026-12-25 01:53:37.961 UTC [475] LOG: up")).toEqual([{ from: 0, to: 27, cls: "j-name" }]);
  const pairs = 'level=warn msg="Scrape failed" target=http://api';
  expect(dress(pairs).filter((run) => run.cls === "j-said").map((run) => pairs.slice(run.from, run.to))).toEqual(['"Scrape failed"']);
  expect(dress("tried again with retry=3 and then it gave up on the whole thing")).toEqual([]);
});

test("the data in a line is found, with what stands before it", () => {
  expect(carried('{"a":1,"b":{"c":[1,2]}}')).toEqual({ before: "", value: { a: 1, b: { c: [1, 2] } } });
  expect(carried('2026-01-01 [worker] INFO {"id":7}')).toEqual({ before: "2026-01-01 [worker] INFO", value: { id: 7 } });
  expect(carried('ts=1 msg="two words" ok=true')).toEqual({ before: "", value: { ts: "1", msg: "two words", ok: "true" } });
  expect(carried('{"cut off":"in the mid')).toBeNull();
  expect(carried("done {}")).toBeNull();
  expect(carried("just words")).toBeNull();
});

test("searching takes words as they are, an expression between slashes, and says what is wrong with a bad one", () => {
  const { find } = searchFor("time.out");
  expect([find!.test("TIME.OUT after 3 s"), find!.test("timeXout")]).toEqual([true, false]);
  expect(searchFor("/time.?out/").find!.places("Timeout, time out")).toEqual([[0, 7], [9, 17]]);
  // A path is not an expression, and one that is none is looked for as it stands.
  expect(searchFor("/api/v2").find!.test("GET /api/v2/orders")).toBe(true);
  expect(searchFor("(").find!.test("f(x)")).toBe(true);
  expect(searchFor("/(/")).toMatchObject({ find: null, problem: expect.stringContaining("Not a valid expression") });
  expect(searchFor("/(a+)+$/")).toMatchObject({ find: null, problem: expect.stringContaining("forever") });
  expect(searchFor("  ")).toEqual({ find: null, problem: "" });
  expect(searchFor("/x*/").find!.places("axxb")).toEqual([[1, 3]]);
});

test("levels: what does not say its level is hidden with a level above information only", () => {
  expect((["all", "info", "warn", "error"] as const).map((filter) => [levelPasses("debug", filter), levelPasses(null, filter), levelPasses("warn", filter), levelPasses("error", filter)])).toEqual([
    [true, true, true, true], [false, true, true, true], [false, false, true, true], [false, false, false, true],
  ]);
});

test("the further lines of an error belong to it, those of others and later ones do not", () => {
  expect(continues("    at main (app.js:1:2)") && continues("Caused by: java.io.IOException") && continues("httpx.ReadTimeout: timed out")).toBe(true);
  expect(continues("listening on 80")).toBe(false);
  const kept = entries(line("ERROR it broke", { at: 0, level: "error" }), line("  at a", { at: 1 }), line("  other", { at: 1, c: "b" }), line("  at b", { at: 2 }), line("ready", { at: 3 }), line("  much later", { at: 9000 }));
  expect(kept.map((entry) => entry.deep)).toEqual(["error", "error", null, "error", null, null]);
  expect(said(shown(kept, { level: "error" }).view)).toEqual(["ERROR it broke", "  at a", "  at b"]);
});

test("what ended a Python program is the last line of its error, and belongs to it", () => {
  const kept = entries(line("Traceback (most recent call last):", { at: 1 }), line('  File "a.py", line 3, in <module>', { at: 1 }), line("    main()", { at: 1 }), line("KeyboardInterrupt", { at: 2 }), line("bye: now", { at: 2 }));
  expect(kept.map((entry) => entry.deep)).toEqual(["error", "error", "error", "error", null]);
});

test("how long ago is short", () => {
  expect([0, 12_000, 75_000, 3 * 3_600_000 + 60_000, 50 * 3_600_000].map((ms) => agoOf(0, ms))).toEqual(["now", "12s", "1m 15s", "3h 1m", "2d 2h"]);
});

// ---------------- the list ----------------

test("what is shown: found lines, one container, what came after clearing; the counts are of all levels", () => {
  const kept = entries(line("one"), line("warn two", { level: "warn", c: "b" }), line("error two", { level: "error" }), line("three", { level: "debug" }));
  const { find } = searchFor("two");
  expect(shown(kept, { find })).toMatchObject({ lines: 4, warnings: 1, errors: 1, longest: 9 });
  expect(shown(kept, { find }).hits.map((entry) => entry.plain)).toEqual(["warn two", "error two"]);
  expect(said(shown(kept, { find, only: true }).view)).toEqual(["warn two", "error two"]);
  expect(said(shown(kept, { container: "b" }).view)).toEqual(["warn two"]);
  expect(said(shown(kept, { after: kept[1]! }).view)).toEqual(["error two", "three"]);
  // What was cleared last has been dropped since: nothing before it is left to hide.
  expect(said(shown(kept.slice(2), { after: kept[1]! }).view)).toEqual(["error two", "three"]);
});

test("a search that takes too long is given up, and the lines stay", () => {
  let clock = 0;
  const kept = entries(...Array.from({ length: 1000 }, (_, n) => line(`line ${n}`)));
  const found = arrange(kept, { ...all, find: searchFor("9").find, only: true }, () => (clock += 200));
  expect(found.slow).toBe(true);
  expect(found.view.length).toBe(1000);
});

test("a divider stands where a new day begins; today alone has none", () => {
  const noon = new Date(2026, 11, 25, 12).getTime();
  const day = 86_400_000;
  const kept = entries(line("old", { at: noon - 2 * day }), line("yesterday", { at: noon - day }), line("now", { at: noon }), line("still", { at: noon + 1 }));
  const { view } = arrange(kept, { ...all, days: true }, () => 0, noon);
  expect(view.map((entry) => entry.note?.kind ?? entry.plain)).toEqual(["day", "old", "day", "yesterday", "day", "now", "still"]);
  expect(arrange(kept.slice(2), { ...all, days: true }, () => 0, noon).view.length).toBe(2);
  // Its place is between the lines, so a line is found among them all the same.
  expect(indexIn(view, kept[2]!)).toBe(5);
});

test("adding new lines and dropping old ones gives the same as working everything out", () => {
  const { find } = searchFor("7");
  for (const want of [all, { ...all, find }, { ...all, find, only: true }, { ...all, level: "warn" as const }, { ...all, container: "b" }]) {
    const reader = new Reader();
    let n = 0;
    const next = () => { n++; return reader.take(line(`line ${n}`, { c: n % 3 ? "a" : "b", level: n % 5 === 0 ? "error" : n % 7 === 0 ? "warn" : null })); };
    const kept = number(Array.from({ length: 100 }, next));
    const found = arrange(kept, want);
    const layout = { number: 1, letters: 5, brief: false };
    let tops = stack(found.view, layout);
    for (let turn = 0; turn < 20; turn++) {
      const fresh = Array.from({ length: 11 }, next);
      for (const entry of fresh) { entry.i = kept.at(-1)!.i + 1; kept.push(entry); }
      const dropped = kept.splice(0, 13);
      const before = found.view.length;
      const gone = extend(found, kept, 11, dropped, want);
      tops = stack(found.view, layout, { tops, gone, same: before - gone });
    }
    const anew = arrange(kept, want);
    expect(said(found.view)).toEqual(said(anew.view));
    expect(found.hits).toEqual(anew.hits);
    expect([found.lines, found.errors, found.warnings]).toEqual([anew.lines, anew.errors, anew.warnings]);
    expect([...tops]).toEqual([...stack(anew.view, layout)]);
  }
});

test("where lines lie: guessed from their length, as measured once they were drawn, and found again by height", () => {
  const { view } = shown(entries(line("short"), line("x".repeat(25)), line("last")));
  const layout = { number: 3, letters: 10, brief: false };
  expect([...stack(view, layout)]).toEqual([0, LINE, LINE * 4, LINE * 5]);
  Object.assign(view[1]!, { high: 40, layout: 3 });
  const tops = stack(view, layout);
  expect([...tops]).toEqual([0, 20, 60, 80]);
  expect([-5, 0, 19, 20, 59, 60, 500].map((y) => lineAt(tops, y))).toEqual([0, 0, 0, 1, 1, 2, 2]);
  // Measured under another width it says nothing.
  expect(heightOf(view[1]!, { number: 4, letters: 0, brief: false })).toBe(LINE);
  // From one line on only: what is before it is taken over.
  Object.assign(view[1]!, { high: 100 });
  expect([...stack(view, layout, { tops, gone: 0, same: 1 })]).toEqual([0, 20, 120, 140]);
  expect(lineAt(new Float64Array(1), 0)).toBe(0);
});

test("older lines are put among the kept ones by their time", () => {
  const kept = entries(line("b1", { at: 10 }), line("a2", { at: 50 }), line("b2", { at: 60 }));
  const older = entries(line("a0", { at: 5 }), line("a1", { at: 30 }));
  const together = number(merge(older, kept), kept[0]!.i - older.length);
  expect(together.map((entry) => entry.plain)).toEqual(["a0", "b1", "a1", "a2", "b2"]);
  expect(together.map((entry) => indexAmong(together, entry))).toEqual([0, 1, 2, 3, 4]);
});

test("selected text goes over lines, begun at either end, without the dividers", () => {
  const kept = entries(line("first line"), line("\x1b[31msecond\x1b[0m"), line("third line"));
  kept.splice(1, 0, entryOf(line(""), null, { kind: "stopped", text: "stopped" }));
  number(kept);
  const { view } = shown(kept);
  const from = { entry: kept[0]!, at: 6 };
  const to = { entry: kept[3]!, at: 5 };
  expect(selectedText(view, { from, to })).toBe("line\nsecond\nthird");
  expect(selectedText(view, { from: to, to: from })).toBe("line\nsecond\nthird");
  expect(selectedText(view, { from: { entry: kept[2]!, at: 4 }, to: { entry: kept[2]!, at: 1 } })).toBe("eco");
});

// ---------------- over time ----------------

test("lines over time fit in their columns, each line in one of them", () => {
  const kept = entries(...Array.from({ length: 600 }, (_, n) => line(n % 50 ? "x" : "bad", { at: 1_700_000_000_000 + n * 1000, level: n % 50 ? null : "error" })));
  const columns = density(kept, 100, null);
  expect(columns.length).toBeLessThanOrEqual(100);
  expect(columns.length).toBeGreaterThan(30);
  expect(columns.reduce((sum, column) => sum + column.lines, 0)).toBe(600);
  expect(columns.reduce((sum, column) => sum + column.errors, 0)).toBe(12);
  expect(columnAt(columns, columns[7]!.from)).toBe(7);
  expect(columnAt(columns, 0)).toBe(0);
  expect(density([], 100, null)).toEqual([]);
});

test("a long quiet time is left out and marked", () => {
  const start = 1_700_000_000_000;
  const week = 7 * 86_400_000;
  const kept = entries(...Array.from({ length: 60 }, (_, n) => line("x", { at: start + n * 1000 })), ...Array.from({ length: 60 }, (_, n) => line("y", { at: start + week + n * 1000 })));
  const columns = density(kept, 100, null);
  const quiet = columns.filter((column) => column.quiet);
  expect(quiet.length).toBe(3);
  expect(quiet[0]!.to - quiet[0]!.from).toBe(week - 59_000);
  // What remains is seen in detail: seconds, not days.
  expect(columns[0]!.to - columns[0]!.from).toBeLessThanOrEqual(2000);
  expect(columns.reduce((sum, column) => sum + column.lines, 0)).toBe(120);
});

test("a container goes by its service, and by its number or its stack where that is not enough", () => {
  const names = { a: { name: "shop-api-1", service: "api" }, b: { name: "bank-api-1", service: "api" }, c: { name: "shop-web-1", service: "web" }, d: { name: "shop-web-2", service: "web" }, e: { name: "shop-db-1", service: "db" }, f: { name: "loose", service: "" }, g: { name: "my_db", service: "cache" } };
  expect([...labelsOf(Object.keys(names), names).values()]).toEqual(["api shop", "api bank", "web-1", "web-2", "db", "loose", "cache"]);
  expect([...labelsOf(["0123456789abcdef"], {}).values()]).toEqual(["0123456789ab"]);
});

test("the services of one stack never look alike", () => {
  const looks = looksOf(Array.from({ length: 12 }, (_, n) => ({ id: `i${n}`, name: `shop-${n}`, stack: "shop" })));
  expect(new Set([...looks.values()].map((look) => `${look.shape} ${look.tint}`)).size).toBe(12);
});

// ---------------- the stream ----------------

/** A daemon that gives what it is told to, one answer after the other, and then waits. */
function daemon(answers: (Partial<LogRead> | Error)[]) {
  const asked: { path: string; body?: any }[] = [];
  let sessions = 0;
  return {
    asked,
    get: async (path: string): Promise<any> => {
      asked.push({ path });
      const next = answers.shift();
      if (next instanceof Error) throw next;
      if (!next) return new Promise(() => {});
      return { seq: next.lines?.at(-1)?.seq ?? 0, lines: [], dropped: 0, ended: [], ...next };
    },
    post: async (path: string, body?: any): Promise<any> => { asked.push({ path, body }); return { id: `s${++sessions}` }; },
  };
}
const settle = () => Bun.sleep(5);

test("a session the daemon has forgotten is opened again, and no line comes twice or is lost", async () => {
  const one = line("one", { seq: 1, at: 10_000 });
  const same = line("same", { seq: 2, at: 11_000 });
  const fake = daemon([
    { lines: [one, same, { ...same, seq: 3 }] },
    new Error("These logs were closed. Open them again."),
    // The new session counts from one again and begins a little earlier than what is lacking.
    { lines: [{ ...same, seq: 1 }, { ...same, seq: 2 }, { ...same, seq: 3 }, line("new", { seq: 4, at: 12_000 })] },
  ]);
  const stream = new LogStream(["a"], () => {}, fake);
  await settle();
  expect(stream.entries.map((entry) => entry.plain)).toEqual(["one", "same", "same", "same", "new"]);
  expect(stream.entries.map((entry) => entry.i)).toEqual([0, 1, 2, 3, 4]);
  expect(fake.asked.filter((call) => call.path.endsWith("/open")).map((call) => call.body)).toEqual([{ ids: ["a"], tail: 2000 }, { ids: ["a"], tail: 5000, since: 8000 }]);
  expect(stream.state).toBe("live");
  stream.close();
  expect(fake.asked.at(-1)).toEqual({ path: "/docker/logs/close", body: { id: "s2" } });
});

test("it keeps the newest twenty thousand, and says what came too fast", async () => {
  const part = (from: number, count: number) => Array.from({ length: count }, (_, n) => line(`${from + n}`, { seq: from + n, at: from + n }));
  const news: (number | undefined)[] = [];
  const stream = new LogStream(["a"], (what) => news.push(what?.dropped.length), daemon([{ lines: part(1, MOST) }, { lines: part(MOST + 101, 5), dropped: 100 }]));
  await settle();
  expect(stream.entries.length).toBe(MOST);
  expect(news).toEqual([0, 6]);
  expect(stream.entries.at(-6)!.note).toEqual({ kind: "lost", text: "100 lines came too fast to be shown" });
  expect(stream.past).toBe("full");
  stream.close();
});

test("a stop and a start become dividers where they happened", async () => {
  const fake = daemon([{ lines: [line("before", { at: 100 }), line("after", { at: 300 })] }]);
  const stream = new LogStream(["a"], () => {}, fake);
  const row = { id: "a", state: "running" as const, startedAt: 50, finishedAt: null, exitCode: null, oom: false };
  // Told before the lines are there: it waits for them.
  stream.watch([row]);
  stream.watch([{ ...row, state: "exited", finishedAt: 200, exitCode: 1 }]);
  await settle();
  expect(said(stream.entries)).toEqual(["before", "stopped (code 1)", "after"]);
  stream.watch([{ ...row, state: "running", startedAt: 400 }]);
  stream.watch([{ ...row, state: "running", startedAt: 500 }]);
  stream.watch([]);
  expect(said(stream.entries).slice(3)).toEqual(["started again", "was restarted", "was removed"]);
  expect(stream.entries.map((entry) => entry.i)).toEqual([0, 1, 2, 3, 4, 5]);
  stream.close();
});

test("older lines are asked for from each container's own oldest", async () => {
  const fake = daemon([{ lines: [line("b", { c: "b", at: 100 }), line("a", { c: "a", at: 900 })] }]);
  const stream = new LogStream(["a", "b"], () => {}, fake);
  await settle();
  // The open read waits for ever; what is asked next is answered.
  fake.get = async (path: string) => { fake.asked.push({ path }); return { lines: [line("b0", { c: "b", at: 50, seq: -2 }), line("a0", { c: "a", at: 500, seq: -1 })], more: false }; };
  await stream.older();
  expect(fake.asked.at(-1)!.path).toContain("ids=a,b&before=900,100&");
  expect(said(stream.entries)).toEqual(["b0", "b", "a0", "a"]);
  expect(stream.past).toBe("start");
  stream.close();
});
