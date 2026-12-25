// The colours of a theme as the windows pass them to each other, and which of them a window puts
// on its page. Kept apart from lib/themed.ts, which works on the page, so it can be tested alone.

export interface ThemeColours {
  name: string;
  appearance: "light" | "dark";
  /** "--z-editor-background" and the like, each a colour written as "#rrggbbaa". */
  vars: Record<string, string>;
}

/**
 * What is remembered. While no theme is chosen the main window follows Windows between light and
 * dark, and `system` then holds the colours for both: the popup, the gauge and the terminal follow
 * a change themselves, also when the main window is closed and there is nobody to tell them.
 */
export interface RememberedColours extends ThemeColours {
  system?: { light: ThemeColours; dark: ThemeColours };
}

const usable = (value: unknown): value is ThemeColours => Boolean(value) && typeof value === "object" && Boolean((value as ThemeColours).vars) && typeof (value as ThemeColours).vars === "object";

/** The colours to put on a page from what was remembered: the variant for the system's setting when it follows the system. */
export function coloursFor(remembered: unknown, systemDark: boolean): ThemeColours | null {
  if (!usable(remembered)) return null;
  const system = (remembered as RememberedColours).system;
  const variant = system && typeof system === "object" ? (systemDark ? system.dark : system.light) : null;
  return usable(variant) ? variant : remembered;
}
