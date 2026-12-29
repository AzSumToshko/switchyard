// Writes THIRD-PARTY-NOTICES.txt: every piece of someone else's work that ships inside Switchyard,
// with the licence it is used under and that licence's text. The installer carries the file and
// Settings, Updates opens it.
//
// What is listed is what the builds actually take in, not everything installed:
//   - npm packages: the ones the daemon's executable and the interface's pages are bundled from
//     (Bun's own record of the files each build read), and the packages whose grammar files the
//     editor ships (ui/build.ts, GRAMMAR_PACKAGES);
//   - Rust crates: what the desktop app links on Windows, from `cargo metadata` (app/Cargo.lock),
//     with the licence files found in each crate's own folder in the cargo registry;
//   - the Bun runtime inside the daemon's executable, and the pieces kept in this repository
//     (ui/NOTICE.md, Zed's themes and icons, two grammars, the voice service's speaker check).
//
// Where a package may be used under one of several licences, one is chosen (MIT where offered)
// and only its text is given. Identical texts are printed once.
//
// Usage: bun tools/notices.ts           writes THIRD-PARTY-NOTICES.txt
//        bun tools/notices.ts --check   fails when the file differs from what the lock files give
// Needs `bun install` and cargo (it reads app/Cargo.lock; cargo downloads the crates' sources).
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { GRAMMAR_PACKAGES, pageEntrypoints } from "../ui/build";
import { DAEMON_ENTRIES, noDevtools } from "./lib/daemon-bundle";

const root = join(import.meta.dir, "..");
const OUT = join(root, "THIRD-PARTY-NOTICES.txt");

interface Piece {
  /** What it is called, and its version where it has one. */
  name: string;
  version: string;
  /** The licence as the package declares it, and the licence or licences it is used under here. */
  declared: string;
  chosen: string[];
  /** Licence texts, already cleaned up (see clean). */
  texts: string[];
  /** Where in Switchyard it ends up, and anything else a reader should know. */
  where: string;
  note?: string;
}

// ---- licence expressions ----------------------------------------------------------------------

/** The order in which a licence is picked when a package offers several: the shortest duties first. */
const PREFERENCE = ["MIT", "Apache-2.0", "ISC", "BSD-3-Clause", "BSD-2-Clause", "Zlib", "0BSD", "MIT-0", "CC0-1.0", "Unlicense", "Unicode-3.0", "BSL-1.0", "CDLA-Permissive-2.0", "MPL-2.0"];
const rank = (id: string) => (PREFERENCE.includes(id) ? PREFERENCE.indexOf(id) + 1 : 50);

/**
 * The licences under which a piece may be carried in Switchyard, which is GPL-3.0-or-later: the
 * permissive ones, the weak copyleft ones whose terms allow it (MPL-2.0, the LGPLs), and the GPLs
 * that become GPL-3.0 together with it. Any other (GPL-2.0-only, the CDDL, a licence that forbids
 * commercial use, one not named at all) stops the build until a person has looked at it.
 */
const GPL3_COMPATIBLE = new Set([
  "MIT", "MIT-0", "Apache-2.0", "Apache-2.0 WITH LLVM-exception", "ISC", "BSD-2-Clause", "BSD-3-Clause", "Zlib", "0BSD", "CC0-1.0", "Unlicense",
  "Unicode-3.0", "Unicode-DFS-2016", "BSL-1.0", "BlueOak-1.0.0", "Python-2.0", "CDLA-Permissive-2.0", "MPL-2.0",
  "LGPL-2.1", "LGPL-2.1-only", "LGPL-2.1-or-later", "LGPL-3.0", "LGPL-3.0-only", "LGPL-3.0-or-later",
  "GPL-2.0-or-later", "GPL-3.0", "GPL-3.0-only", "GPL-3.0-or-later",
]);

