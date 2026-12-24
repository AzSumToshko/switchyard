// What the editor draws around the text, worked out without a page: which scopes' first lines
// stay pinned at the top (sticky scroll), how deep each line is indented (indent guides), and
// which lines the minimap draws and where. The drawing itself is in ui/src/desktop/code
// (sticky.ts, guides.ts, minimap.ts).

// ---- sticky scroll ----

/** A part of a file whose first line is worth keeping in sight: a class, a function, a heading's section. Lines count from one; `end` is its last line. */
export interface Scope { start: number; end: number }

/** Where lines are on the page. Any unit will do as long as it is the same everywhere: pixels in the editor, lines in a test. */
export interface Geometry {
  /** The top edge of a line. */
  top(line: number): number;
  /** Its bottom edge. */
  bottom(line: number): number;
  /** The top edge of what is visible. */
  viewTop: number;
  /** How tall one pinned row is. */
  row: number;
}

export interface Pinned<T> {
  /** The scopes whose first lines are pinned, the outermost first: one row each. */
  rows: T[];
  /** How far the last row is pushed up by the end of its scope sliding under it: zero, or less. */
  shift: number;
}

/**
 * The scopes to pin for where the editor is scrolled to. `scopes` are sorted by their first line,
 * an outer scope before the ones inside it.
 *
 * A scope's row is the one its depth gives it (a method inside a class gets the second row). It
 * is pinned from the moment its first line starts to slide under that row, so a first line that
 * is still in full view is never shown twice, and it stays until its last line has gone under the
 * row too. On the way out the row goes up with that last line instead of vanishing.
 *
 * The answer depends on nothing but the scroll position, so scrolling back and forth over the
 * same place always shows the same rows.
 */
export function pinnedScopes<T extends Scope>(scopes: readonly T[], at: Geometry, max = 5): Pinned<T> {
  const rows: T[] = [];
  let shift = 0;
  // The scopes the one being looked at lies inside.
  const open: T[] = [];
  const limit = at.viewTop + max * at.row;
  for (const scope of scopes) {
    if (scope.end <= scope.start) continue;
    // One that begins on the line another ends on ("}, {") is beside it, not inside it.
    while (open.length && open[open.length - 1]!.end <= scope.start) open.pop();
    // Two scopes that begin on the same line would pin that line twice.
    if (open.length && open[open.length - 1]!.start === scope.start) continue;
    const top = at.top(scope.start);
    // Nothing from here on begins above the lowest row there can be.
    if (top >= limit) break;
    const depth = open.length;
    open.push(scope);
    // A scope is only pinned under the one it is in.
    if (depth >= max || rows.length < depth) continue;
    const slotTop = at.viewTop + depth * at.row;
    const endBottom = at.bottom(scope.end);
    if (top >= slotTop || endBottom <= slotTop) continue;
    rows.length = depth;
    rows.push(scope);
    shift = Math.min(0, endBottom - (slotTop + at.row));
  }
  return { rows, shift };
}

// ---- indentation ----

/** How many columns the white space at the start of a line takes, a tab reaching to the next multiple of `tabSize`. -1 for a line with nothing else on it. */
export function indentColumns(text: string, tabSize: number): number {
  let columns = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text.charCodeAt(index);
    if (char === 32) columns++;
    else if (char === 9) columns += tabSize - (columns % tabSize);
    else if (char !== 13) return columns;
  }
  return -1;
}

/**
 * How many steps of `unit` columns each line is indented by. A blank line takes the depth of the
 * next line with text, so a guide runs on through the gaps inside a block and stops with it;
 * `below` is that depth for blank lines at the end of the list (0 when nothing follows).
 */
export function indentDepths(lines: readonly string[], tabSize: number, unit: number, below = 0): number[] {
  const step = Math.max(1, unit);
  const depths = new Array<number>(lines.length);
  let next = below;
  for (let index = lines.length - 1; index >= 0; index--) {
    const columns = indentColumns(lines[index]!, tabSize);
    if (columns >= 0) next = Math.floor(columns / step);
    depths[index] = next;
  }
  return depths;
}

/** The guide to draw stronger: guide number `level` (the first is at the left edge) on lines `from` to `to`. */
export interface ActiveGuide { level: number; from: number; to: number }

/**
 * The guide of the block the cursor is in, as Zed picks it: the block of lines indented at least
 * as far as the cursor's line, or, when the cursor is on the line that opens a block, the block
 * below it. `depthOf` gives a line's depth (lines count from one), -1 for a blank line. Lines
 * further than `reach` from the cursor are not looked at.
 */
