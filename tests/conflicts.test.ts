// Merge conflicts in a text (ui/src/lib/conflicts.ts): finding git's markers, and the edit that
// settles a conflict by keeping one side or both.
import { expect, test } from "bun:test";
import { conflictAt, findConflicts, settle, type Conflict, type Take } from "../ui/src/lib/conflicts";

const apply = (text: string, conflict: Conflict, take: Take): string => {
  const edit = settle(text, conflict, take);
  return text.slice(0, edit.from) + edit.insert + text.slice(edit.to);
};
const part = (text: string, span: { from: number; to: number } | null): string | null => (span ? text.slice(span.from, span.to) : null);

const SIMPLE = ["before", "<<<<<<< HEAD", "ours 1", "ours 2", "=======", "theirs", ">>>>>>> feature/x", "after", ""].join("\n");

test("a conflict is found with both of its sides and their names", () => {
  const found = findConflicts(SIMPLE);
  expect(found.length).toBe(1);
  const conflict = found[0]!;
  expect(SIMPLE.slice(conflict.from, conflict.to)).toBe("<<<<<<< HEAD\nours 1\nours 2\n=======\ntheirs\n>>>>>>> feature/x\n");
  expect(part(SIMPLE, conflict.current)).toBe("ours 1\nours 2\n");
  expect(part(SIMPLE, conflict.incoming)).toBe("theirs\n");
  expect(conflict.base).toBeNull();
  expect([conflict.currentName, conflict.incomingName]).toEqual(["HEAD", "feature/x"]);
});

test("taking a side removes the markers and keeps that side's lines", () => {
  const conflict = findConflicts(SIMPLE)[0]!;
  expect(apply(SIMPLE, conflict, "current")).toBe("before\nours 1\nours 2\nafter\n");
  expect(apply(SIMPLE, conflict, "incoming")).toBe("before\ntheirs\nafter\n");
  expect(apply(SIMPLE, conflict, "both")).toBe("before\nours 1\nours 2\ntheirs\nafter\n");
  // The same edit against a text that is not a string (the editor's document).
  const doc = { sliceString: (from: number, to: number) => SIMPLE.slice(from, to) };
  expect(settle(doc, conflict, "both")).toEqual(settle(SIMPLE, conflict, "both"));
  // Nothing is left to settle afterwards.
  for (const take of ["current", "incoming", "both"] as const) expect(findConflicts(apply(SIMPLE, conflict, take))).toEqual([]);
});

test("the common ancestor's lines (diff3) are found and go away whichever side is taken", () => {
  const text = ["<<<<<<< HEAD", "ours", "||||||| 1a2b3c4", "base 1", "base 2", "=======", "theirs", ">>>>>>> other", "tail"].join("\n");
  const [conflict] = findConflicts(text);
  expect(part(text, conflict!.current)).toBe("ours\n");
  expect(part(text, conflict!.base)).toBe("base 1\nbase 2\n");
  expect(part(text, conflict!.incoming)).toBe("theirs\n");
  expect(apply(text, conflict!, "current")).toBe("ours\ntail");
  expect(apply(text, conflict!, "incoming")).toBe("theirs\ntail");
  expect(apply(text, conflict!, "both")).toBe("ours\ntheirs\ntail");
  // A bare "|||||||" with nothing after it, and an ancestor with no lines.
  const empty = "<<<<<<< a\nx\n|||||||\n=======\ny\n>>>>>>> b\n";
  expect(part(empty, findConflicts(empty)[0]!.base)).toBe("");
});

test("a side with no lines, and a conflict that ends the text without a line break", () => {
  const text = "<<<<<<< HEAD\n=======\nadded there\n>>>>>>> other";
  const [conflict] = findConflicts(text);
  expect(conflict!.to).toBe(text.length);
  expect(part(text, conflict!.current)).toBe("");
  expect(apply(text, conflict!, "current")).toBe("");
  expect(apply(text, conflict!, "incoming")).toBe("added there\n");
  expect(apply(text, conflict!, "both")).toBe("added there\n");
});

