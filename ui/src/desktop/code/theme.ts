// Zed's themes on Switchyard: a theme's colours become CSS variables on the page, which every
// surface's own tokens point at (lib/themed.ts, styles/desktop.css), and its syntax map becomes
// the rules that colour code.
import { THEME_FAMILIES } from "../../../zed";
import type { Theme } from "../../../zed/types";
import { readable } from "../../lib/contrast";
import { putColours, rememberColours, type ThemeColours } from "../../lib/themed";

export const THEMES: Theme[] = THEME_FAMILIES.flatMap((family) => family.themes);
export const DEFAULT_DARK = "One Dark";
export const DEFAULT_LIGHT = "One Light";

/** Every name any theme gives a colour to ("keyword", "comment.doc"), the short ones first. */
const SYNTAX_KEYS: string[] = [...new Set(THEMES.flatMap((theme) => Object.keys(theme.style.syntax)))].sort((a, b) => a.split(".").length - b.split(".").length || a.localeCompare(b));
const KNOWN = new Set(SYNTAX_KEYS);
const className = (key: string) => `hl-${key.split(".").join("-")}`;

const classes = new Map<string, string>();
/**
 * The classes for what a query calls a piece of code ("function.method.call"). As in Zed, the
 * name is matched from the left: a theme with no colour for "function.method" uses its colour
 * for "function". Each prefix a theme may know becomes a class, and the longer ones are written
 * later in the stylesheet, so the most exact colour a theme has is the one seen.
 */
export function classesFor(capture: string): string {
  let found = classes.get(capture);
  if (found === undefined) {
    const parts = capture.split(".");
    const names: string[] = [];
    for (let length = 1; length <= parts.length; length++) {
      const key = parts.slice(0, length).join(".");
      if (KNOWN.has(key)) names.push(className(key));
    }
    found = names.join(" ");
    classes.set(capture, found);
  }
  return found;
}

export const themeByName = (name: string): Theme | undefined => THEMES.find((theme) => theme.name === name);

// The theme pickTheme last chose because none was chosen (or the chosen one is gone). Remembering
// that theme also remembers both One themes, so the other windows follow the system on their own.
let systemPick: Theme | null = null;

/** The theme to start with: the chosen one, or the One theme that fits how the system is set. */
export function pickTheme(name: string | null): Theme {
  const dark = typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches;
  const chosen = name ? themeByName(name) : undefined;
  const theme = chosen ?? themeByName(dark ? DEFAULT_DARK : DEFAULT_LIGHT) ?? THEMES[0]!;
  systemPick = chosen ? null : theme;
  return theme;
}

