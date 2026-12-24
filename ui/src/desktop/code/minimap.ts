// The minimap: a narrow overview of the whole file at the right edge of the editor. Each line is
// a row of small bars, one for each run of text, in the colours the code has; a box marks the
// part that is on screen; the lines git sees as changed are marked on its left edge and the
// problems on its right. A click or a drag in it scrolls.
//
// It is a canvas in a layer that sits in the scrolling element and sticks to its top, left of
// the scrollbar. The canvas is drawn again when the text, the theme, the changes or the problems
// change, at most once a frame; scrolling only moves the box. A file with more lines than the
// minimap has pixels is sampled (lib/editor-surface.ts), so drawing takes no longer for a long
// file than for a short one.
//
// The colours are found a little at a time, after the first drawing: a line's bars are kept by
// the line's text, so a line that was coloured once is coloured at once wherever it turns up.
import { forEachDiagnostic, setDiagnosticsEffect } from "@codemirror/lint";
import { Compartment, type Extension, type Text } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { lineBars, minimapBox, minimapLayout, minimapLine, type MinimapLayout } from "../../lib/editor-surface";
import { piecesOf, syntaxFor } from "./highlight";
import { changedLines, hunksOf } from "./hunks";
import { shownTheme, syntaxColour } from "./theme";

/** Whether the minimap is shown (a setting of the page). */
export const minimapSlot = new Compartment();

/** Its width, in CSS pixels. The stylesheet says the same (styles/code.css). */
const WIDTH = 80;
/** An editor narrower than this has no room to give away. */
const MIN_PANE = 600;
/** Where the text stands in it, and how many columns of a line fit there. */
const TEXT_LEFT = 6;
const TEXT_WIDTH = 68;
const COLUMNS = 90;
/** How wide the marks on its edges are. */
const MARK = 3;
/** A longer file is drawn in one colour: finding the colours of lines picked from all over it would take too long. */
const MAX_COLOURED_LINES = 20_000;
/** How many lines are coloured with one question to the syntax tree, how long one go at it may take, and how many lines' bars are kept. */
const RUN = 300;
const SLICE_MS = 6;
const MAX_KEPT = 30_000;
/** How long after a drawing the colours of its new lines are looked for: not on every keystroke. */
const SETTLE = 250;

// The names the highlighting queries give to pieces of code, each with a small number that a bar
// carries as its ink. 0 is white space and 1 is text with no colour of its own.
const inkNames: string[] = ["", ""];
const inkIds = new Map<string, number>();
function inkOf(name: string): number {
  let id = inkIds.get(name);
  if (id === undefined) {
    id = inkNames.length;
    inkNames.push(name);
    inkIds.set(name, id);
  }
  return id;
}

interface Colours { text: string; added: string; modified: string; deleted: string; error: string; warning: string; info: string }
interface Measured {
  show: boolean;
  width: number;
  height: number;
  ratio: number;
  /** The top and the bottom edge of what is on screen, in lines from zero with fractions. */
  first: number;
  last: number;
  /** Read only when the canvas is to be drawn again. */
  colours: Colours | null;
}

class Minimap {
  readonly box: HTMLElement;
  shown = false;
  private readonly anchor: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly thumb: HTMLElement;
  /** The canvas no longer shows the file as it is. */
  private dirty = true;
  private height = 0;
  private ratio = 0;
  private layout: MinimapLayout | null = null;
  private thumbTop = 0;
  private thumbHeight = 0;
  private theme = shownTheme();
  /** The bars of a line, by the line's text. */
  private bars = new Map<string, number[]>();
  /** The lines that were drawn without colours, and the text they are lines of. */
  private missing: number[] = [];
  private missingDoc: Text | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** While the mouse drags: how far below the top of the box it took hold. */
  private grab: number | null = null;
  private readonly request: { key: object; read: () => Measured | null; write: (measured: Measured | null) => void };
  private readonly onScroll = (): void => this.ask();

