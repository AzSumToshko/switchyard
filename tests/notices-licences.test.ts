// The list of other people's software (tools/notices.ts) refuses a piece whose licence is unknown
// or cannot be carried in a GPL-3.0-or-later program, and the phone's page (which is the Android
// app) says under which licence it comes and where its source is.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chooseLicence, licenceProblems } from "../tools/notices";

const piece = (declared: string) => ({ name: "pkg", version: "1.0.0", chosen: chooseLicence(declared) });

test("permissive and GPL-compatible licences pass", () => {
  for (const declared of ["MIT", "(MIT OR Apache-2.0) AND Unicode-3.0", "ISC", "BSD-3-Clause", "MPL-2.0", "LGPL-2.1-or-later", "GPL-3.0-or-later", "Apache-2.0 WITH LLVM-exception", "MIT/Apache-2.0"]) expect([declared, licenceProblems([piece(declared)])]).toEqual([declared, []]);
});

test("an unknown, missing or GPL-incompatible licence fails", () => {
  expect(licenceProblems([piece("UNKNOWN")])).toEqual(["pkg 1.0.0: no licence is declared"]);
  for (const declared of ["GPL-2.0-only", "CDDL-1.0", "SSPL-1.0", "CC-BY-NC-4.0", "UNLICENSED", "SEE LICENSE IN LICENSE.txt"]) expect(licenceProblems([piece(declared)]).length, declared).toBeGreaterThan(0);
  // When a compatible choice is offered, it is the one taken.
  expect(licenceProblems([piece("GPL-2.0-only OR MIT")])).toEqual([]);
});

test("the phone's page has an open-source licences page pointing to the releases with their source", () => {
  const settings = readFileSync(join(import.meta.dir, "..", "ui", "src", "phone", "Settings.tsx"), "utf8");
  expect(settings).toContain('"Open-source licences"');
  expect(settings).toContain("GNU General Public License, version 3");
  expect(settings).toContain("THIRD-PARTY-NOTICES.txt");
  // The old releases address is sent to this repository by GitHub, so either is right.
  expect(settings).toMatch(/RELEASES_URL = "https:\/\/github\.com\/AzSumToshko\/switchyard(-releases)?\/releases"/);
  expect(readFileSync(join(import.meta.dir, "..", "SOURCE.md"), "utf8")).toContain("https://github.com/AzSumToshko/switchyard/releases");
});
