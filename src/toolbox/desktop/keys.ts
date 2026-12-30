// "ctrl+shift+s" as Windows' key codes.
import { ToolError } from "../outputs";

const NAMED: Record<string, number> = {
  ctrl: 0x11, control: 0x11, shift: 0x10, alt: 0x12, win: 0x5b, windows: 0x5b, meta: 0x5b, cmd: 0x5b, super: 0x5b,
  enter: 0x0d, return: 0x0d, tab: 0x09, escape: 0x1b, esc: 0x1b, space: 0x20, backspace: 0x08, delete: 0x2e, del: 0x2e, insert: 0x2d, ins: 0x2d,
  up: 0x26, down: 0x28, left: 0x25, right: 0x27, arrowup: 0x26, arrowdown: 0x28, arrowleft: 0x25, arrowright: 0x27,
  home: 0x24, end: 0x23, pageup: 0x21, pgup: 0x21, pagedown: 0x22, pgdn: 0x22, printscreen: 0x2c, pause: 0x13, menu: 0x5d, apps: 0x5d, capslock: 0x14,
  plus: 0xbb, "=": 0xbb, minus: 0xbd, "-": 0xbd, ",": 0xbc, comma: 0xbc, ".": 0xbe, period: 0xbe, "/": 0xbf, "\\": 0xdc, ";": 0xba, "'": 0xde, "[": 0xdb, "]": 0xdd, "`": 0xc0,
};
const MODIFIERS = new Set([0x10, 0x11, 0x12, 0x5b]);

function code(name: string): number | undefined {
  const key = name.toLowerCase();
  if (NAMED[key] !== undefined) return NAMED[key];
  if (/^[a-z0-9]$/.test(key)) return key.toUpperCase().charCodeAt(0);
  const f = /^f(\d{1,2})$/.exec(key);
  if (f && Number(f[1]) >= 1 && Number(f[1]) <= 24) return 0x6f + Number(f[1]);
  return undefined;
}

/** One shortcut as key codes, modifiers first. */
export function chord(text: string): number[] {
  const given = text.trim();
  // "ctrl++" is ctrl and plus.
  const parts = given === "+" ? ["plus"] : given.replace(/\+\+$/, "+plus").split("+").map((part) => part.trim());
  const keys = parts.map((part) => {
    const found = part ? code(part) : undefined;
    if (found === undefined) throw new ToolError(`"${part || given}" is not a key. Keys look like enter, tab, esc, f5, a, ctrl+s, alt+f4, ctrl+shift+left. To type text use desktop_type.`);
    return found;
  });
  const modifiers = keys.filter((key) => MODIFIERS.has(key));
  const rest = keys.filter((key) => !MODIFIERS.has(key));
  if (rest.length > 1) throw new ToolError(`"${given}" holds more than one key besides ctrl, shift, alt and win. Give several shortcuts as a list, pressed in order.`);
  const has = (...codes: number[]) => codes.every((key) => keys.includes(key));
  if (has(0x5b, 0x4c)) throw new ToolError("win+l would lock the user's computer.");
  // The Windows key opens Start, Run (win+r), the power menu (win+x) and much else of Windows itself:
  // what follows would be typed there, outside the window that was judged.
  if (keys.includes(0x5b)) throw new ToolError(`"${given}" uses the Windows key, which works Windows itself rather than this window. Use desktop_action or app_launch for what it would open.`);
  if (has(0x11, 0x12, 0x2e)) throw new ToolError("Windows lets no program press ctrl+alt+delete.");
  if (has(0x11, 0x12, 0x10, 0x1b)) throw new ToolError("That is the user's shortcut for stopping all agents.");
  return [...new Set([...modifiers, ...rest])];
}

/**
 * Shortcuts that take the keyboard away from the window: to another window (alt+tab, alt+esc), to
 * Start (ctrl+esc), to whatever is behind a window that closes (alt+f4), or to the window's own
 * system menu (alt+space), whose letters close, move or minimize it. Shift and ctrl with them do the
 * same. This list cannot know every program's shortcuts (opensDialog names the usual ones for a
 * file dialog); the helper itself also stops before any key when the window in front is no longer
 * the judged one or one of its own, and an Open or Save dialog does not count as its own.
 */
export function movesFocus(codes: number[]): boolean {
  const has = (key: number) => codes.includes(key);
  return (has(0x12) && (has(0x09) || has(0x1b) || has(0x73) || has(0x20))) || (has(0x11) && has(0x1b) && !has(0x12));
}

