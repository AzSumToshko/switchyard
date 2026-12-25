// The files that are open, each with its own editor that lives for as long as the file stays
// open (so its undo history, folds and cursor survive a change of tab), and the reading, saving
// and reloading of them.
import { EditorState, Text } from "@codemirror/state";
import { indentUnit } from "@codemirror/language";
import { EditorView, type ViewUpdate } from "@codemirror/view";
import { ide, pathKey, pathToUri, type FileContent, type FileText, type UnsavedCopy } from "./api";
import { overBytes } from "./bytes";
import { keepRetryDelay, type NotKept } from "./keeping";
import { darkSlot, editorExtensions, indentFor, indentSlot, languageData, languageSlot, readOnlySlot, serverSlot, tasteEffects, wrapSlot } from "./editing";
import { blameAgain, blameHost, blameOpener, inlineBlame, inlineBlameSlot } from "./blame";
import { guideSlot, indentGuides } from "./guides";
import { hunkHost, setOriginal } from "./hunks";
import { highlighting } from "./highlight";
import { languageForPath, loadExtensionLanguages, lspLanguageId, type LanguageDef } from "./languages";
import { clientOf, serverExtension } from "./lsp";
import { inlayHintSlot, inlayHints } from "./lspmore";
import { minimap, minimapSlot } from "./minimap";
import { fileInfo, languageNames } from "./snippets";
import { stickyScroll, stickySlot } from "./sticky";
import { attempt } from "../../components/overlay";
import { visited } from "../../lib/places";
import { isDark } from "../../lib/themed";
import { editorLoaded } from "./later";
import { code, inUntrusted, rootFor, setMark, type CodeSettings } from "./state";
import { loadLanguage } from "./treesitter";

export interface Buffer {
  path: string;
  kind: FileContent["kind"];
  /** The editor, for a file that is text. */
  view: EditorView | null;
  /** For a picture: the picture itself. */
  dataUrl?: string;
  size: number;
  language?: LanguageDef;
  /** The text as it is on disk, as far as this side knows, and the version the daemon gave it. */
  saved: Text | null;
  version: string;
  eol: FileText["eol"];
  bom: boolean;
  encoding: FileText["encoding"];
  /** A file that cannot be saved: outside the open folders (a language server pointed at it), or not in an encoding a save keeps. */
  readOnly?: boolean;
  /** Why it is read-only, for the notice above the editor. */
  note?: string;
  /** Made from unsaved text kept for a file that is no longer on disk (holdGone). */
  gone?: boolean;
}

const buffers = new Map<string, Buffer>();
const opening = new Map<string, Promise<Buffer>>();

/** Things the workbench wants to hear about from an editor. Set by workbench.ts. */
export const hooks = {
  /** The text of a file was changed by the user. */
  edited: (_path: string): void => {},
  /** An editor got the focus. */
  focused: (_path: string): void => {},
  /** A save did not go through because the file changed on disk. */
  conflict: (_path: string): void => {},
  /** The history of a file was asked for from inside its editor, at one commit. */
  history: (_path: string, _commit: string): void => {},
};

export const bufferFor = (path: string): Buffer | undefined => buffers.get(pathKey(path));
export const allBuffers = (): Buffer[] => [...buffers.values()];

let outlineTimer: ReturnType<typeof setTimeout> | undefined;
const autosaveTimers = new Map<string, ReturnType<typeof setTimeout>>();

// ---- unsaved changes kept across a closed window (src/ide/unsaved.ts) ----

/** The largest file the editor saves, as the daemon counts it (MAX_TEXT_BYTES in src/ide/files.ts). */
export const MAX_SAVE_BYTES = 4 * 1024 * 1024;
export const TOO_LARGE_TO_SAVE = "This file is too large to save from the editor: it saves files of up to 4 MB.";

const keepTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** Copies on their way to the daemon, so closing the window can wait for them. */
const keeping = new Map<string, Promise<unknown>>();
/** Files whose copy the daemon holds, as far as this side knows. */
const kept = new Set<string>();
/**
 * Files whose latest text the daemon does not hold, and why: the question before closing says so
 * rather than calling them kept. A failed copy is tried again, waiting longer each time
 * (`retries` counts the tries).
 */
const notKept = new Map<string, NotKept>();
const retries = new Map<string, number>();

