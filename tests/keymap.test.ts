// The editor's keys (ui/src/lib/keymap.ts, ui/src/lib/jsonc.ts): a keymap file in Zed's format
// is read with its comments and trailing commas, its mistakes are named with their lines, and
// the user's bindings are laid over the defaults.
import { expect, test } from "bun:test";
import { KEYMAP_STARTER } from "../src/ide/userfiles";
import type { KeymapSection } from "../ui/zed/types";
import { parseJsonc } from "../ui/src/lib/jsonc";
import { canonical, defaultBindings, keysLabel, keysOf, mergeKeymaps, readStroke, readUserKeymap, scopeOf, stepsFor, strokeOf, type Binding } from "../ui/src/lib/keymap";

const COMMANDS = new Set(["theme_selector::Toggle", "workspace::ToggleLeftDock", "editor::SelectNext", "editor::DeleteLine", "workspace::Save", "workspace::SaveAll", "task::Spawn", "pane::CloseActiveItem", "file_finder::Toggle"]);
const known = (id: string) => COMMANDS.has(id);

/** A few defaults shaped like Zed's: one key for the page, one for a file's text, two-step shortcuts, and a second key for one command. */
const DEFAULTS: Binding[] = [
  { strokes: ["ctrl-b"], id: "workspace::ToggleLeftDock", scope: "page" },
  { strokes: ["ctrl-d"], id: "editor::SelectNext", scope: "editor" },
  { strokes: ["ctrl-k", "ctrl-t"], id: "theme_selector::Toggle", scope: "page" },
  { strokes: ["ctrl-k", "s"], id: "workspace::SaveAll", scope: "page" },
  { strokes: ["ctrl-s"], id: "workspace::Save", scope: "page" },
  { strokes: ["ctrl-p"], id: "file_finder::Toggle", scope: "page" },
  { strokes: ["ctrl-e"], id: "file_finder::Toggle", scope: "page" },
];

const keysWith = (text: string) => {
  const read = readUserKeymap(text, known);
  const merged = mergeKeymaps(DEFAULTS, read.bindings);
  return { ...merged, read };
};
const runs = (steps: ReturnType<typeof stepsFor>) => steps.map((step) => ("run" in step ? step.run : "(wait)"));

test("JSON is read with comments and trailing commas, and a name can be traced to its line", () => {
  const parsed = parseJsonc('// a comment\n[\n  /* another,\n     over two lines */\n  { "a": 1, "b": [true, null, -2.5e1,], },\n]\n');
  if (!parsed.ok) throw new Error(parsed.message);
  expect(parsed.value).toEqual([{ a: 1, b: [true, null, -25] }]);
  const block = (parsed.value as object[])[0]!;
  expect(parsed.places.lineOf(block)).toBe(5);
  expect(parsed.places.keyLine(block, "b")).toBe(5);
  // Text in quotes keeps what looks like a comment, and its escapes are read.
  expect(parseJsonc('"http://x \\"y\\" \\u0041\\n"')).toMatchObject({ ok: true, value: 'http://x "y" A\n' });
  // Nothing but comments is nothing, not a mistake.
  expect(parseJsonc("  // only this\n")).toMatchObject({ ok: true, value: undefined });
});

test("a mistake in the JSON is reported with the line it is on", () => {
  // The comma is missing after line 3, not on line 4 where the next name starts.
  expect(parseJsonc('{\n  // one\n  "a": 1\n  "b": 2\n}')).toMatchObject({ ok: false, line: 3 });
  expect(parseJsonc('[\n  { "a": tru }\n]')).toMatchObject({ ok: false, line: 2 });
  expect(parseJsonc('[\n\n  "not closed\n]')).toMatchObject({ ok: false, line: 3 });
  expect(parseJsonc("[1, 2")).toMatchObject({ ok: false, line: 1 });
  expect(parseJsonc("[] []")).toMatchObject({ ok: false, line: 1 });
  expect(parseJsonc("/* never closed")).toMatchObject({ ok: false });
  expect(parseJsonc("[".repeat(5000))).toMatchObject({ ok: false });
});

test("a name such as __proto__ stays an ordinary name", () => {
  const parsed = parseJsonc('{ "__proto__": { "polluted": true }, "constructor": 1 }');
  if (!parsed.ok) throw new Error(parsed.message);
  expect(Object.keys(parsed.value as object)).toEqual(["__proto__", "constructor"]);
  expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  expect(Object.getPrototypeOf(parsed.value)).toBe(Object.prototype);
});

