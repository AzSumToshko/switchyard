// What the language servers offer beyond CodeMirror's own client: code actions (quick fixes and
// refactorings, asked for at the cursor) and inlay hints (the names and types a server writes
// between the lines of code). Both use the client's connection (lsp.ts) and nothing else.
import { LSPPlugin, renameSymbol, type LSPClient, type LSPClientExtension } from "@codemirror/lsp-client";
import { Compartment, Facet, StateEffect, StateField, type Extension, type Text } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { SYMBOL_KINDS } from "../../lib/symbols";
import { fileName, ide, parentOf, pathKey, uriToPath } from "./api";

// The parts of the protocol's messages that are read here, as the specification has them. (The
// protocol's own type package comes with CodeMirror's client but is not a dependency of this
// project, and so little of it is needed that it is written out.)
namespace lsp {
  export interface Position { line: number; character: number }
  export interface Range { start: Position; end: Position }
  export interface TextEdit { range: Range; newText: string }
  /** Sent back to the server as it came, fields this side does not know included. */
  export interface Diagnostic { range: Range; message: string; [other: string]: unknown }
  export interface FileChange { kind: string; uri?: string; options?: { overwrite?: boolean; ignoreIfExists?: boolean } }
  export interface WorkspaceEdit { changes?: Record<string, TextEdit[]>; documentChanges?: ({ textDocument: { uri: string }; edits: TextEdit[] } | FileChange)[] }
  export interface Command { title: string; command: string; arguments?: unknown[] }
  export interface CodeAction { title: string; kind?: string; isPreferred?: boolean; disabled?: { reason: string }; edit?: WorkspaceEdit; command?: Command; data?: unknown }
  export interface InlayHint { position: Position; label: string | { value: string }[]; kind?: number; tooltip?: string | { value: string }; paddingLeft?: boolean; paddingRight?: boolean }
}
export type ServerDiagnostic = lsp.Diagnostic;

/** What this side says it can do, on top of what CodeMirror's client says. */
export const moreCapabilities: LSPClientExtension = {
  clientCapabilities: {
    textDocument: {
      codeAction: {
        dynamicRegistration: false, isPreferredSupport: true, dataSupport: true,
        resolveSupport: { properties: ["edit"] },
        codeActionLiteralSupport: { codeActionKind: { valueSet: ["", "quickfix", "refactor", "refactor.extract", "refactor.inline", "refactor.rewrite", "source", "source.organizeImports", "source.fixAll"] } },
      },
      inlayHint: { dynamicRegistration: false },
    },
    // `configuration`: a server asks for its settings, and the daemon answers (src/ide/lsp.ts).
    // vtsls takes none at all unless this is said. `symbol`: the symbols of the whole project are
    // asked for (projectSymbols in lsp.ts), and every kind of symbol is understood.
    // `workspaceEdit`: a change may make a new file ("Move to a new file"); renaming and deleting are not taken.
    workspace: { applyEdit: true, configuration: true, workspaceEdit: { documentChanges: true, resourceOperations: ["create"] }, symbol: { dynamicRegistration: false, symbolKind: { valueSet: SYMBOL_KINDS } } },
  },
};

// ---- problems as the servers sent them ----

// A server works out a quick fix from the problem it reported, sent back to it whole (some keep
// what they need in a field of their own). The problems list keeps less, so they are kept here too.
const reported = new Map<string, lsp.Diagnostic[]>();
export function keepDiagnostics(uri: string, diagnostics: lsp.Diagnostic[]): void {
  const path = uriToPath(uri);
  if (!path) return;
  if (diagnostics.length) reported.set(pathKey(path), diagnostics.slice(0, 500));
  else reported.delete(pathKey(path));
}

// ---- applying what a server wants changed ----

const offset = (doc: Text, position: lsp.Position): number => {
  if (position.line >= doc.lines) return doc.length;
  const line = doc.line(position.line + 1);
  return Math.min(line.to, line.from + position.character);
};

