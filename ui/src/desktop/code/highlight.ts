// Colours code in a CodeMirror editor from a tree-sitter syntax tree and Zed's queries.
//
// The whole file is parsed (and parsed again after each edit, which tree-sitter does by reusing
// the tree it had), but only the part on screen is asked for its colours. Code inside code — a
// regular expression in JavaScript, a fenced block in Markdown, CSS in HTML — is parsed with its
// own language, one level deep, as the host's injections query says.
import { RangeSetBuilder, StateEffect, type ChangeSet, type Text } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { classesFor } from "./theme";
import { Edit, Parser, loadedLanguageByName, type LoadedLanguage, type Node, type Point, type Range, type Tree } from "./treesitter";

/** A file this long is shown without colours: parsing it on every keystroke would be felt. */
export const MAX_HIGHLIGHT_LENGTH = 1_500_000;
/** How much text the parser is handed per call. */
const CHUNK = 8192;
/** Code inside code is only parsed for this many separate pieces of what is on screen. */
const MAX_INJECTIONS = 200;

const rehighlight = StateEffect.define<null>();

interface Span { from: number; to: number; layer: number; pattern: number; cls: string; name: string }

const marks = new Map<string, Decoration>();
const markFor = (cls: string): Decoration => {
  let mark = marks.get(cls);
  if (!mark) marks.set(cls, (mark = Decoration.mark({ class: cls })));
  return mark;
};

const reader = (doc: Text) => (index: number): string | undefined => (index >= doc.length ? undefined : doc.sliceString(index, Math.min(doc.length, index + CHUNK)));

function pointAt(doc: Text, pos: number): Point {
  const line = doc.lineAt(pos);
  return { row: line.number - 1, column: pos - line.from };
}

/** Tells a tree what was typed, so that the next parse can reuse the parts that did not change. */
function editTree(tree: Tree, changes: ChangeSet, before: Text, after: Text): void {
  changes.iterChanges((fromA, toA, fromB, toB) => {
    const start = pointAt(after, fromB);
    const startLineA = before.lineAt(fromA);
    const endLineA = before.lineAt(toA);
    // Where the replaced text ended, as it stood once the edits before this one were made.
    const oldEnd: Point = endLineA.number === startLineA.number ? { row: start.row, column: start.column + (toA - fromA) } : { row: start.row + (endLineA.number - startLineA.number), column: toA - endLineA.from };
    tree.edit(new Edit({ startIndex: fromB, oldEndIndex: fromB + (toA - fromA), newEndIndex: toB, startPosition: start, oldEndPosition: oldEnd, newEndPosition: pointAt(after, toB) }));
  });
}

/** What the editor knows about a file's syntax, for the outline and for anything else that reads the tree. */
export interface Syntax { language: LoadedLanguage; tree: Tree }
const syntaxOf = new WeakMap<EditorView, Syntax>();
export const syntaxFor = (view: EditorView): Syntax | undefined => syntaxOf.get(view);

class Highlighter {
  decorations: DecorationSet = Decoration.none;
  private parser: Parser | null = null;
  private tree: Tree | null = null;
  /** Parsers for code inside code, one per language. */
  private inner = new Map<string, Parser>();
  private gone = false;

  constructor(private view: EditorView, private language: LoadedLanguage) {
    if (view.state.doc.length > MAX_HIGHLIGHT_LENGTH || !language.queries.highlights) return;
    this.parser = new Parser();
    this.parser.setLanguage(language.language);
    this.parse(null);
    this.decorations = this.build();
  }

  private parse(old: Tree | null): void {
    if (!this.parser) return;
    try {
      const next = this.parser.parse(reader(this.view.state.doc), old);
      if (old && old !== next) old.delete();
      this.tree = next;
      if (next) syntaxOf.set(this.view, { language: this.language, tree: next });
    } catch (err) {
      console.warn("Parsing failed:", err);
      this.tree = null;
    }
  }

  update(update: ViewUpdate): void {
    if (!this.parser) return;
    if (update.docChanged) {
      if (update.state.doc.length > MAX_HIGHLIGHT_LENGTH) {
        this.tree?.delete();
        this.tree = null;
        syntaxOf.delete(this.view);
        this.decorations = Decoration.none;
        return;
      }
      if (this.tree) editTree(this.tree, update.changes, update.startState.doc, update.state.doc);
      this.parse(this.tree);
    }
    if (update.docChanged || update.viewportChanged || update.transactions.some((tr) => tr.effects.some((effect) => effect.is(rehighlight)))) this.decorations = this.build();
  }

