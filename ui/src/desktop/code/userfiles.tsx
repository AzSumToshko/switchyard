// The user's own two files for the editor, their keys (keymap.json) and their snippets
// (snippets.json): read when the Code page opens and put in force, and each shown in a tab with
// an editor for its text, a Save button, and under it what is wrong with the text as it stands.
//
// The daemon keeps the two files and decides where; this side never names a path. What is in
// them is data: a binding can only name one of the editor's commands (lib/keymap.ts), and a
// snippet is only text to insert (lib/snippets.ts).
import type { CompletionSource } from "@codemirror/autocomplete";
import { EditorState, type Text } from "@codemirror/state";
import { EditorView, keymap as keys } from "@codemirror/view";
import { useEffect, useMemo, useRef, useState } from "react";
import { ListState } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, copyText, openDialog, toast } from "../../components/overlay";
import type { FileProblem } from "../../lib/jsonc";
import { readSnippets } from "../../lib/snippets";
import { isDark } from "../../lib/themed";
import { createStore, useStore } from "../../lib/store";
import { ide } from "./api";
import { otherEditors } from "./buffers";
import { applyKeymap, checkKeymap, COMMANDS, keysFor, useKeymapVersion } from "./commands";
import { darkSlot, editorExtensions, indentFor, indentSlot, languageData, languageSlot, tasteEffects, wrapSlot } from "./editing";
import { highlighting } from "./highlight";
import { languageByName } from "./languages";
import { setSnippets } from "./snippets";
import { code, isUserFile, setMark, useCode, USER_FILES, type Tab, type UserFileName } from "./state";
import { loadLanguage } from "./treesitter";
import { goTo, keymapTab, userTabs } from "./workbench";

const KIND = { "keymap.json": "keymap", "snippets.json": "snippets" } as const;
/** What a file holds, as it is said in a sentence: "the keys from before stay in use". */
const WHAT = { "keymap.json": "keys", "snippets.json": "snippets" } as const;

interface FileState {
  /** Where the daemon keeps the file; empty until it was asked. */
  path: string;
  /** False while there is no file yet, and the tab shows a text to start from. */
  exists: boolean;
  /** About the text in the tab as it stands: whether it can be used, what there is to say, and how many bindings or snippets it holds. */
  ok: boolean;
  problems: FileProblem[];
  count: number;
}
const EMPTY: FileState = { path: "", exists: false, ok: true, problems: [], count: 0 };
const userFiles = createStore<Record<UserFileName, FileState>>({ "keymap.json": EMPTY, "snippets.json": EMPTY });
const note = (name: UserFileName, change: Partial<FileState>): void => userFiles.set({ [name]: { ...userFiles.get()[name], ...change } });

/** What there is to say about a text, without putting it in force. */
function check(name: UserFileName, text: string): Pick<FileState, "ok" | "problems" | "count"> {
  if (name === "keymap.json") {
    const checked = checkKeymap(text);
    return { ok: checked.ok, problems: checked.problems, count: checked.keys?.mine.length ?? 0 };
  }
  const read = readSnippets(text);
  return { ok: read.ok, problems: read.problems, count: read.snippets.length };
}

/** Puts a text in force, at once and in every open editor. One that cannot be read changes nothing. Returns whether it was used. */
function apply(name: UserFileName, text: string): boolean {
  if (name === "keymap.json") return applyKeymap(text).ok;
  const read = readSnippets(text);
  if (read.ok) setSnippets(read.snippets);
  return read.ok;
}

let asked = false;
/** Reads the two files and puts them in force. Run once, when the Code page first opens. */
export function loadUserFiles(): void {
  if (asked) return;
  asked = true;
  for (const name of USER_FILES) {
    void ide.userFile(KIND[name]).then((file) => {
      note(name, { path: file.path, exists: file.exists });
      if (!file.exists) return;
      // The tab, if it was open already, has its own word on the text in it.
      if (!open.has(name)) note(name, check(name, file.text));
      if (!apply(name, file.text)) toast(`Your ${name} cannot be read, so ${name === "keymap.json" ? "the default keys are in use" : "no snippets of yours are offered"}. Open it from the commands to see why.`, "error");
    }).catch(() => { /* without the files the editor works as it comes: Zed's keys, no snippets */ });
  }
}