/** What stops a piece from being carried: a licence that is not known, or not compatible with GPL-3.0-or-later. Empty when nothing does. */
export function licenceProblems(pieces: { name: string; version: string; chosen: string[] }[]): string[] {
  return pieces.flatMap((piece) => piece.chosen.filter((id) => !GPL3_COMPATIBLE.has(id)).map((id) => `${piece.version ? `${piece.name} ${piece.version}` : piece.name}: ${id === "UNKNOWN" || !id ? "no licence is declared" : `${id} is not known to be compatible with GPL-3.0-or-later`}`));
}

/**
 * The licences a package is used under, from an SPDX expression such as "(MIT OR Apache-2.0) AND
 * Unicode-3.0". Older packages write "MIT/Apache-2.0"; that is read as OR.
 */
export function chooseLicence(expression: string): string[] {
  const tokens = expression.replace(/\s*\/\s*/g, " OR ").replace(/([()])/g, " $1 ").split(/\s+/).filter(Boolean);
  let at = 0;
  // Each alternative is a set of licences that all apply together.
  const parseOr = (): string[][] => {
    let options = parseAnd();
    while (tokens[at]?.toUpperCase() === "OR") { at++; options = options.concat(parseAnd()); }
    return options;
  };
  const parseAnd = (): string[][] => {
    let options = parseAtom();
    while (tokens[at]?.toUpperCase() === "AND") {
      at++;
      const right = parseAtom();
      options = options.flatMap((left) => right.map((r) => [...new Set([...left, ...r])]));
    }
    return options;
  };
  const parseAtom = (): string[][] => {
    const token = tokens[at++];
    if (token === "(") { const inner = parseOr(); at++; return inner; }
    let id = token ?? "UNKNOWN";
    // "X WITH exception" keeps the exception's name, it changes what the licence allows.
    if (tokens[at]?.toUpperCase() === "WITH") { id = `${id} WITH ${tokens[at + 1]}`; at += 2; }
    return [[id]];
  };
  const options = parseOr();
  const cost = (set: string[]) => set.reduce((sum, id) => sum + rank(id), 0);
  return [...options].sort((a, b) => cost(a) - cost(b))[0]!.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

/** Which licences a text is, read from its wording. */
function classify(text: string): Set<string> {
  const ids = new Set<string>();
  const t = text.replace(/\s+/g, " ");
  if (/Apache License,? Version 2\.0/i.test(t)) ids.add("Apache-2.0");
  if (/Permission is hereby granted, free of charge/i.test(t)) ids.add(/above copyright notice and this permission notice shall be included/i.test(t) ? "MIT" : "MIT-0");
  if (/Redistribution and use in source and binary forms/i.test(t)) ids.add(/Neither the name|endorse or promote/i.test(t) ? "BSD-3-Clause" : "BSD-2-Clause");
  if (/This is free and unencumbered software released into the public domain/i.test(t)) ids.add("Unlicense");
  if (/Permission to use, copy, modify, and\/or distribute this software for any purpose with or without fee is hereby granted/i.test(t)) ids.add(/provided that the above copyright notice/i.test(t) ? "ISC" : "0BSD");
  if (/Mozilla Public License,? (?:v\. |version )?2\.0/i.test(t)) ids.add("MPL-2.0");
  if (/UNICODE LICENSE V3|Unicode, Inc\.|UNICODE, INC\. LICENSE AGREEMENT/i.test(t)) ids.add("Unicode-3.0");
  if (/This software is provided 'as-is'/i.test(t)) ids.add("Zlib");
  if (/Community Data License Agreement/i.test(t)) ids.add("CDLA-Permissive-2.0");
  if (/CC0 1\.0 Universal|Creative Commons Legal Code/i.test(t)) ids.add("CC0-1.0");
  if (/Boost Software License/i.test(t)) ids.add("BSL-1.0");
  // Other licences name the GPL in passing (MPL-2.0 does), so only a text that starts as one counts.
  const head = t.slice(0, 200);
  if (/GNU (?:LESSER|LIBRARY) GENERAL PUBLIC LICENSE/i.test(head)) ids.add("LGPL");
  else if (/GNU GENERAL PUBLIC LICENSE/i.test(head)) ids.add("GPL");
  return ids;
}

/** Line ends, trailing spaces and blank lines at either end do not make two texts different. */
function clean(text: string): string {
  return text.replace(/^﻿/, "").replace(/\r\n?/g, "\n").split("\n").map((line) => line.replace(/\s+$/, "")).join("\n").replace(/^\n+|\n+$/g, "");
}

const read = (path: string) => clean(readFileSync(path, "utf8"));

const MIT_BODY = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

/** The MIT licence with a package's own copyright line, for a package that names MIT but ships no text. */
const mitText = (holders: string) => `MIT License\n\nCopyright (c) ${holders}\n\n${MIT_BODY}`;

/** The same for the BSD 3-clause licence. */
const bsd3Text = (holders: string) => `BSD 3-Clause License

Copyright (c) ${holders}

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

3. Neither the name of the copyright holder nor the names of its
   contributors may be used to endorse or promote products derived from
   this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.`;

/** Files in a package's folder that hold its licence or notices. */
function licenceFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => /^(?:un)?licen[cs]e|^copying|^notice|^copyright/i.test(name) && statSync(join(dir, name)).isFile())
    .sort()
    .map((name) => join(dir, name));
}

