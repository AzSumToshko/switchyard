// Which characters one piece of a regular expression matches, exactly: a letter, an escape, a class
// or the dot, read with the flags it stands under. The shape check (saferegex.ts) asks whether two
// repeats can match the same character; it used to try a sample of characters, and every review
// found a character the sample missed. Here each piece is a list of ranges, so two pieces share a
// character exactly when their ranges meet.
//
// Without u or v, a pattern reads its text as UTF-16 units, so the ranges are of units (0 to FFFF);
// with u or v, of code points (0 to 10FFFF, lone surrogates included). Where JavaScript's own rules
// are long (case folding, Unicode properties), the answer is taken from a real RegExp, once, and kept.

/** Characters as sorted ranges that neither overlap nor touch: [first, last, first, last, ...]. */
export type Ranges = number[];

/** The last character a pattern can read: a UTF-16 unit without u or v, a code point with. */
export const lastChar = (unicode: boolean) => (unicode ? 0x10ffff : 0xffff);

/** Ranges from pairs in any order. */
export function rangesOf(pairs: number[]): Ranges {
  const order: [number, number][] = [];
  for (let n = 0; n < pairs.length; n += 2) order.push([pairs[n]!, pairs[n + 1]!]);
  order.sort((a, b) => a[0] - b[0]);
  const out: Ranges = [];
  for (const [first, last] of order) {
    if (out.length && first <= out[out.length - 1]! + 1) out[out.length - 1] = Math.max(out[out.length - 1]!, last);
    else out.push(first, last);
  }
  return out;
}

/** Every character up to `top` that is not in the ranges. */
export function othersOf(ranges: Ranges, top: number): Ranges {
  const out: Ranges = [];
  let next = 0;
  for (let n = 0; n < ranges.length; n += 2) {
    if (ranges[n]! > next) out.push(next, ranges[n]! - 1);
    next = ranges[n + 1]! + 1;
  }
  if (next <= top) out.push(next, top);
  return out;
}

/** Whether two lists of ranges share a character. */
export function meet(a: Ranges, b: Ranges): boolean {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i + 1]! < b[j]!) i += 2;
    else if (b[j + 1]! < a[i]!) j += 2;
    else return true;
  }
  return false;
}

/** Both lists' characters. */
export const joinRanges = (a: Ranges, b: Ranges): Ranges => (!a.length ? b : !b.length ? a : rangesOf([...a, ...b]));

// ---- every character, as text a real RegExp can be run over ----

/**
 * The 65,536 UTF-16 units in one string, in an order where no unit that may start a pair is
 * followed by one that may end it. With u, JavaScriptCore takes not only D800-DBFF but also
 * F800-FBFF as the start of a pair, and DC00-DFFF or FC00-FFFF as its end (Bun 1.3.14: /^.$/u
 * matches "\uFBFF\uFC00" as one character), so both kinds are kept apart.
 */
const BLOCKS: [number, number][] = [
  [0, 0xd7ff],
  [0xdc00, 0xdfff],
  [0xfc00, 0xffff],
  [0xd800, 0xdbff],
  [0xe000, 0xfbff],
];
/** Where each block starts in the string. */
const BLOCK_AT = BLOCKS.map((_, n) => BLOCKS.slice(0, n).reduce((all, [first, last]) => all + last - first + 1, 0));
let allUnits: string | undefined;
function everyUnit(): string {
  if (allUnits) return allUnits;
  const parts: string[] = [];
  for (const [first, last] of BLOCKS) {
    for (let at = first; at <= last; at += 4096) parts.push(String.fromCharCode(...Array.from({ length: Math.min(4096, last - at + 1) }, (_, n) => at + n)));
  }
  return (allUnits = parts.join(""));
}

/** Every code point past FFFF, each as its pair of units. */
let allAstral: string | undefined;
function everyAstral(): string {
  if (allAstral) return allAstral;
  const parts: string[] = [];
  for (let at = 0x10000; at <= 0x10ffff; at += 4096) parts.push(String.fromCodePoint(...Array.from({ length: Math.min(4096, 0x110000 - at) }, (_, n) => at + n)));
  return (allAstral = parts.join(""));
}