  constructor(private readonly view: EditorView) {
    this.anchor = document.createElement("div");
    this.anchor.className = "cm-minimap-anchor";
    // A picture of text that is in the editor itself.
    this.anchor.setAttribute("aria-hidden", "true");
    this.box = this.anchor.appendChild(document.createElement("div"));
    this.box.className = "cm-minimap";
    this.box.hidden = true;
    this.canvas = this.box.appendChild(document.createElement("canvas"));
    this.thumb = this.box.appendChild(document.createElement("div"));
    this.thumb.className = "cm-minimap-box";
    this.box.addEventListener("pointerdown", (event) => this.press(event));
    this.box.addEventListener("pointermove", (event) => { if (this.grab !== null) this.scrollTo(this.yOf(event) - this.grab); });
    const release = (): void => { this.grab = null; };
    this.box.addEventListener("pointerup", release);
    this.box.addEventListener("pointercancel", release);
    this.box.addEventListener("lostpointercapture", release);
    // First in the scrolling element, so that it stands at its top left corner before it sticks there.
    view.scrollDOM.insertBefore(this.anchor, view.scrollDOM.firstChild);
    view.scrollDOM.addEventListener("scroll", this.onScroll, { passive: true });
    this.request = { key: this, read: () => this.read(), write: (measured) => this.write(measured) };
    this.ask();
  }

  update(update: ViewUpdate): void {
    const { state, startState } = update;
    if (state.tabSize !== startState.tabSize) this.bars.clear();
    const theme = shownTheme();
    if (update.docChanged || theme !== this.theme || hunksOf(state) !== hunksOf(startState) || state.tabSize !== startState.tabSize
      // The file's language arrives with a change to how the editor is set up; so does a new theme.
      || update.transactions.some((tr) => tr.reconfigured || tr.effects.some((effect) => effect.is(setDiagnosticsEffect)))) this.dirty = true;
    this.theme = theme;
    this.ask();
  }

  destroy(): void {
    clearTimeout(this.timer);
    this.view.scrollDOM.removeEventListener("scroll", this.onScroll);
    this.view.scrollDOM.classList.remove("cm-has-minimap");
    this.anchor.remove();
  }

  private ask(): void {
    this.view.requestMeasure(this.request);
  }

  private read(): Measured | null {
    const { view } = this;
    if (!view.dom.isConnected) return null;
    const scroller = view.scrollDOM;
    const height = scroller.clientHeight;
    const ratio = window.devicePixelRatio || 1;
    const show = view.dom.clientWidth >= MIN_PANE && height > 0;
    const measured: Measured = { show, width: scroller.clientWidth, height, ratio, first: 0, last: 0, colours: null };
    if (!show) return measured;
    const doc = view.state.doc;
    const viewTop = (scroller.getBoundingClientRect().top - view.documentTop) / (view.scaleY || 1);
    // A place on the page as a line with a fraction; a folded stretch counts as all its lines.
    const lineAt = (y: number): number => {
      const block = view.lineBlockAtHeight(y);
      const first = doc.lineAt(block.from).number;
      const count = doc.lineAt(block.to).number - first + 1;
      return first - 1 + Math.min(1, Math.max(0, (y - block.top) / Math.max(1, block.height))) * count;
    };
    measured.first = lineAt(viewTop);
    measured.last = lineAt(viewTop + height);
    if (this.dirty || !this.shown || height !== this.height || ratio !== this.ratio) {
      // The colours are the theme's, read where the stylesheets have them.
      const style = getComputedStyle(view.dom);
      const named = (name: string): string => style.getPropertyValue(name).trim();
      measured.colours = { text: style.color, added: named("--z-version-control-added"), modified: named("--z-version-control-modified"), deleted: named("--z-version-control-deleted"), error: named("--z-error"), warning: named("--z-warning"), info: named("--z-info") };
    }
    return measured;
  }

