// Unsaved text kept across a closed window (ui/src/desktop/code/keeping.ts): a copy that could not
// be sent is tried again, less often each time, and the question before closing says plainly
// which files are kept and which are not.
import { expect, test } from "bun:test";
import { KEEP_RETRY_FIRST_MS, KEEP_RETRY_MAX_MS, keepRetryDelay, unsavedSummary, type NotKept } from "../ui/src/desktop/code/keeping";

test("a failed copy is tried again after a wait that doubles, up to a minute", () => {
  expect(keepRetryDelay(1)).toBe(KEEP_RETRY_FIRST_MS);
  expect(keepRetryDelay(2)).toBe(KEEP_RETRY_FIRST_MS * 2);
  expect(keepRetryDelay(3)).toBe(KEEP_RETRY_FIRST_MS * 4);
  expect(keepRetryDelay(50)).toBe(KEEP_RETRY_MAX_MS);
  expect(keepRetryDelay(10_000)).toBe(KEEP_RETRY_MAX_MS);
  for (let attempt = 1; attempt < 30; attempt++) expect(keepRetryDelay(attempt + 1)).toBeGreaterThanOrEqual(keepRetryDelay(attempt));
});

test("files that are kept are said to come back", () => {
  const text = unsavedSummary(["C:\\p\\a.ts"], new Map());
  expect(text).toContain("a.ts has changes that are not saved");
  expect(text).toContain("come back in their tabs");
});

test("a file whose copy failed is not said to be kept", () => {
  const notKept = new Map<string, NotKept>([["c:\\p\\b.ts", "failed"]]);
  const text = unsavedSummary(["C:\\p\\b.ts"], notKept, (path) => path.toLowerCase());
  expect(text).not.toContain("come back");
  expect(text).toContain("b.ts has changes that could not be kept");
  expect(text).toContain("lost unless you save them");
});

test("a file over 4 MB is said to be too large to keep, apart from the kept ones", () => {
  const notKept = new Map<string, NotKept>([["big.log", "too large"], ["x.ts", "failed"]]);
  const text = unsavedSummary(["a.ts", "c.ts", "big.log", "x.ts"], notKept);
  expect(text).toContain("2 files have changes that are not saved. Those are kept");
  expect(text).toContain("x.ts has changes that could not be kept");
  expect(text).toContain("big.log is too large to keep or to save here (over 4 MB)");
});

test("nothing is said when there are no unsaved files", () => {
  expect(unsavedSummary([], new Map())).toBe("");
});
