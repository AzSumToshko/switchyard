// Staging one changed part of a file (ui/src/lib/hunktext.ts): the staged text the page works
// out and sends to the daemon, and putting a part back.
import { expect, test } from "bun:test";
import { Chunk } from "../ui/node_modules/@codemirror/merge";
import { Text } from "../ui/node_modules/@codemirror/state";
import { restoring, withHunk } from "../ui/src/lib/hunktext";

const text = (value: string) => Text.of(value.split("\n"));

test("staging the changed parts one after the other ends at the editor's text", () => {
  // What git has, and what the editor holds: changes at the start, the middle and the end, with and without a last line break.
  const cases: [string, string][] = [
    ["a\nb\nc\n", "A\nb\nc\nd\n"], ["a\nb", "a"], ["a", "a\nb"], ["a\nb\nc", "b\nc"], ["a\n", "a"], ["a", "a\n"], ["", "x\ny"], ["x\ny", ""],
    ["one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n", "one\n2\nthree\nfour\nfive\nsix\nseven\n8\nnine\n"],
  ];
  for (const [staged, edited] of cases) {
    let base = text(staged);
    const doc = text(edited);
    for (let turn = 0; turn < 10; turn++) {
      const chunks = Chunk.build(base, doc);
      if (!chunks.length) break;
      const next = withHunk(base, doc, chunks[0]!);
      // Each time something is staged, and only the first part: the others are still to come.
      expect(next).not.toBe(base.toString());
      if (chunks.length > 1) expect(next).not.toBe(edited);
      base = text(next);
    }
    expect(base.toString()).toBe(edited);
  }
});

test("putting the changed parts back one after the other ends at git's text", () => {
  const cases: [string, string][] = [["a\nb\nc\n", "A\nb\nc\nd\n"], ["a\nb", "a"], ["a", "a\nb"], ["a\n", "a"], ["", "x\ny"], ["x\ny", ""], ["one\ntwo\nthree\nfour\nfive\nsix\n", "1\ntwo\nthree\nfour\nfive\n6\n7\n"]];
  for (const [staged, edited] of cases) {
    const base = text(staged);
    let doc = text(edited);
    for (let turn = 0; turn < 10; turn++) {
      const chunks = Chunk.build(base, doc);
      if (!chunks.length) break;
      const { from, to, insert } = restoring(base, doc, chunks[0]!);
      doc = text(doc.sliceString(0, from) + insert + doc.sliceString(to));
    }
    expect(doc.toString()).toBe(staged);
  }
});
