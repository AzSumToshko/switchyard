// How the editor behaves: the CodeMirror extensions every file gets, and the ones that depend on
// its language (how it comments, which brackets close themselves, how far it indents) as Zed's
// language settings say.
import { autocompletion, closeBrackets, closeBracketsKeymap, completeAnyWord, completionKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentLess, indentMore } from "@codemirror/commands";
import { bracketMatching, codeFolding, foldGutter, foldKeymap, foldService, getIndentUnit, indentService, indentString, indentUnit } from "@codemirror/language";
import { lintGutter, lintKeymap } from "@codemirror/lint";
import { Chunk } from "@codemirror/merge";
import { highlightSelectionMatches, search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, RangeSet, StateEffect, StateField, type Extension, type Text } from "@codemirror/state";
import { EditorView, GutterMarker, ViewPlugin, crosshairCursor, drawSelection, dropCursor, gutter, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers, rectangularSelection, type Command, type ViewUpdate } from "@codemirror/view";
import type { LanguageConfig } from "../../../zed/types";

// Each of these holds a part of an editor's setup that can be changed while it is open.
export const languageSlot = new Compartment();
export const serverSlot = new Compartment();
export const indentSlot = new Compartment();
export const wrapSlot = new Compartment();
export const darkSlot = new Compartment();
export const readOnlySlot = new Compartment();

const OPENERS: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
const CLOSERS = new Set(Object.values(OPENERS));

const leading = (text: string): string => /^[ \t]*/.exec(text)![0];
const columns = (space: string, tabSize: number): number => [...space].reduce((total, char) => (char === "\t" ? total + tabSize - (total % tabSize) : total + 1), 0);

/**
 * How far a line is to be indented: as far as the last line with text above it, one step
 * further when that line opens a bracket (or ends with a colon, for Python and YAML), and one
 * step back when this line starts by closing one.
 */
const simpleIndent = indentService.of((context, pos) => {
  const { doc } = context.state;
  const line = doc.lineAt(pos);
  let above = line.number - 1;
  while (above >= 1 && !doc.line(above).text.trim()) above--;
  if (above < 1) return 0;
  const before = doc.line(above).text;
  const unit = getIndentUnit(context.state);
  let indent = columns(leading(before), context.state.tabSize);
  const ended = before.trimEnd();
  const opens = ended.endsWith("{") || ended.endsWith("[") || ended.endsWith("(") || ended.endsWith(":") || ended.endsWith("=>");
  if (opens) indent += unit;
  const here = context.textAfterPos(pos).trimStart();
  if (here && CLOSERS.has(here[0]!)) indent -= unit;
  return Math.max(0, indent);
});

/** Enter between a bracket and its partner puts the cursor on a line of its own between them. */
const enterBetweenBrackets: Command = (view) => {
  const { state } = view;
  const range = state.selection.main;
  if (state.selection.ranges.length !== 1 || !range.empty || state.readOnly) return false;
  const before = state.sliceDoc(range.from - 1, range.from);
  const after = state.sliceDoc(range.from, range.from + 1);
  if (!before || OPENERS[before] !== after) return false;
  const base = leading(state.doc.lineAt(range.from).text);
  const inner = indentString(state, columns(base, state.tabSize) + getIndentUnit(state));
  const insert = `${state.lineBreak}${inner}${state.lineBreak}${base}`;
  view.dispatch({ changes: { from: range.from, insert }, selection: { anchor: range.from + state.lineBreak.length + inner.length }, userEvent: "input", scrollIntoView: true });
  return true;
};

/** A closing bracket typed at the start of a line moves the line back one step. */
const dedentOnClose = EditorView.inputHandler.of((view, from, to, text) => {
  if (text.length !== 1 || !CLOSERS.has(text) || from !== to || view.state.readOnly) return false;
  const line = view.state.doc.lineAt(from);
  const space = line.text.slice(0, from - line.from);
  if (!space || space.trim()) return false;
  const unit = getIndentUnit(view.state);
  const indent = indentString(view.state, Math.max(0, columns(space, view.state.tabSize) - unit));
  view.dispatch({ changes: { from: line.from, to, insert: indent + text }, selection: { anchor: line.from + indent.length + 1 }, userEvent: "input.type" });
  return true;
});

