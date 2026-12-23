// Written by tools/import-zed.ts from Zed v1.33.0. Do not edit: run the tool again.
// What Switchyard reuses from Zed, as the bundler takes it in. See NOTICE.md for the licences.
import type { KeymapSection, LanguageConfig, ThemeFamily } from "./types";
import bash_config from "./languages/bash/config.toml";
import bash_highlights from "./languages/bash/highlights.scm" with { type: "text" };
import bash_injections from "./languages/bash/injections.scm" with { type: "text" };
import bash_brackets from "./languages/bash/brackets.scm" with { type: "text" };
import bash_indents from "./languages/bash/indents.scm" with { type: "text" };
import c_config from "./languages/c/config.toml";
import c_highlights from "./languages/c/highlights.scm" with { type: "text" };
import c_injections from "./languages/c/injections.scm" with { type: "text" };
import c_outline from "./languages/c/outline.scm" with { type: "text" };
import c_brackets from "./languages/c/brackets.scm" with { type: "text" };
import c_indents from "./languages/c/indents.scm" with { type: "text" };
import cpp_config from "./languages/cpp/config.toml";
import cpp_highlights from "./languages/cpp/highlights.scm" with { type: "text" };
import cpp_injections from "./languages/cpp/injections.scm" with { type: "text" };
import cpp_outline from "./languages/cpp/outline.scm" with { type: "text" };
import cpp_brackets from "./languages/cpp/brackets.scm" with { type: "text" };
import cpp_indents from "./languages/cpp/indents.scm" with { type: "text" };
import css_config from "./languages/css/config.toml";
import css_highlights from "./languages/css/highlights.scm" with { type: "text" };
import css_injections from "./languages/css/injections.scm" with { type: "text" };
import css_outline from "./languages/css/outline.scm" with { type: "text" };
import css_brackets from "./languages/css/brackets.scm" with { type: "text" };
import css_indents from "./languages/css/indents.scm" with { type: "text" };
import go_config from "./languages/go/config.toml";
import go_highlights from "./languages/go/highlights.scm" with { type: "text" };
import go_injections from "./languages/go/injections.scm" with { type: "text" };
import go_outline from "./languages/go/outline.scm" with { type: "text" };
import go_brackets from "./languages/go/brackets.scm" with { type: "text" };
import go_indents from "./languages/go/indents.scm" with { type: "text" };
import html_config from "./languages/html/config.toml";
import html_highlights from "./languages/html/highlights.scm" with { type: "text" };
import html_injections from "./languages/html/injections.scm" with { type: "text" };
import html_outline from "./languages/html/outline.scm" with { type: "text" };
import html_brackets from "./languages/html/brackets.scm" with { type: "text" };
import html_indents from "./languages/html/indents.scm" with { type: "text" };
import javascript_config from "./languages/javascript/config.toml";
import javascript_highlights from "./languages/javascript/highlights.scm" with { type: "text" };
import javascript_injections from "./languages/javascript/injections.scm" with { type: "text" };
import javascript_outline from "./languages/javascript/outline.scm" with { type: "text" };
import javascript_brackets from "./languages/javascript/brackets.scm" with { type: "text" };
import javascript_indents from "./languages/javascript/indents.scm" with { type: "text" };
import jsdoc_config from "./languages/jsdoc/config.toml";
import jsdoc_highlights from "./languages/jsdoc/highlights.scm" with { type: "text" };
import jsdoc_brackets from "./languages/jsdoc/brackets.scm" with { type: "text" };
import json_config from "./languages/json/config.toml";
import json_highlights from "./languages/json/highlights.scm" with { type: "text" };
import json_outline from "./languages/json/outline.scm" with { type: "text" };
import json_brackets from "./languages/json/brackets.scm" with { type: "text" };
import json_indents from "./languages/json/indents.scm" with { type: "text" };
import jsonc_config from "./languages/jsonc/config.toml";
import jsonc_highlights from "./languages/jsonc/highlights.scm" with { type: "text" };
import jsonc_injections from "./languages/jsonc/injections.scm" with { type: "text" };
import jsonc_outline from "./languages/jsonc/outline.scm" with { type: "text" };
import jsonc_brackets from "./languages/jsonc/brackets.scm" with { type: "text" };
import jsonc_indents from "./languages/jsonc/indents.scm" with { type: "text" };
import markdown_config from "./languages/markdown/config.toml";
import markdown_highlights from "./languages/markdown/highlights.scm" with { type: "text" };
import markdown_injections from "./languages/markdown/injections.scm" with { type: "text" };
import markdown_outline from "./languages/markdown/outline.scm" with { type: "text" };
import markdown_brackets from "./languages/markdown/brackets.scm" with { type: "text" };
import markdown_indents from "./languages/markdown/indents.scm" with { type: "text" };
import markdown_inline_config from "./languages/markdown-inline/config.toml";
import markdown_inline_highlights from "./languages/markdown-inline/highlights.scm" with { type: "text" };
import markdown_inline_injections from "./languages/markdown-inline/injections.scm" with { type: "text" };
import python_config from "./languages/python/config.toml";
import python_highlights from "./languages/python/highlights.scm" with { type: "text" };
import python_injections from "./languages/python/injections.scm" with { type: "text" };
import python_outline from "./languages/python/outline.scm" with { type: "text" };
import python_brackets from "./languages/python/brackets.scm" with { type: "text" };
import python_indents from "./languages/python/indents.scm" with { type: "text" };
import regex_config from "./languages/regex/config.toml";
import regex_highlights from "./languages/regex/highlights.scm" with { type: "text" };
import regex_brackets from "./languages/regex/brackets.scm" with { type: "text" };
import rust_config from "./languages/rust/config.toml";
import rust_highlights from "./languages/rust/highlights.scm" with { type: "text" };
import rust_injections from "./languages/rust/injections.scm" with { type: "text" };
import rust_outline from "./languages/rust/outline.scm" with { type: "text" };
import rust_brackets from "./languages/rust/brackets.scm" with { type: "text" };
import rust_indents from "./languages/rust/indents.scm" with { type: "text" };
import tsx_config from "./languages/tsx/config.toml";
import tsx_highlights from "./languages/tsx/highlights.scm" with { type: "text" };
import tsx_injections from "./languages/tsx/injections.scm" with { type: "text" };
import tsx_outline from "./languages/tsx/outline.scm" with { type: "text" };
import tsx_brackets from "./languages/tsx/brackets.scm" with { type: "text" };
import tsx_indents from "./languages/tsx/indents.scm" with { type: "text" };
import typescript_config from "./languages/typescript/config.toml";
import typescript_highlights from "./languages/typescript/highlights.scm" with { type: "text" };
import typescript_injections from "./languages/typescript/injections.scm" with { type: "text" };
import typescript_outline from "./languages/typescript/outline.scm" with { type: "text" };
import typescript_brackets from "./languages/typescript/brackets.scm" with { type: "text" };
import typescript_indents from "./languages/typescript/indents.scm" with { type: "text" };
import yaml_config from "./languages/yaml/config.toml";
import yaml_highlights from "./languages/yaml/highlights.scm" with { type: "text" };
import yaml_injections from "./languages/yaml/injections.scm" with { type: "text" };
import yaml_outline from "./languages/yaml/outline.scm" with { type: "text" };
import yaml_brackets from "./languages/yaml/brackets.scm" with { type: "text" };
import theme_ayu from "./themes/ayu/ayu.json";
import theme_gruvbox from "./themes/gruvbox/gruvbox.json";
import theme_one from "./themes/one/one.json";
import fileTypes from "./icons/file-types.json";
import keymapWindows from "./keymaps/default-windows.json";

