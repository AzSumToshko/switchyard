// What the editor draws around the text (ui/src/lib/editor-surface.ts): which lines sticky
// scroll pins, how deep lines are indented and which guide is the cursor's, and how the minimap
// lays a file out.
import { expect, test } from "bun:test";
import { activeGuide, indentColumns, indentDepths, lineBars, minimapBox, minimapLayout, minimapLine, pinnedScopes, type Geometry, type Scope } from "../ui/src/lib/editor-surface";

// A page where every line is one unit tall, scrolled so that `viewTop` lines are above the top edge.
const page = (viewTop: number): Geometry => ({ top: (line) => line - 1, bottom: (line) => line, viewTop, row: 1 });
const starts = (scopes: Scope[], viewTop: number, max?: number) => pinnedScopes(scopes, page(viewTop), max).rows.map((scope) => scope.start);

// A class on lines 1 to 20 with a method on 3 to 8 and another on 10 to 15, and a function after it.
const FILE: Scope[] = [{ start: 1, end: 20 }, { start: 3, end: 8 }, { start: 10, end: 15 }, { start: 22, end: 30 }];

test("sticky scroll pins nothing while the first lines are in view", () => {
  expect(starts(FILE, 0)).toEqual([]);
  // The class line starts to slide out: it is pinned from that moment.
  expect(starts(FILE, 0.1)).toEqual([1]);
  // The method's first line is exactly where its row would be, so it is not shown twice.
  expect(starts(FILE, 1)).toEqual([1]);
  expect(starts(FILE, 1.2)).toEqual([1, 3]);
});

test("sticky scroll pins the scopes the top of the screen is inside, outermost first", () => {
  expect(starts(FILE, 4)).toEqual([1, 3]);
  // Between the two methods only the class is pinned, then the second method takes the second row.
  expect(starts(FILE, 7)).toEqual([1]);
  expect(starts(FILE, 8)).toEqual([1]);
  expect(starts(FILE, 8.5)).toEqual([1, 10]);
  expect(starts(FILE, 12)).toEqual([1, 10]);
  // Past the class, the function after it is alone in the first row.
  expect(starts(FILE, 20)).toEqual([]);
  expect(starts(FILE, 24)).toEqual([22]);
  expect(starts(FILE, 40)).toEqual([]);
});

test("a pinned row goes up with the last line of its scope", () => {
  // The method ends on line 8 (its bottom edge is at 8) and has the second row.
  expect(pinnedScopes(FILE, page(5))).toEqual({ rows: [FILE[0]!, FILE[1]!], shift: 0 });
  expect(pinnedScopes(FILE, page(6))).toEqual({ rows: [FILE[0]!, FILE[1]!], shift: 0 });
  const leaving = pinnedScopes(FILE, page(6.25));
  expect(leaving.rows).toEqual([FILE[0]!, FILE[1]!]);
  expect(leaving.shift).toBeCloseTo(-0.25);
  expect(pinnedScopes(FILE, page(6.9)).shift).toBeCloseTo(-0.9);
  expect(pinnedScopes(FILE, page(7))).toEqual({ rows: [FILE[0]!], shift: 0 });
  // The class itself leaves the same way.
  expect(pinnedScopes(FILE, page(19.5)).rows).toEqual([FILE[0]!]);
  expect(pinnedScopes(FILE, page(19.5)).shift).toBeCloseTo(-0.5);
});

test("scrolling to a place always shows the same rows, whichever way it was reached", () => {
  const down: string[] = [];
  const up: string[] = [];
  for (let step = 0; step <= 320; step++) down.push(JSON.stringify(pinnedScopes(FILE, page(step / 10))));
  for (let step = 320; step >= 0; step--) up.unshift(JSON.stringify(pinnedScopes(FILE, page(step / 10))));
  expect(up).toEqual(down);
  // One row comes or goes at a time.
  let before = 0;
  for (let step = 0; step <= 320; step++) {
    const count = pinnedScopes(FILE, page(step / 10)).rows.length;
    expect(Math.abs(count - before)).toBeLessThanOrEqual(1);
    before = count;
  }
});

test("sticky scroll keeps to its limit, to scopes of more than one line, and to one row per line", () => {
  const nested: Scope[] = Array.from({ length: 8 }, (_, depth) => ({ start: depth + 1, end: 100 - depth }));
  expect(starts(nested, 50)).toEqual([1, 2, 3, 4, 5]);
  expect(starts(nested, 50, 2)).toEqual([1, 2]);
  // A scope of one line, and one that begins on the line its parent begins on, are passed over.
  expect(starts([{ start: 1, end: 40 }, { start: 1, end: 30 }, { start: 5, end: 5 }, { start: 6, end: 20 }], 10)).toEqual([1, 6]);
  // "}, {": a scope that begins on the line the one before ends on is beside it, not inside it.
  const beside: Scope[] = [{ start: 1, end: 50 }, { start: 2, end: 10 }, { start: 10, end: 30 }, { start: 12, end: 20 }];
  expect(starts(beside, 15)).toEqual([1, 10, 12]);
});