/** Folding by indentation, the way Zed folds: a line can be folded when the lines after it are further in. */
const indentFolding = foldService.of((state, lineStart, lineEnd) => {
  const line = state.doc.lineAt(lineStart);
  if (!line.text.trim()) return null;
  const indent = columns(leading(line.text), state.tabSize);
  let last = line.number;
  for (let number = line.number + 1; number <= state.doc.lines && number < line.number + 5000; number++) {
    const text = state.doc.line(number).text;
    if (!text.trim()) continue;
    if (columns(leading(text), state.tabSize) <= indent) break;
    last = number;
  }
  return last === line.number ? null : { from: lineEnd, to: state.doc.line(last).to };
});

/** Guesses how a file is indented from its first lines: with tabs, or with how many spaces. */
export function detectIndent(doc: Text): { tabs: boolean; size: number } | null {
  let tabs = 0;
  let spaces = 0;
  const widths = new Map<number, number>();
  let previous = 0;
  for (let number = 1; number <= Math.min(doc.lines, 600); number++) {
    const text = doc.line(number).text;
    if (!text.trim()) continue;
    const space = leading(text);
    if (space.startsWith("\t")) tabs++;
    else if (space.length) {
      spaces++;
      const step = Math.abs(space.length - previous);
      if (step >= 2 && step <= 8) widths.set(step, (widths.get(step) ?? 0) + 1);
    }
    previous = space.startsWith("\t") ? 0 : space.length;
  }
  if (!tabs && !spaces) return null;
  if (tabs > spaces) return { tabs: true, size: 4 };
  const best = [...widths].sort((a, b) => b[1] - a[1])[0];
  return best ? { tabs: false, size: best[0] } : null;
}

// Zed's settings give these languages two spaces unless a file says otherwise.
const TWO_SPACES = new Set(["JavaScript", "TypeScript", "TSX", "JSON", "JSONC", "CSS", "HTML", "YAML", "Markdown", "Shell Script"]);

export function indentFor(doc: Text, config: LanguageConfig | undefined): Extension {
  const found = detectIndent(doc);
  const tabs = found ? found.tabs : config?.hard_tabs === true || config?.name === "Go";
  const size = found?.size ?? config?.tab_size ?? (config && TWO_SPACES.has(config.name) ? 2 : 4);
  return [EditorState.tabSize.of(size), indentUnit.of(tabs ? "\t" : " ".repeat(size))];
}

/** What CodeMirror's commands need to know of a language: how to comment, and which brackets to close. */
export function languageData(config: LanguageConfig | undefined): Extension {
  if (!config) return EditorState.languageData.of(() => [{ autocomplete: completeAnyWord }]);
  const block = Array.isArray(config.block_comment) ? { open: config.block_comment[0].trim(), close: config.block_comment[1].trim() } : config.block_comment ? { open: config.block_comment.start.trim(), close: config.block_comment.end.trim() } : undefined;
  const line = config.line_comments?.[0]?.trim();
  const pairs = (config.brackets ?? []).filter((pair) => pair.close !== false && pair.start.length === 1 && pair.end.length === 1).map((pair) => pair.start);
  const data = {
    commentTokens: { ...(line ? { line } : {}), ...(block ? { block } : {}) },
    closeBrackets: { brackets: pairs.length ? pairs : ["(", "[", "{", "'", '"'], ...(config.autoclose_before ? { before: config.autoclose_before } : {}) },
    autocomplete: completeAnyWord,
  };
  return EditorState.languageData.of(() => [data]);
}

// ---- the marks beside changed lines ----