/** Whether a file is there, by its folder's list. A folder that is not there, or is outside the open folders, has none. */
const fileThere = async (path: string): Promise<boolean> => {
  try { return (await ide.list(parentOf(path))).entries.some((entry) => entry.name.toLowerCase() === fileName(path).toLowerCase()); } catch { return false; }
};

/**
 * Makes the changes a server asks for, in the editors of the files they are for. A file that is
 * not open is opened first (`open`), so the change is seen and can be undone or left unsaved.
 * A new file the change asks for is made, empty, inside the open folders (the daemon refuses any
 * other place), and its text is then typed into it like any other change. Renaming and deleting
 * files, and writing over one that is there, is not done: false is returned and nothing is changed.
 */
export async function applyWorkspaceEdit(client: LSPClient, edit: lsp.WorkspaceEdit, open: (path: string) => Promise<EditorView | null>): Promise<boolean> {
  const viewOf = async (uri: string): Promise<EditorView | null> => {
    const path = uriToPath(uri);
    return client.workspace.getFile(uri)?.getView() ?? (path ? await open(path) : null);
  };
  const perFile: [string, lsp.TextEdit[]][] = [];
  const toMake = new Map<string, string>();
  if (edit.documentChanges) {
    for (const change of edit.documentChanges) {
      if ("textDocument" in change && Array.isArray(change.edits)) { perFile.push([change.textDocument.uri, change.edits]); continue; }
      const file = change as lsp.FileChange;
      const path = file.kind === "create" && file.uri ? uriToPath(file.uri) : null;
      if (!path) return false;
      if (client.workspace.getFile(file.uri!) || (await fileThere(path))) {
        // vtsls puts "make this file unless it is there" before the changes to a file that is
        // there. That asks for nothing, so it is let through. Writing over a file is not done.
        if (file.options?.ignoreIfExists && !file.options.overwrite) continue;
        return false;
      }
      toMake.set(pathKey(path), path);
    }
  } else for (const [uri, edits] of Object.entries(edit.changes ?? {})) perFile.push([uri, edits]);
  // Every file first, then every change: a file that cannot be opened stops it before anything is touched.
  const targets: { uri: string; view: EditorView; edits: lsp.TextEdit[] }[] = [];
  const fresh: [string, lsp.TextEdit[]][] = [];
  for (const [uri, edits] of perFile) {
    const path = uriToPath(uri);
    if (path && toMake.has(pathKey(path))) { fresh.push([uri, edits]); continue; }
    if (!edits.length) continue;
    const view = await viewOf(uri);
    if (!view || view.state.readOnly) return false;
    targets.push({ uri, view, edits });
  }
  // The new files last, once nothing else stands in the way. One the daemon will not make stops it; files made before it stay, empty.
  for (const path of toMake.values()) {
    try { await ide.create(parentOf(path), fileName(path), "file"); } catch { return false; }
  }
  for (const [uri, edits] of fresh) {
    const view = await viewOf(uri);
    if (!view || view.state.readOnly) return false;
    if (edits.length) targets.push({ uri, view, edits });
  }
  for (const { view, edits } of targets) {
    const doc = view.state.doc;
    view.dispatch({ changes: edits.map((item) => ({ from: offset(doc, item.range.start), to: offset(doc, item.range.end), insert: item.newText })), userEvent: "codeaction" });
  }
  return true;
}

// ---- code actions ----

export type Action = lsp.CodeAction | lsp.Command;
const isCommand = (action: Action): action is lsp.Command => typeof (action as lsp.Command).command === "string";

