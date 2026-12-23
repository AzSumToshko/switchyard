// Who last changed each line, as git blame tells it: after the line the cursor is on (author,
// how long ago, the commit's first line), and for the whole file in a column beside the line
// numbers when that is asked for.
//
// Git is asked with the text the editor holds, unsaved changes and all, so the answer is for the
// lines on screen; lines that are not committed yet say nothing. It is asked again a moment
// after the text changes, and when git's own state moves (a commit).
import { Compartment, Facet, StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, EditorView, GutterMarker, ViewPlugin, WidgetType, gutter, type ViewUpdate } from "@codemirror/view";
import { formatAgo } from "../../lib/format";

export interface BlameData {
  /** For each line, the commit it comes from; zeros for a line that is not committed yet. */
  lines: string[];
  commits: Record<string, { author: string; at: number; summary: string }>;
}

/** Where an editor asks who changed its lines. Resolves to null for a file git has nothing to say about. */
export const blameHost = Facet.define<(text: string) => Promise<BlameData | null>, ((text: string) => Promise<BlameData | null>) | null>({ combine: (values) => values[0] ?? null });

/** What a click on the note after the cursor's line does with the commit it names (the file's history opens at it). */
export const blameOpener = Facet.define<(commit: string) => void, ((commit: string) => void) | null>({ combine: (values) => values[0] ?? null });

const setBlame = StateEffect.define<BlameData | null>();
/** The last answer, and whether the text has changed since it was given. */
const blame = StateField.define<{ data: BlameData | null; stale: boolean }>({
  create: () => ({ data: null, stale: false }),
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setBlame)) return { data: effect.value, stale: false };
    return tr.docChanged && value.data && !value.stale ? { data: value.data, stale: true } : value;
  },
});

/** Whether the note after the cursor's line is shown (a setting), and whether this editor shows the column. */
export const inlineBlameSlot = new Compartment();
const columnSlot = new Compartment();
const inlineOn = Facet.define<boolean, boolean>({ combine: (values) => values.some(Boolean) });
const columnOn = Facet.define<boolean, boolean>({ combine: (values) => values.some(Boolean) });

const uncommitted = (commit: string | undefined): boolean => !commit || /^0+$/.test(commit);
const day = (at: number): string => new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
/** "3d ago" for what is recent, the day itself for what is older. */
export const when = (at: number): string => (Date.now() - at < 30 * 86_400_000 ? formatAgo(at) : day(at));

/** Asks git a moment after the text settles, while something on screen needs the answer. */
const asker = ViewPlugin.fromClass(class {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private run = 0;
  constructor(private view: EditorView) { this.soon(400); }
  update(update: ViewUpdate) {
    const wanted = (state: EditorState) => state.facet(inlineOn) || state.facet(columnOn);
    if (!wanted(update.state)) return;
    const turnedOn = !wanted(update.startState);
    const moved = update.transactions.some((tr) => tr.effects.some((effect) => effect.is(blameAgain)));
    if (update.docChanged || turnedOn || moved) this.soon(update.docChanged ? 900 : 100);
  }
  destroy() { clearTimeout(this.timer); this.run++; }
  private soon(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.ask(), ms);
  }
  private async ask() {
    const { state } = this.view;
    const read = state.facet(blameHost);
    if (!read || !(state.facet(inlineOn) || state.facet(columnOn))) return;
    const run = ++this.run;
    const doc = state.doc;
    const data = await read(doc.toString()).catch(() => null);
    // An answer for a text that has changed since would name the wrong lines: the next one is on its way.
    if (run !== this.run || this.view.state.doc !== doc) return;
    this.view.dispatch({ effects: setBlame.of(data) });
  }
});

/** Git's state moved (a commit, a checkout): what was answered before may no longer hold. */
export const blameAgain = StateEffect.define<null>();