// ---- the editors ----

/** A file's editor, living for as long as its tab is open, and the text as it was last read or saved. */
const open = new Map<UserFileName, { view: EditorView; saved: Text }>();
const opening = new Map<UserFileName, Promise<EditorView>>();
const checks = new Map<UserFileName, ReturnType<typeof setTimeout>>();

/** In the keymap: the names of the contexts after "context", and of the commands where a binding names one. */
const keymapWords: CompletionSource = (context) => {
  const line = context.state.doc.lineAt(context.pos);
  const before = line.text.slice(0, context.pos - line.from);
  const place = /"context"\s*:\s*"(\w*)$/.exec(before);
  if (place) return { from: context.pos - place[1]!.length, options: ["Editor", "Workspace", "Pane"].map((label) => ({ label, type: "keyword" })), validFor: /^\w*$/ };
  const action = /:\s*\[?\s*"([\w:]*)$/.exec(before);
  if (!action) return null;
  return { from: context.pos - action[1]!.length, options: COMMANDS.map((command) => ({ label: command.id, detail: command.title, type: "function" })), validFor: /^[\w:]*$/ };
};

function makeView(name: UserFileName, text: string): EditorView {
  const language = languageByName("jsonc");
  const view = new EditorView({
    state: EditorState.create({
      doc: text,
      extensions: [
        editorExtensions({
          onUpdate: (update) => {
            if (!update.docChanged) return;
            const held = open.get(name);
            if (held) setMark(name, { dirty: !update.state.doc.eq(held.saved) });
            // What is wrong with the text follows the typing, a moment behind it.
            clearTimeout(checks.get(name));
            checks.set(name, setTimeout(() => { const now = open.get(name); if (now) note(name, check(name, now.view.state.doc.toString())); }, 250));
          },
          // Ctrl+S saves this text whatever the keymap in force says of it: a keymap that took the key away can still be put right.
          keys: keys.of([{ key: "Mod-s", run: () => { void attempt(() => saveUserFile(name)); return true; } }]),
        }),
        name === "keymap.json" ? EditorState.languageData.of(() => [{ autocomplete: keymapWords }]) : [],
        EditorView.contentAttributes.of({ "aria-label": name, spellcheck: "false", autocorrect: "off", autocapitalize: "off" }),
      ],
    }),
  });
  view.dispatch({ effects: [...tasteEffects(code.get().settings), indentSlot.reconfigure(indentFor(view.state.doc, language?.config, code.get().settings.tabSize)), languageSlot.reconfigure(languageData(language?.config)), wrapSlot.reconfigure(code.get().settings.wrap ? EditorView.lineWrapping : []), darkSlot.reconfigure(EditorView.darkTheme.of(isDark()))] });
  // The colours arrive a moment after the text, as in a file's editor.
  if (language) void loadLanguage(language).then((loaded) => { if (loaded && open.get(name)?.view === view) view.dispatch({ effects: languageSlot.reconfigure([languageData(language.config), highlighting(loaded)]) }); }).catch(() => {});
  return view;
}

/** The editor of one of the two files, reading the file (or the text to start from) when its tab opens. */
function userEditor(name: UserFileName): Promise<EditorView> {
  const have = open.get(name);
  if (have) return Promise.resolve(have.view);
  let pending = opening.get(name);
  if (!pending) {
    pending = ide.userFile(KIND[name]).then((file) => {
      const view = makeView(name, file.text);
      open.set(name, { view, saved: view.state.doc });
      otherEditors.add(view);
      setMark(name, { dirty: false });
      note(name, { path: file.path, exists: file.exists, ...check(name, file.text) });
      return view;
    }).finally(() => opening.delete(name));
    opening.set(name, pending);
  }
  return pending;
}

/** Draws nothing; tells when the dialog it is in has left the page. */
function WhenGone({ run }: { run: () => void }) {
  useEffect(() => run, []);
  return null;
}

/** Asks whether a text that cannot be read is to be saved as it is. Closing the question any other way is a no. */
function saveUnread(name: UserFileName, problem: FileProblem | undefined): Promise<boolean> {
  return new Promise((resolve) => {
    let answered = false;
    const answer = (close: () => void, yes: boolean) => () => { answered = true; close(); resolve(yes); };
    openDialog((close) => (
      <>
        <WhenGone run={() => { if (!answered) resolve(false); }} />
        <div className="dialog-body">
          <h1 id="dialog-title">{`${name} cannot be read as it is`}</h1>
          {problem ? <p>{`${problem.line ? `Line ${problem.line}: ` : ""}${problem.text}`}</p> : null}
          <p className="muted">{`Saved like this, it changes nothing: the ${WHAT[name]} from before stay in use until it is put right.`}</p>
        </div>
        <div className="dialog-foot"><span className="grow" /><button autoFocus onClick={answer(close, false)}>Go back to it</button><button className="danger" onClick={answer(close, true)}>Save it anyway</button></div>
      </>
    ), "confirm");
  });
}

/**
 * Writes what is typed in a file's tab, and puts it in force at once. A text that cannot be read
 * is saved only when the user says so, and then changes nothing in the editor. Resolves to
 * whether it was saved.
 */
export async function saveUserFile(name: UserFileName): Promise<boolean> {
  const held = open.get(name);
  if (!held) return false;
  const doc = held.view.state.doc;
  const text = doc.toString();
  const checked = check(name, text);
  if (!checked.ok && !(await saveUnread(name, checked.problems[0]))) { held.view.focus(); return false; }
  const written = await ide.saveUserFile(KIND[name], text);
  held.saved = doc;
  setMark(name, { dirty: !held.view.state.doc.eq(doc) });
  note(name, { path: written.path, exists: true });
  const used = checked.ok && apply(name, text);
  toast(used ? `Saved. Your ${WHAT[name]} are in use.` : `Saved, but it cannot be read: the ${WHAT[name]} from before stay in use.`, used ? "" : "error");
  return true;
}

userTabs.save = saveUserFile;
userTabs.drop = (name) => {
  const held = open.get(name);
  if (!held) return;
  open.delete(name);
  otherEditors.delete(held.view);
  clearTimeout(checks.get(name));
  held.view.destroy();
  const marks = { ...code.get().marks };
  delete marks[name];
  code.set({ marks });
};

// ---- the tab ----

const LEVEL = { error: ["alert", "Cannot be read"], problem: ["alert", "Left out"], note: ["bell", "Note"] } as const;

/** Every command by its name, what it does and the key in force for it: what a keymap is written from. A click copies the name. */
function CommandList() {
  const shown = useStore(keymapTab, (state) => state.commands);
  const [filter, setFilter] = useState("");
  // The keys are read again when a keymap was put in force.
  const version = useKeymapVersion();
  const rows = useMemo(() => COMMANDS.map((command) => ({ id: command.id, title: command.title, keys: keysFor(command.id) })), [version]);
  const wanted = filter.trim().toLowerCase();
  const found = wanted ? rows.filter((row) => `${row.id} ${row.title} ${row.keys}`.toLowerCase().includes(wanted)) : rows;
  return (
    <details className="userfile-commands" open={shown} onToggle={(event) => keymapTab.set({ commands: event.currentTarget.open })}>
      <summary>Every command and its key</summary>
      {shown ? (
        <>
          <input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="Find a command by its name or its key" spellCheck={false} aria-label="Find a command" />
          <div role="group" aria-label="Commands">
            {found.map((row) => (
              <button key={row.id} className="quiet userfile-command" title="Copy this name" onClick={() => void copyText(row.id, "Name copied")}>
                <code>{row.id}</code><span className="truncate">{row.title}</span>{row.keys ? <kbd>{row.keys}</kbd> : null}
              </button>
            ))}
            {!found.length ? <p className="muted">No command matches.</p> : null}
          </div>
        </>
      ) : null}
    </details>
  );
}

/** The tab of the user's keymap or snippets: the text in an editor, Save, and what is wrong with the text under it. */
export function UserFileView({ tab }: { tab: Tab }) {
  const name: UserFileName = isUserFile(tab.path) ? tab.path : "keymap.json";
  const host = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<EditorView | null>(() => open.get(name)?.view ?? null);
  const [error, setError] = useState<string | null>(null);
  const [tries, setTries] = useState(0);
  const state = useStore(userFiles, (files) => files[name]);
  const dirty = useCode((s) => Boolean(s.marks[name]?.dirty));

  useEffect(() => {
    let gone = false;
    setError(null);
    userEditor(name).then((made) => { if (!gone) setView(made); }, (err) => { if (!gone) setError(String((err as Error)?.message ?? err)); });
    return () => { gone = true; };
  }, [name, tries]);

  // The editor outlives this component, as a file's does: it is put on the page here and only taken off again.
  useEffect(() => {
    const box = host.current;
    if (!box || !view) return;
    box.append(view.dom);
    view.requestMeasure();
    const frame = requestAnimationFrame(() => { if (view.dom.isConnected) view.focus(); });
    return () => { cancelAnimationFrame(frame); if (view.dom.parentElement === box) view.dom.remove(); };
  }, [view]);

  if (error) return <ListState kind="error" title={`${name} could not be read`} text={error} action={{ label: "Try again", icon: "refresh", run: () => setTries((count) => count + 1) }} />;
  if (!view) return <div className="code-loading"><span className="spinner" /></div>;

  const things = name === "keymap.json" ? (state.count === 1 ? "1 binding of your own" : `${state.count} bindings of your own`) : state.count === 1 ? "1 snippet" : `${state.count} snippets`;
  const summary = !state.ok ? `This text cannot be read. The ${WHAT[name]} from before stay in use.` : `${things}${state.problems.length ? "" : ", and nothing wrong with the text"}.${dirty ? " Save to put it in use." : ""}`;
  const jump = (line: number | undefined) => { if (line) goTo(view, line); view.focus(); };
  return (
    <>
      <div className="userfile-head">
        <Icon name={name === "keymap.json" ? "terminal" : "braces"} />
        <span className="truncate grow" title={state.path}>{state.exists ? state.path : `${name === "keymap.json" ? "Your own keys" : "Your own snippets"}. There is no file yet: saving makes ${state.path}`}</span>
        <button className={`small ${dirty || !state.exists ? "primary" : ""}`} title={`Save${keysFor("workspace::Save") ? ` (${keysFor("workspace::Save")})` : ""}`} onClick={() => void attempt(() => saveUserFile(name))}>Save</button>
      </div>
      <div className="code-userfile" ref={host} />
      <div className="userfile-below">
        <p className={`userfile-summary ${state.ok ? "" : "bad"}`} role="status">{summary}</p>
        {state.problems.length ? (
          <ul className="userfile-problems" aria-label="What is wrong with this text">
            {state.problems.map((problem, index) => (
              <li key={index} className={problem.level}>
                <Icon name={LEVEL[problem.level][0]} />
                <button className="quiet small" title="Go to this line" disabled={!problem.line} onClick={() => jump(problem.line)}>{problem.line ? `Line ${problem.line}` : LEVEL[problem.level][1]}</button>
                <span>{problem.text}</span>
              </li>
            ))}
          </ul>
        ) : null}
        {name === "keymap.json" ? <CommandList /> : null}
      </div>
    </>
  );
}
