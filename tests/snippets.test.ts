// The user's snippets (ui/src/lib/snippets.ts): the file VS Code and Zed share is read, and a
// snippet's body becomes the template CodeMirror fills in. The last tests put a template through
// CodeMirror itself, to see that what is inserted and where the tab stops are is what was meant.
import { expect, test } from "bun:test";
import { snippet } from "../ui/node_modules/@codemirror/autocomplete";
import { EditorState } from "../ui/node_modules/@codemirror/state";
import { SNIPPETS_STARTER } from "../src/ide/userfiles";
import { readSnippets, scopeAllows, snippetVariables, toTemplate, typedOf } from "../ui/src/lib/snippets";

const PLACE = { path: "C:\\code\\app\\src\\user-list.test.ts", now: new Date(2026, 11, 24, 9, 5, 7) };

/** Inserts a body at the end of `before`, as picking the snippet does, and gives the text and what is selected first. */
function insert(body: string, before = ""): { text: string; selected: string[] } {
  let state = EditorState.create({ doc: before, selection: { anchor: before.length }, extensions: [EditorState.allowMultipleSelections.of(true)] });
  snippet(toTemplate(body, PLACE))({ state, dispatch: (tr) => { state = tr.state; } }, null, before.length, before.length);
  return { text: state.doc.toString(), selected: state.selection.ranges.map((range) => state.sliceDoc(range.from, range.to)) };
}

test("a snippets file is read: one prefix or several, a body of one text or of lines, comments and trailing commas", () => {
  const read = readSnippets(`{
  // for the console
  "Log": { "prefix": "log", "body": "console.log($1);", "description": "Write to the console", "scope": "typescript, JavaScript" },
  "Loop": {
    "prefix": ["for", "fori"],
    "body": ["for (let \${1:i} = 0; $1 < \${2:n}; $1++) {", "\\t$0", "}"],
  },
}`);
  expect(read.ok).toBe(true);
  expect(read.problems).toEqual([]);
  expect(read.snippets).toEqual([
    { name: "Log", prefixes: ["log"], body: "console.log($1);", description: "Write to the console", scope: ["typescript", "javascript"] },
    { name: "Loop", prefixes: ["for", "fori"], body: "for (let ${1:i} = 0; $1 < ${2:n}; $1++) {\n\t$0\n}" },
  ]);
  expect(readSnippets("")).toEqual({ ok: true, snippets: [], problems: [] });
  expect(readSnippets(SNIPPETS_STARTER)).toEqual({ ok: true, snippets: [], problems: [] });
  // The examples in the starting text work once their slashes are taken off.
  const tried = readSnippets(SNIPPETS_STARTER.replace(/^  \/\/ /gm, "  "));
  expect(tried.problems).toEqual([]);
  expect(tried.snippets.map((one) => [one.prefixes, one.scope])).toEqual([[["log"], ["typescript", "javascript"]], [["test"], undefined]]);
  // A tab at the start of a line of a body is one step of the file's own indentation (two spaces in this bare editor).
  expect(insert(tried.snippets[1]!.body).text).toBe('test("what it does", () => {\n  \n});');
});

test("what is wrong with a snippets file is listed with its line, and the other snippets are still used", () => {
  const read = readSnippets(`{
  "No prefix": { "body": "x" },
  "No body": { "prefix": "nb" },
  "Not a block": "text",
  "Odd scope": { "prefix": "os", "body": "x", "scope": ["typescript"] },
  "Fine": { "prefix": " ok ", "body": "fine" }
}`);
  expect(read.ok).toBe(true);
  expect(read.snippets).toEqual([{ name: "Fine", prefixes: ["ok"], body: "fine" }]);
  expect(read.problems.map((problem) => [problem.level, problem.line])).toEqual([["problem", 2], ["problem", 3], ["problem", 4], ["problem", 5]]);
  expect(readSnippets('{\n  "a": { "prefix": "a" "body": "b" }\n}')).toMatchObject({ ok: false, snippets: [], problems: [{ level: "error", line: 2 }] });
  expect(readSnippets("[]")).toMatchObject({ ok: false, problems: [{ level: "error" }] });
});

test("a scope keeps a snippet to its languages, and one without a scope is for every file", () => {
  expect(scopeAllows({}, ["rust"])).toBe(true);
  expect(scopeAllows({ scope: ["typescript", "javascript"] }, ["typescript"])).toBe(true);
  expect(scopeAllows({ scope: ["typescript", "javascript"] }, ["tsx", "typescriptreact"])).toBe(false);
  expect(scopeAllows({ scope: ["typescriptreact"] }, ["tsx", "typescriptreact"])).toBe(true);
  expect(scopeAllows({ scope: ["python"] }, [])).toBe(false);
});

test("a prefix that does not start like a word is found by how much of it was typed", () => {
  expect(typedOf("#if", "  #i")).toBe(2);
  expect(typedOf("#if", "x = 1 #")).toBe(1);
  expect(typedOf("!", "<!")).toBe(1);
  expect(typedOf("#if", "  if")).toBe(0);
  expect(typedOf("<div", "")).toBe(0);
});