class Note extends WidgetType {
  constructor(private readonly text: string, private readonly title: string, private readonly commit: string) { super(); }
  override eq(other: Note) { return other.text === this.text && other.commit === this.commit; }
  override toDOM(view: EditorView): HTMLElement {
    const note = document.createElement("span");
    note.className = "cm-blame-note";
    note.textContent = this.text;
    note.title = this.title;
    const open = view.state.facet(blameOpener);
    if (open) {
      // Only then does the note take the mouse at all (code.css); the cursor is on this line already and stays there.
      note.classList.add("link");
      note.title = `${this.title}\nClick for this commit in the file's history`;
      note.addEventListener("mousedown", (event) => event.preventDefault());
      note.addEventListener("click", () => open(this.commit));
    }
    return note;
  }
  // A note that can be clicked keeps the click to itself; one that cannot lets the mouse through to the line.
  override ignoreEvent() { return true; }
}

const describe = (commit: string, info: BlameData["commits"][string]): string => `${info.summary}\n${info.author}, ${day(info.at)}\n${commit.slice(0, 10)}`;

const inlineNote = EditorView.decorations.compute([blame, inlineOn, "selection"], (state) => {
  const { data, stale } = state.field(blame);
  const { main } = state.selection;
  if (!state.facet(inlineOn) || !data || stale || state.selection.ranges.length > 1 || !main.empty) return Decoration.none;
  const line = state.doc.lineAt(main.head);
  const commit = data.lines[line.number - 1];
  const info = commit ? data.commits[commit] : undefined;
  if (uncommitted(commit) || !info) return Decoration.none;
  const text = `${info.author}, ${when(info.at)}${info.summary ? ` · ${info.summary.length > 72 ? `${info.summary.slice(0, 71)}…` : info.summary}` : ""}`;
  return Decoration.set(Decoration.widget({ widget: new Note(text, describe(commit!, info), commit!), side: 1 }).range(line.to));
});

class ColumnMarker extends GutterMarker {
  constructor(private readonly text: string, private readonly title: string, private readonly first: boolean) { super(); }
  override eq(other: ColumnMarker) { return other.text === this.text && other.first === this.first && other.title === this.title; }
  override toDOM(): HTMLElement {
    const cell = document.createElement("div");
    cell.className = `cm-blame-cell${this.first ? " first" : ""}`;
    cell.textContent = this.text;
    cell.title = this.title;
    return cell;
  }
}

const column = gutter({
  class: "cm-blame-gutter",
  lineMarker(view, line) {
    const { data } = view.state.field(blame);
    if (!data) return null;
    const number = view.state.doc.lineAt(line.from).number;
    const commit = data.lines[number - 1];
    if (commit === undefined) return null;
    // Said once for a run of lines from the same commit.
    const first = number === 1 || data.lines[number - 2] !== commit;
    if (!first) return new ColumnMarker("", "", false);
    const info = data.commits[commit];
    if (uncommitted(commit) || !info) return new ColumnMarker("Not committed yet", "", true);
    return new ColumnMarker(`${info.author.length > 18 ? `${info.author.slice(0, 17)}…` : info.author}  ${day(info.at)}`, describe(commit, info), true);
  },
  lineMarkerChange: (update) => update.startState.field(blame) !== update.state.field(blame),
  initialSpacer: () => new ColumnMarker("Author Name  30 Sep 2026", "", true),
});

/** Shows the column of who changed each line in this editor, or takes it away. Returns whether it shows now. */
export function toggleBlameColumn(view: EditorView): boolean {
  const on = !view.state.facet(columnOn);
  view.dispatch({ effects: columnSlot.reconfigure(on ? [columnOn.of(true), column] : []) });
  return on;
}

export const inlineBlame = (on: boolean): Extension => inlineOn.of(on);

/** Goes before the line numbers, so the column stands to their left. */
export const blameExtensions: Extension = [blame, columnSlot.of([]), inlineBlameSlot.of(inlineBlame(false)), asker, inlineNote];