const setChanges = StateEffect.define<RangeSet<GutterMarker>>();
class ChangeMarker extends GutterMarker {
  constructor(private kind: "added" | "modified" | "deleted") {
    super();
    this.elementClass = `cm-change-${kind}`;
  }
  override eq(other: ChangeMarker) { return other.kind === this.kind; }
}
const MARKERS = { added: new ChangeMarker("added"), modified: new ChangeMarker("modified"), deleted: new ChangeMarker("deleted") };
const changeMarks = StateField.define<RangeSet<GutterMarker>>({
  create: () => RangeSet.empty,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setChanges)) return effect.value;
    return tr.docChanged ? value.map(tr.changes) : value;
  },
});

/** The text git has for a file (what it is compared with), set from outside when it is read. */
export const setOriginal = StateEffect.define<string | null>();
const original = StateField.define<Text | null>({
  create: () => null,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setOriginal)) return effect.value === null ? null : EditorState.create({ doc: effect.value }).doc;
    return value;
  },
});

const MAX_DIFF_LENGTH = 400_000;
/** Works out which lines differ from git's text a moment after the typing stops, and marks them in the gutter. */
const changeTracker = ViewPlugin.fromClass(class {
  private timer: ReturnType<typeof setTimeout> | undefined;
  constructor(private view: EditorView) {}
  update(update: ViewUpdate) {
    if (update.docChanged || update.startState.field(original) !== update.state.field(original)) {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.compute(), update.docChanged ? 300 : 0);
    }
  }
  destroy() { clearTimeout(this.timer); }
  private compute() {
    const { state } = this.view;
    const base = state.field(original);
    if (!base || state.doc.length > MAX_DIFF_LENGTH || base.length > MAX_DIFF_LENGTH) {
      this.view.dispatch({ effects: setChanges.of(RangeSet.empty) });
      return;
    }
    const ranges: { from: number; marker: GutterMarker }[] = [];
    for (const chunk of Chunk.build(base, state.doc)) {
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
    this.view.dispatch({ effects: setChanges.of(RangeSet.of(unique.map((range) => range.marker.range(range.from)))) });
  }
});

const changeGutter = [original, changeMarks, changeTracker, gutter({ class: "cm-change-gutter", markers: (view) => view.state.field(changeMarks) })];

// ---- everything an editor is made with ----

export interface EditorHooks {
  /** Called after anything changed in the editor. */
  onUpdate(update: ViewUpdate): void;
  /** Commands of the workbench that the editor's own keys reach (save, and the rest of Zed's keymap). */
  keys: Extension;
}

export function editorExtensions(hooks: EditorHooks): Extension[] {
  return [
    // The workbench's keys come first, so that a key Zed gives a meaning to is not taken by a default.
    hooks.keys,
    keymap.of([{ key: "Enter", run: enterBetweenBrackets }]),
    lineNumbers(),
    changeGutter,
    foldGutter({ openText: "⌄", closedText: "›" }),
    lintGutter(),
    highlightActiveLineGutter(),
    highlightSpecialChars(),
    history(),
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    rectangularSelection(),
    crosshairCursor(),
    highlightActiveLine(),
    highlightSelectionMatches({ minSelectionLength: 2 }),
    bracketMatching(),
    closeBrackets(),
    codeFolding({ placeholderText: "⋯" }),
    indentFolding,
    simpleIndent,
    dedentOnClose,
    autocompletion({ activateOnTyping: true, maxRenderedOptions: 60 }),
    search({ top: true }),
    keymap.of([
      { key: "Tab", run: (view) => (view.state.selection.ranges.some((range) => !range.empty) ? indentMore(view) : (view.dispatch(view.state.replaceSelection(view.state.facet(indentUnit))), true)), shift: indentLess },
      ...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...foldKeymap, ...completionKeymap, ...lintKeymap,
    ]),
    languageSlot.of(languageData(undefined)),
    serverSlot.of([]),
    indentSlot.of([]),
    wrapSlot.of([]),
    darkSlot.of(EditorView.darkTheme.of(true)),
    readOnlySlot.of([]),
    EditorView.updateListener.of(hooks.onUpdate),
  ];
}
