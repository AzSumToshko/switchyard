// Hides the values of secrets in text: «secret:name» stands where a value was.
//
// A value rarely comes back only as it went in. A server echoes it URL-encoded, a header holds it
// in base64 inside a longer string, JSON escapes its quotes, a terminal breaks it over two lines,
// a snapshot cuts it off. Each of these forms is looked for. What cannot be caught is a value
// someone changed on purpose (reversed, encrypted, sent letter by letter).

/** Shorter than this, hiding a value would blank out half of every answer, so such secrets are not used. */
export const MIN_VALUE = 4;

/** What is between two halves of a value broken over lines: real line breaks, and JSON's written ones. */
const BREAK = /\\[rn]|[\r\n]/g;
/** From this length on, the start or the end of a value alone is hidden too: answers are cut to a length. */
const PARTIAL_FROM = 12;

/** The base64 of a value inside longer data: it looks different at each of the three offsets a byte can have. */
function base64Within(value: string): string[] {
  const bytes = Buffer.from(value, "utf8");
  return [0, 1, 2].flatMap((offset) => {
    const text = Buffer.concat([Buffer.alloc(offset), bytes]).toString("base64").replace(/=+$/, "");
    // The first and last characters also hold bits of the neighbours, so only what is between is sure.
    const from = Math.ceil((offset * 8) / 6);
    const whole = text.slice(from, Math.floor(((offset + bytes.length) * 8) / 6));
    return whole.length >= MIN_VALUE + 1 ? [whole] : [];
  });
}

/** Every way a value is looked for. */
export function formsOf(value: string): string[] {
  const forms = new Set<string>([value]);
  // One line of a key or of a longer text is as secret as the whole of it.
  if (/[\r\n]/.test(value)) for (const line of value.split(/[\r\n]+/)) if (line.trim().length >= 20 && !/^-----/.test(line)) forms.add(line.trim());
  for (const plain of [...forms]) {
    const url = encodeURIComponent(plain);
    // encodeURIComponent leaves !'()* alone; stricter encoders do not.
    const strict = url.replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
    const lower = (text: string) => text.replace(/%[0-9A-F]{2}/g, (code) => code.toLowerCase());
    // As a form is sent, which also changes ~.
    const sent = new URLSearchParams({ v: plain }).toString().slice(2);
    for (const form of [url, strict, sent]) for (const spaced of [form, form.replace(/%20/g, "+")]) forms.add(spaced).add(lower(spaced));
    const json = JSON.stringify(plain).slice(1, -1);
    forms.add(json).add(json.replace(/\//g, "\\/")).add(JSON.stringify(json).slice(1, -1));
    const html = plain.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    forms.add(html).add(html.replace(/"/g, "&quot;").replace(/'/g, "&#39;"));
    for (const base64 of [Buffer.from(plain, "utf8").toString("base64"), Buffer.from(plain, "utf8").toString("base64").replace(/=+$/, ""), ...base64Within(plain)]) {
      forms.add(base64).add(base64.replace(/\+/g, "-").replace(/\//g, "_"));
      forms.add(encodeURIComponent(base64));
    }
    const hex = Buffer.from(plain, "utf8").toString("hex");
    forms.add(hex).add(hex.toUpperCase());
  }
  return [...forms].filter((form) => form.length >= MIN_VALUE);
}

type Range = [from: number, to: number, name: string];

/** Where a form is in a text, whole or (a long one) cut off at either end. */
function find(text: string, form: string, name: string, into: Range[]): void {
  if (form.length < PARTIAL_FROM) {
    for (let at = text.indexOf(form); at >= 0; at = text.indexOf(form, at + form.length)) into.push([at, at + form.length, name]);
    return;
  }
  const anchor = Math.min(16, Math.ceil(form.length * 0.66));
  const head = form.slice(0, anchor);
  for (let at = text.indexOf(head); at >= 0; ) {
    let length = anchor;
    while (length < form.length && text[at + length] === form[length]) length++;
    into.push([at, at + length, name]);
    at = text.indexOf(head, at + length);
  }
  const tail = form.slice(-anchor);
  for (let at = text.indexOf(tail); at >= 0; at = text.indexOf(tail, at + anchor)) {
    let length = anchor;
    while (length < form.length && at + anchor - length > 0 && text[at + anchor - length - 1] === form[form.length - length - 1]) length++;
    into.push([at + anchor - length, at + anchor, name]);
  }
}

/** The text without its line breaks, and where each of its characters was. */
function squeeze(text: string): { text: string; at: (index: number) => number } | undefined {
  const cuts: [index: number, removed: number][] = [];
  let removed = 0;
  const out = text.replace(BREAK, (found, index: number) => {
    removed += found.length;
    cuts.push([index + found.length - removed, removed]);
    return "";
  });
  if (!cuts.length) return undefined;
  return {
    text: out,
    at(index) {
      let low = 0;
      let high = cuts.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (cuts[middle]![0] <= index) low = middle + 1;
        else high = middle;
      }
      return index + (low ? cuts[low - 1]![1] : 0);
    },
  };
}

/** Holds the values in use and replaces them in any text given to it. */
export class Redactor {
  private values = new Map<string, { name: string; forms: string[]; squeezed: string[] }>();

  /** From now on this value is hidden, for as long as the daemon runs: answers may still hold it later. */
  add(name: string, value: string): void {
    if (value.length < MIN_VALUE || this.values.get(value)?.name === name) return;
    const forms = formsOf(value);
    this.values.set(value, { name, forms, squeezed: [...new Set(forms.map((form) => form.replace(BREAK, "")))].filter((form) => form.length >= MIN_VALUE) });
  }

  /** The values held, each with its name. */
  entries(): { name: string; value: string }[] {
    return [...this.values].map(([value, { name }]) => ({ name, value }));
  }

  readonly clean = (text: string): string => {
    if (!this.values.size || typeof text !== "string" || text.length < MIN_VALUE) return text;
    const ranges: Range[] = [];
    const flat = squeeze(text);
    for (const { name, forms, squeezed } of this.values.values()) {
      for (const form of forms) find(text, form, name, ranges);
      if (!flat) continue;
      const found: Range[] = [];
      for (const form of squeezed) find(flat.text, form, name, found);
      for (const [from, to] of found) ranges.push([flat.at(from), flat.at(to - 1) + 1, name]);
    }
    if (!ranges.length) return text;
    ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    let out = "";
    let done = 0;
    for (let i = 0; i < ranges.length; ) {
      const [from, , name] = ranges[i]!;
      let to = ranges[i]![1];
      // Forms overlap (the base64 at one offset and the whole of it): one mark for all of them.
      for (i++; i < ranges.length && ranges[i]![0] < to; i++) to = Math.max(to, ranges[i]![1]);
      out += `${text.slice(done, from)}«secret:${name}»`;
      done = to;
    }
    return out + text.slice(done);
  };
}
