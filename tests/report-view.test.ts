// What the report views (desktop and phone) work out from a report: which links open, and how
// the places changed and the diff are laid out per file (ui/src/lib/report.ts).
import { expect, test } from "bun:test";
import { canOpenLink, diffByFile, linesOf, placesByFile } from "../ui/src/lib/report";

test("a report's link opens only over https, or on this computer", () => {
  for (const url of ["https://app.example.com/a?b=1", "http://localhost:5173", "http://127.0.0.1:8080/x", "http://[::1]:3000/"]) expect([url, canOpenLink(url)]).toEqual([url, true]);
  for (const url of ["http://example.com", "http://localhost.evil.com", "http://localhost@evil.com/", "file:///C:/Windows/System32/calc.exe", "javascript:alert(1)", "ms-settings:privacy", "C:\\Windows\\System32\\calc.exe", "//example.com", ""]) expect([url, canOpenLink(url)]).toEqual([url, false]);
});

test("the places changed are gathered per file, in order", () => {
  const places = [{ path: "b.ts", start: 4, end: 4 }, { path: "a.ts", start: 1, end: 3 }, { path: "b.ts", start: 9, end: 12 }];
  expect(placesByFile(places).map(([path, list]) => [path, list.map(linesOf)])).toEqual([["b.ts", ["4", "9–12"]], ["a.ts", ["1–3"]]]);
  expect(placesByFile(undefined)).toEqual([]);
});

test("a diff is cut into one piece per file", () => {
  const diff = "diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-x\n+y\ndiff --git a/my file.txt b/my file.txt\n@@ -0,0 +1 @@\n+z\n";
  const files = diffByFile(diff);
  expect([...files.keys()]).toEqual(["src/a.ts", "my file.txt"]);
  expect(files.get("src/a.ts")).toContain("+y");
  expect(files.get("src/a.ts")).not.toContain("+z");
  expect(diffByFile("").size).toBe(0);
});