  destroy(): void {
    this.gone = true;
    this.tree?.delete();
    this.parser?.delete();
    for (const parser of this.inner.values()) parser.delete();
    syntaxOf.delete(this.view);
  }

  /** Asks for the colours again once a language that code inside this file is written in has loaded. */
  private later = (): void => {
    if (this.gone) return;
    // Not during an update of the view: the call comes from a promise, but it is put off once more to be sure.
    setTimeout(() => { if (!this.gone) this.view.dispatch({ effects: rehighlight.of(null) }); }, 0);
  };

  private build(): DecorationSet {
    const tree = this.tree;
    const query = this.language.queries.highlights;
    if (!tree || !query) return Decoration.none;
    const builder = new RangeSetBuilder<Decoration>();
    try {
      for (const { from, to } of this.view.visibleRanges) {
        const spans: Span[] = [];
        for (const capture of query.captures(tree.rootNode, { startIndex: from, endIndex: to })) {
          // A name that starts with "_" is only there for the query's own conditions.
          if (capture.name.startsWith("_")) continue;
          spans.push({ from: capture.node.startIndex, to: capture.node.endIndex, layer: 0, pattern: capture.patternIndex, cls: classesFor(capture.name), name: capture.name });
        }
        this.inject(tree, from, to, spans);
        paint(spans, from, to, (start, end, span) => { if (span.cls) builder.add(start, end, markFor(span.cls)); });
      }
    } catch (err) {
      console.warn("Highlighting failed:", err);
    }
    return builder.finish();
  }

  /** Adds the colours of code written in another language inside [from, to). */
  private inject(tree: Tree, from: number, to: number, spans: Span[]): void {
    const query = this.language.queries.injections;
    if (!query) return;
    const doc = this.view.state.doc;
    // Pieces that are to be read as one text (injection.combined), by language.
    const combined = new Map<string, Node[]>();
    let count = 0;
    for (const match of query.matches(tree.rootNode, { startIndex: from, endIndex: to })) {
      const content = match.captures.filter((capture) => capture.name === "injection.content" || capture.name === "content").map((capture) => capture.node);
      if (!content.length) continue;
      const named = match.captures.find((capture) => capture.name === "injection.language" || capture.name === "language");
      const properties = match.setProperties ?? {};
      const name = named ? doc.sliceString(named.node.startIndex, Math.min(named.node.endIndex, named.node.startIndex + 64)) : (properties["injection.language"] ?? properties["language"]);
      if (!name) continue;
      if ("injection.combined" in properties || "combined" in properties) {
        combined.set(name, [...(combined.get(name) ?? []), ...content]);
        continue;
      }
      for (const node of content) {
        if (++count > MAX_INJECTIONS) return;
        this.injectOne(name, [node], from, to, spans);
      }
    }
    for (const [name, nodes] of combined) this.injectOne(name, nodes, from, to, spans);
  }

  private injectOne(name: string, nodes: Node[], from: number, to: number, spans: Span[]): void {
    const language = loadedLanguageByName(name, this.later);
    const query = language?.queries.highlights;
    if (!language || !query) return;
    const ranges: Range[] = nodes
      .filter((node) => node.endIndex > node.startIndex)
      .sort((a, b) => a.startIndex - b.startIndex)
      .map((node) => ({ startIndex: node.startIndex, endIndex: node.endIndex, startPosition: node.startPosition, endPosition: node.endPosition }));
    if (!ranges.length) return;
    let parser = this.inner.get(language.def.id);
    if (!parser) {
      parser = new Parser();
      parser.setLanguage(language.language);
      this.inner.set(language.def.id, parser);
    }
    const tree = parser.parse(reader(this.view.state.doc), null, { includedRanges: ranges });
    if (!tree) return;
    try {
      for (const capture of query.captures(tree.rootNode, { startIndex: Math.max(from, ranges[0]!.startIndex), endIndex: Math.min(to, ranges[ranges.length - 1]!.endIndex) })) {
        if (capture.name.startsWith("_")) continue;
        spans.push({ from: capture.node.startIndex, to: capture.node.endIndex, layer: 1, pattern: capture.patternIndex, cls: classesFor(capture.name), name: capture.name });
      }
    } finally {
      tree.delete();
    }
  }
}

/**
 * Turns spans that lie inside one another into pieces that do not overlap. Where several cover
 * the same text, the innermost wins; of two on the very same text, code inside code wins over
 * its host and a later pattern of a query over an earlier one — the order Zed gives them.
 * Each piece is handed to `add` with the span that won it, from left to right.
 */