export function activeGuide(depthOf: (line: number) => number, lines: number, cursor: number, reach = 5000): ActiveGuide | null {
  if (cursor < 1 || cursor > lines) return null;
  const first = Math.max(1, cursor - reach);
  const last = Math.min(lines, cursor + reach);
  let next = 0;
  for (let line = cursor + 1; line <= last && !next; line++) if (depthOf(line) >= 0) next = line;
  let start = cursor;
  let level = depthOf(cursor);
  // A blank line belongs to what follows it; a line that opens a block points at that block.
  if (next && (level < 0 || depthOf(next) > level)) { start = next; level = depthOf(next); }
  if (level <= 0) return null;
  let from = start;
  for (let line = start - 1; line >= first; line--) {
    const depth = depthOf(line);
    if (depth >= 0 && depth < level) break;
    from = line;
  }
  let to = start;
  for (let line = start + 1; line <= last; line++) {
    const depth = depthOf(line);
    if (depth < 0) continue;
    if (depth < level) break;
    to = line;
  }
  return { level, from, to };
}

// ---- the minimap ----

export interface MinimapLayout {
  /** How many rows are drawn. */
  rows: number;
  /** How far apart two rows are, and how tall a row's bars are, in device pixels. */
  step: number;
  bar: number;
  /** How many lines one row stands for: 1, or more when the file has more lines than there are pixels. */
  every: number;
  /** How far apart the tops of two lines are, in CSS pixels. */
  pitch: number;
}

/**
 * How a file of `lines` lines is laid out on a minimap `height` CSS pixels tall on a screen with
 * `ratio` device pixels to a CSS pixel. The whole file always fits. Each line gets a whole
 * number of device pixels (so the rows are sharp and evenly spaced), at most `maxPitch` CSS
 * pixels; a file with more lines than there are pixels is sampled, one line to a pixel row, so
 * the drawing never takes longer than the minimap is tall.
 */
export function minimapLayout(lines: number, height: number, ratio: number, maxPitch = 3): MinimapLayout {
  const count = Math.max(1, Math.floor(lines));
  const scale = ratio > 0 ? ratio : 1;
  const room = Math.max(1, Math.floor(height * scale));
  const step = Math.min(Math.max(1, Math.round(maxPitch * scale)), Math.floor(room / count));
  if (step < 1) return { rows: room, step: 1, bar: 1, every: count / room, pitch: room / count / scale };
  // A gap between the rows once there is room for one.
  const bar = step >= 3 ? step - Math.max(1, Math.round(step / 3)) : step === 2 ? 1 : step;
  return { rows: count, step, bar, every: 1, pitch: step / scale };
}

/** The line (from one) that row `row` (from zero) of the minimap shows. */
export function minimapLine(layout: MinimapLayout, row: number, lines: number): number {
  return layout.every === 1 ? Math.min(lines, row + 1) : Math.min(lines, 1 + Math.floor(row * layout.every));
}

/**
 * A line as the minimap draws it: a bar for each run of text, as [column, length, ink] one after
 * the other, white space left out and everything past `max` columns cut off. `ink` says what
 * colour the character at an index gets (1, plain text, when it is not given); it is asked for
 * the characters that are not white space, from left to right.
 */
export function lineBars(text: string, tabSize: number, max: number, ink?: (index: number) => number): number[] {
  const bars: number[] = [];
  let column = 0;
  let last = -1;
  for (let index = 0; index < text.length && column < max; index++) {
    const char = text.charCodeAt(index);
    if (char === 9) { column += tabSize - (column % tabSize); continue; }
    if (char === 32 || char === 13) { column++; continue; }
    const colour = ink ? ink(index) : 1;
    // The same ink in the column right after the bar before makes that bar longer.
    if (last >= 0 && bars[last]! + bars[last + 1]! === column && bars[last + 2] === colour) bars[last + 1]!++;
    else { last = bars.length; bars.push(column, 1, colour); }
    column++;
  }
  return bars;
}

/**
 * Where the box that marks the visible part of the file goes. `first` and `last` are the top and
 * the bottom edge of what the editor shows, in lines from zero with fractions (2.5 is half way
 * down the third line). The box is never shorter than `min` and never leaves the minimap.
 */
export function minimapBox(first: number, last: number, pitch: number, height: number, min = 8): { top: number; height: number } {
  const tall = Math.min(height, Math.max(min, (last - first) * pitch));
  return { top: Math.max(0, Math.min(height - tall, first * pitch)), height: tall };
}