/**
 * Picks the texts that go with the licences chosen. A text of a licence not chosen (the Apache
 * file of a crate used under MIT) is left out; a NOTICE file goes along with Apache-2.0, which
 * asks for it. A licence with no text in the package gets the standard one where there is one.
 */
function textsFor(files: string[], chosen: string[], holders: string, standard: Map<string, string>): { texts: string[]; missing: string[] } {
  const texts: string[] = [];
  const covered = new Set<string>();
  const unknown: string[] = [];
  for (const file of files) {
    const text = read(file);
    if (!text) continue;
    if (/^notice/i.test(file.split(/[\\/]/).pop()!)) {
      if (chosen.includes("Apache-2.0")) texts.push(text);
      continue;
    }
    const ids = classify(text);
    if (ids.size === 0) { unknown.push(text); continue; }
    const wanted = [...ids].filter((id) => chosen.includes(id));
    if (wanted.length) { texts.push(text); for (const id of wanted) covered.add(id); }
  }
  const missing: string[] = [];
  for (const id of chosen) {
    if (covered.has(id)) continue;
    if (unknown.length) { texts.push(...unknown.splice(0)); continue; }
    if (id === "MIT") texts.push(mitText(holders));
    else if (id === "BSD-3-Clause") texts.push(bsd3Text(holders));
    else if (standard.has(id)) texts.push(standard.get(id)!);
    else missing.push(id);
  }
  return { texts: [...new Set(texts)], missing };
}

// ---- npm packages ---------------------------------------------------------------------------

/** The folder of the package a bundled file belongs to (the last node_modules/<name> in its path). */
function packageDir(file: string): string | null {
  const path = file.replace(/\\/g, "/");
  const match = path.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//);
  return match ? match[1]! : null;
}