/** Sends the unsaved text of a file to be kept now, in case the window closes. */
function keepNow(buffer: Buffer): Promise<unknown> {
  const key = pathKey(buffer.path);
  clearTimeout(keepTimers.get(key));
  keepTimers.delete(key);
  if (!buffer.view || buffer.readOnly || buffers.get(key) !== buffer) return Promise.resolve();
  const dirty = buffer.saved ? !buffer.view.state.doc.eq(buffer.saved) : true;
  if (!dirty) return forgetUnsaved(buffer.path);
  const text = buffer.view.state.doc.toString();
  // A text too large to save is too large to keep; the tab still says it is not saved, and the
  // question before closing says it is not kept. The daemon counts bytes, and a character beyond
  // plain ASCII is more than one.
  if (overBytes(text, MAX_SAVE_BYTES)) {
    notKept.set(key, "too large");
    return Promise.resolve();
  }
  const sent = ide.unsavedPut({ path: buffer.path, text, version: buffer.version, eol: buffer.eol, bom: buffer.bom, encoding: buffer.encoding }).then(
    () => {
      kept.add(key);
      // Only the newest copy counts: an edit made while this one was on its way has a timer of its own.
      if (keeping.get(key) === sent) { notKept.delete(key); retries.delete(key); }
    },
    () => {
      if (keeping.get(key) !== sent || keepTimers.has(key)) return;
      notKept.set(key, "failed");
      // The daemon may be restarting, or the disk briefly full: the copy is sent again, less often each time.
      const tries = (retries.get(key) ?? 0) + 1;
      retries.set(key, tries);
      keepTimers.set(key, setTimeout(() => void keepNow(buffer), keepRetryDelay(tries)));
    },
  );
  keeping.set(key, sent);
  void sent.finally(() => { if (keeping.get(key) === sent) keeping.delete(key); });
  return sent;
}

/** The files whose latest unsaved text is not kept, and why (see `notKept`). */
export const notKeptFiles = (): ReadonlyMap<string, NotKept> => notKept;

/** A moment after an edit stops, the text is kept. */
function keepSoon(buffer: Buffer): void {
  const key = pathKey(buffer.path);
  clearTimeout(keepTimers.get(key));
  keepTimers.set(key, setTimeout(() => void keepNow(buffer), 700));
}

/** The file was saved, or what was typed was thrown away: its kept copy goes. */
function forgetUnsaved(path: string): Promise<unknown> {
  const key = pathKey(path);
  clearTimeout(keepTimers.get(key));
  keepTimers.delete(key);
  notKept.delete(key);
  retries.delete(key);
  if (!kept.has(key)) return Promise.resolve();
  kept.delete(key);
  return ide.unsavedDrop(path).catch(() => {});
}

/** Sends every unsaved text to be kept at once, and waits until it is (before the window closes). */
export async function keepAllUnsaved(): Promise<void> {
  // A copy waiting to be tried again is tried now too: this is its last chance.
  for (const buffer of buffers.values()) if (keepTimers.has(pathKey(buffer.path))) void keepNow(buffer);
  await Promise.all([...keeping.values()]);
}

/**
 * Puts back the unsaved text kept for files in the open folders, as unsaved changes in their
 * tabs. Nothing is written to a file. When a file changed on disk after its text was kept, the
 * tab is marked as in conflict: the person compares and chooses, as when an agent writes to a file
 * being edited. `open` opens a tab for a file. Answers how many files got their text back.
 */
export async function restoreUnsaved(open: (path: string) => Promise<unknown>): Promise<{ restored: number; changed: number; lost: string[] }> {
  const copies = await ide.unsaved().catch(() => []);
  let restored = 0;
  let changed = 0;
  const lost: string[] = [];
  for (const copy of copies) {
    const key = pathKey(copy.path);
    kept.add(key);
    let buffer: Buffer;
    try {
      buffer = await ensureBuffer(copy.path).catch((err: unknown) => {
        // The file is gone: its text is put in a new tab of the same name, which saving writes again.
        if (!isGone(err)) throw err;
        return holdGone(copy);
      });
      await open(copy.path);
    } catch {
      lost.push(copy.path);
      continue;
    }
    if (!buffer.view || buffer.readOnly) { lost.push(copy.path); continue; }
    if (buffer.gone) { restored++; continue; }
    const now = buffer.view.state.doc;
    if (now.toString() === copy.text) { if (buffer.saved && now.eq(buffer.saved)) void forgetUnsaved(copy.path); continue; }
    // Typed into since the window opened: that is newer than the copy.
    if (buffer.saved && !now.eq(buffer.saved)) continue;
    replaceText(buffer.view, copy.text);
    restored++;
    if (copy.version && copy.version !== buffer.version) {
      // The file changed on disk since: a save would replace that, so it is refused until the person chooses.
      buffer.version = copy.version;
      setMark(buffer.path, { dirty: true, conflict: true });
      changed++;
    }
  }
  return { restored, changed, lost };
}

