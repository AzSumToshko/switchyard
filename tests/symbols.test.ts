// A language server's answer to "which symbols does the project have" (ui/src/lib/symbols.ts):
// what is read out of it, and that an answer of the wrong shape is passed over, not trusted.
import { expect, test } from "bun:test";
import { SYMBOL_KINDS, symbolsOf } from "../ui/src/lib/symbols";

const at = (line: number, character: number) => ({ start: { line, character }, end: { line, character: character + 3 } });

test("a symbol is read with its kind in a word and its place counted from one", () => {
  expect(symbolsOf([
    { name: "resolve", kind: 6, containerName: "Workspace", location: { uri: "file:///c%3A/code/app/src/workspace.ts", range: at(119, 2) } },
    { name: "Root", kind: 11, location: { uri: "file:///C:/code/app/src/workspace.ts", range: at(0, 17) } },
  ])).toEqual([
    { name: "resolve", kind: "method", container: "Workspace", uri: "file:///c%3A/code/app/src/workspace.ts", line: 120, column: 3 },
    { name: "Root", kind: "interface", container: "", uri: "file:///C:/code/app/src/workspace.ts", line: 1, column: 18 },
  ]);
});

test("a symbol with no place in its file opens the file at its start, and an unknown kind has no word", () => {
  expect(symbolsOf([{ name: "main", kind: 99, location: { uri: "file:///c:/a.rs" } }, { name: "x", kind: "12", location: { uri: "file:///c:/a.rs", range: { start: { line: -4, character: "7" } } } }])).toEqual([
    { name: "main", kind: "", container: "", uri: "file:///c:/a.rs", line: 1, column: 1 },
    { name: "x", kind: "", container: "", uri: "file:///c:/a.rs", line: 1, column: 1 },
  ]);
});

test("what is not a symbol is passed over", () => {
  for (const answer of [null, undefined, "symbols", 4, {}, { name: "a" }]) expect(symbolsOf(answer)).toEqual([]);
  expect(symbolsOf([null, 3, "a", [], {}, { name: "a" }, { name: 5, location: { uri: "file:///c:/a.ts" } }, { name: "  ", location: { uri: "file:///c:/a.ts" } }, { name: "a", location: { uri: 7 } }, { name: "a", location: null }])).toEqual([]);
});

test("texts are cut to a length and kept to one line, and the list to the first ones", () => {
  const [long] = symbolsOf([{ name: `a\n\tb ${"x".repeat(500)}`, kind: 12, containerName: "c\r\nd", location: { uri: "file:///c:/a.ts", range: at(1, 1) } }]);
  expect(long?.name.length).toBe(200);
  expect(long?.name.startsWith("a b x")).toBe(true);
  expect(long?.container).toBe("c d");
  const many = Array.from({ length: 500 }, (_item, index) => ({ name: `s${index}`, kind: 13, location: { uri: "file:///c:/a.ts", range: at(index, 0) } }));
  expect(symbolsOf(many).length).toBe(200);
  expect(symbolsOf(many, 3).map((symbol) => symbol.name)).toEqual(["s0", "s1", "s2"]);
  // The first ones as the server sent them, also when some of those are not symbols: the daemon lets the editor read the files the start of an answer names.
  expect(symbolsOf([null, ...many], 3).map((symbol) => symbol.name)).toEqual(["s0", "s1"]);
});

test("every kind the protocol has is named to the server", () => {
  expect(SYMBOL_KINDS).toEqual(Array.from({ length: 26 }, (_item, index) => index + 1));
  expect(symbolsOf(SYMBOL_KINDS.map((kind) => ({ name: "a", kind, location: { uri: "file:///c:/a.ts" } }))).every((symbol) => symbol.kind !== "")).toBe(true);
});
