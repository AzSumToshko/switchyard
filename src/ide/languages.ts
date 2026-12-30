// Languages beyond the ones Switchyard carries: those of the Zed extensions installed on this
// computer. An extension brings a grammar (a WebAssembly file Zed compiled) and the same kind of
// settings and queries the built-in languages have, so the editor can use them as they are.
// Nothing is run from an extension: only its language files are read.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { existsSync } from "../files";

const QUERIES = ["highlights", "injections", "outline", "brackets", "indents"] as const;
const MAX_GRAMMAR_BYTES = 12 * 1024 * 1024;
const MAX_QUERY_BYTES = 512 * 1024;

export interface ExtensionLanguage {
  /** "<extension>/<language folder>", unique among extensions. */
  id: string;
  extension: string;
  /** The language's own settings, as its config.toml has them (name, grammar, path_suffixes, brackets ...). */
  config: Record<string, unknown>;
  queries: Partial<Record<(typeof QUERIES)[number], string>>;
}

/** Where Zed keeps installed extensions on this computer. */
export function zedExtensionsDir(): string {
  return join(process.env.LOCALAPPDATA ?? "", "Zed", "extensions", "installed");
}

const safeName = (name: string) => /^[\w.+-]+$/.test(name) && !name.includes("..");

export class ExtensionLanguages {
  private cache?: { at: number; languages: ExtensionLanguage[]; grammars: Map<string, string> };

  constructor(private readonly dir = zedExtensionsDir()) {}

  private scan(): NonNullable<ExtensionLanguages["cache"]> {
    if (this.cache && Date.now() - this.cache.at < 60_000) return this.cache;
    const languages: ExtensionLanguage[] = [];
    const grammars = new Map<string, string>();
    let extensions: string[] = [];
    try {
      extensions = this.dir && existsSync(this.dir) ? readdirSync(this.dir).filter(safeName) : [];
    } catch {
      extensions = [];
    }
    for (const extension of extensions) {
      const base = join(this.dir, extension);
      try {
        for (const file of existsSync(join(base, "grammars")) ? readdirSync(join(base, "grammars")) : []) {
          const name = file.replace(/\.wasm$/, "");
          if (!file.endsWith(".wasm") || !safeName(name) || grammars.has(name)) continue;
          if (statSync(join(base, "grammars", file)).size <= MAX_GRAMMAR_BYTES) grammars.set(name, join(base, "grammars", file));
        }
        for (const folder of existsSync(join(base, "languages")) ? readdirSync(join(base, "languages")).filter(safeName) : []) {
          const at = join(base, "languages", folder);
          if (!existsSync(join(at, "config.toml"))) continue;
          const config = Bun.TOML.parse(readFileSync(join(at, "config.toml"), "utf8")) as Record<string, unknown>;
          if (typeof config.name !== "string" || typeof config.grammar !== "string") continue;
          const queries: ExtensionLanguage["queries"] = {};
          for (const query of QUERIES) {
            const file = join(at, `${query}.scm`);
            if (existsSync(file) && statSync(file).size <= MAX_QUERY_BYTES) queries[query] = readFileSync(file, "utf8");
          }
          languages.push({ id: `${extension}/${folder}`, extension, config, queries });
        }
      } catch {
        // An extension that cannot be read is left out; the others still load.
      }
    }
    // Only languages whose grammar is actually there are of use.
    this.cache = { at: Date.now(), languages: languages.filter((language) => grammars.has(String(language.config.grammar))), grammars };
    return this.cache;
  }

  list(): ExtensionLanguage[] {
    return this.scan().languages;
  }

  /** A grammar's bytes, base64: the app's bridge to the daemon carries JSON only. */
  grammar(name: string): { name: string; wasm: string } | undefined {
    const path = safeName(name) ? this.scan().grammars.get(name) : undefined;
    return path ? { name, wasm: readFileSync(path).toString("base64") } : undefined;
  }
}