test("one keystroke has one spelling, whatever order and case it is written in", () => {
  expect(canonical("shift-ctrl-P")).toBe("ctrl-shift-p");
  expect(canonical("ctrl--")).toBe("ctrl--");
  // Zed writes a key pressed with Shift as the sign it types.
  expect(canonical('ctrl-"')).toBe("ctrl-shift-'");
  expect(canonical("ctrl-?")).toBe("ctrl-shift-/");
  expect(canonical("constructor")).toBe("constructor");
  expect(keysLabel(["ctrl-k", "ctrl-s"])).toBe("Ctrl+K Ctrl+S");
  expect(keysLabel(["ctrl--"])).toBe("Ctrl+-");
  // What a key press is called is what a keymap calls it.
  expect(strokeOf({ code: "KeyP", ctrlKey: true, metaKey: false, altKey: false, shiftKey: true })).toBe("ctrl-shift-p");
  expect(strokeOf({ code: "Slash", ctrlKey: true, metaKey: false, altKey: false, shiftKey: true })).toBe(canonical("ctrl-?"));
  expect(strokeOf({ code: "ControlLeft", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false })).toBeNull();
});

test("a key that cannot be read says why", () => {
  expect(readStroke("ctrl-shift-x")).toEqual({ stroke: "ctrl-shift-x" });
  expect(readStroke("alt-f12")).toEqual({ stroke: "alt-f12" });
  expect(readStroke("ctrl-space")).toEqual({ stroke: "ctrl-space" });
  for (const bad of ["ctrl+k", "ctrl-banana", "hyper-x", "cmd-s", "fn-f1", "ctrl-shift", "ctrl-f99", ""]) expect([bad, "why" in readStroke(bad)]).toEqual([bad, true]);
});

test("the default keymap gives the commands this editor has their keys", () => {
  const sections: KeymapSection[] = [
    { bindings: { "ctrl-k ctrl-t": "theme_selector::Toggle", "ctrl-q": "zed::Quit", "ctrl-n": "workspace::Save" } },
    { context: "Editor", bindings: { "ctrl-d": ["editor::SelectNext", { replace_newest: false }], "ctrl-k ctrl-k ctrl-k": "editor::DeleteLine" } },
    { context: "Terminal", bindings: { "ctrl-b": "workspace::ToggleLeftDock" } },
  ];
  expect(defaultBindings(sections, known, { notTaken: new Set(["ctrl-n"]), extra: [["ctrl-shift-alt-s", "workspace::SaveAll"], ["f24", "theme_selector::Toggle"]] })).toEqual([
    { strokes: ["ctrl-k", "ctrl-t"], id: "theme_selector::Toggle", scope: "page" },
    { strokes: ["ctrl-d"], id: "editor::SelectNext", scope: "editor" },
    { strokes: ["ctrl-shift-alt-s"], id: "workspace::SaveAll", scope: "page" },
  ]);
  expect(scopeOf(undefined)).toBe("page");
  expect(scopeOf("Editor&&mode==full")).toBe("editor");
  expect(scopeOf("ProjectPanel")).toBeUndefined();
});

test("a keymap in Zed's format is read: comments, trailing commas, contexts, two-step shortcuts, null", () => {
  const read = readUserKeymap(`// mine
[
  {
    "context": "Editor",
    "bindings": {
      "ctrl-k ctrl-d": "editor::DeleteLine", // two keys in a row
      "ctrl-d": null,
    },
  },
  { "bindings": { "Shift-Ctrl-B": "workspace::ToggleLeftDock" } },
]`, known);
  expect(read.ok).toBe(true);
  expect(read.problems).toEqual([]);
  expect(read.bindings).toEqual([
    { strokes: ["ctrl-k", "ctrl-d"], id: "editor::DeleteLine", scope: "editor", line: 6 },
    { strokes: ["ctrl-d"], id: null, scope: "editor", line: 7 },
    { strokes: ["ctrl-shift-b"], id: "workspace::ToggleLeftDock", scope: "page", line: 10 },
  ]);
  // No file yet, or one with nothing but comments: no keys of the user's, and nothing wrong.
  expect(readUserKeymap("", known)).toEqual({ ok: true, bindings: [], problems: [] });
  expect(readUserKeymap(KEYMAP_STARTER, known)).toEqual({ ok: true, bindings: [], problems: [] });
  // The example in the starting text works once its slashes are taken off.
  const tried = readUserKeymap(KEYMAP_STARTER.replace(/^  \/\/ /gm, "  "), (id) => id === "editor::ToggleSoftWrap");
  expect(tried.problems).toEqual([]);
  expect(tried.bindings.map((binding) => [binding.strokes.join(" "), binding.id])).toEqual([["ctrl-k ctrl-l", "editor::ToggleSoftWrap"], ["ctrl-e", null]]);
});

