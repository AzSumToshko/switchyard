// Things drawn as buttons that are not <button> elements (role="button") must work from the
// keyboard as a button does: Enter and Space both press it. And no such thing sits inside a real
// <button>, where the keyboard can never reach it. The sources are read as text; nothing is drawn.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const root = join(import.meta.dir, "..", "ui", "src");
const sources = (readdirSync(root, { recursive: true }) as string[]).filter((name) => name.endsWith(".tsx")).map((name) => join(root, name));

/** The opening tag that holds the text at `at`, with what is inside its braces skipped over. */
function tagAround(text: string, at: number): { start: number; tag: string } {
  const start = text.lastIndexOf("<", at);
  let depth = 0;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (char === "{") depth++;
    else if (char === "}") depth--;
    else if (char === ">" && depth === 0 && text[index - 1] !== "=") return { start, tag: text.slice(start, index + 1) };
  }
  return { start, tag: text.slice(start) };
}

/** The text of a prop's braces in a tag, or undefined. */
function prop(tag: string, name: string): string | undefined {
  const from = tag.indexOf(`${name}={`);
  if (from < 0) return undefined;
  let depth = 0;
  for (let index = from + name.length + 1; index < tag.length; index++) {
    if (tag[index] === "{") depth++;
    else if (tag[index] === "}" && --depth === 0) return tag.slice(from + name.length + 2, index);
  }
  return undefined;
}

/** A key handler that presses on Enter and on Space: the shared ones, or one that names both keys. */
const pressesOnBoth = (handler: string) => /^(pressKey|cardKeys)\(/.test(handler.trim()) || (handler.includes('"Enter"') && handler.includes('" "'));

test('every role="button" answers Enter and Space', () => {
  const wrong: string[] = [];
  for (const file of sources) {
    const text = readFileSync(file, "utf8");
    for (const found of text.matchAll(/role="button"/g)) {
      const { start, tag } = tagAround(text, found.index!);
      const where = `${relative(root, file)}:${text.slice(0, start).split("\n").length}`;
      const keys = prop(tag, "onKeyDown");
      if (!keys) wrong.push(`${where} has no key handler`);
      else if (!pressesOnBoth(keys)) wrong.push(`${where} does not press on both Enter and Space`);
    }
  }
  expect(wrong).toEqual([]);
});

test('no role="button" sits inside a <button>', () => {
  const wrong: string[] = [];
  for (const file of sources) {
    const text = readFileSync(file, "utf8");
    // Every <button ...> and </button> in order; a role="button" found while one is open is inside it.
    const marks = [...text.matchAll(/<button\b|<\/button>|role="button"/g)];
    let open = 0;
    for (const mark of marks) {
      if (mark[0] === "<button") {
        const { tag } = tagAround(text, mark.index! + 1);
        if (!tag.endsWith("/>")) open++;
      } else if (mark[0] === "</button>") open = Math.max(0, open - 1);
      else if (open) wrong.push(`${relative(root, file)}:${text.slice(0, mark.index).split("\n").length}`);
    }
  }
  expect(wrong).toEqual([]);
});
