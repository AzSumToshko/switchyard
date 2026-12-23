// The keys an agent can press in a terminal, by name, as the characters a terminal sends for them.
import { ToolError } from "../outputs";

const PLAIN: Record<string, string> = {
  enter: "\r", return: "\r", tab: "\t", esc: "\x1b", escape: "\x1b", space: " ", backspace: "\x7f", bksp: "\x7f",
};
/** Keys sent as ESC [ <letter>, or ESC [ 1 ; <modifiers> <letter>. */
const LETTER: Record<string, string> = { up: "A", down: "B", right: "C", left: "D", home: "H", end: "F", f1: "P", f2: "Q", f3: "R", f4: "S" };
/** Keys sent as ESC [ <number> ~, or ESC [ <number> ; <modifiers> ~. */
const NUMBER: Record<string, number> = { insert: 2, ins: 2, delete: 3, del: 3, pageup: 5, pgup: 5, pagedown: 6, pgdn: 6, f5: 15, f6: 17, f7: 18, f8: 19, f9: 20, f10: 21, f11: 23, f12: 24 };
/** Windows' own way of writing a key press, for the ones the old codes cannot tell apart: virtual key, scan code, character. */
const WIN32: Record<string, [number, number, number]> = { esc: [27, 1, 27], escape: [27, 1, 27], enter: [13, 28, 13], return: [13, 28, 13], backspace: [8, 14, 8], bksp: [8, 14, 8], tab: [9, 15, 9], space: [32, 57, 32] };

const HELP = 'Keys look like "enter", "esc", "tab", "up", "pagedown", "f2", "ctrl+c", "alt+x", "shift+tab"; several as a list or with spaces between them.';

/**
 * One key as what the terminal is sent. `win32` says the terminal understands Windows' own key
 * records: then a lone Escape cannot be taken for the start of something longer, and Ctrl+Enter
 * is not the same as Enter.
 */
export function keyCode(name: string, win32 = true): string {
  const parts = name.trim() === "+" ? ["+"] : name.trim().split(/\+(?=.)/);
  const base = parts.pop() ?? "";
  const key = base.toLowerCase();
  const mods = new Set(parts.map((part) => part.toLowerCase()).map((part) => (part === "control" || part === "^" ? "ctrl" : part === "option" || part === "meta" ? "alt" : part)));
  for (const mod of mods) if (!["ctrl", "alt", "shift"].includes(mod)) throw new ToolError(`There is no key "${name}". ${HELP}`);
  const [ctrl, alt, shift] = [mods.has("ctrl"), mods.has("alt"), mods.has("shift")];
  const modifier = 1 + (shift ? 1 : 0) + (alt ? 2 : 0) + (ctrl ? 4 : 0);
  if (LETTER[key]) return modifier > 1 ? `\x1b[1;${modifier}${LETTER[key]}` : /^f\d$/.test(key) ? `\x1bO${LETTER[key]}` : `\x1b[${LETTER[key]}`;
  if (NUMBER[key]) return modifier > 1 ? `\x1b[${NUMBER[key]};${modifier}~` : `\x1b[${NUMBER[key]}~`;
  if (PLAIN[key]) {
    if (key === "tab" && shift && !ctrl && !alt) return "\x1b[Z";
    const record = WIN32[key]!;
    if (win32 && (key.startsWith("esc") || modifier > 1)) {
      const state = (shift ? 0x10 : 0) | (ctrl ? 0x8 : 0) | (alt ? 0x2 : 0);
      const char = ctrl && record[2] === 13 ? 10 : ctrl && record[2] === 8 ? 127 : record[2];
      return [1, 0].map((down) => `\x1b[${record[0]};${record[1]};${char};${down};${state};1_`).join("");
    }
    if (ctrl && key === "space") return "\0";
    if (ctrl && record[2] === 8) return "\x08";
    return `${alt ? "\x1b" : ""}${PLAIN[key]}`;
  }
  if ([...base].length !== 1) throw new ToolError(`There is no key "${name}". ${HELP}`);
  let char = shift ? base.toUpperCase() : ctrl ? key : base;
  if (ctrl) {
    const code = char.toUpperCase().charCodeAt(0);
    if (code < 0x40 || code > 0x5f) throw new ToolError(`A terminal has no code for "${name}". ${HELP}`);
    char = String.fromCharCode(code - 0x40);
  }
  return `${alt ? "\x1b" : ""}${char}`;
}

/** Keys as an agent gives them: a list, or names with spaces between them. */
export function keyNames(keys: string | string[] | undefined): string[] {
  if (keys === undefined) return [];
  return (Array.isArray(keys) ? keys : [keys]).flatMap((entry) => String(entry).trim().split(/\s+/)).filter(Boolean);
}