test("a tall first line is pinned as soon as it starts to slide under its row", () => {
  // Line 1 is three rows tall (it is wrapped); the scope on it is pinned once its top is cut off.
  const tall: Geometry = { top: (line) => (line === 1 ? 0 : line + 1), bottom: (line) => line + 2, viewTop: 0.5, row: 1 };
  expect(pinnedScopes([{ start: 1, end: 9 }], tall).rows.length).toBe(1);
  expect(pinnedScopes([{ start: 1, end: 9 }], { ...tall, viewTop: 0 }).rows.length).toBe(0);
});

test("indentation is counted in columns, tabs reaching to the next stop", () => {
  expect(indentColumns("x", 4)).toBe(0);
  expect(indentColumns("    x", 4)).toBe(4);
  expect(indentColumns("\tx", 4)).toBe(4);
  expect(indentColumns("  \tx", 4)).toBe(4);
  expect(indentColumns("\t  x", 8)).toBe(10);
  expect(indentColumns("", 4)).toBe(-1);
  expect(indentColumns("  \t ", 4)).toBe(-1);
});

test("indent depths follow the file's unit, with tabs and with spaces", () => {
  const spaces = ["def f():", "    if x:", "        y()", "    return 1"];
  expect(indentDepths(spaces, 4, 4)).toEqual([0, 1, 2, 1]);
  const tabs = ["func f() {", "\tif x {", "\t\ty()", "\t}", "}"];
  expect(indentDepths(tabs, 4, 4)).toEqual([0, 1, 2, 1, 0]);
  expect(indentDepths(tabs, 8, 8)).toEqual([0, 1, 2, 1, 0]);
  // Two spaces a step; a line continued three columns in is still at the first level.
  expect(indentDepths(["a", "  b", "    c", "   d"], 4, 2)).toEqual([0, 1, 2, 1]);
});

test("a blank line takes the depth of the next line with text", () => {
  const lines = ["class A:", "    def f(self):", "        x = 1", "", "        y = 2", "", "    def g(self):", "        pass", "", "z = 3", ""];
  expect(indentDepths(lines, 4, 4)).toEqual([0, 1, 2, 2, 2, 1, 1, 2, 0, 0, 0]);
  // What is on screen ends in blank lines: the depth of the line that follows them is handed in.
  expect(indentDepths(["    a", "", ""], 4, 4, 2)).toEqual([1, 2, 2]);
  expect(indentDepths(["    a", "", ""], 4, 4)).toEqual([1, 0, 0]);
});

test("the stronger guide is the one of the block the cursor is in", () => {
  const lines = ["class A:", "    def f(self):", "        x = 1", "", "        y = 2", "", "    def g(self):", "        pass", "", "z = 3"];
  const depthOf = (line: number) => { const columns = indentColumns(lines[line - 1]!, 4); return columns < 0 ? -1 : Math.floor(columns / 4); };
  const at = (cursor: number) => activeGuide(depthOf, lines.length, cursor);
  // In the body of f: the second guide, over the body and the blank line inside it.
  expect(at(3)).toEqual({ level: 2, from: 3, to: 5 });
  expect(at(4)).toEqual({ level: 2, from: 3, to: 5 });
  expect(at(5)).toEqual({ level: 2, from: 3, to: 5 });
  // On the line that opens f: the block below it.
  expect(at(2)).toEqual({ level: 2, from: 3, to: 5 });
  // On the class line: the whole body of the class, without the blank line after it.
  expect(at(1)).toEqual({ level: 1, from: 2, to: 8 });
  // The blank line between the methods belongs to what follows it; "pass" has a block of its own.
  expect(at(6)).toEqual({ level: 1, from: 2, to: 8 });
  expect(at(8)).toEqual({ level: 2, from: 8, to: 8 });
  // Not indented, and nothing below it: no guide.
  expect(at(10)).toBeNull();
  expect(at(0)).toBeNull();
  expect(at(11)).toBeNull();
});

