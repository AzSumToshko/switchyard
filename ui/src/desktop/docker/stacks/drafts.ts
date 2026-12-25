// The compose files that are open: each has an editor that lives on when its page is left, so what
// was typed and not saved is still there. What compose says of a text follows the typing.
import { setDiagnostics, type Diagnostic } from "@codemirror/lint";
import { EditorState, type Text } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { bridge } from "../../../lib/bridge";
import { saved } from "../../../lib/storage";
import { createStore, useStore } from "../../../lib/store";
import { isDark } from "../../../lib/themed";
import { otherEditors } from "../../code/buffers";
import { darkSlot, editorExtensions, indentFor, indentSlot, languageData, languageSlot, tasteEffects, wrapSlot } from "../../code/editing";
import { highlighting } from "../../code/highlight";
import { languageByName } from "../../code/languages";
import { code } from "../../code/state";
import { loadLanguage } from "../../code/treesitter";
import type { StackCheck, StackFiles } from "../data";
import { stacksUi } from "./model";
import { lineOf } from "./problem";

export interface Draft {
  path: string;
  /** Why there is no text of it; empty when there is. */
  problem: string;
  dirty: boolean;
  checking: boolean;
  /** What compose says of the text as it stands; null until it has answered. */
  check: StackCheck | null;
  /** The file as it is on the disk now, when somebody else changed it under what was typed here. */
  theirs: string | null;
  saving: boolean;
  /** Why it was not saved. */
  refused: string;
  /** Saved, and what runs is still as it was before. */
  written: boolean;
}
interface Held { view: EditorView; /** As it was read or last saved. */ text: string; doc: Text; turn: number; timer: ReturnType<typeof setTimeout> | undefined }

const FRESH: Omit<Draft, "path"> = { problem: "", dirty: false, checking: false, check: null, theirs: null, saving: false, refused: "", written: false };
/** By stack: its files in the order compose reads them. Undefined until they have been read once. */
const drafts = createStore<Record<string, Draft[]>>({});
const held = new Map<string, Held>();
const keyOf = (stack: string, path: string): string => `${stack}\n${path.toLowerCase()}`;
export const useDrafts = (stack: string): Draft[] | undefined => useStore(drafts, (state) => state[stack]);
export const editorOf = (stack: string, path: string): EditorView | undefined => held.get(keyOf(stack, path))?.view;

function note(stack: string, path: string, change: Partial<Draft>): void {
  const list = drafts.get()[stack] ?? [];
  drafts.set({ [stack]: list.map((draft) => (draft.path === path ? { ...draft, ...change } : draft)) });
  if ("dirty" in change) tellUnsaved(stack);
}

/** The list of stacks marks the ones with something unsaved. */
function tellUnsaved(stack: string): void {
  const unsaved = (drafts.get()[stack] ?? []).filter((draft) => draft.dirty).map((draft) => draft.path);
  if (unsaved.join() !== (stacksUi.get().unsaved[stack] ?? []).join()) stacksUi.set((state) => ({ unsaved: { ...state.unsaved, [stack]: unsaved } }));
}

// ---------------- kept until it is saved ----------------

// What was typed is written down a moment later, so that closing the window, which does not ask
// here, loses nothing: it is there again when the file is opened next.
const KEPT = "dockerDrafts";
const MOST_KEPT = 20;
interface Kept { /** The file as it was when typing began. */ from: string; text: string; at: number }
const waiting = new Map<string, ReturnType<typeof setTimeout>>();

function keep(key: string): void {
  clearTimeout(waiting.get(key));
  waiting.delete(key);
  const own = held.get(key);
  const { [key]: _old, ...others } = saved.get<Record<string, Kept>>(KEPT, {});
  const text = own?.view.state.doc.toString();
  const all = own && text !== undefined && text !== own.text ? { ...others, [key]: { from: own.text, text, at: Date.now() } } : others;
  saved.set(KEPT, Object.fromEntries(Object.entries(all).sort(([, a], [, b]) => b.at - a.at).slice(0, MOST_KEPT)));
}
function keepSoon(key: string): void {
  clearTimeout(waiting.get(key));
  waiting.set(key, setTimeout(() => keep(key), 400));
}
addEventListener("pagehide", () => { for (const key of [...waiting.keys()]) keep(key); });