  private write(measured: Measured | null): void {
    if (!measured) return;
    const { view, box, canvas } = this;
    if (measured.show !== this.shown) {
      this.shown = measured.show;
      box.hidden = !measured.show;
      // The text keeps clear of the minimap: lines wrap before it, and a long line can be scrolled out from under it.
      view.scrollDOM.classList.toggle("cm-has-minimap", measured.show);
      this.dirty = true;
      // The editor measures its text again now that there is less room for it (not from inside this measurement).
      setTimeout(() => view.requestMeasure(), 0);
    }
    if (!measured.show) return;
    box.style.left = `${measured.width - WIDTH}px`;
    box.style.height = `${measured.height}px`;
    if (measured.height !== this.height || measured.ratio !== this.ratio) {
      this.height = measured.height;
      this.ratio = measured.ratio;
      canvas.width = Math.round(WIDTH * measured.ratio);
      canvas.height = Math.max(1, Math.round(measured.height * measured.ratio));
      canvas.style.width = `${WIDTH}px`;
      canvas.style.height = `${measured.height}px`;
      this.dirty = true;
    }
    const layout = minimapLayout(view.state.doc.lines, measured.height, measured.ratio);
    this.layout = layout;
    if (this.dirty && measured.colours) {
      this.dirty = false;
      this.draw(layout, measured.ratio, measured.colours);
    }
    const { top, height } = minimapBox(measured.first, measured.last, layout.pitch, measured.height);
    if (top !== this.thumbTop || height !== this.thumbHeight) {
      this.thumbTop = top;
      this.thumbHeight = height;
      this.thumb.style.transform = `translateY(${top}px)`;
      this.thumb.style.height = `${height}px`;
    }
  }

  private draw(layout: MinimapLayout, ratio: number, colours: Colours): void {
    const { view, canvas } = this;
    const context = canvas.getContext("2d");
    if (!context) return;
    const { doc, tabSize } = view.state;
    context.clearRect(0, 0, canvas.width, canvas.height);

    // What each ink is drawn in: the theme's colour for that kind of code, or the text's own colour.
    const theme = shownTheme();
    const palette: string[] = [];
    const paint = (ink: number): string => (palette[ink] ??= (ink > 1 && theme ? syntaxColour(theme, inkNames[ink]!) : null) ?? colours.text);
    const coloured = doc.lines <= MAX_COLOURED_LINES && Boolean(syntaxFor(view)?.language.queries.highlights);
    const missing: number[] = [];
    const column = (TEXT_WIDTH * ratio) / COLUMNS;
    const left = TEXT_LEFT * ratio;
    let ink = -1;
    for (let row = 0; row < layout.rows; row++) {
      const number = minimapLine(layout, row, doc.lines);
      const text = doc.line(number).text;
      if (!text) continue;
      let bars = this.bars.get(text);
      if (!bars) {
        bars = lineBars(text, tabSize, COLUMNS);
        if (coloured && bars.length) missing.push(number);
      }
      const y = row * layout.step;
      for (let index = 0; index < bars.length; index += 3) {
        const next = bars[index + 2]!;
        if (next !== ink) {
          ink = next;
          context.fillStyle = paint(ink);
          // Text without a colour of its own is drawn fainter, as the minimap of a file without colours is throughout.
          context.globalAlpha = ink === 1 ? 0.45 : 0.75;
        }
        context.fillRect(left + bars[index]! * column, y, Math.max(1, bars[index + 1]! * column), layout.bar);
      }
    }

    context.globalAlpha = 1;
    const yOf = (line: number): number => Math.round((line - 1) * layout.pitch * ratio);
    const tall = (lines: number): number => Math.max(Math.round(2 * ratio), Math.round(lines * layout.pitch * ratio));
    const wide = Math.max(1, Math.round(MARK * ratio));
    // What git sees as changed, on the left edge.
    for (const change of changedLines(view.state)) {
      if (!colours[change.kind]) continue;
      context.fillStyle = colours[change.kind];
      context.fillRect(0, yOf(change.from), wide, tall(change.kind === "deleted" ? 0 : change.to - change.from + 1));
    }
    // The problems, on the right edge: the worst drawn last, so that it is the one seen.
    const problems: { line: number; rank: number }[] = [];
    forEachDiagnostic(view.state, (diagnostic, from) => {
      if (problems.length < 2000) problems.push({ line: doc.lineAt(Math.min(from, doc.length)).number, rank: diagnostic.severity === "error" ? 2 : diagnostic.severity === "warning" ? 1 : 0 });
    });
    problems.sort((a, b) => a.rank - b.rank);
    for (const problem of problems) {
      const colour = problem.rank === 2 ? colours.error : problem.rank === 1 ? colours.warning : colours.info;
      if (!colour) continue;
      context.fillStyle = colour;
      context.fillRect(canvas.width - wide, yOf(problem.line), wide, tall(1));
    }

    this.missing = missing;
    this.missingDoc = doc;
    if (missing.length && this.timer === undefined) this.timer = setTimeout(() => this.colour(), SETTLE);
  }

