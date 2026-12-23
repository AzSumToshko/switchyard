// Merge conflicts in an open file: each side of a conflict gets a tint, and a small bar above
// it has a button for each way to settle it (keep the lines that are here, the ones coming in,
// or both). Taking a side is an edit like any other, so undo brings the markers back.
//
// Where the conflicts are is worked out by ui/src/lib/conflicts.ts from the text on screen, again
// after each edit. Git is not asked: a file with markers is marked whether or not a merge is
// under way, and telling git the file is settled is still done by staging it.
import { EditorSelection, StateField, type EditorState, type Extension, type Range } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import { conflictAt, findConflicts, settle, type Conflict, type Take } from "../../lib/conflicts";

/** A longer text is not looked through on every edit. */
const MAX_LENGTH = 2_000_000;

interface Found { list: readonly Conflict[]; marks: DecorationSet }
const NONE: Found = { list: [], marks: Decoration.none };

const LINE = {
  current: Decoration.line({ class: "cm-conflict-current" }),
  currentMark: Decoration.line({ class: "cm-conflict-current cm-conflict-mark" }),
  base: Decoration.line({ class: "cm-conflict-base" }),
  baseMark: Decoration.line({ class: "cm-conflict-base cm-conflict-mark" }),
  middle: Decoration.line({ class: "cm-conflict-mark" }),
  incoming: Decoration.line({ class: "cm-conflict-incoming" }),
  incomingMark: Decoration.line({ class: "cm-conflict-incoming cm-conflict-mark" }),
};

class Bar extends WidgetType {
  constructor(private readonly current: string, private readonly incoming: string, private readonly locked: boolean) { super(); }
  override eq(other: Bar) { return other.current === this.current && other.incoming === this.incoming && other.locked === this.locked; }
  override toDOM(view: EditorView): HTMLElement {
    const bar = document.createElement("div");
    bar.className = "cm-conflict-bar";
    const at = () => Math.min(view.posAtDOM(bar), view.state.doc.length);
    const button = (label: string, title: string, take: Take) => {
      const made = bar.appendChild(document.createElement("button"));
      made.type = "button";
      made.textContent = label;
      made.title = title;
      // The editor keeps the keyboard: a click here must not move the cursor or take the focus.
      made.addEventListener("mousedown", (event) => event.preventDefault());
      made.addEventListener("click", () => { takeSide(view, take, at()); view.focus(); });
    };
    if (!this.locked) {
      button("Take current", `Keep the lines that are here${this.current ? ` (${this.current})` : ""} and drop the others`, "current");
      button("Take incoming", `Keep the lines that are coming in${this.incoming ? ` (${this.incoming})` : ""} and drop the others`, "incoming");
      button("Take both", "Keep the lines that are here, then the ones coming in", "both");
    }
    // The names are the file's own words: put in as text.
    const names = bar.appendChild(document.createElement("span"));
    names.className = "cm-conflict-names";
    names.textContent = `Conflict: ${this.current || "current"} and ${this.incoming || "incoming"}`;
    return bar;
  }
  override get estimatedHeight() { return 26; }
}

function read(state: EditorState): Found {
  if (state.doc.length > MAX_LENGTH) return NONE;
  const list = findConflicts(state.doc.toString());
  if (!list.length) return NONE;
  const { doc } = state;
  const ranges: Range<Decoration>[] = [];
  for (const conflict of list) {
    ranges.push(Decoration.widget({ widget: new Bar(conflict.currentName, conflict.incomingName, state.readOnly), block: true, side: -1 }).range(conflict.from));
    const middle = conflict.base ? conflict.base.to : conflict.current.to;
    for (let pos = conflict.from; pos < conflict.to && pos <= doc.length;) {
      const line = doc.lineAt(pos);
      const mark = pos === conflict.from ? LINE.currentMark
        : pos < conflict.current.to ? LINE.current
        : conflict.base && pos === conflict.current.to ? LINE.baseMark
        : pos < middle ? LINE.base
        : pos === middle ? LINE.middle
        : pos < conflict.incoming.to ? LINE.incoming
        : LINE.incomingMark;
      ranges.push(mark.range(line.from));
      pos = line.to + 1;
    }
  }
  return { list, marks: Decoration.set(ranges, true) };
}

const conflicts = StateField.define<Found>({
  create: (state) => read(state),
  update: (value, tr) => (tr.docChanged || tr.startState.readOnly !== tr.state.readOnly ? read(tr.state) : value),
  // A bar is a block of its own between the lines, which only a field (not a plugin) may add.
  provide: (field) => EditorView.decorations.from(field, (value) => value.marks),
});

const listOf = (state: EditorState): readonly Conflict[] => state.field(conflicts, false)?.list ?? [];
/** The conflict the line of `pos` is in. */
const here = (state: EditorState, pos: number): Conflict | undefined => conflictAt(listOf(state), state.doc.lineAt(Math.min(pos, state.doc.length)).from);

/** How many conflicts the file has. */
export const conflictCount = (state: EditorState): number => listOf(state).length;

/** Settles the conflict at `pos` (or under the cursor) by keeping a side. An edit like any other: undo brings it back. */
export function takeSide(view: EditorView, take: Take, pos = view.state.selection.main.head): boolean {
  const { state } = view;
  const conflict = here(state, pos);
  if (!conflict || state.readOnly) return false;
  const change = settle(state.doc, conflict, take);
  view.dispatch({ changes: change, selection: EditorSelection.cursor(change.from), userEvent: "input.conflict" });
  return true;
}

/** Moves the cursor to the next conflict, or the one before; round to the other end at the last one. */
export function goToConflict(view: EditorView, by: 1 | -1): boolean {
  const starts = listOf(view.state).map((conflict) => conflict.from);
  if (!starts.length) return false;
  const { head } = view.state.selection.main;
  const from = here(view.state, head)?.from ?? head;
  const next = by > 0 ? (starts.find((start) => start > from) ?? starts[0]!) : ([...starts].reverse().find((start) => start < from) ?? starts.at(-1)!);
  view.dispatch({ selection: EditorSelection.cursor(next), effects: EditorView.scrollIntoView(next, { y: "center" }), userEvent: "select" });
  return true;
}

export const conflictExtensions: Extension = [conflicts];
