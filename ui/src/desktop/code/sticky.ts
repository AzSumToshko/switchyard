// Sticky scroll: the lines that open the scopes the top of the screen is inside (a class, a
// function, a heading) stay pinned at the top of the editor, as in VS Code and Zed, so it is
// always plain what the code on screen belongs to. A click on one goes to it.
//
// The scopes are the items of the outline, which the editor already reads from the syntax tree
// with Zed's outline queries; no language server is asked. Which of them are pinned is worked
// out from where the editor is scrolled to and nothing else (lib/editor-surface.ts), so the rows
// do not flicker. They are drawn in a layer that sits in the scrolling element and sticks to its
// top: it takes no room, so nothing in the text moves when a row comes or goes, and the wheel
// scrolls the editor through it.
import { Compartment, EditorSelection, type Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { pinnedScopes, type Scope } from "../../lib/editor-surface";
import { outlineOf, piecesOf, syntaxFor } from "./highlight";

/** Whether lines are pinned (a setting of the page). */
export const stickySlot = new Compartment();

const MAX_ROWS = 5;
/** A pinned line shows this much of its text; the rest would be off the screen anyway. */
const MAX_TEXT = 400;
/** How long after the last keystroke the outline is read again. Until then the scopes move with the text. */
const SETTLE = 300;

/** A scope and where it is in the text: the start of its first line and of its last, which follow the edits made since the outline was read. */
interface Held extends Scope { head: number; tail: number }

interface Measured {
  rows: Held[];
  shift: number;
  /** The height of a line, the width of what is visible, and how far it is scrolled sideways. */
  row: number;
  width: number;
  left: number;
  /** Where the gutter ends, where the line numbers stand in it, and how far in a line's text begins. */
  gutter: number;
  numberLeft: number;
  numberWidth: number;
  pad: number;
  /** How far the text has to come down for the cursor's line to be out from under the rows. */
  nudge: number;
}

class Sticky {
  readonly box: HTMLElement;
  /** How much of the top of the editor the rows cover, in pixels. */
  covered = 0;
  private readonly anchor: HTMLElement;
  private scopes: Held[] = [];
  private shown: Held[] = [];
  /** The syntax tree the scopes were read from. */
  private tree: unknown = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private moved = false;
  /** Goes up when the text or its colours changed, so the rows are written again. */
  private stamp = 0;
  private drawn = "";
  private row = 0;
  private pad = -1;
  /** While above zero, a cursor that ends up under the rows is brought out again (it counts the next measurements). */
  private reveal = 0;
  private readonly request: { key: object; read: () => Measured | null; write: (measured: Measured | null) => void };
  private readonly onScroll = (): void => this.ask();
  private readonly onWheel = (): void => { this.reveal = 0; };

  constructor(private readonly view: EditorView) {
    this.anchor = document.createElement("div");
    this.anchor.className = "cm-sticky-anchor";
    // The same text is in the editor itself, and the outline reaches these lines from the keyboard.
    this.anchor.setAttribute("aria-hidden", "true");
    this.box = this.anchor.appendChild(document.createElement("div"));
    this.box.className = "cm-sticky";
    this.box.hidden = true;
    // The editor keeps the keyboard: a click here must not take the focus or start a selection.
    this.box.addEventListener("mousedown", (event) => event.preventDefault());
    this.box.addEventListener("click", (event) => {
      const row = (event.target as Element | null)?.closest?.(".cm-sticky-row");
      if (row) this.jump(Array.prototype.indexOf.call(this.box.children, row) as number);
    });
    // First in the scrolling element, so that it stands at its top left corner before it sticks there.
    view.scrollDOM.insertBefore(this.anchor, view.scrollDOM.firstChild);
    view.scrollDOM.addEventListener("scroll", this.onScroll, { passive: true });
    view.scrollDOM.addEventListener("wheel", this.onWheel, { passive: true });
    this.request = { key: this, read: () => this.read(), write: (measured) => this.write(measured) };
    this.ask();
  }

  update(update: ViewUpdate): void {
    if (update.docChanged) {
      for (const scope of this.scopes) {
        scope.head = update.changes.mapPos(scope.head, 1);
        scope.tail = Math.max(scope.head, update.changes.mapPos(scope.tail, -1));
      }
      this.moved = true;
      this.stamp++;
      // Reading the outline of a long file takes a moment, so it waits until the typing stops.
      clearTimeout(this.timer);
      this.timer = setTimeout(() => { this.timer = undefined; this.readOutline(); this.ask(); }, SETTLE);
    }
    if (update.transactions.some((tr) => tr.scrollIntoView)) this.reveal = 3;
    this.ask();
  }

  destroy(): void {
    clearTimeout(this.timer);
    this.view.scrollDOM.removeEventListener("scroll", this.onScroll);
    this.view.scrollDOM.removeEventListener("wheel", this.onWheel);
    this.anchor.remove();
  }

  private ask(): void {
    this.view.requestMeasure(this.request);
  }

  /** Takes the scopes from the outline: every item that is longer than one line. */
  private readOutline(): void {
    const { view } = this;
    const doc = view.state.doc;
    this.tree = syntaxFor(view)?.tree ?? null;
    const scopes: Held[] = [];
    for (const item of outlineOf(view)) {
      // The line with the name is the one worth showing: an item may begin above it (a decorator, an attribute).
      const start = Math.min(doc.lines, Math.max(1, item.line));
      const end = doc.lineAt(Math.min(doc.length, Math.max(item.from, item.to - 1))).number;
      if (end > start) scopes.push({ start, end, head: doc.line(start).from, tail: doc.line(end).from });
    }
    scopes.sort((a, b) => a.start - b.start || b.end - a.end);
    this.scopes = scopes;
    this.moved = false;
    this.stamp++;
  }

  private read(): Measured | null {
    const { view } = this;
    if (!view.dom.isConnected) return null;
    // The file's language arrived, or its tree was made again without the text changing.
    if ((syntaxFor(view)?.tree ?? null) !== this.tree && this.timer === undefined) this.readOutline();
    const scroller = view.scrollDOM;
    const row = view.defaultLineHeight;
    const measured: Measured = { rows: [], shift: 0, row, width: scroller.clientWidth, left: scroller.scrollLeft, gutter: 0, numberLeft: 0, numberWidth: 0, pad: 0, nudge: 0 };
    const max = Math.min(MAX_ROWS, Math.floor(scroller.clientHeight / row / 3));
    if (!this.scopes.length || max < 1 || !(row > 0)) return measured;
    const doc = view.state.doc;
    if (this.moved) {
      for (const scope of this.scopes) {
        scope.start = doc.lineAt(Math.min(scope.head, doc.length)).number;
        scope.end = doc.lineAt(Math.min(scope.tail, doc.length)).number;
      }
      this.moved = false;
    }
    const viewTop = (scroller.getBoundingClientRect().top - view.documentTop) / (view.scaleY || 1);
    // Only the scopes that reach the top of the screen can be pinned; the others need no measuring.
    const topLine = doc.lineAt(view.lineBlockAtHeight(viewTop).from).number;
    const lastLine = doc.lineAt(view.lineBlockAtHeight(viewTop + max * row).to).number;
    const near = this.scopes.filter((scope) => scope.end >= topLine && scope.start <= lastLine);
    if (!near.length) return measured;
    const block = (line: number) => view.lineBlockAt(doc.line(Math.min(doc.lines, line)).from);
    const pinned = pinnedScopes(near, { top: (line) => block(line).top, bottom: (line) => block(line).bottom, viewTop, row }, max);
    measured.rows = pinned.rows;
    measured.shift = pinned.shift;
    if (!pinned.rows.length) return measured;

    const gutters = scroller.querySelector<HTMLElement>(":scope > .cm-gutters");
    const numbers = gutters?.querySelector<HTMLElement>(".cm-lineNumbers");
    measured.gutter = gutters?.offsetWidth ?? 0;
    measured.numberLeft = numbers?.offsetLeft ?? 0;
    measured.numberWidth = numbers?.offsetWidth ?? 0;
    if (this.pad < 0 || row !== this.row) {
      const line = view.contentDOM.querySelector(".cm-line");
      this.pad = line ? parseFloat(getComputedStyle(line).paddingLeft) || 0 : 6;
    }
    measured.pad = this.pad;

    // The cursor was just moved by the keyboard and the rows now cover its line: the text comes down by that much.
    if (this.reveal > 0) {
      const covered = pinned.rows.length * row + pinned.shift;
      const cursor = view.lineBlockAt(view.state.selection.main.head);
      if (cursor.top < viewTop + covered - 0.5 && cursor.bottom > viewTop) measured.nudge = viewTop + covered - cursor.top;
    }
    return measured;
  }

  private write(measured: Measured | null): void {
    if (!measured) return;
    const { box, view } = this;
    const { rows } = measured;
    this.row = measured.row;
    this.shown = rows;
    this.covered = rows.length ? rows.length * measured.row + measured.shift : 0;
    if (this.reveal > 0) this.reveal--;
    if (!rows.length) {
      if (!box.hidden) box.hidden = true;
      return;
    }
    const key = `${this.stamp}|${view.state.tabSize}|${rows.map((scope) => scope.start).join(",")}`;
    if (key !== this.drawn) {
      this.drawn = key;
      box.replaceChildren(...rows.map((scope, index) => this.rowFor(scope, index)));
    }
    const style = box.style;
    style.width = `${measured.width}px`;
    style.height = `${this.covered}px`;
    style.setProperty("--sticky-row", `${measured.row}px`);
    style.setProperty("--sticky-gutter", `${measured.gutter}px`);
    style.setProperty("--sticky-number-left", `${measured.numberLeft}px`);
    style.setProperty("--sticky-number-width", `${measured.numberWidth}px`);
    style.setProperty("--sticky-pad", `${measured.pad}px`);
    style.setProperty("--sticky-x", `${-measured.left}px`);
    // The last row goes up with the end of its scope, under the rows above it.
    const last = box.lastElementChild as HTMLElement | null;
    if (last) last.style.transform = measured.shift ? `translateY(${measured.shift}px)` : "";
    if (box.hidden) box.hidden = false;
    if (measured.nudge > 0) view.scrollDOM.scrollTop -= measured.nudge;
  }

  /** One pinned row: the line's own text in its colours, and its number where the line numbers stand. */
  private rowFor(scope: Held, index: number): HTMLElement {
    const { view } = this;
    const doc = view.state.doc;
    const line = doc.line(Math.min(doc.lines, scope.start));
    const end = line.from + Math.min(line.length, MAX_TEXT);
    const row = document.createElement("div");
    row.className = "cm-sticky-row";
    row.style.zIndex = String(MAX_ROWS - index);
    const text = row.appendChild(document.createElement("div"));
    text.className = "cm-sticky-code";
    text.style.tabSize = String(view.state.tabSize);
    let at = line.from;
    for (const piece of piecesOf(view, line.from, end)) {
      const from = Math.max(at, piece.from);
      const to = Math.min(end, piece.to);
      if (to <= from) continue;
      if (from > at) text.append(doc.sliceString(at, from));
      const span = text.appendChild(document.createElement("span"));
      span.className = piece.cls;
      span.textContent = doc.sliceString(from, to);
      at = to;
    }
    if (at < end) text.append(doc.sliceString(at, end));
    const gutter = row.appendChild(document.createElement("div"));
    gutter.className = "cm-sticky-gutter";
    const number = gutter.appendChild(document.createElement("span"));
    number.className = "cm-sticky-number";
    number.textContent = String(line.number);
    return row;
  }

  /** Goes to a pinned line: the cursor is put on it, and it is scrolled to just under the rows of the scopes it is in. */
  private jump(index: number): void {
    const { view } = this;
    const scope = this.shown[index];
    if (!scope || !(this.row > 0)) return;
    const doc = view.state.doc;
    const line = doc.line(Math.min(doc.lines, scope.start));
    view.dispatch({ selection: EditorSelection.cursor(line.from + (line.text.length - line.text.trimStart().length)), userEvent: "select" });
    const scroller = view.scrollDOM;
    const viewTop = (scroller.getBoundingClientRect().top - view.documentTop) / (view.scaleY || 1);
    scroller.scrollTop += view.lineBlockAt(line.from).top - index * this.row - viewTop;
    view.focus();
  }
}

const sticky = ViewPlugin.fromClass(Sticky);

// What the rows cover is not in view: a cursor moved under them is scrolled out from there.
const covering = EditorView.coveredMargins.of((view) => {
  const plugin = view.plugin(sticky);
  if (!plugin || !plugin.covered) return null;
  return { top: view.scrollDOM.getBoundingClientRect().top + plugin.covered * (view.scaleY || 1), elt: plugin.box };
});

const on: Extension = [sticky, covering];
/** What `stickySlot` holds: the pinned lines, or nothing. */
export const stickyScroll = (enabled: boolean): Extension => (enabled ? on : []);