/** The daemon's answer for a file that is not on disk (Files.read in src/ide/files.ts). */
const isGone = (err: unknown): boolean => /no longer there/i.test(String((err as Error)?.message ?? err));

const eolOf = (eol: string): FileText["eol"] => (eol === "crlf" || eol === "mixed" ? eol : "lf");
const encodingOf = (encoding: string): FileText["encoding"] => (encoding === "utf-16le" || encoding === "utf-16be" ? encoding : "utf-8");

/**
 * A tab for a file that was deleted while it had unsaved changes, holding the text kept for it.
 * Its saved text is empty, so every way of asking what is unsaved counts it; the tab says the
 * file is no longer on disk, and saving writes it again where it was.
 */
function holdGone(copy: UnsavedCopy): Buffer {
  const key = pathKey(copy.path);
  const buffer: Buffer = { path: copy.path, kind: "text", view: null, size: 0, saved: Text.empty, version: "", eol: eolOf(copy.eol), bom: copy.bom, encoding: encodingOf(copy.encoding), gone: true };
  buffer.language = languageForPath(copy.path, copy.text.slice(0, 200).split("\n")[0] ?? "");
  buffer.view = makeView(buffer, copy.text);
  buffers.set(key, buffer);
  setMark(copy.path, { dirty: true, conflict: false, missing: true });
  void attachLanguage(buffer);
  return buffer;
}

/** Which files have unsaved changes: the app asks before its window closes while there are some. */
export const unsavedFiles = (): string[] => [...buffers.values()].filter((buffer) => buffer.view && buffer.saved && !buffer.view.state.doc.eq(buffer.saved)).map((buffer) => buffer.path);

function reportCursor(view: EditorView, path: string): void {
  const { state } = view;
  const main = state.selection.main;
  const line = state.doc.lineAt(main.head);
  // For going back and forward (Alt+Left, Alt+Right).
  visited({ path, line: line.number, column: main.head - line.from + 1 });
  const selected = state.selection.ranges.reduce((total, range) => total + (range.to - range.from), 0);
  const next = { line: line.number, column: main.head - line.from + 1, selected, cursors: state.selection.ranges.length };
  const now = code.get().cursor;
  if (!now || now.line !== next.line || now.column !== next.column || now.selected !== next.selected || now.cursors !== next.cursors) code.set({ cursor: next });
}

function onUpdate(buffer: Buffer, update: ViewUpdate): void {
  if (update.docChanged) {
    const dirty = buffer.saved ? !update.state.doc.eq(buffer.saved) : true;
    setMark(buffer.path, { dirty });
    // What is typed is kept outside the page a moment later, so closing the window does not lose it.
    if (dirty) keepSoon(buffer);
    else void forgetUnsaved(buffer.path);
    if (update.transactions.some((tr) => tr.isUserEvent("input") || tr.isUserEvent("delete") || tr.isUserEvent("undo") || tr.isUserEvent("redo") || tr.isUserEvent("move"))) hooks.edited(buffer.path);
    clearTimeout(outlineTimer);
    outlineTimer = setTimeout(() => code.set((state) => ({ outlineVersion: state.outlineVersion + 1 })), 350);
    if (code.get().settings.autosave && dirty) {
      clearTimeout(autosaveTimers.get(buffer.path));
      autosaveTimers.set(buffer.path, setTimeout(() => void saveBuffer(buffer.path, { quiet: true }), 1200));
    }
  }
  if (update.focusChanged && update.view.hasFocus) hooks.focused(buffer.path);
  if ((update.selectionSet || update.docChanged || update.focusChanged) && update.view.hasFocus) reportCursor(update.view, buffer.path);
}

/** The parts of an editor that a setting puts in or takes out: sticky scroll, indent guides, the minimap. */
const surfaceEffects = (settings: CodeSettings) => [stickySlot.reconfigure(stickyScroll(settings.stickyScroll)), guideSlot.reconfigure(indentGuides(settings.indentGuides)), minimapSlot.reconfigure(minimap(settings.minimap)), ...tasteEffects(settings)];

