// The list of what was used last (ui/src/lib/recent.ts): newest first, nothing twice, never too long.
import { expect, test } from "bun:test";
import { bump, recentFirst } from "../ui/src/lib/recent";

test("the newest is first and nothing is listed twice", () => {
  expect(bump(["a", "b", "c"], "b", 5)).toEqual(["b", "a", "c"]);
  expect(bump([], "a", 5)).toEqual(["a"]);
});

test("the list is cut at its limit", () => {
  expect(bump(["a", "b", "c"], "d", 3)).toEqual(["d", "a", "b"]);
  expect(bump(["a"], "b", 0)).toEqual([]);
});

test("two spellings of one path are one entry when told how to compare", () => {
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  expect(bump(["C:/x/A.ts", "C:/x/b.ts"], "c:/x/a.ts", 5, same)).toEqual(["c:/x/a.ts", "C:/x/b.ts"]);
});

test("recent ones come first in their own order, and one that is gone is left out", () => {
  const all = [{ id: "one" }, { id: "two" }, { id: "three" }];
  const { recent, rest } = recentFirst(all, ["three", "gone", "one"], (item) => item.id);
  expect(recent.map((item) => item.id)).toEqual(["three", "one"]);
  expect(rest.map((item) => item.id)).toEqual(["two"]);
});