/**
 * Shortcuts that commonly open a file dialog: open (ctrl+o), save and save as (ctrl+s,
 * ctrl+shift+s, f12), print (ctrl+p), which may ask where to print to a file. Keys after one would
 * be typed into that dialog, where a path and Enter open or run a file. The helper stops keys at
 * such a dialog as well; this keeps a list from being written for it.
 */
const DIALOG_CHORDS = [[0x11, 0x4f], [0x11, 0x53], [0x11, 0x10, 0x53], [0x11, 0x50], [0x7b]];
export function opensDialog(codes: number[]): boolean {
  return DIALOG_CHORDS.some((one) => one.length === codes.length && one.every((key) => codes.includes(key)));
}

/**
 * Office's shortcuts to its macros: the Visual Basic editor (alt+f11) and the list of macros
 * (alt+f8), where code is written and run. In an Office window they are commands (sensitive.ts),
 * and keys after one would land in the editor, so none may follow in the same call.
 */
export function opensCode(codes: number[]): boolean {
  return codes.includes(0x12) && (codes.includes(0x7a) || codes.includes(0x77));
}

export const chords = (keys: string | string[]): number[][] => {
  const list = Array.isArray(keys) ? keys : [keys];
  if (!list.length) throw new ToolError("Say which keys to press.");
  const out = list.map(chord);
  // The keys after one of these would land in another window than the one judged.
  const moving = out.findIndex(movesFocus);
  if (moving >= 0 && moving < out.length - 1) throw new ToolError(`"${list[moving]}" moves the keyboard to another window, so no keys may follow it in the same call: they would land there. Press it alone, then look again.`);
  const dialog = out.findIndex(opensDialog);
  if (dialog >= 0 && dialog < out.length - 1) throw new ToolError(`"${list[dialog]}" usually opens a dialog to open, save or print a file, so no keys may follow it in the same call: they would be typed there. Press it alone, then look again.`);
  const code = out.findIndex(opensCode);
  if (code >= 0 && code < out.length - 1) throw new ToolError(`"${list[code]}" opens Office's macro editor or list of macros, so no keys may follow it in the same call: they would be typed there. Press it alone, then look again.`);
  return out;
};

/** The character a key types on a US keyboard, alone and with shift. */
const CHARACTERS: Record<number, [string, string]> = {
  0x20: [" ", " "], 0xbb: ["=", "+"], 0xbd: ["-", "_"], 0xbc: [",", "<"], 0xbe: [".", ">"], 0xbf: ["/", "?"], 0xdc: ["\\", "|"], 0xba: [";", ":"],
  0xde: ["'", '"'], 0xdb: ["[", "{"], 0xdd: ["]", "}"], 0xc0: ["`", "~"],
  0x30: ["0", ")"], 0x31: ["1", "!"], 0x32: ["2", "@"], 0x33: ["3", "#"], 0x34: ["4", "$"], 0x35: ["5", "%"], 0x36: ["6", "^"], 0x37: ["7", "&"], 0x38: ["8", "*"], 0x39: ["9", "("],
};

/**
 * The keys that paste: ctrl+v (with shift or alt too, as paste special and paste as text have
 * it) and shift+insert. In a spreadsheet a paste is typing the clipboard's text.
 */
export function pastes(codes: number[]): boolean {
  if (codes.includes(0x11)) return codes.includes(0x56);
  return codes.includes(0x10) && codes.includes(0x2d) && codes.length === 2;
}

/**
 * The keys that open a menu or the ribbon's key tips (alt alone or with a key, f10, shift+f10, the
 * menu key), after which a letter can choose Paste: in a spreadsheet such a list may paste too.
 */
export function opensMenu(codes: number[]): boolean {
  return codes.includes(0x12) || codes.includes(0x79) || codes.includes(0x5d);
}

/**
 * What a list of keys types, as text: letters, digits and signs as a US keyboard has them, with
 * shift; every other key (enter, tab, arrows, a shortcut with ctrl or alt) ends a line. So what is
 * typed key by key is judged as typed text is. With `pasted`, a paste types that text.
 */
export function typedText(list: number[][], pasted?: string): string {
  return list.map((codes) => {
    if (pasted !== undefined && pastes(codes)) return pasted;
    const shift = codes.includes(0x10);
    const rest = codes.filter((key) => key !== 0x10);
    if (rest.length !== 1) return "\n";
    const key = rest[0]!;
    if (key >= 0x41 && key <= 0x5a) return String.fromCharCode(shift ? key : key + 32);
    return CHARACTERS[key]?.[shift ? 1 : 0] ?? "\n";
  }).join("");
}

/** alt+f4: asking a window to close has a message of its own, which needs no keyboard. */
export const isClose = (codes: number[]) => codes.length === 2 && codes[0] === 0x12 && codes[1] === 0x73;