function makeView(buffer: Buffer, text: string): EditorView {
  const settings = code.get().settings;
  const state = EditorState.create({
    doc: text,
    extensions: [
      editorExtensions({ onUpdate: (update) => onUpdate(buffer, update), keys: [] }),
      // Git for this file: staging one changed part of it, and who last changed each line.
      hunkHost.of({ stage: async (staged) => (await attempt(() => stagePart(buffer, staged))) !== undefined }),
      blameHost.of((now) => (rootFor(buffer.path)?.git && !buffer.readOnly && !inUntrusted(buffer.path) ? ide.gitBlame(buffer.path, buffer.eol === "crlf" ? now.replace(/\n/g, "\r\n") : now) : Promise.resolve(null))),
      blameOpener.of((commit) => hooks.history(buffer.path, commit)),
      // For the user's snippets: which languages a snippet's scope is held against, and the file's name for its variables.
      fileInfo.of({ path: buffer.path, names: languageNames(buffer.language, buffer.path) }),
      EditorView.contentAttributes.of({ "aria-label": buffer.path, spellcheck: "false", autocorrect: "off", autocapitalize: "off" }),
    ],
  });
  const view = new EditorView({ state });
  view.dispatch({
    effects: [
      indentSlot.reconfigure(indentFor(state.doc, buffer.language?.config, settings.tabSize)),
      languageSlot.reconfigure(languageData(buffer.language?.config)),
      wrapSlot.reconfigure(settings.wrap ? EditorView.lineWrapping : []),
      darkSlot.reconfigure(EditorView.darkTheme.of(isDark())),
      inlineBlameSlot.reconfigure(inlineBlame(settings.inlineBlame)),
      inlayHintSlot.reconfigure(inlayHints(settings.inlayHints)),
      ...surfaceEffects(settings),
    ],
  });
  return view;
}

/** Gives the editor its colours and its language server. Both arrive a moment after the file is shown. */
async function attachLanguage(buffer: Buffer): Promise<void> {
  const view = buffer.view;
  const language = buffer.language;
  if (!view || !language) return;
  const loaded = await loadLanguage(language);
  if (buffers.get(pathKey(buffer.path)) !== buffer) return;
  view.dispatch({ effects: languageSlot.reconfigure([languageData(language.config), loaded ? highlighting(loaded) : []]) });
  code.set((state) => ({ outlineVersion: state.outlineVersion + 1 }));
  await attachServer(buffer);
}

export async function attachServer(buffer: Buffer): Promise<void> {
  const view = buffer.view;
  const root = rootFor(buffer.path);
  const languageId = lspLanguageId(buffer.language, buffer.path);
  if (!view || !root || !languageId) return;
  const extension = await serverExtension(root.path, languageId, pathToUri(buffer.path));
  if (buffers.get(pathKey(buffer.path)) !== buffer) return;
  view.dispatch({ effects: serverSlot.reconfigure(extension ?? []) });
}

/** Reads what git has for a file, so the editor can mark the lines that differ from it. */
export async function refreshOriginal(buffer: Buffer): Promise<void> {
  if (!buffer.view || !rootFor(buffer.path)?.git) return;
  // Git is not run in a folder that is not trusted: no marks, and those from before its trust ended go.
  if (inUntrusted(buffer.path)) return void buffer.view.dispatch({ effects: [setOriginal.of(null), blameAgain.of(null)] });
  try {
    const versions = await ide.gitVersions(buffer.path);
    // Git's state moved, or the file was just opened: who changed its lines is asked again too.
    if (buffers.get(pathKey(buffer.path)) === buffer) buffer.view.dispatch({ effects: [setOriginal.of(versions.index ?? versions.head), blameAgain.of(null)] });
  } catch {
    buffer.view.dispatch({ effects: setOriginal.of(null) });
  }
}

/** Stages `staged` as the whole staged text of a file (see hunks.ts), then reads git's side again so the marks follow. */
async function stagePart(buffer: Buffer, staged: string): Promise<void> {
  const root = rootFor(buffer.path);
  const status = await ide.gitStageText(buffer.path, staged);
  if (root) code.set((state) => ({ git: { ...state.git, [root.path]: status } }));
  await refreshOriginal(buffer);
}

