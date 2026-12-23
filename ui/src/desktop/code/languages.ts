// The languages the editor knows: the ones that come with Switchyard (ui/zed, from Zed's source)
// and the ones of the Zed extensions installed on this computer (asked of the daemon). For a file
// it says which language it is, by name as Zed does.
import { LANGUAGES } from "../../../zed";
import type { LanguageConfig } from "../../../zed/types";
import { ide, fileName, type ExtensionLanguage } from "./api";

export type QueryName = "highlights" | "injections" | "outline" | "brackets" | "indents";

export interface LanguageDef {
  /** "typescript" for a built-in language, "toml/toml" for one from an extension. */
  id: string;
  name: string;
  config: LanguageConfig;
  queries: Partial<Record<QueryName, string>>;
  /** Where the grammar comes from: a file that ships with the interface, or one the daemon reads from a Zed extension. */
  grammar: { bundled: string } | { extension: string };
}

const builtin: LanguageDef[] = Object.entries(LANGUAGES).map(([id, language]) => ({ id, name: language.config.name, config: language.config, queries: language.queries, grammar: { bundled: language.wasm } }));
let extra: LanguageDef[] = [];
let asked: Promise<void> | null = null;

/** Reads the extension languages once. The built-in ones work without it; a language of both kinds stays the built-in one. */
export function loadExtensionLanguages(): Promise<void> {
  asked ??= ide.languages().then((list: ExtensionLanguage[]) => {
    const known = new Set(builtin.map((language) => language.name.toLowerCase()));
    extra = list
      .filter((language) => !known.has(String(language.config.name).toLowerCase()))
      .map((language) => ({ id: language.id, name: String(language.config.name), config: language.config as unknown as LanguageConfig, queries: language.queries, grammar: { extension: String(language.config.grammar) } }));
  }).catch(() => { extra = []; });
  return asked;
}

export const allLanguages = (): LanguageDef[] => [...builtin, ...extra];

/**
 * The language of a file. As in Zed, the longest matching ending wins, and a whole file name
 * counts as an ending ("Dockerfile", "CMakeLists.txt"); failing that, the first line may tell
 * (a script that starts with "#!/usr/bin/env python").
 */
export function languageForPath(path: string, firstLine = ""): LanguageDef | undefined {
  const name = fileName(path);
  const lower = name.toLowerCase();
  let best: { language: LanguageDef; length: number } | undefined;
  for (const language of allLanguages()) {
    for (const suffix of language.config.path_suffixes ?? []) {
      const wanted = suffix.toLowerCase();
      if ((lower === wanted || lower.endsWith(`.${wanted}`)) && (!best || wanted.length > best.length)) best = { language, length: wanted.length };
    }
  }
  if (best) return best.language;
  if (firstLine) {
    for (const language of allLanguages()) {
      if (!language.config.first_line_pattern) continue;
      try {
        if (new RegExp(language.config.first_line_pattern).test(firstLine)) return language;
      } catch {
        // a pattern written for another engine: this language is then only found by name
      }
    }
  }
  return undefined;
}

/**
 * A language named inside another one's text: the "ts" after a Markdown code fence, the "css"
 * of an injection. Matched against ids, names and file endings.
 */
export function languageByName(given: string): LanguageDef | undefined {
  const wanted = given.trim().toLowerCase();
  if (!wanted) return undefined;
  const all = allLanguages();
  return all.find((language) => language.id === wanted || language.name.toLowerCase() === wanted || String(language.config.grammar ?? "").toLowerCase() === wanted)
    ?? all.find((language) => (language.config.path_suffixes ?? []).some((suffix) => suffix.toLowerCase() === wanted));
}

/** What the Language Server Protocol calls a language (the `languageId` of a document), by Zed's name for it. */
const LSP_IDS: Record<string, string> = {
  TypeScript: "typescript", TSX: "typescriptreact", JavaScript: "javascript", JSON: "json", JSONC: "jsonc", CSS: "css", HTML: "html", YAML: "yaml",
  Python: "python", Rust: "rust", Go: "go", C: "c", "C++": "cpp", "Shell Script": "shellscript", Markdown: "markdown", TOML: "toml",
};
export function lspLanguageId(language: LanguageDef | undefined, path: string): string | undefined {
  if (!language) return undefined;
  // Zed has one language for .js and .jsx; servers tell them apart.
  if (language.name === "JavaScript") return /\.jsx$/i.test(path) ? "javascriptreact" : "javascript";
  return LSP_IDS[language.name];
}