/** What the server offers for the selection, or the line of the cursor. Null when the file has no server that offers anything. */
export async function codeActions(view: EditorView): Promise<Action[] | null> {
  const plugin = LSPPlugin.get(view);
  if (!plugin || !plugin.client.serverCapabilities?.codeActionProvider) return null;
  const { state } = view;
  const { from, to } = state.selection.main;
  const first = state.doc.lineAt(from).number - 1;
  const last = state.doc.lineAt(to).number - 1;
  const path = uriToPath(plugin.uri);
  const diagnostics = (path ? reported.get(pathKey(path)) : undefined)?.filter((item) => item.range.start.line <= last && item.range.end.line >= first) ?? [];
  plugin.client.sync();
  const found = await plugin.client.request<unknown, Action[] | null>("textDocument/codeAction", {
    textDocument: { uri: plugin.uri }, range: { start: plugin.toPosition(from), end: plugin.toPosition(to) }, context: { diagnostics, triggerKind: 1 },
  });
  // The fixes first, and the one the server prefers before the others. What cannot be done here is left out.
  const rank = (action: Action) => (isCommand(action) ? 2 : action.kind?.startsWith("quickfix") ? (action.isPreferred ? 0 : 1) : 2);
  return (found ?? []).filter((action) => isCommand(action) || !action.disabled)
    .map((action, index) => ({ action, index })).sort((a, b) => rank(a.action) - rank(b.action) || a.index - b.index).map((item) => item.action);
}

export const actionTitle = (action: Action): string => action.title;

/**
 * Carries out a command that came with an action. Only two kinds are known: one the server said
 * it carries out itself, and "rename what was just made", which is this editor's own rename at
 * the place the server names. Anything else is a command of another editor and is left alone.
 */
async function runCommand(client: LSPClient, command: lsp.Command, open: (path: string) => Promise<EditorView | null>): Promise<void> {
  if (client.serverCapabilities?.executeCommandProvider?.commands.includes(command.command)) {
    await client.request<unknown, unknown>("workspace/executeCommand", { command: command.command, arguments: command.arguments });
    return;
  }
  if (command.command !== "editor.action.rename") return;
  const [uri, position] = (Array.isArray(command.arguments?.[0]) ? command.arguments[0] : []) as [unknown, lsp.Position | undefined];
  const path = typeof uri === "string" ? uriToPath(uri) : null;
  if (!path || typeof position?.line !== "number" || typeof position.character !== "number") return;
  const view = client.workspace.getFile(uri as string)?.getView() ?? (await open(path));
  if (!view) return;
  view.dispatch({ selection: { anchor: offset(view.state.doc, position) }, scrollIntoView: true });
  view.focus();
  renameSymbol(view);
}

/** Does what an action says: its changes, then its command (which the server carries out, and may answer with more changes). */
export async function runCodeAction(view: EditorView, action: Action, open: (path: string) => Promise<EditorView | null>): Promise<void> {
  const plugin = LSPPlugin.get(view);
  if (!plugin) return;
  const { client } = plugin;
  if (isCommand(action)) return runCommand(client, action, open);
  let full = action;
  const provider = client.serverCapabilities?.codeActionProvider;
  // A server may leave the changes out until the action is chosen.
  if (!full.edit && typeof provider === "object" && provider.resolveProvider) full = await client.request<lsp.CodeAction, lsp.CodeAction>("codeAction/resolve", action);
  if (full.edit && !(await applyWorkspaceEdit(client, full.edit, open))) throw new Error("This change renames or deletes a file, writes over one, or reaches one that cannot be changed. It was not made.");
  if (full.command) await runCommand(client, full.command, open);
}

/**
 * A server's own request to change files (`workspace/applyEdit`, sent while it carries out a
 * command). CodeMirror's client answers every request of a server with "not implemented", so
 * this one is answered before it gets there. Returns the answer to send, or null for any other message.
 */
export async function answerApplyEdit(client: LSPClient, raw: string, open: (path: string) => Promise<EditorView | null>): Promise<string | null> {
  if (!raw.includes('"workspace/applyEdit"')) return null;
  let message: { id?: unknown; method?: unknown; params?: { edit?: lsp.WorkspaceEdit } };
  try { message = JSON.parse(raw); } catch { return null; }
  if (message.method !== "workspace/applyEdit" || message.id === undefined) return null;
  let applied = false;
  try { applied = message.params?.edit ? await applyWorkspaceEdit(client, message.params.edit, open) : false; } catch { applied = false; }
  return JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { applied } });
}

