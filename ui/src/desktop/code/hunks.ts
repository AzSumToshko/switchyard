// The changed parts of a file ("hunks"): where the text in the editor differs from what git has
// staged for the file. They are marked beside the lines, can be opened in place to show what
// was there before, staged one at a time, or put back as they were.
//
// The comparing is CodeMirror's (@codemirror/merge): the parts are worked out once when git's
// text arrives and then kept up to date with each edit, so they are always those of the text on
// screen. Staging a part does not touch the file: the page sends git the staged text with that
// part put in (POST /ide/git/stage-text), and the rest of the file stays staged as it was.
import { Chunk } from "@codemirror/merge";
import { EditorSelection, EditorState, Facet, RangeSet, StateEffect, StateField, type Extension, type Text } from "@codemirror/state";
import { Decoration, EditorView, GutterMarker, WidgetType, gutter, type DecorationSet } from "@codemirror/view";
import { restoring, withHunk } from "../../lib/hunktext";

/** The text git has for a file (what it is compared with), set from outside when it is read. */
export const setOriginal = StateEffect.define<string | null>();
const original = StateField.define<Text | null>({
  create: () => null,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setOriginal)) return effect.value === null ? null : EditorState.create({ doc: effect.value }).doc;
    return value;
  },
});

/** What staging needs from outside the editor: where to send the staged text of this file. */
export interface HunkHost {
  /** Puts `text` in git's index as the staged version of the file. Resolves, once git's new text has been read back, to whether it worked; it says so itself when it did not. */
  stage(text: string): Promise<boolean>;
}
export const hunkHost = Facet.define<HunkHost, HunkHost | null>({ combine: (values) => values[0] ?? null });

const MAX_DIFF_LENGTH = 400_000;
const NONE: readonly Chunk[] = [];
// Its own value, so that a file which became short enough again is compared afresh.
const TOO_LONG: readonly Chunk[] = [];

const hunks = StateField.define<readonly Chunk[]>({
  create: () => NONE,
  update(value, tr) {
    const base = tr.state.field(original);
    if (!base) return NONE;
    const doc = tr.state.doc;
    if (doc.length > MAX_DIFF_LENGTH || base.length > MAX_DIFF_LENGTH) return TOO_LONG;
    if (base !== tr.startState.field(original) || value === TOO_LONG) return Chunk.build(base, doc);
    return tr.docChanged ? Chunk.updateB(value, base, doc, tr.changes) : value;
  },
});

/** The first and the last position of a part's lines in the editor; the same position twice where lines were only taken out. */
function span(state: EditorState, chunk: Chunk): { from: number; to: number } {
  const from = Math.min(chunk.fromB, state.doc.length);
  return { from, to: Math.max(from, Math.min(chunk.endB, state.doc.length)) };
}

/** The changed part the line of `pos` is in. */
export function hunkAt(state: EditorState, pos: number): Chunk | null {
  const line = state.doc.lineAt(pos);
  for (const chunk of state.field(hunks, false) ?? NONE) {
    const { from, to } = span(state, chunk);
    if (from <= line.to && to >= line.from) return chunk;
  }
  return null;
}

// ---- the marks beside changed lines ----

class ChangeMarker extends GutterMarker {
  constructor(private kind: "added" | "modified" | "deleted") {
    super();
    this.elementClass = `cm-change-${kind}`;
  }
  override eq(other: ChangeMarker) { return other.kind === this.kind; }
}
const MARKERS = { added: new ChangeMarker("added"), modified: new ChangeMarker("modified"), deleted: new ChangeMarker("deleted") };

function marksFor(state: EditorState, chunks: readonly Chunk[]): RangeSet<GutterMarker> {
  const ranges: { from: number; marker: GutterMarker }[] = [];
  for (const chunk of chunks) {
    if (chunk.fromB >= chunk.toB) {
      // Lines were taken out here: the mark goes on the line that now stands in their place.
      ranges.push({ from: state.doc.lineAt(Math.min(chunk.fromB, state.doc.length)).from, marker: MARKERS.deleted });
      continue;
    }
    const marker = chunk.fromA >= chunk.toA ? MARKERS.added : MARKERS.modified;
    const last = state.doc.lineAt(Math.min(state.doc.length, Math.max(chunk.fromB, chunk.endB - 1))).number;
    for (let number = state.doc.lineAt(chunk.fromB).number; number <= last; number++) ranges.push({ from: state.doc.line(number).from, marker });
  }
  const seen = new Set<number>();
  const unique = ranges.filter((range) => !seen.has(range.from) && seen.add(range.from)).sort((a, b) => a.from - b.from);
  return RangeSet.of(unique.map((range) => range.marker.range(range.from)));
}