// A colour in a theme file is "#rrggbbaa". Anything else is not passed on to the page.
const colour = (value: unknown): string | null => (typeof value === "string" && /^#[0-9a-fA-F]{3,8}$/.test(value) ? value : null);

// The least contrast comments and line numbers are shown with. Themes are passed on as they are
// except here: One Dark's comments have 2.3 and its line numbers 2.0, too little to read all day.
// A colour under the floor is mixed towards the editor's text colour just far enough.
const COMMENT_FLOOR = 3.6;
const LINE_NUMBER_FLOOR = 3;
// Colours that small interface text is written in must reach what is asked of body text, on
// every surface such text stands on. One Dark's placeholder grey has 3.0 on its panels and its red 4.2.
const WORD_FLOOR = 4.5;
const WORDS = ["--z-text-muted", "--z-text-placeholder", "--z-error", "--z-warning", "--z-created"];
const SURFACES = ["--z-background", "--z-editor-background", "--z-panel-background", "--z-title-bar-background", "--z-elevated-surface-background"];

/**
 * The colour a theme gives a piece of code by the name a query calls it, matched from the left as
 * `classesFor` does. For what is drawn and not styled (the minimap); null when the theme has none.
 */
export function syntaxColour(theme: Theme, capture: string): string | null {
  const parts = capture.split(".");
  for (let length = parts.length; length >= 1; length--) {
    const hex = colour(theme.style.syntax[parts.slice(0, length).join(".")]?.color);
    if (hex) return hex;
  }
  return null;
}

let sheet: HTMLStyleElement | null = null;
let shown: Theme | null = null;
/** The theme that is on the window now, one that is only being tried included. */
export const shownTheme = (): Theme | null => shown;

/** A theme's colours by the names the stylesheets know them by: "editor.background" is "--z-editor-background". */
export function coloursOf(theme: Theme): ThemeColours {
  const vars: Record<string, string> = {};
  for (const [key, value] of Object.entries(theme.style)) {
    const hex = colour(value);
    if (hex) vars[`--z-${key.split(".").join("-").split("_").join("-")}`] = hex;
  }
  const player = theme.style.players?.[0];
  if (colour(player?.cursor)) vars["--z-cursor"] = colour(player?.cursor)!;
  if (colour(player?.selection)) vars["--z-selection"] = colour(player?.selection)!;
  const page = vars["--z-editor-background"], text = vars["--z-editor-foreground"] ?? vars["--z-text"];
  if (page && text && vars["--z-editor-line-number"]) vars["--z-editor-line-number"] = readable(vars["--z-editor-line-number"], page, text, LINE_NUMBER_FLOOR);
  // The whole app writes small text in these (hints, times, counts, what went wrong), on any of its surfaces.
  const strong = vars["--z-text"];
  const surfaces = SURFACES.map((name) => vars[name]).filter((value): value is string => Boolean(value));
  if (strong) for (const name of WORDS) if (vars[name]) vars[name] = surfaces.reduce((made, surface) => readable(made, surface, strong, WORD_FLOOR), vars[name]!);
  // The accent draws the focus ring and the marks of what is chosen: a line, so it needs less than words do.
  if (strong && vars["--z-text-accent"]) vars["--z-text-accent"] = surfaces.reduce((made, surface) => readable(made, surface, strong, 3), vars["--z-text-accent"]!);
  return { name: theme.name, appearance: theme.appearance === "light" ? "light" : "dark", vars };
}

/**
 * Puts a theme on the whole window: its colours as variables on the page, and one rule per
 * syntax name in a stylesheet of its own. `remember` also makes it the look the other windows
 * take and the one the next start begins with; a theme that is only being tried is not remembered.
 */
export function applyTheme(theme: Theme, remember = false): void {
  const colours = coloursOf(theme);
  shown = theme;
  putColours(colours);
  if (remember) {
    const light = themeByName(DEFAULT_LIGHT), dark = themeByName(DEFAULT_DARK);
    rememberColours(colours, theme === systemPick && light && dark ? { light: coloursOf(light), dark: coloursOf(dark) } : undefined);
  }

  const page = colours.vars["--z-editor-background"], text = colours.vars["--z-editor-foreground"] ?? colours.vars["--z-text"];
  const rules: string[] = [];
  for (const key of SYNTAX_KEYS) {
    const style = theme.style.syntax[key];
    if (!style) continue;
    const parts: string[] = [];
    const faint = key === "comment" || key.startsWith("comment.");
    if (colour(style.color)) parts.push(`color:${faint && page && text ? readable(colour(style.color)!, page, text, COMMENT_FLOOR) : colour(style.color)}`);
    if (colour(style.background_color)) parts.push(`background-color:${colour(style.background_color)}`);
    if (style.font_style === "italic" || style.font_style === "oblique") parts.push(`font-style:${style.font_style}`);
    if (typeof style.font_weight === "number" && style.font_weight >= 100 && style.font_weight <= 900) parts.push(`font-weight:${Math.round(style.font_weight)}`);
    if (parts.length) rules.push(`:is(.code,.code-sample) .${className(key)}{${parts.join(";")}}`);
  }
  if (!sheet) {
    sheet = document.createElement("style");
    sheet.dataset.for = "code-theme";
    document.head.append(sheet);
  }
  sheet.textContent = rules.join("\n");
}