/**
 * The characters a one-character pattern matches, asked of JavaScript itself: it is run over every
 * character in turn, as a repeat, and each run it matches becomes a range. With u or v that reads
 * 1.1 million code points (about 15 ms here), so callers keep the answer.
 */
export function rangesByRegExp(source: string, flags: string, bmpOnly = false): Ranges {
  const unicode = /[uv]/.test(flags) && !bmpOnly;
  const runs = new RegExp(`(?:${source})+`, `${flags.replace(/[^iuvs]/g, "")}g`);
  const pairs: number[] = [];
  for (const found of everyUnit().matchAll(runs)) {
    // A run may cross from one block to the next.
    let from = found.index;
    const end = found.index + found[0].length;
    while (from < end) {
      let block = BLOCK_AT.length - 1;
      while (BLOCK_AT[block]! > from) block--;
      const to = Math.min(end, BLOCK_AT[block + 1] ?? 0x10000);
      pairs.push(BLOCKS[block]![0] + from - BLOCK_AT[block]!, BLOCKS[block]![0] + to - 1 - BLOCK_AT[block]!);
      from = to;
    }
  }
  if (unicode) for (const found of everyAstral().matchAll(runs)) pairs.push(0x10000 + found.index / 2, 0x10000 + (found.index + found[0].length) / 2 - 1);
  return rangesOf(pairs);
}

// ---- case folding ----

/**
 * The characters that are the same under the i flag, as JavaScript's own RegExp says: groups of
 * two or more, and every member of one in order. Without u, i compares upper case (so k and the
 * Kelvin sign differ); with u or v, Unicode's simple case folding (so they are the same, and so are
 * U+0390 and U+1FD3, which neither case mapping joins). Built once per kind, in about 50 ms (units)
 * or 150 ms (code points), when a pattern first uses i.
 */
interface Folding {
  groups: number[][];
  /** Every character of a group, sorted, and which group it is in. */
  members: Int32Array;
  groupOf: Int32Array;
}
const foldings: { units?: Folding; points?: Folding } = {};

const escapeChar = (code: number, unicode: boolean) => (unicode ? `\\u{${code.toString(16)}}` : `\\u${code.toString(16).padStart(4, "0")}`);
const charOf = (code: number, unicode: boolean) => (unicode ? String.fromCodePoint(code) : String.fromCharCode(code));

function folding(unicode: boolean): Folding {
  const key = unicode ? "points" : "units";
  const known = foldings[key];
  if (known) return known;
  const flags = unicode ? "iu" : "i";
  // Every character that has a case, or changes under a case mapping or folding: the only ones that
  // can be the same as another under i.
  const listed = new Set<number>();
  const addRanges = (ranges: Ranges) => {
    for (let n = 0; n < ranges.length; n += 2) for (let code = ranges[n]!; code <= ranges[n + 1]! && code <= lastChar(unicode); code++) listed.add(code);
  };
  addRanges(rangesByRegExp("[\\p{Cased}\\p{CWCF}\\p{CWCM}]", "u", !unicode));
  const groups: number[][] = [];
  for (;;) {
    const all = [...listed].sort((a, b) => a - b);
    // One space between them: two characters side by side could be read as one pair (above).
    const text = all.map((code) => charOf(code, unicode)).join(" ");
    const placed = new Set<number>();
    groups.length = 0;
    for (const code of all) {
      if (placed.has(code)) continue;
      const same = [...text.matchAll(new RegExp(escapeChar(code, unicode), `${flags}g`))].map((found) => (unicode ? found[0].codePointAt(0)! : found[0].charCodeAt(0)));
      for (const one of same) placed.add(one);
      if (same.length > 1) groups.push(same.sort((a, b) => a - b));
    }
    // Whether a character outside the list is the same as one in it: then it joins the list, and
    // the groups are made again. (None is, on Bun 1.3.14; this makes the table exact all the same.)
    const before = listed.size;
    addRanges(rangesByRegExp(`[${all.map((code) => escapeChar(code, unicode)).join("")}]`, flags));
    if (listed.size === before) break;
  }
  const pairs = groups.flatMap((group, at) => group.map((code) => [code, at] as const)).sort((a, b) => a[0] - b[0]);
  return (foldings[key] = { groups, members: Int32Array.from(pairs, (pair) => pair[0]), groupOf: Int32Array.from(pairs, (pair) => pair[1]) });
}