function paint(spans: Span[], from: number, to: number, add: (from: number, to: number, span: Span) => void): void {
  spans.sort((a, b) => a.from - b.from || b.to - a.to || a.layer - b.layer || a.pattern - b.pattern);
  const open: Span[] = [];
  let pos = from;
  const advance = (target: number) => {
    while (pos < target) {
      while (open.length && open[open.length - 1]!.to <= pos) open.pop();
      const top = open[open.length - 1];
      if (!top) { pos = target; return; }
      const end = Math.min(top.to, target);
      if (end > pos) add(pos, end, top);
      pos = end;
    }
  };
  for (const span of spans) {
    if (span.to <= from || span.from >= to) continue;
    advance(Math.max(from, span.from));
    open.push(span);
  }
  advance(to);
}

/** The extension that colours an editor's text as `language`. */
export function highlighting(language: LoadedLanguage) {
  return ViewPlugin.define((view) => new Highlighter(view, language), { decorations: (plugin) => plugin.decorations });
}

/** A stretch of text with the classes that colour it and the name the query gave it ("function.method"). */
export interface Piece { from: number; to: number; cls: string; name: string }

/**
 * The coloured pieces of [from, to) as the editor paints them, for showing the same text
 * somewhere else (the lines pinned at the top, the minimap). Code inside code is left out: it
 * would mean parsing again, and these are asked for often.
 */
export function piecesOf(view: EditorView, from: number, to: number): Piece[] {
  const syntax = syntaxOf.get(view);
  const query = syntax?.language.queries.highlights;
  if (!syntax || !query || to <= from) return [];
  const spans: Span[] = [];
  const pieces: Piece[] = [];
  try {
    for (const capture of query.captures(syntax.tree.rootNode, { startIndex: from, endIndex: to })) {
      if (capture.name.startsWith("_")) continue;
      spans.push({ from: capture.node.startIndex, to: capture.node.endIndex, layer: 0, pattern: capture.patternIndex, cls: classesFor(capture.name), name: capture.name });
    }
    paint(spans, from, to, (start, end, span) => { if (span.cls) pieces.push({ from: start, to: end, cls: span.cls, name: span.name }); });
  } catch (err) {
    console.warn("Highlighting failed:", err);
    return [];
  }
  return pieces;
}

// ---- the outline ----

/** `kind` is what the grammar calls the piece of syntax ("function_declaration"); lib/symbols.ts makes a symbol's kind of it. */
export interface OutlineItem { text: string; name: string; kind: string; from: number; to: number; depth: number; line: number }

/** The symbols of a file — functions, classes, headings — as Zed's outline query finds them. */
export function outlineOf(view: EditorView): OutlineItem[] {
  const syntax = syntaxOf.get(view);
  const query = syntax?.language.queries.outline;
  if (!syntax || !query) return [];
  const doc = view.state.doc;
  const items: OutlineItem[] = [];
  try {
    for (const match of query.matches(syntax.tree.rootNode)) {
      const item = match.captures.find((capture) => capture.name === "item");
      const name = match.captures.find((capture) => capture.name === "name");
      if (!item || !name) continue;
      // The label is what Zed shows: the words that say what kind of thing it is, then its name.
      const parts = match.captures
        .filter((capture) => capture.name === "name" || capture.name === "context")
        .sort((a, b) => a.node.startIndex - b.node.startIndex)
        .map((capture) => doc.sliceString(capture.node.startIndex, Math.min(capture.node.endIndex, capture.node.startIndex + 120)).split(/\s+/).join(" "));
      items.push({ text: parts.join(" "), name: doc.sliceString(name.node.startIndex, Math.min(name.node.endIndex, name.node.startIndex + 120)), kind: item.node.type, from: item.node.startIndex, to: item.node.endIndex, depth: 0, line: doc.lineAt(name.node.startIndex).number });
    }
  } catch (err) {
    console.warn("The outline could not be read:", err);
    return [];
  }
  items.sort((a, b) => a.from - b.from || b.to - a.to);
  // An item inside another one is drawn one step further in.
  const open: OutlineItem[] = [];
  const out: OutlineItem[] = [];
  for (const item of items) {
    const last = out[out.length - 1];
    if (last && last.from === item.from && last.to === item.to) continue;
    while (open.length && open[open.length - 1]!.to <= item.from) open.pop();
    item.depth = open.length;
    open.push(item);
    out.push(item);
  }
  return out;
}