async function bundledPackageDirs(): Promise<Map<string, Set<string>>> {
  const dirs = new Map<string, Set<string>>();
  const add = (dir: string, where: string) => {
    const real = realpathSync(join(root, dir)).replace(/\\/g, "/");
    if (!dirs.has(real)) dirs.set(real, new Set());
    dirs.get(real)!.add(where);
  };
  const collect = async (where: string, config: Parameters<typeof Bun.build>[0]) => {
    const result = await Bun.build({ ...config, metafile: true } as Parameters<typeof Bun.build>[0]);
    if (!result.success) {
      for (const log of result.logs) console.error(log);
      throw new Error(`Could not read what goes into the ${where}.`);
    }
    const inputs = (result as unknown as { metafile: { inputs: Record<string, unknown> } }).metafile.inputs;
    for (const file of Object.keys(inputs)) {
      const dir = packageDir(file);
      if (dir) add(dir, where);
    }
  };
  // The same settings as tools/build-daemon.ts and ui/build.ts, without writing anything.
  await collect("daemon", { entrypoints: DAEMON_ENTRIES, target: "bun", minify: true, plugins: [noDevtools] });
  const pages = pageEntrypoints();
  await collect("interface", { entrypoints: [...pages.desktop, pages.phone], target: "browser", minify: true, define: { "process.env.NODE_ENV": JSON.stringify("production") } });
  for (const pkg of new Set(["web-tree-sitter", ...Object.values(GRAMMAR_PACKAGES)])) {
    const dir = [join("ui", "node_modules", pkg), join("node_modules", pkg)].find((candidate) => existsSync(join(root, candidate)));
    if (!dir) throw new Error(`${pkg} is not installed. Run bun install.`);
    add(dir, "editor");
  }
  return dirs;
}

function declaredLicence(pkg: Record<string, unknown>): string {
  const licence = pkg.license ?? pkg.licence;
  if (typeof licence === "string") return licence;
  if (licence && typeof licence === "object" && typeof (licence as { type?: unknown }).type === "string") return (licence as { type: string }).type;
  if (Array.isArray(pkg.licenses)) return pkg.licenses.map((l: { type?: string }) => l.type ?? "UNKNOWN").join(" OR ");
  return "UNKNOWN";
}

function person(value: unknown): string {
  if (typeof value === "string") return value.replace(/\s*[<(].*$/, "").trim();
  if (value && typeof value === "object" && typeof (value as { name?: unknown }).name === "string") return (value as { name: string }).name;
  return "";
}

function npmPieces(dirs: Map<string, Set<string>>, standard: Map<string, string>): Piece[] {
  const pieces = new Map<string, Piece>();
  for (const [dir, where] of dirs) {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Record<string, unknown>;
    const name = String(pkg.name), version = String(pkg.version);
    const key = `${name}@${version}`;
    const declared = declaredLicence(pkg);
    const chosen = chooseLicence(declared);
    const holders = person(pkg.author) || `the authors of ${name}`;
    const { texts, missing } = textsFor(licenceFiles(dir), chosen, holders, standard);
    const notes = [];
    if (chosen.includes("MPL-2.0")) notes.push(`Used unchanged. Its source form is at https://www.npmjs.com/package/${name}/v/${version}${typeof pkg.repository === "object" && pkg.repository && "url" in pkg.repository ? ` and ${String((pkg.repository as { url: string }).url).replace(/^git\+/, "")}` : ""}.`);
    if (missing.length) notes.push(`The package carries no text of ${missing.join(", ")}; see https://spdx.org/licenses/.`);
    const previous = pieces.get(key);
    const places = [...where].sort();
    if (previous) { previous.where = [...new Set([...previous.where.split(", "), ...places])].sort().join(", "); continue; }
    pieces.set(key, { name, version, declared, chosen, texts, where: places.join(", "), note: notes.join(" ") || undefined });
  }
  return [...pieces.values()];
}

// ---- Rust crates ----------------------------------------------------------------------------

interface CargoPackage { id: string; name: string; version: string; license: string | null; license_file: string | null; manifest_path: string; authors: string[] }
interface CargoNode { id: string; deps: { pkg: string; dep_kinds: { kind: string | null }[] }[] }

function cargoMetadata(): { packages: CargoPackage[]; resolve: { root: string; nodes: CargoNode[] } } {
  const run = Bun.spawnSync(["cargo", "metadata", "--format-version", "1", "--locked", "--filter-platform", "x86_64-pc-windows-msvc"], { cwd: join(root, "app"), stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`cargo metadata failed:\n${run.stderr.toString()}`);
  return JSON.parse(run.stdout.toString());
}

/** The crates the app links on Windows: the normal dependencies of the app, and theirs, not the tools that build it. */
function linkedCrates(): CargoPackage[] {
  const meta = cargoMetadata();
  const nodes = new Map(meta.resolve.nodes.map((node) => [node.id, node]));
  const seen = new Set<string>();
  const stack = [meta.resolve.root];
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const dep of nodes.get(id)?.deps ?? []) if (dep.dep_kinds.some((kind) => kind.kind === null)) stack.push(dep.pkg);
  }
  seen.delete(meta.resolve.root);
  return meta.packages.filter((pkg) => seen.has(pkg.id));
}

