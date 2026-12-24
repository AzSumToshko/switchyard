// Trusting a folder, on the page's side (ui/src/lib/foldertrust.ts): which folder the bar asks
// about, when language servers have to be started or taken down, and the words for each case.
import { expect, test } from "bun:test";
import { GIT_OFF_TEXT as DAEMON_TEXT } from "../src/ide/gitrun";
import { GIT_OFF_TEXT, NOT_TRUSTED_TEXT, askedAbout, stopTrusting, trustChanges, trustMap, untrustedOf, whyTrusted, type FolderTrust } from "../ui/src/lib/foldertrust";

const key = (path: string) => path.split("/").join("\\").replace(/\\+$/, "").toLowerCase();
const A = "C:\\code\\app";
const B = "C:\\code\\lib";
const C = "D:\\downloads\\stranger";
const roots = [{ path: A }, { path: B }, { path: C }];
const map = (...folders: FolderTrust[]) => trustMap(folders, key);

test("only a folder the daemon said is not trusted is asked about", () => {
  const trust = map({ path: A, trusted: true, reason: "project" }, { path: C.toUpperCase(), trusted: false });
  // B has not been answered for yet: nothing is said about it.
  expect(untrustedOf(roots, trust, key)).toEqual([{ path: C }]);
  expect(untrustedOf(roots, {}, key)).toEqual([]);
  // An answer that is not the daemon's list says nothing about any folder.
  expect(trustMap(undefined, key)).toEqual({});
  expect(trustMap([null, { path: A }, { trusted: false }, { path: B, trusted: false }], key)).toEqual({ [key(B)]: { path: B, trusted: false } });
  expect(askedAbout(roots, trust, [], A, key)).toEqual({ path: C });
});

test("the bar asks about the folder of the active file first, and not about one it was hidden for", () => {
  const trust = map({ path: A, trusted: false }, { path: B, trusted: false }, { path: C, trusted: true, reason: "chosen" });
  expect(askedAbout(roots, trust, [], undefined, key)).toEqual({ path: A });
  expect(askedAbout(roots, trust, [], "c:/code/lib/", key)).toEqual({ path: B });
  // "Not now" for the lib: the next one is asked about, and with both hidden there is no bar.
  expect(askedAbout(roots, trust, [key(B)], B, key)).toEqual({ path: A });
  expect(askedAbout(roots, trust, [key(A), key(B)], B, key)).toBeUndefined();
  // A trusted folder is never asked about, hidden or not.
  expect(askedAbout(roots, trust, [], C, key)).toEqual({ path: A });
});

test("servers are started or taken down for the folders whose trust changed, and no others", () => {
  const before = map({ path: A, trusted: false }, { path: B, trusted: true, reason: "chosen" });
  expect(trustChanges(before, map({ path: A, trusted: true, reason: "chosen" }, { path: B, trusted: true, reason: "chosen" }))).toEqual([A]);
  expect(trustChanges(before, map({ path: A, trusted: false }, { path: B, trusted: false }))).toEqual([B]);
  // The reason alone changing is no change, and a folder heard of for the first time is not one either.
  expect(trustChanges(before, map({ path: A, trusted: false }, { path: B, trusted: true, reason: "parent", by: "C:\\code" }, { path: C, trusted: false }))).toEqual([]);
  expect(trustChanges({}, before)).toEqual([]);
});

test("why a folder is trusted is said in words, with the folder the trust comes from", () => {
  expect(whyTrusted({ path: A, trusted: true, reason: "project" })).toBe("It is a project in Switchyard.");
  expect(whyTrusted({ path: `${A}\\web`, trusted: true, reason: "project", by: A })).toBe(`It is inside ${A}, a project in Switchyard.`);
  expect(whyTrusted({ path: A, trusted: true, reason: "chosen" })).toBe("You trusted it.");
  expect(whyTrusted({ path: A, trusted: true, reason: "parent", by: "C:\\code" })).toBe("It is inside C:\\code, which you trusted.");
});

test("a project's trust cannot be ended in the editor, and ending a folder's says what goes with it", () => {
  const project = stopTrusting({ path: A, trusted: true, reason: "project" });
  expect(project.can).toBe(false);
  expect(project.text).toContain("take the project out of Settings");
  const chosen = stopTrusting({ path: A, trusted: true, reason: "chosen" });
  expect(chosen.can).toBe(true);
  expect(chosen.text).not.toContain("also ends");
  const inside = stopTrusting({ path: A, trusted: true, reason: "parent", by: "C:\\code" });
  expect(inside.can).toBe(true);
  expect(inside.text).toContain("This also ends the trust of C:\\code");
});

test("the page and the daemon say the same of source control, and the bar names it among what is off", () => {
  expect(`${GIT_OFF_TEXT}.`).toBe(DAEMON_TEXT);
  expect(NOT_TRUSTED_TEXT).toContain("source control");
  expect(stopTrusting({ path: A, trusted: true, reason: "chosen" }).text).toContain("source control is off");
});