/** The buffer of a file, reading the file if it is not open yet. */
export function ensureBuffer(path: string): Promise<Buffer> {
  const key = pathKey(path);
  const have = buffers.get(key);
  if (have) return Promise.resolve(have);
  let pending = opening.get(key);
  if (!pending) {
    pending = (async () => {
      await loadExtensionLanguages();
      const content = await ide.read(path);
      const buffer: Buffer = { path: content.path ?? path, kind: content.kind, view: null, size: content.size, saved: null, version: "", eol: "lf", bom: false, encoding: "utf-8" };
      if (content.kind === "image") buffer.dataUrl = content.dataUrl;
      if (content.kind === "text") {
        buffer.language = languageForPath(path, content.text.slice(0, 200).split("\n")[0] ?? "");
        buffer.version = content.version;
        buffer.eol = content.eol;
        buffer.bom = content.bom;
        buffer.encoding = content.encoding;
        buffer.view = makeView(buffer, content.text);
        buffer.saved = buffer.view.state.doc;
        if (content.readOnly) {
          buffer.readOnly = true;
          buffer.note = content.note;
          buffer.view.dispatch({ effects: readOnly(true) });
        }
      }
      buffers.set(key, buffer);
      setMark(path, { dirty: false, conflict: false, missing: false });
      void attachLanguage(buffer);
      void refreshOriginal(buffer);
      return buffer;
    })().finally(() => opening.delete(key));
    opening.set(key, pending);
  }
  return pending;
}

/** Lets go of a file's editor (its tab was closed). */
export function dropBuffer(path: string): void {
  const key = pathKey(path);
  const buffer = buffers.get(key);
  if (!buffer) return;
  buffers.delete(key);
  clearTimeout(autosaveTimers.get(buffer.path));
  // The tab was closed: saved, or its changes thrown away on the person's say.
  void forgetUnsaved(buffer.path);
  buffer.view?.destroy();
  const marks = { ...code.get().marks };
  delete marks[key];
  code.set({ marks });
}

/** A file was renamed: its buffer is let go, and the caller opens the new path. Returns whether it had unsaved text. */
export function renameBuffer(from: string): string | null {
  const buffer = bufferFor(from);
  const text = buffer?.view && code.get().marks[pathKey(from)]?.dirty ? buffer.view.state.doc.toString() : null;
  dropBuffer(from);
  return text;
}

/** Asks the language server to tidy the file, and waits for the edits to be made. */
export async function formatBuffer(path: string): Promise<boolean> {
  const view = bufferFor(path)?.view;
  const plugin = view && clientOf(view);
  if (!view || !plugin || !plugin.client.serverCapabilities?.documentFormattingProvider) return false;
  plugin.client.sync();
  const before = view.state.doc;
  const edits = await plugin.client.request<unknown, { range: { start: { line: number; character: number }; end: { line: number; character: number } }; newText: string }[] | null>("textDocument/formatting", {
    textDocument: { uri: plugin.uri },
    options: { tabSize: view.state.tabSize, insertSpaces: !view.state.facet(indentUnit).includes("\t"), trimTrailingWhitespace: true, insertFinalNewline: true },
  });
  // Typed on while the server was thinking: its edits are for a text that is no longer there.
  if (!edits?.length || view.state.doc !== before) return false;
  view.dispatch({ changes: edits.map((edit) => ({ from: plugin.fromPosition(edit.range.start), to: plugin.fromPosition(edit.range.end), insert: edit.newText })), userEvent: "format" });
  return true;
}

const isConflict = (err: unknown): boolean => /changed on disk/i.test(String((err as Error)?.message ?? err));

/** Writes a file's text to disk. Refused when the file changed there since it was read, unless `force`. */
export async function saveBuffer(path: string, options: { force?: boolean; quiet?: boolean; format?: boolean } = {}): Promise<boolean> {
  const buffer = bufferFor(path);
  const view = buffer?.view;
  if (!buffer || !view || buffer.readOnly) return false;
  clearTimeout(autosaveTimers.get(buffer.path));
  if (options.format ?? (code.get().settings.formatOnSave && !options.quiet)) {
    try { await formatBuffer(path); } catch { /* a server that cannot format does not stop the save */ }
  }
  const doc = view.state.doc;
  // A file larger than the daemon saves is said so plainly, before the text is sent.
  if (doc.length > MAX_SAVE_BYTES / 3 && overBytes(doc.toString(), MAX_SAVE_BYTES)) {
    if (options.quiet) return false;
    throw new Error(TOO_LARGE_TO_SAVE);
  }
  try {
    const written = await ide.write({ path: buffer.path, text: doc.toString(), ...(options.force ? { force: true } : { expect: buffer.version }), eol: buffer.eol, bom: buffer.bom, encoding: buffer.encoding });
    buffer.version = written.version;
    buffer.saved = doc;
    buffer.gone = false;
    setMark(buffer.path, { dirty: !view.state.doc.eq(doc), conflict: false, missing: false });
    if (view.state.doc.eq(doc)) void forgetUnsaved(buffer.path);
    return true;
  } catch (err) {
    if (isConflict(err)) {
      setMark(buffer.path, { conflict: true });
      if (!options.quiet) hooks.conflict(buffer.path);
      return false;
    }
    if (options.quiet) return false;
    throw err;
  }
}