function cratePieces(crates: CargoPackage[], standard: Map<string, string>): Piece[] {
  return crates.map((crate) => {
    const dir = dirname(crate.manifest_path);
    const declared = crate.license ?? "UNKNOWN";
    const chosen = chooseLicence(declared);
    const files = licenceFiles(dir);
    if (crate.license_file) files.push(join(dir, crate.license_file));
    const holders = crate.authors.map(person).filter(Boolean).join(", ") || `the authors of ${crate.name}`;
    const { texts, missing } = textsFor([...new Set(files)], chosen, holders, standard);
    const notes = [];
    if (chosen.includes("MPL-2.0")) notes.push(`Used unchanged. Its source form is at https://crates.io/crates/${crate.name}/${crate.version}.`);
    if (missing.length) notes.push(`The crate carries no text of ${missing.join(", ")}; see https://spdx.org/licenses/.`);
    return { name: crate.name, version: crate.version, declared, chosen, texts, where: "desktop app", note: notes.join(" ") || undefined };
  });
}

/**
 * The standard text of a licence that carries no copyright line (Apache-2.0 and the like), for a
 * package that names it but has no copy: the text most packages here carry, so it is the same
 * wherever this runs.
 */
function standardTexts(dirs: string[]): Map<string, string> {
  const counts = new Map<string, Map<string, number>>();
  for (const dir of dirs) {
    for (const file of licenceFiles(dir)) {
      if (/^notice/i.test(file.split(/[\\/]/).pop()!)) continue;
      const text = read(file);
      const ids = classify(text);
      if (ids.size !== 1) continue;
      const id = [...ids][0]!;
      if (!["Apache-2.0", "MPL-2.0", "BSL-1.0", "CC0-1.0", "Unlicense"].includes(id)) continue;
      const byText = counts.get(id) ?? new Map<string, number>();
      byText.set(text, (byText.get(text) ?? 0) + 1);
      counts.set(id, byText);
    }
  }
  const standard = new Map<string, string>();
  for (const [id, byText] of counts) standard.set(id, [...byText].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0]);
  return standard;
}

// ---- what is kept in this repository and the runtime ---------------------------------------