/** The ranges with every character that is the same as one of them under i. */
export function folded(ranges: Ranges, unicode: boolean): Ranges {
  const { groups, members, groupOf } = folding(unicode);
  const found = new Set<number>();
  let m = 0;
  for (let n = 0; n < ranges.length && m < members.length; n += 2) {
    while (m < members.length && members[m]! < ranges[n]!) m++;
    while (m < members.length && members[m]! <= ranges[n + 1]!) found.add(groupOf[m++]!);
  }
  if (!found.size) return ranges;
  const extra: number[] = [];
  for (const at of found) for (const code of groups[at]!) extra.push(code, code);
  return joinRanges(ranges, rangesOf(extra));
}

// ---- reading one piece ----

/** What \s matches: JavaScript's white space and line ends. */
const SPACES = rangesOf([0x09, 0x0d, 0x20, 0x20, 0xa0, 0xa0, 0x1680, 0x1680, 0x2000, 0x200a, 0x2028, 0x2029, 0x202f, 0x202f, 0x205f, 0x205f, 0x3000, 0x3000, 0xfeff, 0xfeff]);
/** The line ends the dot does not match without s. */
const LINE_ENDS = rangesOf([0x0a, 0x0a, 0x0d, 0x0d, 0x2028, 0x2029]);
const DIGITS: Ranges = [0x30, 0x39];
const WORD = rangesOf([0x30, 0x39, 0x41, 0x5a, 0x5f, 0x5f, 0x61, 0x7a]);
/** With u or v and i, \w also matches the long s and the Kelvin sign, which fold into it. */
const WORD_FOLDED = rangesOf([...WORD, 0x17f, 0x17f, 0x212a, 0x212a]);

/** A piece that cannot be read here: it is taken to match anything, which can only refuse more. */
class Unknown extends Error {}

/**
 * With u or v, JavaScriptCore reads some pairs of units that are no surrogate pair as one character
 * past U+10FFFF (BLOCKS above), and only what is negated (the dot, \W, [^...], \P{...}) matches it.
 * Such a pair is also two characters to a piece that matches its halves, so a piece that matches a
 * unit from D800 to FFFF, or is negated, counts as matching this one made-up character too: two such
 * pieces always share it.
 */
