// The theme as every window sees it: a set of colours put on the page as --z-* variables, which
// the stylesheets' own tokens point at (styles/desktop.css). The main window works the colours
// out from a Zed theme (desktop/code/theme.ts) and remembers them here, so the tray popup, the
// gauge and the terminal start with the same look without carrying the themes themselves.
import { saved } from "./storage";

export interface ThemeColours {
  name: string;
  appearance: "light" | "dark";
  /** "--z-editor-background" and the like, each a colour written as "#rrggbbaa". */
  vars: Record<string, string>;
}

const KEY = "theme.colours";
// What is remembered is read back from storage, so it is checked like anything else that is read.
const isVar = (name: string) => /^--z-[a-z0-9-]{1,80}$/.test(name);
const isColour = (value: unknown): value is string => typeof value === "string" && /^#[0-9a-fA-F]{3,8}$/.test(value);

/** Puts a theme's colours on the page. The ones of the theme before are taken off first: a theme need not name every colour. */
export function putColours(theme: ThemeColours): void {
  const root = document.documentElement;
  for (const name of [...root.style]) if (name.startsWith("--z-")) root.style.removeProperty(name);
  for (const [name, value] of Object.entries(theme.vars)) if (isVar(name) && isColour(value)) root.style.setProperty(name, value);
  root.dataset.appearance = theme.appearance === "light" ? "light" : "dark";
}

export function rememberColours(theme: ThemeColours): void {
  saved.set(KEY, theme);
}

/** Puts the remembered theme on the page, when there is one. Called before a window draws anything. */
export function restoreColours(): void {
  const theme = saved.get<ThemeColours | null>(KEY, null);
  if (theme && typeof theme === "object" && theme.vars && typeof theme.vars === "object") putColours(theme);
}

/** Takes on a theme chosen in another window as soon as it is chosen there. */
export function followColours(): void {
  window.addEventListener("storage", (event) => { if (event.key === KEY) restoreColours(); });
}

/** Whether the page is dark now: by its theme, or by the system while no theme has been put on it. */
export function isDark(): boolean {
  const appearance = document.documentElement.dataset.appearance;
  if (appearance) return appearance !== "light";
  return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches;
}
