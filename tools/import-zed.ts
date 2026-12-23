// Copies what Switchyard reuses from Zed's source into ui/zed.
//   bun tools/import-zed.ts <path to a checkout of github.com/zed-industries/zed>
//
// Zed's editor is written for its own interface toolkit and cannot run in ours. What does carry
// over is data and small algorithms: the language definitions (tree-sitter queries and each
// language's settings), the themes, the file icons, the key bindings and the default settings.
// They are copied as they are, each with its licence, so a later Zed can be imported by running
// this again and reading the diff. ui/zed/NOTICE.md says what is under which licence.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const zed = process.argv[2];
if (!zed || !existsSync(join(zed, "crates", "grammars", "src"))) {
  console.error("Usage: bun tools/import-zed.ts <path to a Zed checkout>");
  process.exit(1);
}
const out = join(import.meta.dir, "..", "ui", "zed");

/**
 * The languages taken, and the grammar each one is parsed with. A grammar is a WebAssembly file
 * from the npm package named in ui/package.json (ui/build.ts copies it), or one of the two kept
 * in ui/zed/grammars. Zed has more languages than these; a language is only useful here once
 * there is a grammar file for it.
 */
const LANGUAGES: Record<string, { from: string; wasm: string }> = {
  bash: { from: "crates/grammars/src/bash", wasm: "tree-sitter-bash" },
  c: { from: "crates/grammars/src/c", wasm: "tree-sitter-c" },
  cpp: { from: "crates/grammars/src/cpp", wasm: "tree-sitter-cpp" },
  css: { from: "crates/grammars/src/css", wasm: "tree-sitter-css" },
  go: { from: "crates/grammars/src/go", wasm: "tree-sitter-go" },
  html: { from: "extensions/html/languages/html", wasm: "tree-sitter-html" },
  javascript: { from: "crates/grammars/src/javascript", wasm: "tree-sitter-javascript" },
  jsdoc: { from: "crates/grammars/src/jsdoc", wasm: "tree-sitter-jsdoc" },
  json: { from: "crates/grammars/src/json", wasm: "tree-sitter-json" },
  jsonc: { from: "crates/grammars/src/jsonc", wasm: "tree-sitter-json" },
  markdown: { from: "crates/grammars/src/markdown", wasm: "tree-sitter-markdown" },
  "markdown-inline": { from: "crates/grammars/src/markdown-inline", wasm: "tree-sitter-markdown_inline" },
  python: { from: "crates/grammars/src/python", wasm: "tree-sitter-python" },
  regex: { from: "crates/grammars/src/regex", wasm: "tree-sitter-regex" },
  rust: { from: "crates/grammars/src/rust", wasm: "tree-sitter-rust" },
  tsx: { from: "crates/grammars/src/tsx", wasm: "tree-sitter-tsx" },
  typescript: { from: "crates/grammars/src/typescript", wasm: "tree-sitter-typescript" },
  yaml: { from: "crates/grammars/src/yaml", wasm: "tree-sitter-yaml" },
};
/** The query files the editor reads. Zed has more (debugger, runnables, text objects); they are copied when something uses them. */
const QUERIES = ["highlights", "injections", "outline", "brackets", "indents"];

const fresh = (dir: string) => {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
};
const text = (path: string) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");
/** JSON with comments and trailing commas, as Zed writes its settings and key bindings. */
function jsonc(source: string): unknown {
  let result = "";
  let inString = false;
  for (let i = 0; i < source.length; i++) {
    const char = source[i]!;
    if (inString) {
      result += char;
      if (char === "\\") result += source[++i] ?? "";
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
      result += char;
    } else if (char === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") i++;
      result += "\n";
    } else if (char === "/" && source[i + 1] === "*") {
      i = source.indexOf("*/", i + 2) + 1;
    } else result += char;
  }
  return JSON.parse(result.replace(/,(\s*[}\]])/g, "$1"));
}

// ---- languages ----
fresh(join(out, "languages"));
const manifest: string[] = [];
const entries: string[] = [];
for (const [id, { from, wasm }] of Object.entries(LANGUAGES)) {
  const source = join(zed, from);
  const target = join(out, "languages", id);
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "config.toml"), text(join(source, "config.toml")));
  const name = id.replace(/\W/g, "_");
  manifest.push(`import ${name}_config from "./languages/${id}/config.toml";`);
  const queries: string[] = [];
  for (const query of QUERIES) {
    if (!existsSync(join(source, `${query}.scm`))) continue;
    writeFileSync(join(target, `${query}.scm`), text(join(source, `${query}.scm`)));
    manifest.push(`import ${name}_${query} from "./languages/${id}/${query}.scm" with { type: "text" };`);
    queries.push(`${query}: ${name}_${query}`);
  }
  entries.push(`  ${JSON.stringify(id)}: { config: ${name}_config as LanguageConfig, wasm: ${JSON.stringify(wasm)}, queries: { ${queries.join(", ")} } },`);
}

