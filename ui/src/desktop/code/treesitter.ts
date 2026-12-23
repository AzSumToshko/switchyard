// Tree-sitter in the editor: the parsers that turn a file's text into a syntax tree, and Zed's
// queries that say what in the tree is a keyword, a function, an item of the outline.
//
// A grammar is a WebAssembly file. The ones for the built-in languages ship with the interface
// (grammars/, see ui/build.ts); the ones of Zed extensions are read from the daemon. A query
// written for Zed's build of a grammar may name something this build does not have: the patterns
// that do not fit are left out and the rest is used, so a language is never without colours
// because of one line.
import { Edit, Language, Parser, Query } from "web-tree-sitter";
import { ide } from "./api";
import { languageByName, type LanguageDef, type QueryName } from "./languages";

export interface LoadedLanguage {
  def: LanguageDef;
  language: Language;
  queries: Partial<Record<QueryName, Query>>;
}

/** How a grammar file is read. Replaced in tests, where there is no page to fetch from. */
export const loader = {
  runtime: (): string | Uint8Array => "grammars/web-tree-sitter.wasm",
  async bundled(name: string): Promise<Uint8Array> {
    const response = await fetch(`grammars/${name}.wasm`);
    if (!response.ok) throw new Error(`The grammar ${name} is not part of this build.`);
    return new Uint8Array(await response.arrayBuffer());
  },
  async extension(name: string): Promise<Uint8Array> {
    const { wasm } = await ide.grammar(name);
    return Uint8Array.from(atob(wasm), (char) => char.charCodeAt(0));
  },
};

let ready: Promise<void> | null = null;
/** Starts tree-sitter's own runtime, once. */
export function initTreeSitter(): Promise<void> {
  ready ??= (async () => {
    const runtime = loader.runtime();
    await Parser.init(typeof runtime === "string" ? { locateFile: () => runtime } : { wasmBinary: runtime });
  })();
  return ready;
}

const loaded = new Map<string, Promise<LoadedLanguage | null>>();
const grammars = new Map<string, Promise<Language>>();

function grammarOf(def: LanguageDef): Promise<Language> {
  const key = "bundled" in def.grammar ? `b:${def.grammar.bundled}` : `x:${def.grammar.extension}`;
  let pending = grammars.get(key);
  if (!pending) {
    pending = (async () => Language.load("bundled" in def.grammar ? await loader.bundled(def.grammar.bundled) : await loader.extension(def.grammar.extension)))();
    grammars.set(key, pending);
  }
  return pending;
}

/** A language ready to parse and query with, or null when its grammar cannot be loaded. Asked for once per language. */
export function loadLanguage(def: LanguageDef): Promise<LoadedLanguage | null> {
  let pending = loaded.get(def.id);
  if (!pending) {
    pending = (async () => {
      try {
        await initTreeSitter();
        const language = await grammarOf(def);
        const queries: LoadedLanguage["queries"] = {};
        for (const name of ["highlights", "injections", "outline"] as const) {
          const source = def.queries[name];
          if (source) queries[name] = compileQuery(language, source) ?? undefined;
        }
        return { def, language, queries };
      } catch (err) {
        console.warn(`The language ${def.name} could not be loaded:`, err);
        return null;
      }
    })();
    loaded.set(def.id, pending);
  }
  return pending;
}

/** A language that is already loaded, without waiting. Asking starts the loading; `onReady` is called when it arrives. */
const settled = new Map<string, LoadedLanguage | null>();
export function loadedLanguageByName(name: string, onReady: () => void): LoadedLanguage | null {
  const def = languageByName(name);
  if (!def) return null;
  if (settled.has(def.id)) return settled.get(def.id) ?? null;
  void loadLanguage(def).then((language) => {
    const first = !settled.has(def.id);
    settled.set(def.id, language);
    if (first && language) onReady();
  });
  return null;
}

// ---- queries ----

/**
 * Zed's queries are written for Rust's regular expressions. One thing they use that JavaScript
 * does not have is a flag at the start of a pattern: "(?s)", for "a dot also matches a line
 * break". The flag is taken off and each free-standing dot written out as "anything at all".
 */
function portRegexFlags(source: string): string {
  return source.replace(/"\(\?s\)((?:[^"\\]|\\.)*)"/g, (_all, body: string) => {
    let out = "";
    let inClass = false;
    for (let i = 0; i < body.length; i++) {
      const char = body[i]!;
      if (char === "\\") { out += char + (body[++i] ?? ""); continue; }
      if (char === "[") inClass = true;
      else if (char === "]") inClass = false;
      out += char === "." && !inClass ? "[\\\\s\\\\S]" : char;
    }
    return `"${out}"`;
  });
}

/** Cuts a query file into its patterns: each starts at a bracket or a string on the outermost level. */
export function splitPatterns(source: string): string[] {
  const patterns: string[] = [];
  let depth = 0;
  let start = 0;
  let hasContent = false;
  for (let i = 0; i < source.length; i++) {
    const char = source[i]!;
    if (char === ";") {
      // A comment runs to the end of its line.
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (char === '"') {
      if (depth === 0 && hasContent) { patterns.push(source.slice(start, i)); start = i; }
      hasContent = true;
      for (i++; i < source.length && source[i] !== '"'; i++) if (source[i] === "\\") i++;
      continue;
    }
    if (char === "(" || char === "[") {
      if (depth === 0 && hasContent) { patterns.push(source.slice(start, i)); start = i; }
      hasContent = true;
      depth++;
    } else if (char === ")" || char === "]") depth = Math.max(0, depth - 1);
  }
  if (hasContent) patterns.push(source.slice(start));
  return patterns;
}

/**
 * Makes a query of `source` for a grammar. When the whole text is refused, each pattern is
 * tried by itself and the ones that fit are used; null when none does.
 */
export function compileQuery(language: Language, source: string): Query | null {
  const text = portRegexFlags(source);
  try {
    return new Query(language, text);
  } catch {
    const fits = splitPatterns(text).filter((pattern) => {
      try {
        new Query(language, pattern).delete();
        return true;
      } catch {
        return false;
      }
    });
    if (!fits.length) return null;
    try {
      return new Query(language, fits.join("\n"));
    } catch {
      return null;
    }
  }
}

export { Edit, Parser };
export type { Language, Query };
export type { Node, Tree, Point, Range, QueryCapture, QueryMatch } from "web-tree-sitter";
