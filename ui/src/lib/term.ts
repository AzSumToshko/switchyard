// What the terminal window and the terminals docked in the Code page have in common: how the app
// describes a terminal, hearing its events, the colours and fonts xterm.js is given, and the
// keys for copying and pasting. The programs themselves run in the app (app/src/terminal.rs).
import type { ITheme, Terminal } from "@xterm/xterm";
import { appChannel, bridge, listenHere } from "./bridge";
import { isDark } from "./themed";

/** A terminal as the app describes it (Info in app/src/terminal.rs). */
export interface Info { id: number; title: string; cwd: string; command: string; provider: string | null; alive: boolean; exitCode: number | null }
/** Everything a terminal has printed so far, and the number of the last piece in it. */
export interface Snapshot { data: string; seq: number; alive: boolean; exitCode: number | null }
export interface Piece { seq: number; data: string }
/** What the app sends down a terminal's channel: a numbered piece of what it printed, or its end. */
export type TabNews = ({ kind: "output" } & Piece) | { kind: "exit"; exitCode: number | null };

/**
 * Hears what the app tells this window (a terminal was added, closing the window is asked about).
 * Resolves, with what stops listening, once the app has taken this window's feed: a window must
 * know that it hears before it reads the list of terminals, so nothing that happens in between is
 * missed. Only this window's: the shells docked in the main window and the tabs of the terminal
 * window are told of to their own window alone (lib/bridge.ts, listenHere).
 */
export const listenReady = listenHere;

/**
 * Shows a terminal here: answers with what it has printed so far, with the number of its last
 * piece, and from then on the app sends what it prints, and its end, to `hear`, down a channel
 * this page alone reads (terminal_attach in app/src/terminal.rs). Pieces may arrive before the
 * answer does. Asking again, after a reload, takes the place of the channel before. Null in a
 * browser, where there is no app.
 */
export async function attachTab(id: number, hear: (news: TabNews) => void): Promise<Snapshot | null> {
  const channel = appChannel<TabNews>();
  if (!channel) return null;
  channel.onmessage = hear;
  return bridge.invoke<Snapshot>("terminal_attach", { id, output: channel });
}

// The colours used while no theme has been put on the page.
const PALETTE: Record<"dark" | "light", ITheme> = {
  dark: {
    background: "#18181b", foreground: "#ececef", cursor: "#ececef", cursorAccent: "#18181b",
    selectionBackground: "rgba(107, 155, 255, 0.35)",
    black: "#27272c", red: "#ea6b74", green: "#4cb873", yellow: "#dcab4c", blue: "#6b9bff", magenta: "#b193f5", cyan: "#4fbfd1", white: "#c9c9d1",
    brightBlack: "#6d6d78", brightRed: "#f28d94", brightGreen: "#6fcf91", brightYellow: "#e9c46f", brightBlue: "#8fb3ff", brightMagenta: "#c8b2f8", brightCyan: "#7dd3e1", brightWhite: "#ffffff",
  },
  light: {
    background: "#ffffff", foreground: "#18181b", cursor: "#18181b", cursorAccent: "#ffffff",
    selectionBackground: "rgba(47, 111, 237, 0.22)",
    black: "#18181b", red: "#c9323e", green: "#177a41", yellow: "#9a6400", blue: "#2f6fed", magenta: "#7c4dda", cyan: "#0f7486", white: "#6c6c77",
    brightBlack: "#8b8b96", brightRed: "#d9505b", brightGreen: "#259155", brightYellow: "#b07a10", brightBlue: "#4f86f0", brightMagenta: "#9067e3", brightCyan: "#2a8a9b", brightWhite: "#4f4f59",
  },
};

const ANSI = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"] as const;
type AnsiKey = typeof ANSI[number] | `bright${Capitalize<typeof ANSI[number]>}`;

/**
 * The terminal's colours: the ones the theme on the page names for a terminal (Zed's themes do,
 * as "terminal.ansi.red" and the like, put on the page as --z-terminal-ansi-red), and the
 * built-in ones for whatever it leaves out or while there is no theme.
 */
export function termTheme(): ITheme {
  const theme: ITheme = { ...PALETTE[isDark() ? "dark" : "light"] };
  const css = getComputedStyle(document.documentElement);
  const read = (name: string) => css.getPropertyValue(`--z-${name}`).trim();
  const background = read("terminal-background") || read("editor-background");
  if (!background) return theme;
  theme.background = background;
  theme.cursorAccent = background;
  const foreground = read("terminal-foreground") || read("editor-foreground");
  if (foreground) { theme.foreground = foreground; theme.cursor = read("cursor") || foreground; }
  const selection = read("selection");
  if (selection) theme.selectionBackground = selection;
  for (const name of ANSI) {
    const plain = read(`terminal-ansi-${name}`);
    const bright = read(`terminal-ansi-bright-${name}`);
    if (plain) theme[name as AnsiKey] = plain;
    if (bright) theme[`bright${name[0]!.toUpperCase()}${name.slice(1)}` as AnsiKey] = bright;
  }
  return theme;
}

const NERD_FONTS = ["Cascadia Mono NF", "CaskaydiaMono Nerd Font Mono", "JetBrainsMono Nerd Font Mono", "FiraCode Nerd Font Mono", "Hack Nerd Font Mono", "MesloLGS NF"];
/**
 * The font Windows Terminal is set to comes first, then common fonts with the icons that prompt
 * themes (oh-my-posh, Starship) draw with, then the app's own monospace font.
 */
export function fontList(preferred: string | null | undefined): string {
  const own = getComputedStyle(document.body).getPropertyValue("--mono").trim() || "Consolas, monospace";
  return [preferred, ...NERD_FONTS].filter(Boolean).map((name) => `"${name}"`).concat(own).join(", ");
}

/**
 * The keys for the clipboard, as in Windows Terminal: Ctrl+C copies when text is selected and
 * interrupts otherwise; Ctrl+Shift+C always copies; Ctrl+V pastes. Paste is left to the browser,
 * which hands the clipboard to xterm.js as a paste, so programs see it as one. Returns true when
 * the key was one of these and must not be passed to the program.
 */
export function clipboardKey(term: Terminal, event: KeyboardEvent): boolean {
  if (event.type !== "keydown" || !event.ctrlKey || event.altKey || event.metaKey) return false;
  const key = event.key.toLowerCase();
  if (key === "c" && (event.shiftKey || term.hasSelection())) {
    if (term.hasSelection()) void navigator.clipboard.writeText(term.getSelection()).then(() => term.clearSelection()).catch(() => {});
    event.preventDefault();
    return true;
  }
  return key === "v";
}

/** Right-click copies the selection, or pastes when nothing is selected, as in Windows Terminal. Resolves to false when the clipboard could not be read. */
export async function copyOrPaste(term: Terminal): Promise<boolean> {
  if (term.hasSelection()) {
    await navigator.clipboard.writeText(term.getSelection()).catch(() => {});
    term.clearSelection();
    return true;
  }
  try {
    const text = await navigator.clipboard.readText();
    if (text) term.paste(text);
  } catch {
    return false;
  }
  term.focus();
  return true;
}
