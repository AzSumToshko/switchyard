// Indent guides: a thin vertical line at each step of a line's indentation, and the one of the
// block the cursor is in a little stronger, as in Zed.
//
// Nothing is added to the text. Each line on screen that is indented gets a class and three
// lengths (how wide its indentation is, how wide one step is, where the stronger guide stands),
// and the stylesheet draws the lines as that line's background (styles/code.css). The lengths
// are in "ch", the width of a character, so they follow the font and its size by themselves.
// Only the lines on screen are looked at, so a long file costs no more than a short one.
import { getIndentUnit } from "@codemirror/language";
import { Compartment, RangeSetBuilder, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, ViewPlugin, type DecorationSet, type EditorView, type ViewUpdate } from "@codemirror/view";
import { activeGuide, indentColumns, indentDepths, type ActiveGuide } from "../../lib/editor-surface";

/** Whether the guides are drawn (a setting of the page). */
export const guideSlot = new Compartment();

/** How far below the last line on screen the next line with text is looked for, when that last line is blank. */
const LOOK_BELOW = 400;

// One decoration for each shape a line can have; they are asked for on every scroll.
const marks = new Map<string, Decoration>();
function markFor(width: number, step: number, strong: number): Decoration {
  const key = `${width}:${step}:${strong}`;
  let mark = marks.get(key);
  if (!mark) {
    mark = Decoration.line({ class: strong >= 0 ? "cm-guides cm-guide-on" : "cm-guides", attributes: { style: `--guide-w:${width}ch;--guide-step:${step}ch${strong >= 0 ? `;--guide-at:${strong}ch` : ""}` } });
    marks.set(key, mark);
  }
  return mark;
}

/** How wide one step of indentation is in this file, in columns: the editor's indent unit (taken from the file when it is opened). */
const stepOf = (state: EditorState): number => Math.max(1, getIndentUnit(state));
const cursorLine = (state: EditorState): number => state.doc.lineAt(state.selection.main.head).number;

function activeOf(state: EditorState): ActiveGuide | null {
  const { doc, tabSize } = state;
  const step = stepOf(state);
  const depthOf = (line: number): number => {
    const columns = indentColumns(doc.line(line).text, tabSize);
    return columns < 0 ? -1 : Math.floor(columns / step);
  };
  return activeGuide(depthOf, doc.lines, cursorLine(state));
}

function build(view: EditorView, active: ActiveGuide | null): DecorationSet {
  const { doc, tabSize } = view.state;
  const step = stepOf(view.state);
  const builder = new RangeSetBuilder<Decoration>();
  // A line with something folded inside it is in two of the ranges: it is marked once.
  let done = 0;
  for (const { from, to } of view.visibleRanges) {
    const first = Math.max(done + 1, doc.lineAt(from).number);
    const last = doc.lineAt(to).number;
    if (last < first) continue;
    const texts: string[] = [];
    for (let number = first; number <= last; number++) texts.push(doc.line(number).text);
    // Blank lines at the bottom of the screen take their depth from the next line with text, further down.
    let below = 0;
    if (indentColumns(texts[texts.length - 1]!, tabSize) < 0) {
      for (let number = last + 1; number <= Math.min(doc.lines, last + LOOK_BELOW); number++) {
        const columns = indentColumns(doc.line(number).text, tabSize);
        if (columns >= 0) { below = Math.floor(columns / step); break; }
      }
    }
    const depths = indentDepths(texts, tabSize, step, below);
    for (let index = 0; index < depths.length; index++) {
      const depth = depths[index]!;
      if (depth <= 0) continue;
      const number = first + index;
      const strong = active && number >= active.from && number <= active.to && active.level <= depth ? (active.level - 1) * step : -1;
      const at = doc.line(number).from;
      builder.add(at, at, markFor(depth * step, step, strong));
    }
    done = last;
  }
  return builder.finish();
}

const same = (a: ActiveGuide | null, b: ActiveGuide | null): boolean => a === b || (a !== null && b !== null && a.level === b.level && a.from === b.from && a.to === b.to);

const guides = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  private active: ActiveGuide | null;
  private line: number;

  constructor(view: EditorView) {
    this.line = cursorLine(view.state);
    this.active = activeOf(view.state);
    this.decorations = build(view, this.active);
  }

  update(update: ViewUpdate): void {
    const { state, startState } = update;
    const reshaped = update.docChanged || stepOf(state) !== stepOf(startState) || state.tabSize !== startState.tabSize;
    let again = reshaped || update.viewportChanged;
    // The block the cursor is in is only worked out again when the cursor went to another line, or the text changed.
    const line = cursorLine(state);
    if (reshaped || line !== this.line) {
      this.line = line;
      const active = activeOf(state);
      if (!same(active, this.active)) again = true;
      this.active = active;
    }
    if (again) this.decorations = build(update.view, this.active);
  }
}, { decorations: (plugin) => plugin.decorations });

/** What `guideSlot` holds: the guides, or nothing. */
export const indentGuides = (on: boolean): Extension => (on ? guides : []);