// ---- inlay hints ----

/** Whether hints are shown (a setting of the page). */
export const inlayHintSlot = new Compartment();
const hintsOn = Facet.define<boolean, boolean>({ combine: (values) => values.some(Boolean) });
export const inlayHints = (on: boolean): Extension => hintsOn.of(on);

class Hint extends WidgetType {
  constructor(private readonly text: string, private readonly title: string, private readonly left: boolean, private readonly right: boolean) { super(); }
  override eq(other: Hint) { return other.text === this.text && other.left === this.left && other.right === this.right; }
  override toDOM(): HTMLElement {
    const hint = document.createElement("span");
    hint.className = `cm-inlay-hint${this.left ? " pad-left" : ""}${this.right ? " pad-right" : ""}`;
    hint.textContent = this.text;
    if (this.title) hint.title = this.title;
    return hint;
  }
}

const setHints = StateEffect.define<DecorationSet>();
const hints = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setHints)) return effect.value;
    return tr.docChanged ? value.map(tr.changes) : value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

const MAX_HINTS = 2000;
/** Asks for the hints of the lines on screen, a moment after the text or the view settles. */
const hintAsker = ViewPlugin.fromClass(class {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private run = 0;
  constructor(private view: EditorView) { this.soon(700); }
  update(update: ViewUpdate) {
    const on = update.state.facet(hintsOn);
    if (on !== update.startState.facet(hintsOn)) {
      if (on) this.soon(50);
      else { this.run++; clearTimeout(this.timer); queueMicrotask(() => this.view.dispatch({ effects: setHints.of(Decoration.none) })); }
      return;
    }
    if (on && (update.docChanged || update.viewportChanged)) this.soon(update.docChanged ? 600 : 250);
  }
  destroy() { clearTimeout(this.timer); this.run++; }
  private soon(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.ask(), ms);
  }
  private async ask() {
    const { view } = this;
    const plugin = LSPPlugin.get(view);
    if (!plugin || !view.state.facet(hintsOn)) return;
    // A server that has only just started has not said yet what it can do: asked again once it has.
    if (!plugin.client.serverCapabilities) { void plugin.client.initializing.then(() => this.soon(300)).catch(() => {}); return; }
    if (!plugin.client.serverCapabilities.inlayHintProvider) return;
    const run = ++this.run;
    const doc = view.state.doc;
    const { from, to } = view.viewport;
    plugin.client.sync();
    let found: lsp.InlayHint[] | null;
    try {
      found = await plugin.client.request<unknown, lsp.InlayHint[] | null>("textDocument/inlayHint", { textDocument: { uri: plugin.uri }, range: { start: plugin.toPosition(from), end: plugin.toPosition(to) } });
    } catch {
      return;
    }
    // Hints for a text that has changed since would stand in the wrong places: the next answer is on its way.
    if (run !== this.run || view.state.doc !== doc) return;
    const ranges = (found ?? []).slice(0, MAX_HINTS).map((hint) => {
      const text = typeof hint.label === "string" ? hint.label : hint.label.map((part) => part.value).join("");
      const title = typeof hint.tooltip === "string" ? hint.tooltip : (hint.tooltip?.value ?? "");
      // A type stands after what it describes, a parameter's name before the value given for it.
      const side = hint.kind === 2 ? -1 : 1;
      return Decoration.widget({ widget: new Hint(text.length > 60 ? `${text.slice(0, 59)}…` : text, title, Boolean(hint.paddingLeft), Boolean(hint.paddingRight)), side }).range(offset(doc, hint.position));
    });
    view.dispatch({ effects: setHints.of(Decoration.set(ranges, true)) });
  }
});

/** Part of what an editor with a language server gets (lsp.ts). Whether hints show is set through `inlayHintSlot`. */
export const hintExtensions: Extension = [hints, hintAsker];