  /** Finds the colours of lines that were drawn without them, for a few milliseconds at a time, and has the canvas drawn again. */
  private colour(): void {
    this.timer = undefined;
    const { view } = this;
    const { doc, tabSize } = view.state;
    // Typed on since: those line numbers are of a text that is gone, and the next drawing lists them anew.
    if (doc !== this.missingDoc || !syntaxFor(view) || !view.dom.isConnected) { this.missing = []; return; }
    const started = performance.now();
    const { missing } = this;
    let at = 0;
    while (at < missing.length && performance.now() - started < SLICE_MS) {
      // Lines that follow one another are asked for together.
      const first = missing[at]!;
      let count = 1;
      while (count < RUN && missing[at + count] === first + count) count++;
      at += count;
      const pieces = piecesOf(view, doc.line(first).from, doc.line(first + count - 1).to);
      let next = 0;
      for (let number = first; number < first + count; number++) {
        const line = doc.line(number);
        if (!line.length || this.bars.has(line.text)) continue;
        const bars = lineBars(line.text, tabSize, COLUMNS, (index) => {
          const pos = line.from + index;
          while (next < pieces.length && pieces[next]!.to <= pos) next++;
          const piece = pieces[next];
          return piece && piece.from <= pos ? inkOf(piece.name) : 1;
        });
        if (this.bars.size >= MAX_KEPT) this.bars.clear();
        this.bars.set(line.text, bars);
      }
    }
    this.missing = missing.slice(at);
    // The rest in the next frame or so. The drawing in between lists what is still missing anew.
    if (this.missing.length) this.timer = setTimeout(() => this.colour(), 16);
    this.dirty = true;
    this.ask();
  }

  private yOf(event: PointerEvent): number {
    return event.clientY - this.box.getBoundingClientRect().top;
  }

  /** The mouse went down in the minimap: on the box it takes hold of it, anywhere else it brings the box there first. */
  private press(event: PointerEvent): void {
    if (event.button !== 0) return;
    // The editor keeps the keyboard, and no text is selected by the drag.
    event.preventDefault();
    const y = this.yOf(event);
    const inside = y >= this.thumbTop && y <= this.thumbTop + this.thumbHeight;
    this.grab = inside ? y - this.thumbTop : this.thumbHeight / 2;
    if (!inside) this.scrollTo(y - this.grab);
    try { this.box.setPointerCapture(event.pointerId); } catch { /* the pointer is already gone */ }
  }

  /** Scrolls the editor so that the box's top edge is `top` pixels down the minimap. */
  private scrollTo(top: number): void {
    const { view, layout } = this;
    if (!layout) return;
    const doc = view.state.doc;
    const line = Math.min(doc.lines, Math.max(0, top / layout.pitch));
    const whole = Math.min(doc.lines - 1, Math.floor(line));
    const block = view.lineBlockAt(doc.line(whole + 1).from);
    const scroller = view.scrollDOM;
    const viewTop = (scroller.getBoundingClientRect().top - view.documentTop) / (view.scaleY || 1);
    scroller.scrollTop += block.top + (line - whole) * block.height - viewTop;
  }
}

const minimapView = ViewPlugin.fromClass(Minimap);

// What is under the minimap is not in view: a cursor at the end of a long line is scrolled out from under it.
const covering = EditorView.coveredMargins.of((view) => {
  const plugin = view.plugin(minimapView);
  return plugin?.shown ? { right: plugin.box.getBoundingClientRect().left, elt: plugin.box } : null;
});

const on: Extension = [minimapView, covering];
/** What `minimapSlot` holds: the minimap, or nothing. */
export const minimap = (enabled: boolean): Extension => (enabled ? on : []);