const changeMarks = StateField.define<RangeSet<GutterMarker>>({
  create: () => RangeSet.empty,
  update(value, tr) {
    const chunks = tr.state.field(hunks);
    return chunks === tr.startState.field(hunks) ? value : marksFor(tr.state, chunks);
  },
});

// ---- a part opened in place ----

/** Shows or hides the parts at these positions. */
const toggleAt = StateEffect.define<number[]>();
const showOnly = StateEffect.define<number[]>();

/** A position inside each part that is open. Positions move with the text; one whose part is gone is dropped. */
const opened = StateField.define<readonly number[]>({
  create: () => [],
  update(value, tr) {
    let next = tr.docChanged ? value.map((pos) => tr.changes.mapPos(pos, 1)) : value;
    const chunks = tr.state.field(hunks);
    const key = (pos: number) => { const chunk = hunkAt(tr.state, Math.min(pos, tr.state.doc.length)); return chunk ? chunk.fromB : -1; };
    for (const effect of tr.effects) {
      if (effect.is(showOnly)) next = effect.value;
      if (effect.is(toggleAt)) {
        for (const pos of effect.value) {
          const at = key(pos);
          if (at < 0) continue;
          next = next.some((other) => key(other) === at) ? next.filter((other) => key(other) !== at) : [...next, Math.min(at, tr.state.doc.length)];
        }
      }
    }
    if (next.length && chunks !== tr.startState.field(hunks)) next = next.filter((pos) => key(pos) >= 0);
    return next.length === value.length && next.every((pos, index) => pos === value[index]) ? value : next;
  },
  provide: (field) => EditorView.decorations.compute([field, hunks], (state) => openedParts(state)),
});

class OldText extends WidgetType {
  constructor(private readonly lines: string[]) { super(); }
  override eq(other: OldText) { return other.lines.length === this.lines.length && other.lines.every((line, index) => line === this.lines[index]); }
  override toDOM(view: EditorView): HTMLElement {
    const box = document.createElement("div");
    box.className = "cm-hunk";
    if (this.lines.length) {
      const old = box.appendChild(document.createElement("div"));
      old.className = "cm-hunk-old";
      old.setAttribute("aria-label", "What git has here");
      for (const line of this.lines) old.appendChild(document.createElement("div")).textContent = line || " ";
    }
    const bar = box.appendChild(document.createElement("div"));
    bar.className = "cm-hunk-bar";
    const at = () => Math.min(view.posAtDOM(box), view.state.doc.length);
    const button = (label: string, title: string, run: () => void) => {
      const made = bar.appendChild(document.createElement("button"));
      made.type = "button";
      made.textContent = label;
      made.title = title;
      // The editor keeps the keyboard: a click here must not move the cursor or take the focus.
      made.addEventListener("mousedown", (event) => event.preventDefault());
      made.addEventListener("click", () => { run(); view.focus(); });
    };
    if (view.state.facet(hunkHost)) button("Stage", "Stage this part (Alt+Y)", () => void stageHunk(view, at()));
    button("Restore", "Put this part back as git has it (Ctrl+K Ctrl+R)", () => restoreHunk(view, at()));
    bar.appendChild(document.createElement("span")).className = "grow";
    button("Previous", "The changed part before this one (Alt+,)", () => goToHunk(view, -1, at()));
    button("Next", "The next changed part (Alt+.)", () => goToHunk(view, 1, at()));
    button("Hide", "Hide what was here (Ctrl+')", () => view.dispatch({ effects: toggleAt.of([at()]) }));
    return box;
  }
  override get estimatedHeight() { return (this.lines.length + 1) * 20; }
}

const ADDED_LINE = Decoration.line({ class: "cm-hunk-added" });

function openedParts(state: EditorState): DecorationSet {
  const anchors = state.field(opened);
  if (!anchors.length) return Decoration.none;
  const base = state.field(original);
  const ranges = [];
  const done = new Set<number>();
  for (const anchor of anchors) {
    const chunk = hunkAt(state, Math.min(anchor, state.doc.length));
    if (!chunk || !base || done.has(chunk.fromB)) continue;
    done.add(chunk.fromB);
    const old = chunk.fromA < chunk.toA ? base.sliceString(chunk.fromA, chunk.endA).split("\n") : [];
    const { from, to } = span(state, chunk);
    const first = state.doc.lineAt(from);
    // Lines taken out after the last line have nothing below them to sit above.
    const below = chunk.fromB > state.doc.length;
    ranges.push(Decoration.widget({ widget: new OldText(old), block: true, side: below ? 1 : -1 }).range(below ? state.doc.length : first.from));
    if (chunk.fromB < chunk.toB) for (let number = first.number; number <= state.doc.lineAt(to).number; number++) ranges.push(ADDED_LINE.range(state.doc.line(number).from));
  }
  return Decoration.set(ranges, true);
}

