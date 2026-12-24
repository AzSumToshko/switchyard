// Reads JSON the way Zed and VS Code write their settings files: with comments and with a comma
// after the last item. It is a reader of its own, not JSON.parse over cleaned text, because the
// two files it is for (the user's keymap and snippets) are written by hand: a mistake has to be
// reported with the line it is on, and each name has to be traced back to its line.

/** Where the parts of a text that was read stand in it. Lines count from one. */
export interface JsoncPlaces {
  /** The line an object or a list opens on. */
  lineOf(value: unknown): number | undefined;
  /** The line a name of an object is written on. */
  keyLine(object: unknown, key: string): number | undefined;
  /** The line an item of a list starts on. */
  itemLine(list: unknown, index: number): number | undefined;
}

/**
 * Something to tell about a file the user wrote. An "error" means it could not be read at all
 * and nothing of it is used; a "problem" means one part of it is left out; a "note" is for
 * knowing, and nothing is left out because of it.
 */
export interface FileProblem { level: "error" | "problem" | "note"; line?: number; text: string }

export type Jsonc =
  | { ok: true; /** Undefined when the text holds nothing but space and comments. */ value: unknown; places: JsoncPlaces }
  | { ok: false; message: string; line: number; column: number };

const ESCAPES: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
const PLAIN = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;
/** Deeper than this is not a keymap or a list of snippets, and reading it would only use up the stack. */
const MAX_DEPTH = 64;

class Mistake extends Error {
  constructor(message: string, readonly pos: number) { super(message); }
}

export function parseJsonc(text: string): Jsonc {
  let at = 0;
  let line = 1;
  const lines = new WeakMap<object, number>();
  const keys = new WeakMap<object, Map<string, number>>();
  const items = new WeakMap<object, number[]>();
  function fail(message: string, pos = at): never { throw new Mistake(message, pos); }

  // Line breaks are only ever passed here: a text in quotes cannot hold one.
  const skip = (): void => {
    for (;;) {
      const char = text[at];
      if (char === "\n") { at++; line++; }
      else if (char === " " || char === "\t" || char === "\r" || char === "﻿") at++;
      else if (char === "/" && text[at + 1] === "/") { while (at < text.length && text[at] !== "\n") at++; }
      else if (char === "/" && text[at + 1] === "*") {
        const end = text.indexOf("*/", at + 2);
        if (end < 0) fail("A comment that starts with /* is never closed.");
        for (let index = at; index < end; index++) if (text[index] === "\n") line++;
        at = end + 2;
      } else return;
    }
  };

  const string = (): string => {
    const start = at++;
    let out = "";
    for (;;) {
      const char = text[at];
      if (char === undefined || char === "\n" || char === "\r") fail("A text in double quotes is not closed on its line.", start);
      if (char === '"') { at++; return out; }
      if (char !== "\\") { out += char; at++; continue; }
      const next = text[at + 1] ?? "";
      if (next === "u") {
        const hex = text.slice(at + 2, at + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail("\\u is followed by four letters or digits of a character's number.");
        out += String.fromCharCode(parseInt(hex, 16));
        at += 6;
      } else {
        const plain = ESCAPES[next];
        if (plain === undefined) fail(`\\${next} means nothing in JSON. A backslash itself is written \\\\.`);
        out += plain;
        at += 2;
      }
    }
  };

  const value = (depth: number): unknown => {
    skip();
    const char = text[at];
    if (char === undefined) fail("The text ends where a value was expected.");
    if (depth > MAX_DEPTH) fail("This is nested too deeply to be read.");
    if (char === '"') return string();
    if (char === "{") {
      const made: Record<string, unknown> = {};
      const where = new Map<string, number>();
      lines.set(made, line);
      keys.set(made, where);
      const opened = at++;
      for (;;) {
        skip();
        if (text[at] === "}") { at++; return made; }
        if (text[at] === undefined) fail("A { is never closed.", opened);
        if (text[at] !== '"') fail("A name in double quotes was expected here.");
        const nameLine = line;
        const name = string();
        skip();
        if (text[at] !== ":") fail("A colon was expected after the name.");
        at++;
        const held = value(depth + 1);
        // Defined, not assigned: a name such as "__proto__" must stay an ordinary name.
        Object.defineProperty(made, name, { value: held, enumerable: true, writable: true, configurable: true });
        where.set(name, nameLine);
        // A missing comma is reported where it belongs, after the value, not where the next line starts.
        const after = at;
        skip();
        if (text[at] === ",") { at++; continue; }
        if (text[at] === "}") { at++; return made; }
        if (text[at] === undefined) fail("A { is never closed.", opened);
        fail("A comma or a } is missing after this.", after);
      }
    }
    if (char === "[") {
      const made: unknown[] = [];
      const where: number[] = [];
      lines.set(made, line);
      items.set(made, where);
      const opened = at++;
      for (;;) {
        skip();
        if (text[at] === "]") { at++; return made; }
        if (text[at] === undefined) fail("A [ is never closed.", opened);
        where.push(line);
        made.push(value(depth + 1));
        const after = at;
        skip();
        if (text[at] === ",") { at++; continue; }
        if (text[at] === "]") { at++; return made; }
        if (text[at] === undefined) fail("A [ is never closed.", opened);
        fail("A comma or a ] is missing after this.", after);
      }
    }
    PLAIN.lastIndex = at;
    const plain = PLAIN.exec(text)?.[0];
    if (plain === undefined || /[\w.+-]/.test(text[at + plain.length] ?? "")) {
      const shown = /^[^\s,:\]}"]{1,24}/.exec(text.slice(at, at + 24))?.[0] ?? char;
      fail(`${shown} is not a value. A text goes in double quotes.`);
    }
    at += plain.length;
    return plain === "true" ? true : plain === "false" ? false : plain === "null" ? null : Number(plain);
  };

  const places: JsoncPlaces = {
    lineOf: (held) => (typeof held === "object" && held !== null ? lines.get(held) : undefined),
    keyLine: (object, key) => (typeof object === "object" && object !== null ? keys.get(object)?.get(key) : undefined),
    itemLine: (list, index) => (typeof list === "object" && list !== null ? items.get(list)?.[index] : undefined),
  };
  try {
    skip();
    if (at >= text.length) return { ok: true, value: undefined, places };
    const read = value(0);
    skip();
    if (at < text.length) fail("There is more text after the end.");
    return { ok: true, value: read, places };
  } catch (err) {
    if (!(err instanceof Mistake)) throw err;
    const before = text.slice(0, err.pos);
    const lineStart = before.lastIndexOf("\n") + 1;
    return { ok: false, message: err.message, line: before.split("\n").length, column: err.pos - lineStart + 1 };
  }
}