// ---- themes ----
fresh(join(out, "themes"));
const themes: string[] = [];
for (const family of readdirSync(join(zed, "assets", "themes"), { withFileTypes: true })) {
  if (!family.isDirectory()) continue;
  cpSync(join(zed, "assets", "themes", family.name), join(out, "themes", family.name), { recursive: true });
  manifest.push(`import theme_${family.name} from "./themes/${family.name}/${family.name}.json";`);
  themes.push(`theme_${family.name} as unknown as ThemeFamily`);
}

// ---- file icons: the pictures, and which file gets which ----
fresh(join(out, "icons"));
cpSync(join(zed, "assets", "icons", "file_icons"), join(out, "icons", "file_icons"), { recursive: true });
cpSync(join(zed, "assets", "icons", "LICENSES"), join(out, "icons", "LICENSES"));
const iconSource = text(join(zed, "crates", "theme", "src", "icon_theme.rs"));
/** Reads one of the Rust tables `const NAME: &[(&str, &[&str])] = &[ ("key", &["a", "b"]), ... ];` as key -> values. */
function table(name: string): Record<string, string[]> {
  const body = iconSource.slice(iconSource.indexOf(`const ${name}:`)).split("\n];")[0]!;
  const result: Record<string, string[]> = {};
  for (const row of body.matchAll(/\(\s*"([^"]+)",\s*&\[([^\]]*)\]\s*,?\s*\)/g)) result[row[1]!] = [...row[2]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
  return result;
}
const invert = (byKey: Record<string, string[]>) => Object.fromEntries(Object.entries(byKey).flatMap(([key, values]) => values.map((value) => [value, key])));
const iconFiles = Object.fromEntries([...iconSource.slice(iconSource.indexOf("const FILE_ICONS:")).split("\n];")[0]!.matchAll(/\("([^"]+)",\s*"icons\/file_icons\/([^"]+)\.svg"\)/g)].map((m) => [m[1]!, m[2]!]));
writeFileSync(join(out, "icons", "file-types.json"), `${JSON.stringify({ stems: invert(table("FILE_STEMS_BY_ICON_KEY")), suffixes: invert(table("FILE_SUFFIXES_BY_ICON_KEY")), icons: iconFiles }, null, 1)}\n`);
manifest.push(`import fileTypes from "./icons/file-types.json";`);

// ---- key bindings and default settings (comments removed, so the bundler can read them) ----
fresh(join(out, "keymaps"));
writeFileSync(join(out, "keymaps", "default-windows.json"), `${JSON.stringify(jsonc(text(join(zed, "assets", "keymaps", "default-windows.json"))), null, 1)}\n`);
manifest.push(`import keymapWindows from "./keymaps/default-windows.json";`);
fresh(join(out, "settings"));
writeFileSync(join(out, "settings", "default.jsonc"), text(join(zed, "assets", "settings", "default.json")));

cpSync(join(zed, "LICENSE-GPL"), join(out, "LICENSE-GPL"));
const head = Bun.spawnSync(["git", "-C", zed, "describe", "--tags", "--always"], { stdout: "pipe" }).stdout.toString().trim();
const commit = Bun.spawnSync(["git", "-C", zed, "rev-parse", "HEAD"], { stdout: "pipe" }).stdout.toString().trim();
writeFileSync(join(out, "VERSION.json"), `${JSON.stringify({ zed: head, commit }, null, 1)}\n`);

writeFileSync(join(out, "index.ts"), `// Written by tools/import-zed.ts from Zed ${head}. Do not edit: run the tool again.
// What Switchyard reuses from Zed, as the bundler takes it in. See NOTICE.md for the licences.
import type { KeymapSection, LanguageConfig, ThemeFamily } from "./types";
${manifest.join("\n")}

export const ZED_VERSION = ${JSON.stringify(head)};

/** The languages that come with Switchyard: Zed's settings and queries for each, and the grammar file it is parsed with. */
export const LANGUAGES: Record<string, { config: LanguageConfig; wasm: string; queries: Partial<Record<${QUERIES.map((q) => JSON.stringify(q)).join(" | ")}, string>> }> = {
${entries.join("\n")}
};

export const THEME_FAMILIES: ThemeFamily[] = [${themes.join(", ")}];

/** Which icon a file gets: by its whole name ("stems"), then by its ending ("suffixes"); "icons" names the picture. */
export const FILE_TYPES: { stems: Record<string, string>; suffixes: Record<string, string>; icons: Record<string, string> } = fileTypes;

export const KEYMAP_WINDOWS = keymapWindows as unknown as KeymapSection[];
`);
console.log(`Imported ${Object.keys(LANGUAGES).length} languages, ${themes.length} theme families and ${Object.keys(iconFiles).length} icon kinds from Zed ${head} into ${out}`);