// ---- what can be done with a part ----

/** Opens the parts under the cursors in place, or closes them when they are open. */
export function toggleHunk(view: EditorView): boolean {
  const at = view.state.selection.ranges.map((range) => range.head).filter((pos) => hunkAt(view.state, pos));
  if (!at.length) return false;
  view.dispatch({ effects: toggleAt.of(at) });
  return true;
}

/** Opens every part, or closes them all when all are open. */
export function toggleAllHunks(view: EditorView): boolean {
  const chunks = view.state.field(hunks, false) ?? NONE;
  if (!chunks.length) return false;
  const all = view.state.field(opened).length >= chunks.length;
  view.dispatch({ effects: showOnly.of(all ? [] : chunks.map((chunk) => span(view.state, chunk).from)) });
  return true;
}

/** Moves the cursor to the next changed part, or the one before; round to the other end at the last one. */
export function goToHunk(view: EditorView, by: 1 | -1, from = view.state.selection.main.head): boolean {
  const chunks = view.state.field(hunks, false) ?? NONE;
  if (!chunks.length) return false;
  const here = hunkAt(view.state, from);
  const starts = chunks.map((chunk) => span(view.state, chunk).from);
  const line = here ? span(view.state, here).from : from;
  const next = by > 0 ? (starts.find((start) => start > line) ?? starts[0]!) : ([...starts].reverse().find((start) => start < line) ?? starts.at(-1)!);
  view.dispatch({ selection: EditorSelection.cursor(next), effects: EditorView.scrollIntoView(next, { y: "center" }), userEvent: "select" });
  return true;
}

/** Stages the part at `pos` (or under the cursor) and nothing else of the file. Resolves to whether one was staged. */
export async function stageHunk(view: EditorView, pos = view.state.selection.main.head): Promise<boolean> {
  const host = view.state.facet(hunkHost);
  const base = view.state.field(original, false);
  const chunk = hunkAt(view.state, pos);
  if (!host || !base || !chunk) return false;
  return host.stage(withHunk(base, view.state.doc, chunk));
}

/** Puts the part at `pos` (or under the cursor) back as git has it. An edit like any other: undo brings it back. */
export function restoreHunk(view: EditorView, pos = view.state.selection.main.head): boolean {
  const { state } = view;
  const base = state.field(original, false);
  const chunk = hunkAt(state, pos);
  if (!base || !chunk || state.readOnly) return false;
  const changes = restoring(base, state.doc, chunk);
  view.dispatch({ changes, selection: EditorSelection.cursor(changes.from), userEvent: "revert" });
  return true;
}

/** The changed parts themselves. The same value for as long as nothing about them changed, so it tells when to draw them again. */
export const hunksOf = (state: EditorState): readonly Chunk[] => state.field(hunks, false) ?? NONE;

/** The changed parts as lines of the editor's text (from one), for marking them outside the gutter (the minimap). Lines taken out are one line: the one now in their place. */
export function changedLines(state: EditorState): { from: number; to: number; kind: "added" | "modified" | "deleted" }[] {
  const { doc } = state;
  return hunksOf(state).map((chunk) => {
    const from = doc.lineAt(Math.min(chunk.fromB, doc.length)).number;
    if (chunk.fromB >= chunk.toB) return { from, to: from, kind: "deleted" as const };
    return { from, to: doc.lineAt(Math.min(doc.length, Math.max(chunk.fromB, chunk.endB - 1))).number, kind: chunk.fromA >= chunk.toA ? "added" as const : "modified" as const };
  });
}

/** How many parts of the file differ from git's text. */
export const hunkCount = (state: EditorState): number => (state.field(hunks, false) ?? NONE).length;

export const hunkExtensions: Extension = [
  original, hunks, changeMarks, opened,
  gutter({
    class: "cm-change-gutter",
    markers: (view) => view.state.field(changeMarks),
    // A click on a mark opens that part in place, and closes it again.
    domEventHandlers: { mousedown(view, line) { if (!hunkAt(view.state, line.from)) return false; view.dispatch({ effects: toggleAt.of([line.from]) }); return true; } },
  }),
];