test("files with Windows line ends work, and keep them", () => {
  const text = SIMPLE.replace(/\n/g, "\r\n");
  const found = findConflicts(text);
  expect(found.length).toBe(1);
  expect([found[0]!.currentName, found[0]!.incomingName]).toEqual(["HEAD", "feature/x"]);
  expect(apply(text, found[0]!, "current")).toBe("before\r\nours 1\r\nours 2\r\nafter\r\n");
  expect(apply(text, found[0]!, "both")).toBe("before\r\nours 1\r\nours 2\r\ntheirs\r\nafter\r\n");
  const diff3 = "<<<<<<< HEAD\r\nours\r\n||||||| base\r\nold\r\n=======\r\ntheirs\r\n>>>>>>> other\r\n";
  expect(part(diff3, findConflicts(diff3)[0]!.base)).toBe("old\r\n");
  expect(apply(diff3, findConflicts(diff3)[0]!, "incoming")).toBe("theirs\r\n");
});

test("several conflicts are found in order, and a position says which one it is in", () => {
  const text = `${SIMPLE}middle\n${SIMPLE}`;
  const found = findConflicts(text);
  expect(found.length).toBe(2);
  expect(found[0]!.to).toBeLessThan(found[1]!.from);
  expect(conflictAt(found, 0)).toBeUndefined();
  expect(conflictAt(found, found[0]!.from)).toBe(found[0]);
  expect(conflictAt(found, found[0]!.incoming.to)).toBe(found[0]);
  expect(conflictAt(found, found[0]!.to)).toBeUndefined();
  expect(conflictAt(found, found[1]!.incoming.from)).toBe(found[1]);
  // Settling the second one leaves the first where it was.
  expect(findConflicts(apply(text, found[1]!, "incoming"))).toEqual([found[0]!]);
});

test("markers that do not make a whole conflict are left alone", () => {
  // A start that is never finished, an end and a separator with no start.
  for (const text of ["<<<<<<< HEAD\nours\n", "<<<<<<< HEAD\nours\n=======\ntheirs\n", "ours\n=======\ntheirs\n>>>>>>> other\n", "Title\n=======\ntext\n", "<<<<<<< HEAD\nours\n>>>>>>> other\n", "<<<<<<< HEAD\nours\n||||||| base\nold\n>>>>>>> other\n"]) {
    expect([text, findConflicts(text)]).toEqual([text, []]);
  }
  // Seven signs exactly, at the start of the line, with a space before a name.
  for (const text of ["<<<<<<<< HEAD\na\n=======\nb\n>>>>>>> x\n", " <<<<<<< HEAD\na\n=======\nb\n>>>>>>> x\n", "<<<<<<<HEAD\na\n=======\nb\n>>>>>>> x\n", "<<<<<<< HEAD\na\n======= \nb\n>>>>>>> x\n", "<<<<<<< HEAD\na\n========\nb\n>>>>>>> x\n", "<<<<<< HEAD\na\n=======\nb\n>>>>>>> x\n"]) {
    expect([text, findConflicts(text)]).toEqual([text, []]);
  }
});

test("a start that was never finished does not hide the whole conflict after it", () => {
  const text = "<<<<<<< HEAD\nleft over\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> other\n";
  const found = findConflicts(text);
  expect(found.length).toBe(1);
  expect(text.slice(found[0]!.from, found[0]!.to)).toBe("<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> other\n");
  // Nor does one that got as far as its "=======".
  const later = "<<<<<<< HEAD\na\n=======\nb\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> other\n";
  expect(findConflicts(later).map((conflict) => part(later, conflict.current))).toEqual(["ours\n"]);
});

test("a conflict inside the common ancestor's lines is left alone, with the one around it", () => {
  // What git writes when the two branches have more than one common ancestor and those did not merge cleanly.
  const nested = ["<<<<<<< HEAD", "ours", "||||||| merged common ancestors", "<<<<<<< Temporary merge branch 1", "one", "=======", "two", ">>>>>>> Temporary merge branch 2", "=======", "theirs", ">>>>>>> other", ""].join("\n");
  expect(findConflicts(nested)).toEqual([]);
  // The conflict after it is an ordinary one again.
  const text = `${nested}between\n${SIMPLE}`;
  const found = findConflicts(text);
  expect(found.length).toBe(1);
  expect(part(text, found[0]!.incoming)).toBe("theirs\n");
  expect(found[0]!.from).toBe(nested.length + "between\n".length + "before\n".length);
});

test("a line of the text that looks like a separator stays in the side it is in", () => {
  // A Markdown heading underlined with seven "=" in the incoming lines.
  const text = "<<<<<<< HEAD\nours\n=======\nTitle\n=======\nbody\n>>>>>>> other\n";
  const [conflict] = findConflicts(text);
  expect(part(text, conflict!.current)).toBe("ours\n");
  expect(part(text, conflict!.incoming)).toBe("Title\n=======\nbody\n");
});