// ---------------- what compose says of it ----------------

/** The lines a check is about, marked in the editor. */
function mark(view: EditorView, check: StackCheck | null): void {
  const found: Diagnostic[] = [];
  const text = view.state.doc.toString();
  const add = (number: number, message: string, severity: Diagnostic["severity"]) => { const line = view.state.doc.line(number); const from = line.from + (line.text.length - line.text.trimStart().length); found.push({ from: Math.min(from, line.to), to: line.to, severity, message }); };
  const at = check?.problem ? lineOf(check.problem, text) : null;
  if (at) add(at, check!.problem, "error");
  for (const warning of check?.warnings ?? []) {
    // 'The "TAG" variable is not set': where it is asked for.
    const name = /"([A-Za-z_]\w*)" variable/.exec(warning)?.[1];
    if (name) for (const match of text.matchAll(new RegExp(`\\$\\{?${name}\\b`, "g"))) add(view.state.doc.lineAt(match.index).number, warning, "warning");
  }
  view.dispatch(setDiagnostics(view.state, found.sort((a, b) => a.from - b.from)));
}

function checkSoon(stack: string, path: string, wait: number): void {
  const own = held.get(keyOf(stack, path));
  if (!own) return;
  clearTimeout(own.timer);
  const turn = ++own.turn;
  own.timer = setTimeout(async () => {
    note(stack, path, { checking: true });
    const answer = await bridge.post<StackCheck>("/docker/stacks/check", { name: stack, path, text: own.view.state.doc.toString() }).catch((err): StackCheck => ({ ok: true, problem: "", services: [], warnings: [`It could not be checked: ${String((err as Error)?.message ?? err)}`] }));
    // Typed on meanwhile: that text has a check of its own on its way.
    if (turn !== own.turn) return;
    mark(own.view, answer);
    note(stack, path, { checking: false, check: answer });
  }, wait);
}

// ---------------- the editors ----------------

function makeView(stack: string, path: string, text: string): EditorView {
  const language = languageByName("yaml");
  const settings = code.get().settings;
  const view = new EditorView({
    state: EditorState.create({
      doc: text,
      extensions: [
        editorExtensions({
          onUpdate: (update) => {
            const own = held.get(keyOf(stack, path));
            if (!update.docChanged || !own) return;
            note(stack, path, { dirty: !update.state.doc.eq(own.doc), refused: "", written: false });
            checkSoon(stack, path, 700);
            keepSoon(keyOf(stack, path));
          },
          keys: keymap.of([{ key: "Mod-s", run: () => { void save(stack, path); return true; } }]),
        }),
        EditorView.contentAttributes.of({ "aria-label": path, spellcheck: "false", autocorrect: "off", autocapitalize: "off" }),
      ],
    }),
  });
  view.dispatch({ effects: [...tasteEffects(settings), indentSlot.reconfigure(indentFor(view.state.doc, language?.config, 2)), languageSlot.reconfigure(languageData(language?.config)), wrapSlot.reconfigure(settings.wrap ? EditorView.lineWrapping : []), darkSlot.reconfigure(EditorView.darkTheme.of(isDark()))] });
  // The colours arrive a moment after the text, as in a file's editor.
  if (language) void loadLanguage(language).then((loaded) => { if (loaded && held.get(keyOf(stack, path))?.view === view) view.dispatch({ effects: languageSlot.reconfigure([languageData(language.config), highlighting(loaded)]) }); }).catch(() => {});
  otherEditors.add(view);
  return view;
}

/** Puts a text in place of the one that is there, as one step that can be undone. */
function put(own: Held, text: string): void {
  own.text = text;
  if (own.view.state.doc.toString() !== text) own.view.dispatch({ changes: { from: 0, to: own.view.state.doc.length, insert: text }, userEvent: "reload" });
  own.doc = own.view.state.doc;
}
const unix = (text: string): string => text.replace(/\r\n?/g, "\n");

