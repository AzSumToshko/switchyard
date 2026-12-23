// The shapes of what is taken from Zed (see index.ts, which tools/import-zed.ts writes).

/** A language's settings, as its config.toml in Zed has them. Only what the editor reads is described. */
export interface LanguageConfig {
  name: string;
  /** The tree-sitter grammar it is parsed with. */
  grammar?: string;
  /** File endings ("ts") and whole file names ("Dockerfile") that are this language. */
  path_suffixes?: string[];
  /** A pattern the first line matches for files that cannot be told by name ("#!/bin/bash"). */
  first_line_pattern?: string;
  line_comments?: string[];
  block_comment?: { start: string; prefix?: string; end: string } | [string, string];
  brackets?: { start: string; end: string; close?: boolean; newline?: boolean; not_in?: string[] }[];
  autoclose_before?: string;
  tab_size?: number;
  hard_tabs?: boolean;
  word_characters?: string[];
  /** Language servers named by an extension for this language. */
  language_servers?: string[];
  hidden?: boolean;
}

/** One colour of a theme's syntax map: `"keyword": { "color": "#b477cfff", "font_style": null, "font_weight": null }`. */
export interface SyntaxStyle {
  color?: string | null;
  background_color?: string | null;
  font_style?: "normal" | "italic" | "oblique" | null;
  font_weight?: number | null;
}

export interface Theme {
  name: string;
  appearance: "light" | "dark";
  /** Colours by name ("editor.background", "text.muted" ...), and the syntax map and the players (cursors). */
  style: Record<string, unknown> & { syntax: Record<string, SyntaxStyle>; players?: { cursor?: string; background?: string; selection?: string }[] };
}

export interface ThemeFamily {
  name: string;
  author: string;
  themes: Theme[];
}

/** A block of Zed's keymap: bindings that hold in one context (or everywhere, when it names none). */
export interface KeymapSection {
  context?: string;
  use_key_equivalents?: boolean;
  /** Keystrokes ("ctrl-shift-p", "ctrl-k ctrl-s") to an action name, or to [name, arguments]. null unbinds. */
  bindings: Record<string, string | [string, unknown] | null>;
}