function bunVersion(): string {
  const workflow = readFileSync(join(root, ".github", "workflows", "release.yml"), "utf8");
  const version = workflow.match(/bun-version:\s*"?([\d.]+)/)?.[1];
  if (!version) throw new Error("The release workflow does not say which Bun it builds with (bun-version).");
  return version;
}

function localPieces(standard: Map<string, string>): Piece[] {
  const kit = readFileSync(join(root, "ui", "NOTICE.md"), "utf8").match(/```\n([\s\S]*?)```/)?.[1];
  if (!kit) throw new Error("ui/NOTICE.md no longer has the licence text of the interface kit pieces in a ``` block.");
  const voice = read(join(root, "voice", "NOTICE.md")).split("\n## Speaker model")[0]!.replace(/^# .*\n+/, "");
  const theme = (name: string, folder: string): Piece => ({ name: `Zed theme: ${name}`, version: "", declared: "MIT", chosen: ["MIT"], texts: [read(join(root, "ui", "zed", "themes", folder, "LICENSE"))], where: "editor (ui/zed/themes)" });
  return [
    {
      name: "Interface pieces from affectUI, Arc UI and bencho", version: "", declared: "MIT", chosen: ["MIT"], texts: [clean(kit)], where: "interface (ui/NOTICE.md lists each)",
      note: "Ported and rewritten for Switchyard; ui/NOTICE.md in the source says which file comes from which.",
    },
    {
      name: "Zed: language settings, queries, key bindings, default settings, fuzzy matcher", version: JSON.parse(readFileSync(join(root, "ui", "zed", "VERSION.json"), "utf8")).zed ?? "", declared: "GPL-3.0-or-later", chosen: ["GPL-3.0-or-later"], texts: [], where: "editor (ui/zed)",
      note: "Copyright Zed Industries. Under the same licence as Switchyard, whose text is in LICENSE.txt; NOTICE-zed.md lists the parts.",
    },
    theme("One", "one"), theme("Ayu", "ayu"), theme("Gruvbox", "gruvbox"),
    { name: "Zed file icons (Lucide and others)", version: "", declared: "see text", chosen: ["ISC", "MIT"], texts: [read(join(root, "ui", "zed", "icons", "LICENSES"))], where: "editor (ui/zed/icons)" },
    {
      name: "tree-sitter-markdown and tree-sitter-markdown-inline grammars", version: "0.5.4", declared: "MIT", chosen: ["MIT"], texts: [mitText("2021 Matthias Deiml")], where: "editor (ui/zed/grammars)",
      note: "Release files of github.com/tree-sitter-grammars/tree-sitter-markdown, used unchanged.",
    },
    {
      name: "Open Ultron speaker check (voice/speaker_id.py)", version: "", declared: "Apache-2.0", chosen: ["Apache-2.0"], texts: [read(join(root, "voice", "LICENSE-openultron.txt")), voice], where: "voice service",
      note: "Changed for Switchyard. The voice service's Python packages are installed from PyPI on the computer that turns voice on (voice/uv.lock); they are not part of the installer.",
    },
  ].map((piece) => ({ ...piece, texts: piece.texts.length || piece.chosen.includes("GPL-3.0-or-later") ? piece.texts : [standard.get(piece.chosen[0]!) ?? ""] }));
}

function bunSection(): string {
  const version = bunVersion();
  return `The daemon's executable (switchyardd.exe) is made with Bun ${version} (https://bun.sh), whose
runtime is part of the executable. Bun itself is under the MIT licence; its full list of
licences is at https://github.com/oven-sh/bun/blob/bun-v${version}/LICENSE.md.

Bun links JavaScriptCore and parts of WebKit, which are under the GNU Lesser General Public
License, version 2 (and 2.1). Bun's changed WebKit is published at
https://github.com/oven-sh/webkit, and Bun's LICENSE.md says how to build Bun again with a
changed copy of it. Because the whole of Switchyard's source is available (SOURCE.md), the
daemon can be rebuilt with such a Bun: bun tools/build-daemon.ts. Bun also links, among others,
BoringSSL (OpenSSL and ISC licences), lol-html (BSD-3-Clause), simdutf, uSockets and
uWebSockets (Apache-2.0), tinycc (LGPL-2.1), libbase64 (BSD-2-Clause), highway (Apache-2.0) and
ICU data (Unicode licence); their notices are in Bun's LICENSE.md and source.

The source of the Bun version used, and of its LGPL parts, is given on request together with
Switchyard's (SOURCE.md).`;
}

// ---- the file -------------------------------------------------------------------------------

const RULE = "=".repeat(78);

export async function render(): Promise<string> {
  const crates = linkedCrates();
  const npmDirs = await bundledPackageDirs();
  const standard = standardTexts([...crates.map((crate) => dirname(crate.manifest_path)), ...npmDirs.keys()].sort());
  const npm = npmPieces(npmDirs, standard).sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  const rust = cratePieces(crates, standard).sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  const local = localPieces(standard);
  // A licence that is unknown, or that GPL-3.0 cannot carry, fails the file: it is not written, and the check fails.
  const problems = licenceProblems([...npm, ...rust, ...local]);
  if (problems.length) throw new Error(`These pieces may not be carried as they are:\n  ${problems.join("\n  ")}\nLook at each, then allow its licence in tools/notices.ts (GPL3_COMPATIBLE) or remove it.`);

  // Each different text gets a number, in the order it is first needed.
  const numbers = new Map<string, number>();
  const users = new Map<string, string[]>();
  const refs = (piece: Piece) => piece.texts.filter(Boolean).map((text) => {
    if (!numbers.has(text)) { numbers.set(text, numbers.size + 1); users.set(text, []); }
    users.get(text)!.push(piece.version ? `${piece.name} ${piece.version}` : piece.name);
    return `[${numbers.get(text)}]`;
  }).join(" ");
  const line = (piece: Piece) => {
    const head = `${piece.version ? `${piece.name} ${piece.version}` : piece.name}`;
    const licence = piece.chosen.join(" AND ") + (piece.declared !== piece.chosen.join(" AND ") && piece.declared !== "see text" ? ` (offered as: ${piece.declared})` : "");
    const texts = refs(piece);
    return [`${head}`, `    licence: ${licence}${texts ? `; text ${texts}` : ""}`, `    in: ${piece.where}`, ...(piece.note ? [`    ${piece.note}`] : [])].join("\n");
  };

  const sections = [
    `THIRD-PARTY SOFTWARE IN SWITCHYARD

Switchyard is free software under the GNU General Public License, version 3 or later
(LICENSE.txt). It is built from, and carries, the work of others. Each piece is listed below
with the licence it is used under here; the licence texts follow at the end, each printed once
and numbered. Where a piece may be used under one of several licences, the one chosen is named
and only its text is given.

How to get the source of this version of Switchyard: SOURCE.md.

This file is made by tools/notices.ts from bun.lock and app/Cargo.lock; it is not edited by hand.

Contents
  1. The Bun runtime
  2. Parts kept in Switchyard's own source
  3. npm packages (${npm.length})
  4. Rust crates in the desktop app (${rust.length})
  5. Licence texts`,
    `${RULE}\n1. THE BUN RUNTIME\n${RULE}\n\n${bunSection()}`,
    `${RULE}\n2. PARTS KEPT IN SWITCHYARD'S OWN SOURCE\n${RULE}\n\n${local.map(line).join("\n\n")}`,
    `${RULE}\n3. NPM PACKAGES\n${RULE}\n\n"daemon" is switchyardd.exe, "interface" the app's windows and the phone's page, "editor" the\ngrammar files the editor loads.\n\n${npm.map(line).join("\n\n")}`,
    `${RULE}\n4. RUST CRATES IN THE DESKTOP APP\n${RULE}\n\n${rust.map(line).join("\n\n")}`,
    `${RULE}\n5. LICENCE TEXTS\n${RULE}\n\n${[...numbers].map(([text, number]) => `----- [${number}] -----\nUsed by: ${users.get(text)!.join(", ")}\n\n${text}`).join("\n\n")}`,
  ];
  return `${sections.join("\n\n\n")}\n`;
}

if (import.meta.main) {
  const text = await render();
  if (process.argv.includes("--check")) {
    const current = existsSync(OUT) ? readFileSync(OUT, "utf8").replace(/\r\n/g, "\n") : "";
    if (current !== text) {
      console.error(`${relative(root, OUT)} is out of date with the lock files. Run: bun tools/notices.ts`);
      process.exit(1);
    }
    console.log(`${relative(root, OUT)} is up to date.`);
  } else {
    writeFileSync(OUT, text);
    console.log(`${relative(root, OUT)} (${Math.round(text.length / 1024)} KB, ${text.split("\n").length} lines)`);
  }
}