/** Puts new text in an editor, changing only the part that differs, so the cursor stays where it was. */
function replaceText(view: EditorView, text: string): void {
  const now = view.state.doc.toString();
  if (now === text) return;
  let start = 0;
  const limit = Math.min(now.length, text.length);
  while (start < limit && now.charCodeAt(start) === text.charCodeAt(start)) start++;
  let endNow = now.length;
  let endNew = text.length;
  while (endNow > start && endNew > start && now.charCodeAt(endNow - 1) === text.charCodeAt(endNew - 1)) { endNow--; endNew--; }
  view.dispatch({ changes: { from: start, to: endNow, insert: text.slice(start, endNew) }, userEvent: "reload" });
}

/**
 * A file changed on disk (an agent wrote to it, git switched branch). An editor with no unsaved
 * text takes the new text; one with unsaved text keeps it and is marked, and the user decides.
 */
export async function reloadBuffer(path: string, options: { discard?: boolean } = {}): Promise<void> {
  const buffer = bufferFor(path);
  if (!buffer) return;
  let content;
  try {
    content = await ide.read(buffer.path);
  } catch {
    setMark(buffer.path, { missing: true });
    return;
  }
  if (content.kind !== "text" || !buffer.view) {
    if (content.kind === "image") buffer.dataUrl = content.dataUrl;
    return;
  }
  if (content.version === buffer.version && !options.discard) { setMark(buffer.path, { missing: false }); return; }
  const dirty = buffer.saved ? !buffer.view.state.doc.eq(buffer.saved) : false;
  if (dirty && !options.discard) {
    // The same text as was typed here is no clash (the file was saved by this editor a moment ago).
    if (buffer.view.state.doc.toString() === content.text) {
      buffer.version = content.version;
      buffer.saved = buffer.view.state.doc;
      setMark(buffer.path, { dirty: false, conflict: false, missing: false });
    } else setMark(buffer.path, { conflict: true, missing: false });
    return;
  }
  replaceText(buffer.view, content.text);
  buffer.version = content.version;
  buffer.eol = content.eol;
  buffer.bom = content.bom;
  buffer.encoding = content.encoding;
  buffer.saved = buffer.view.state.doc;
  setMark(buffer.path, { dirty: false, conflict: false, missing: false });
  void forgetUnsaved(buffer.path);
}

/** Editors made with `editorExtensions` that are not a file's (the user's keymap and snippets): they follow line wrapping and light or dark as well. */
export const otherEditors = new Set<EditorView>();

/** Changes how every open editor is set: line wrapping, light or dark, and what the settings switch on and off. */
export function applyEditorSettings(): void {
  const settings = code.get().settings;
  const dark = isDark();
  for (const view of otherEditors) view.dispatch({ effects: [wrapSlot.reconfigure(settings.wrap ? EditorView.lineWrapping : []), darkSlot.reconfigure(EditorView.darkTheme.of(dark)), ...tasteEffects(settings)] });
  for (const buffer of buffers.values()) {
    buffer.view?.dispatch({ effects: [indentSlot.reconfigure(indentFor(buffer.view.state.doc, buffer.language?.config, settings.tabSize)), wrapSlot.reconfigure(settings.wrap ? EditorView.lineWrapping : []), darkSlot.reconfigure(EditorView.darkTheme.of(dark)), inlineBlameSlot.reconfigure(inlineBlame(settings.inlineBlame)), inlayHintSlot.reconfigure(inlayHints(settings.inlayHints)), ...surfaceEffects(settings)] });
  }
}
// The rest of the window puts its settings on open files through later.ts, which has nothing to
// put them on until this module is loaded.
editorLoaded({ applyEditorSettings });

/** Makes a file's editor read-only or not (used for the right-hand side of a diff). */
export const readOnly = (on: boolean) => readOnlySlot.reconfigure(on ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : []);