export const PAST_LAST = 0x110000;
const NEGATED = /^\.$|^\[\^|\\[DWSP]/;

/** Answers already asked of JavaScript, by flags and text. */
const asked = new Map<string, Ranges>();
/** How many new answers one check may ask for (about 15 ms each with u); past that a piece may match anything. */
const NEW_ASKS = 6;
let asksLeft = NEW_ASKS;

/** Called at the start of each check: it may ask JavaScript about a few new pieces. */
export function newCheck(): void {
  asksLeft = NEW_ASKS;
}

/**
 * The characters one piece matches: a letter, an escape, a class or the dot, as saferegex.ts's
 * pieces() cut it, read with `flags` (the pattern's, changed by groups such as (?i:...)). Anything
 * it cannot read exactly is taken to match every character, which can only refuse more.
 */
export function charsOf(source: string, flags: string): Ranges {
  const unicode = /[uv]/.test(flags);
  let ranges: Ranges;
  try {
    ranges = readPiece(source, flags, unicode);
  } catch (error) {
    if (!(error instanceof Unknown)) throw error;
    return unicode ? [0, PAST_LAST] : [0, 0xffff];
  }
  if (unicode && (NEGATED.test(source) || meet(ranges, [0xd800, 0xffff]))) ranges = joinRanges(ranges, [PAST_LAST, PAST_LAST]);
  return ranges;
}

function readPiece(source: string, flags: string, unicode: boolean): Ranges {
  const fold = flags.includes("i");
  const top = lastChar(unicode);
  if (source === ".") return flags.includes("s") ? [0, top] : othersOf(LINE_ENDS, top);
  // With u or v, a class or a Unicode property is JavaScript's own answer: its rules for these
  // under i are long, and JavaScriptCore's differ from the standard's (Bun 1.3.14: /[^a-z]/ui
  // matches the long s, which folds to s).
  if (unicode && (source.startsWith("[") || /^\\[pP]/.test(source))) return byRegExp(source, flags);
  if (source.startsWith("[")) return readClass(source, flags, unicode);
  const one = source.startsWith("\\") ? readEscape(source, 0, unicode, false, fold) : { code: unicode ? source.codePointAt(0)! : source.charCodeAt(0), end: unicode && source.codePointAt(0)! > 0xffff ? 2 : 1 };
  if (one.end !== source.length) throw new Unknown();
  const ranges = one.set ?? [one.code!, one.code!];
  return fold ? folded(ranges, unicode) : ranges;
}

function byRegExp(source: string, flags: string): Ranges {
  const key = `${flags}/${source}`;
  const known = asked.get(key);
  if (known) return known;
  if (asksLeft <= 0) throw new Unknown();
  asksLeft--;
  let ranges: Ranges;
  try {
    ranges = rangesByRegExp(source, flags);
  } catch {
    throw new Unknown();
  }
  if (asked.size > 500) asked.clear();
  asked.set(key, ranges);
  return ranges;
}

function readClass(source: string, flags: string, unicode: boolean): Ranges {
  const fold = flags.includes("i");
  const top = lastChar(unicode);
  if (!source.endsWith("]") || source.length < 2) throw new Unknown();
  const negated = source[1] === "^";
  const body = source.slice(negated ? 2 : 1, -1);
  // With v a class may hold classes of its own, intersections, differences and strings (read by
  // byRegExp, not here).
  if (flags.includes("v")) throw new Unknown();
  const pairs: number[] = [];
  let i = 0;
  const atom = (): { code?: number; set?: Ranges } => {
    if (body[i] === "\\") {
      const one = readEscape(body, i, unicode, true, fold);
      i = one.end;
      return one;
    }
    const code = unicode ? body.codePointAt(i)! : body.charCodeAt(i);
    i += code > 0xffff ? 2 : 1;
    return { code };
  };
  while (i < body.length) {
    const from = atom();
    if (body[i] === "-" && i + 1 < body.length) {
      const rest = i;
      i++;
      const to = atom();
      if (from.code !== undefined && to.code !== undefined) {
        if (to.code < from.code) throw new Unknown();
        pairs.push(from.code, to.code);
        continue;
      }
      // Without u, [\w-z] is \w, a dash and z.
      if (unicode) throw new Unknown();
      i = rest;
    }
    if (from.set) pairs.push(...from.set);
    else pairs.push(from.code!, from.code!);
  }
  let ranges = rangesOf(pairs);
  if (fold) ranges = folded(ranges, unicode);
  return negated ? othersOf(ranges, top) : ranges;
}

const HEX = /^[0-9a-f]+$/i;

/**
 * One escape at `at` (its backslash): a character's code, or a class's ranges (\d, \w, \s and the
 * others), and where it ends. As JavaScript reads it without u (loosely: \x without two hex digits
 * is an x, \c without a letter a backslash, \8 an 8) or with u or v (strictly).
 */
function readEscape(text: string, at: number, unicode: boolean, inClass: boolean, fold: boolean): { code?: number; set?: Ranges; end: number } {
  const next = text[at + 1];
  if (next === undefined) throw new Unknown();
  const top = lastChar(unicode);
  const end = at + 2;
  const word = unicode && fold ? WORD_FOLDED : WORD;
  switch (next) {
    case "d":
      return { set: DIGITS, end };
    case "D":
      return { set: othersOf(DIGITS, top), end };
    case "w":
      return { set: word, end };
    case "W":
      return { set: othersOf(word, top), end };
    case "s":
      return { set: SPACES, end };
    case "S":
      return { set: othersOf(SPACES, top), end };
    case "t":
      return { code: 9, end };
    case "n":
      return { code: 10, end };
    case "v":
      return { code: 11, end };
    case "f":
      return { code: 12, end };
    case "r":
      return { code: 13, end };
    case "b":
      // \b is a place outside a class, and a backspace inside one.
      if (!inClass) throw new Unknown();
      return { code: 8, end };
    case "x": {
      const hex = text.slice(end, end + 2);
      if (hex.length === 2 && HEX.test(hex)) return { code: parseInt(hex, 16), end: end + 2 };
      if (unicode) throw new Unknown();
      return { code: 0x78, end };
    }
    case "u": {
      if (unicode && text[end] === "{") {
        const close = text.indexOf("}", end);
        const hex = text.slice(end + 1, close);
        if (close < 0 || !HEX.test(hex) || parseInt(hex, 16) > 0x10ffff) throw new Unknown();
        return { code: parseInt(hex, 16), end: close + 1 };
      }
      const hex = text.slice(end, end + 4);
      if (hex.length === 4 && HEX.test(hex)) {
        const code = parseInt(hex, 16);
        // With u, 😀 is one character, U+1F600.
        const low = text.slice(end + 4, end + 10);
        if (unicode && code >= 0xd800 && code <= 0xdbff && /^\\u[0-9a-f]{4}$/i.test(low)) {
          const trail = parseInt(low.slice(2), 16);
          if (trail >= 0xdc00 && trail <= 0xdfff) return { code: 0x10000 + ((code - 0xd800) << 10) + (trail - 0xdc00), end: end + 10 };
        }
        return { code, end: end + 4 };
      }
      if (unicode) throw new Unknown();
      return { code: 0x75, end };
    }
    case "c": {
      const letter = text[end] ?? "";
      if (/[a-z]/i.test(letter) || (!unicode && inClass && /[0-9_]/.test(letter))) return { code: letter.charCodeAt(0) % 32, end: end + 1 };
      if (unicode) throw new Unknown();
      // Without u, \c not followed by a letter is a backslash; the c is read after it.
      return { code: 0x5c, end: at + 1 };
    }
    case "k":
      if (unicode) throw new Unknown();
      return { code: 0x6b, end };
    case "p":
    case "P":
    case "q":
      // A property with u is read as a whole (property); without, \p is the letter p.
      if (unicode) throw new Unknown();
      return { code: next.charCodeAt(0), end };
  }
  if (/[0-9]/.test(next)) {
    if (unicode) {
      if (next === "0" && !/[0-9]/.test(text[end] ?? "")) return { code: 0, end };
      throw new Unknown();
    }
    // Outside a class \1 to \9 refer back to a group (refused before this is asked); inside one, and
    // \0 anywhere, they are octal: up to three digits from 0 to 377. \8 and \9 are the digits.
    if (next === "8" || next === "9") {
      if (!inClass) throw new Unknown();
      return { code: next.charCodeAt(0), end };
    }
    if (!inClass && next !== "0") throw new Unknown();
    const digits = /^[0-7]{0,2}/.exec(text.slice(end, end + 2))![0].slice(0, next <= "3" ? 2 : 1);
    return { code: parseInt(next + digits, 8), end: end + digits.length };
  }
  // Any other escaped character is itself.
  const code = unicode ? text.codePointAt(at + 1)! : text.charCodeAt(at + 1);
  return { code, end: at + 1 + (code > 0xffff ? 2 : 1) };
}