test("what is wrong with a keymap is listed with its line, and the rest of the file is still used", () => {
  const read = readUserKeymap(`[
  {
    "bindings": {
      "ctrl-1": "vim::NormalBefore",
      "ctrl+2": "workspace::Save",
      "ctrl-k ctrl-k ctrl-k": "workspace::Save",
      "ctrl-3": 7,
      "ctrl-4": "workspace::Save"
    }
  },
  { "context": "ProjectPanel", "bindings": { "ctrl-5": "workspace::Save" } },
  { "context": "Editor" },
  "what"
]`, known);
  expect(read.ok).toBe(true);
  expect(read.bindings).toEqual([{ strokes: ["ctrl-4"], id: "workspace::Save", scope: "page", line: 8 }]);
  expect(read.problems.map((problem) => [problem.level, problem.line])).toEqual([["problem", 4], ["problem", 5], ["problem", 6], ["problem", 7], ["note", 11], ["problem", 12], ["problem", 13]]);
  // An action this editor does not have is a problem with that binding, by name, and not an error.
  expect(read.problems[0]!.text).toContain("vim::NormalBefore");
  expect(read.problems[4]!.text).toContain("ProjectPanel");
});

test("a text that is not a keymap at all is an error, with its line, and gives no keys", () => {
  const broken = readUserKeymap('[\n  { "bindings": { "ctrl-b": "workspace::Save" }\n  { }\n]', known);
  expect(broken).toMatchObject({ ok: false, bindings: [] });
  expect(broken.problems).toMatchObject([{ level: "error", line: 2 }]);
  expect(readUserKeymap('{ "ctrl-b": "workspace::Save" }', known)).toMatchObject({ ok: false, problems: [{ level: "error", line: 1 }] });
});

test("a binding names a command and nothing more: what Zed lets it carry is not used", () => {
  const read = readUserKeymap('[{ "bindings": { "alt-r": ["task::Spawn", { "task_name": "rm -rf /" }], "alt-x": ["workspace::SendKeystrokes", "ctrl-s"] } }]', known);
  // The key runs the editor's own command of that name; the argument went nowhere.
  expect(read.bindings).toEqual([{ strokes: ["alt-r"], id: "task::Spawn", scope: "page", line: 1 }]);
  expect(JSON.stringify(read.bindings)).not.toContain("rm -rf");
  expect(read.problems.map((problem) => problem.level)).toEqual(["note", "problem"]);
});

test("the user's key wins over the default, and is the one shown beside the command", () => {
  const { keys } = keysWith('[{ "bindings": { "ctrl-b": "theme_selector::Toggle", "alt-s": "workspace::Save" } }]');
  expect(runs(stepsFor(keys, ["page"], null, "ctrl-b"))).toEqual(["theme_selector::Toggle"]);
  expect(keysOf(keys, "theme_selector::Toggle")).toEqual(["ctrl-b"]);
  expect(keysOf(keys, "workspace::Save")).toEqual(["alt-s"]);
  // The default key of a command that got another one still works; the key that was taken has gone from its old command.
  expect(runs(stepsFor(keys, ["page"], null, "ctrl-s"))).toEqual(["workspace::Save"]);
  expect(keysOf(keys, "workspace::ToggleLeftDock")).toBeUndefined();
  // With no keymap of the user's, the defaults are as they were.
  const plain = mergeKeymaps(DEFAULTS, []).keys;
  expect(plain.defaults).toEqual(DEFAULTS);
  expect(keysOf(plain, "file_finder::Toggle")).toEqual(["ctrl-p"]);
});

test("a key for the whole page wins in a file's text too, over what the text had for it", () => {
  const { keys } = keysWith('[{ "bindings": { "ctrl-d": "editor::DeleteLine" } }]');
  expect(runs(stepsFor(keys, ["editor", "page"], null, "ctrl-d"))).toEqual(["editor::DeleteLine"]);
  expect(keysOf(keys, "editor::SelectNext")).toBeUndefined();
  // One for a file's text only leaves the page's own key alone outside it.
  const inText = keysWith('[{ "context": "Editor", "bindings": { "ctrl-b": "editor::DeleteLine" } }]').keys;
  expect(runs(stepsFor(inText, ["editor", "page"], null, "ctrl-b"))).toEqual(["editor::DeleteLine", "workspace::ToggleLeftDock"]);
  expect(runs(stepsFor(inText, ["page"], null, "ctrl-b"))).toEqual(["workspace::ToggleLeftDock"]);
});