test("finding the cursor's block looks no further than its reach", () => {
  const depthOf = (line: number) => (line === 1 ? 0 : 1);
  let asked = 0;
  const counted = (line: number) => { asked++; return depthOf(line); };
  expect(activeGuide(counted, 100_000, 50_000, 100)).toEqual({ level: 1, from: 49_900, to: 50_100 });
  expect(asked).toBeLessThan(400);
});

test("the minimap gives each line whole pixels and fits the whole file", () => {
  // A short file: three pixels a line, two of them the bar.
  expect(minimapLayout(100, 600, 1)).toEqual({ rows: 100, step: 3, bar: 2, every: 1, pitch: 3 });
  // Twice the pixels on the screen: the same size, drawn finer.
  expect(minimapLayout(100, 600, 2)).toEqual({ rows: 100, step: 6, bar: 4, every: 1, pitch: 3 });
  // More lines than fit at that size: each still gets a whole number of pixels.
  expect(minimapLayout(250, 600, 1)).toEqual({ rows: 250, step: 2, bar: 1, every: 1, pitch: 2 });
  expect(minimapLayout(600, 600, 1)).toEqual({ rows: 600, step: 1, bar: 1, every: 1, pitch: 1 });
  const fine = minimapLayout(400, 600, 1.5);
  expect(fine.step).toBe(2);
  expect(fine.rows * fine.step).toBeLessThanOrEqual(900);
  // Nothing breaks for an empty file or a minimap with no height yet.
  expect(minimapLayout(0, 0, 1).rows).toBe(1);
  expect(minimapLayout(10, 600, 0).pitch).toBe(3);
});

test("a file with more lines than pixels is sampled, one line to a pixel row", () => {
  for (const lines of [601, 5000, 20_001, 250_000]) {
    const layout = minimapLayout(lines, 600, 1);
    expect(layout.rows).toBe(600);
    expect(layout.step).toBe(1);
    expect(layout.every).toBeCloseTo(lines / 600);
    // The rows go through the file in order, from its first line to near its last, never past it.
    let before = 0;
    for (let row = 0; row < layout.rows; row++) {
      const line = minimapLine(layout, row, lines);
      expect(line).toBeGreaterThan(before);
      expect(line).toBeLessThanOrEqual(lines);
      before = line;
    }
    expect(minimapLine(layout, 0, lines)).toBe(1);
    expect(before).toBeGreaterThan(lines - layout.every - 1);
    // A line's place on the minimap is inside it.
    expect((lines - 1) * layout.pitch).toBeLessThan(600);
  }
  expect(minimapLine(minimapLayout(100, 600, 1), 41, 100)).toBe(42);
});

test("a line becomes one bar for each run of text", () => {
  expect(lineBars("", 4, 90)).toEqual([]);
  expect(lineBars("   ", 4, 90)).toEqual([]);
  expect(lineBars("ab cd", 4, 90)).toEqual([0, 2, 1, 3, 2, 1]);
  expect(lineBars("\tif (x) {", 4, 90)).toEqual([4, 2, 1, 7, 3, 1, 11, 1, 1]);
  // Everything past the last column is cut off.
  expect(lineBars("abcdefgh", 4, 5)).toEqual([0, 5, 1]);
  expect(lineBars("        x", 4, 5)).toEqual([]);
  // A change of ink starts a new bar; white space is never asked about.
  const asked: number[] = [];
  expect(lineBars("let x = 12", 4, 90, (index) => { asked.push(index); return index < 3 ? 2 : index > 7 ? 3 : 1; })).toEqual([0, 3, 2, 4, 1, 1, 6, 1, 1, 8, 2, 3]);
  expect(asked).toEqual([0, 1, 2, 4, 6, 8, 9]);
  expect(lineBars("ab", 4, 90, (index) => index + 2)).toEqual([0, 1, 2, 1, 1, 3]);
});

test("the box on the minimap marks what is on screen and stays inside it", () => {
  // Lines 10 to 40 are on screen, three pixels a line.
  expect(minimapBox(10, 40, 3, 600)).toEqual({ top: 30, height: 90 });
  expect(minimapBox(10.5, 40.5, 3, 600)).toEqual({ top: 31.5, height: 90 });
  // A long file: the box is never too small to take hold of, and never hangs out at the bottom.
  expect(minimapBox(0, 30, 0.01, 600)).toEqual({ top: 0, height: 8 });
  expect(minimapBox(59_990, 60_000, 0.01, 600)).toEqual({ top: 592, height: 8 });
  // A file shorter than the screen: the box is as tall as the file's rows.
  expect(minimapBox(0, 20, 3, 600)).toEqual({ top: 0, height: 60 });
  expect(minimapBox(0, 500, 3, 600)).toEqual({ top: 0, height: 600 });
});
