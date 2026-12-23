// Zed's themes on the editor: a theme's colours become CSS variables on the Code page (so the
// rest of Switchyard keeps its own look), and its syntax map becomes the rules that colour code.
import { THEME_FAMILIES } from "../../../zed";
import type { Theme } from "../../../zed/types";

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

/** The theme to start with: the chosen one, or the One theme that fits how the system is set. */
export function pickTheme(name: string | null): Theme {
  const dark = typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches;
  return (name ? themeByName(name) : undefined) ?? themeByName(dark ? DEFAULT_DARK : DEFAULT_LIGHT) ?? THEMES[0]!;
}

// A colour in a theme file is "#rrggbbaa". Anything else is not passed on to the page.
const colour = (value: unknown): string | null => (typeof value === "string" && /^#[0-9a-fA-F]{3,8}$/.test(value) ? value : null);

let sheet: HTMLStyleElement | null = null;

/**
 * Puts a theme on the Code page: `--z-editor-background` and the like on `root`, and one rule
 * per syntax name in a stylesheet of its own.
 */
export function applyTheme(root: HTMLElement, theme: Theme): void {
  // The variables of the theme before are taken off first: a theme need not name every colour.
  for (const name of [...root.style]) if (name.startsWith("--z-")) root.style.removeProperty(name);
  for (const [key, value] of Object.entries(theme.style)) {
    const hex = colour(value);
    if (hex) root.style.setProperty(`--z-${key.split(".").join("-").split("_").join("-")}`, hex);
  }
  const player = theme.style.players?.[0];
  if (colour(player?.cursor)) root.style.setProperty("--z-cursor", colour(player?.cursor)!);
  if (colour(player?.selection)) root.style.setProperty("--z-selection", colour(player?.selection)!);
  root.dataset.appearance = theme.appearance;

  const rules: string[] = [];
  for (const key of SYNTAX_KEYS) {
    const style = theme.style.syntax[key];
    if (!style) continue;
    const parts: string[] = [];
    if (colour(style.color)) parts.push(`color:${colour(style.color)}`);
    if (colour(style.background_color)) parts.push(`background-color:${colour(style.background_color)}`);
    if (style.font_style === "italic" || style.font_style === "oblique") parts.push(`font-style:${style.font_style}`);
    if (typeof style.font_weight === "number" && style.font_weight >= 100 && style.font_weight <= 900) parts.push(`font-weight:${Math.round(style.font_weight)}`);
    if (parts.length) rules.push(`.code .${className(key)}{${parts.join(";")}}`);
  }
  if (!sheet) {
    sheet = document.createElement("style");
    sheet.dataset.for = "code-theme";
    document.head.append(sheet);
  }
  sheet.textContent = rules.join("\n");
}