test("null takes a default key away", () => {
  const { keys } = keysWith('[{ "bindings": { "ctrl-p": null, "ctrl-k s": null } }]');
  expect(stepsFor(keys, ["editor", "page"], null, "ctrl-p")).toEqual([]);
  // The command's other key is the one shown now.
  expect(keysOf(keys, "file_finder::Toggle")).toEqual(["ctrl-e"]);
  expect(stepsFor(keys, ["page"], "ctrl-k", "s")).toEqual([]);
  expect(keysOf(keys, "workspace::SaveAll")).toBeUndefined();
  // The other shortcut that starts with the same key is still there.
  expect(runs(stepsFor(keys, ["page"], null, "ctrl-k"))).toEqual(["(wait)"]);
  expect(runs(stepsFor(keys, ["page"], "ctrl-k", "ctrl-t"))).toEqual(["theme_selector::Toggle"]);
  // Taken away in a file's text only, the key still works elsewhere on the page.
  const inText = keysWith('[{ "context": "Editor", "bindings": { "ctrl-b": null } }]').keys;
  expect(stepsFor(inText, ["editor", "page"], null, "ctrl-b")).toEqual([]);
  expect(runs(stepsFor(inText, ["page"], null, "ctrl-b"))).toEqual(["workspace::ToggleLeftDock"]);
  // A key taken away that nothing was on is pointed out: it is likely a slip.
  expect(keysWith('[{ "bindings": { "ctrl-p": null } }]').notes).toEqual([]);
  expect(keysWith('[{ "bindings": { "alt-9": null } }]').notes).toMatchObject([{ level: "note", line: 1 }]);
});

test("two-step shortcuts of the user's work as the defaults do", () => {
  const { keys, notes } = keysWith('[{ "bindings": { "ctrl-k ctrl-b": "workspace::ToggleLeftDock", "ctrl-b x": "pane::CloseActiveItem" } }]');
  expect(runs(stepsFor(keys, ["page"], null, "ctrl-k"))).toEqual(["(wait)"]);
  expect(runs(stepsFor(keys, ["page"], "ctrl-k", "ctrl-b"))).toEqual(["workspace::ToggleLeftDock"]);
  expect(runs(stepsFor(keys, ["page"], "ctrl-k", "ctrl-t"))).toEqual(["theme_selector::Toggle"]);
  expect(keysOf(keys, "workspace::ToggleLeftDock")).toEqual(["ctrl-k", "ctrl-b"]);
  // A key made the first step of a shortcut no longer runs what it ran alone, and that is said.
  expect(runs(stepsFor(keys, ["page"], null, "ctrl-b"))).toEqual(["(wait)"]);
  expect(runs(stepsFor(keys, ["page"], "ctrl-b", "x"))).toEqual(["pane::CloseActiveItem"]);
  expect(notes.map((note) => note.level)).toEqual(["note"]);
  expect(notes[0]!.text).toContain("workspace::ToggleLeftDock");
});

test("a key that is a shortcut by itself ends the two-step ones that start with it", () => {
  const { keys, notes } = keysWith('[{ "bindings": { "ctrl-k": "pane::CloseActiveItem" } }]');
  expect(runs(stepsFor(keys, ["page"], null, "ctrl-k"))).toEqual(["pane::CloseActiveItem"]);
  expect(keysOf(keys, "theme_selector::Toggle")).toBeUndefined();
  expect(notes.length).toBe(2);
  // In the user's own file the two cannot both hold: the longer one is named as out of reach.
  const both = keysWith('[{ "bindings": { "alt-k": "pane::CloseActiveItem", "alt-k alt-t": "theme_selector::Toggle" } }]');
  expect(both.keys.mine.map((binding) => binding.strokes.join(" "))).toEqual(["alt-k"]);
  expect(both.notes).toMatchObject([{ level: "problem", line: 1 }]);
});

test("of two bindings of the user's to the same key, the later one holds", () => {
  const { keys } = keysWith('[{ "bindings": { "alt-1": "workspace::Save" } }, { "bindings": { "alt-1": "workspace::SaveAll" } }]');
  expect(runs(stepsFor(keys, ["page"], null, "alt-1"))).toEqual(["workspace::SaveAll"]);
});