test("tab stops keep their numbers and what they start as, and braces in the text are only text", () => {
  expect(toTemplate("f($1, ${2}, ${3:name})$0")).toBe("f(${1}, ${2}, ${3:name})${0}");
  // With no $0 the cursor ends after the snippet.
  expect(toTemplate("log($1)")).toBe("log(${1})${0}");
  expect(toTemplate("plain text")).toBe("plain text${0}");
  expect(toTemplate("if (x) { $1 }")).toBe("if (x) \\{ ${1} \\}${0}");
  // An escaped sign is that sign, and a dollar that starts nothing is a dollar.
  expect(toTemplate("cost: \\$5 \\} \\\\ $ ${")).toBe("cost: $5 \\} \\ $ $\\{${0}");
  // A stop written twice shows the same text in both places.
  expect(toTemplate("${1:name} = $1")).toBe("${1:name} = ${1:name}${0}");
  expect(toTemplate("$1 = ${1:name}")).toBe("${1:name} = ${1:name}${0}");
});

test("choices, transforms and stops inside stops come down to what the template can say", () => {
  // A choice starts as its first item; a transform is left out.
  expect(toTemplate("${1|one,two,three|} ${2/(.*)/${1:/upcase}/}!")).toBe("${1:one} ${2}!${0}");
  expect(toTemplate("${TM_FILENAME/(.*)\\..+$/$1/}")).toBe("${0}");
  // A stop inside another's starting text is only text there.
  expect(toTemplate("${1:hello ${2:world}}")).toBe("${1:hello world}${0}");
  // A starting text with a brace or a line break in it is inserted as it is, with no stop.
  expect(toTemplate("${1:{\\}} ${2:a\nb}")).toBe("\\{\\} a\nb${0}");
});

test("the common variables are filled in, the clipboard is left empty and unknown ones are dropped", () => {
  expect(snippetVariables(PLACE)).toMatchObject({ TM_FILENAME: "user-list.test.ts", TM_FILENAME_BASE: "user-list.test", TM_DIRECTORY: "C:\\code\\app\\src", CURRENT_YEAR: "2026", CURRENT_MONTH: "12", CURRENT_DATE: "24", CLIPBOARD: "" });
  expect(snippetVariables({ path: "/home/me/notes" })).toMatchObject({ TM_FILENAME: "notes", TM_FILENAME_BASE: "notes", TM_DIRECTORY: "/home/me" });
  expect(toTemplate("// $TM_FILENAME, ${CURRENT_YEAR}-$CURRENT_MONTH-$CURRENT_DATE", PLACE)).toBe("// user-list.test.ts, 2026-12-24${0}");
  expect(toTemplate("[$CLIPBOARD][$NO_SUCH_THING][${TM_SELECTED_TEXT}]", PLACE)).toBe("[][][]${0}");
  // What the body gives in an empty variable's place is used; with a value, it is not.
  expect(toTemplate("${CLIPBOARD:nothing copied} ${TM_FILENAME_BASE:untitled}", PLACE)).toBe("nothing copied user-list.test${0}");
  expect(toTemplate("${TM_FILENAME_BASE:untitled}")).toBe("untitled${0}");
  // A variable as a stop's starting text, and a name that only looks like a property of every object.
  expect(toTemplate("class ${1:$TM_FILENAME_BASE} $constructor$toString", PLACE)).toBe("class ${1:user-list.test} ${0}");
  // A file name with a brace in it is still only text.
  expect(toTemplate("$TM_FILENAME", { path: "C:\\x\\{a}.ts" })).toBe("\\{a\\}.ts${0}");
});

test("CodeMirror inserts what the body says, with the first stop selected", () => {
  expect(insert("console.log(${1:value});$0")).toEqual({ text: "console.log(value);", selected: ["value"] });
  // The same stop in three places is typed in all three at once.
  expect(insert("for (let ${1:i} = 0; $1 < ${2:n}; $1++) {\n\t$0\n}")).toEqual({ text: "for (let i = 0; i < n; i++) {\n  \n}", selected: ["i", "i", "i"] });
  // Braces, a dollar and a backslash come out as written.
  expect(insert("const ${1:x} = { a: \\$1, b: '\\\\' };")).toEqual({ text: "const x = { a: $1, b: '\\' };", selected: ["x"] });
  expect(insert("#{ruby} ${literal")).toEqual({ text: "#{ruby} ${literal", selected: [""] });
  // The lines after the first are indented as the line the snippet starts on, and a tab adds one step to that.
  expect(insert("if ($1) {\n\t$0\n}", "    ").text).toBe("    if () {\n      \n    }");
  expect(insert("// ${TM_FILENAME_BASE} ${CURRENT_YEAR}").text).toBe("// user-list.test 2026");
});