/** Reads the files of a stack. One with unsaved changes keeps them, and is told when the file has changed meanwhile. */
export async function readFiles(stack: string): Promise<void> {
  const { files } = await bridge.get<StackFiles>(`/docker/stacks/files?name=${encodeURIComponent(stack)}`);
  const before = drafts.get()[stack] ?? [];
  const next = files.map((file): Draft => {
    const key = keyOf(stack, file.path);
    const own = held.get(key);
    const known = before.find((draft) => draft.path === file.path) ?? { path: file.path, ...FRESH };
    if (file.problem) return { ...known, problem: file.problem };
    const text = unix(file.text);
    if (!own) {
      const kept = saved.get<Record<string, Kept>>(KEPT, {})[key];
      const unsaved = kept && kept.text !== text ? kept : undefined;
      const view = makeView(stack, file.path, unsaved?.from ?? text);
      held.set(key, { view, text: unsaved?.from ?? text, doc: view.state.doc, turn: 0, timer: undefined });
      if (!unsaved) return { ...known, problem: "" };
      // As a step that can be undone: undoing it leads back to the file.
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: unsaved.text }, userEvent: "input" });
      return { ...known, problem: "", dirty: true, theirs: unsaved.from === text ? null : text };
    }
    if (text === own.text) return { ...known, problem: "", theirs: null };
    if (known.dirty && own.view.state.doc.toString() !== text) return { ...known, problem: "", theirs: text };
    put(own, text);
    return { ...known, problem: "", dirty: false, theirs: null };
  });
  drafts.set({ [stack]: next });
  tellUnsaved(stack);
  for (const draft of next) if (!draft.problem && !draft.check && !draft.checking) checkSoon(stack, draft.path, 0);
}

/** Takes what is on the disk, and lets go of what was typed. */
export function discard(stack: string, path: string): void {
  const own = held.get(keyOf(stack, path));
  if (!own) return;
  put(own, drafts.get()[stack]?.find((draft) => draft.path === path)?.theirs ?? own.text);
  note(stack, path, { dirty: false, theirs: null, refused: "", written: false });
  keep(keyOf(stack, path));
}

/** `force`: though compose does not take it. `over`: though the file is not what it was when it was opened. */
export async function save(stack: string, path: string, how: { force?: boolean; over?: boolean } = {}): Promise<void> {
  const own = held.get(keyOf(stack, path));
  const draft = drafts.get()[stack]?.find((entry) => entry.path === path);
  if (!own || !draft || draft.saving || (!draft.dirty && !how.force)) return;
  const doc = own.view.state.doc;
  const text = doc.toString();
  note(stack, path, { saving: true, refused: "" });
  try {
    const answer = await bridge.post<StackCheck & { backup: string }>("/docker/stacks/save", { name: stack, path, text, ...(how.over ? {} : { was: own.text }), ...(how.force ? { force: true } : {}) });
    own.text = text;
    own.doc = doc;
    const now = own.view.state.doc.eq(doc);
    note(stack, path, { saving: false, dirty: !now, written: true, theirs: null, ...(now ? { check: answer } : {}) });
    if (now) { own.turn++; clearTimeout(own.timer); note(stack, path, { checking: false }); mark(own.view, answer); }
    keep(keyOf(stack, path));
    stacksUi.set((state) => ({ written: state.written + 1 }));
  } catch (err) {
    note(stack, path, { saving: false, refused: String((err as Error)?.message ?? err) });
    // Somebody else may have written it: the page then says so, and offers both texts.
    await readFiles(stack).catch(() => {});
  }
}
export const putAway = (stack: string, path: string): void => note(stack, path, { written: false, refused: "" });

/** Puts the cursor on a line and shows it. */
export function goToLine(view: EditorView, number: number): void {
  const line = view.state.doc.line(Math.max(1, Math.min(view.state.doc.lines, number)));
  const at = line.from + (line.text.length - line.text.trimStart().length);
  view.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: "center" }) });
  view.focus();
}