export const ZED_VERSION = "v1.33.0";

/** The languages that come with Switchyard: Zed's settings and queries for each, and the grammar file it is parsed with. */
export const LANGUAGES: Record<string, { config: LanguageConfig; wasm: string; queries: Partial<Record<"highlights" | "injections" | "outline" | "brackets" | "indents", string>> }> = {
  "bash": { config: bash_config as LanguageConfig, wasm: "tree-sitter-bash", queries: { highlights: bash_highlights, injections: bash_injections, brackets: bash_brackets, indents: bash_indents } },
  "c": { config: c_config as LanguageConfig, wasm: "tree-sitter-c", queries: { highlights: c_highlights, injections: c_injections, outline: c_outline, brackets: c_brackets, indents: c_indents } },
  "cpp": { config: cpp_config as LanguageConfig, wasm: "tree-sitter-cpp", queries: { highlights: cpp_highlights, injections: cpp_injections, outline: cpp_outline, brackets: cpp_brackets, indents: cpp_indents } },
  "css": { config: css_config as LanguageConfig, wasm: "tree-sitter-css", queries: { highlights: css_highlights, injections: css_injections, outline: css_outline, brackets: css_brackets, indents: css_indents } },
  "go": { config: go_config as LanguageConfig, wasm: "tree-sitter-go", queries: { highlights: go_highlights, injections: go_injections, outline: go_outline, brackets: go_brackets, indents: go_indents } },
  "html": { config: html_config as LanguageConfig, wasm: "tree-sitter-html", queries: { highlights: html_highlights, injections: html_injections, outline: html_outline, brackets: html_brackets, indents: html_indents } },
  "javascript": { config: javascript_config as LanguageConfig, wasm: "tree-sitter-javascript", queries: { highlights: javascript_highlights, injections: javascript_injections, outline: javascript_outline, brackets: javascript_brackets, indents: javascript_indents } },
  "jsdoc": { config: jsdoc_config as LanguageConfig, wasm: "tree-sitter-jsdoc", queries: { highlights: jsdoc_highlights, brackets: jsdoc_brackets } },
  "json": { config: json_config as LanguageConfig, wasm: "tree-sitter-json", queries: { highlights: json_highlights, outline: json_outline, brackets: json_brackets, indents: json_indents } },
  "jsonc": { config: jsonc_config as LanguageConfig, wasm: "tree-sitter-json", queries: { highlights: jsonc_highlights, injections: jsonc_injections, outline: jsonc_outline, brackets: jsonc_brackets, indents: jsonc_indents } },
  "markdown": { config: markdown_config as LanguageConfig, wasm: "tree-sitter-markdown", queries: { highlights: markdown_highlights, injections: markdown_injections, outline: markdown_outline, brackets: markdown_brackets, indents: markdown_indents } },
  "markdown-inline": { config: markdown_inline_config as LanguageConfig, wasm: "tree-sitter-markdown_inline", queries: { highlights: markdown_inline_highlights, injections: markdown_inline_injections } },
  "python": { config: python_config as LanguageConfig, wasm: "tree-sitter-python", queries: { highlights: python_highlights, injections: python_injections, outline: python_outline, brackets: python_brackets, indents: python_indents } },
  "regex": { config: regex_config as LanguageConfig, wasm: "tree-sitter-regex", queries: { highlights: regex_highlights, brackets: regex_brackets } },
  "rust": { config: rust_config as LanguageConfig, wasm: "tree-sitter-rust", queries: { highlights: rust_highlights, injections: rust_injections, outline: rust_outline, brackets: rust_brackets, indents: rust_indents } },
  "tsx": { config: tsx_config as LanguageConfig, wasm: "tree-sitter-tsx", queries: { highlights: tsx_highlights, injections: tsx_injections, outline: tsx_outline, brackets: tsx_brackets, indents: tsx_indents } },
  "typescript": { config: typescript_config as LanguageConfig, wasm: "tree-sitter-typescript", queries: { highlights: typescript_highlights, injections: typescript_injections, outline: typescript_outline, brackets: typescript_brackets, indents: typescript_indents } },
  "yaml": { config: yaml_config as LanguageConfig, wasm: "tree-sitter-yaml", queries: { highlights: yaml_highlights, injections: yaml_injections, outline: yaml_outline, brackets: yaml_brackets } },
};

export const THEME_FAMILIES: ThemeFamily[] = [theme_ayu as unknown as ThemeFamily, theme_gruvbox as unknown as ThemeFamily, theme_one as unknown as ThemeFamily];

/** Which icon a file gets: by its whole name ("stems"), then by its ending ("suffixes"); "icons" names the picture. */
export const FILE_TYPES: { stems: Record<string, string>; suffixes: Record<string, string>; icons: Record<string, string> } = fileTypes;

export const KEYMAP_WINDOWS = keymapWindows as unknown as KeymapSection[];
