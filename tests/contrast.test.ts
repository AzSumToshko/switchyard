// The colours the editor makes readable: how contrast is measured, and how far a faint colour is lifted.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { contrast, parseHex, readable } from "../ui/src/lib/contrast";

test("contrast is 21 for black on white and 1 for a colour on itself", () => {
  expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
  expect(contrast("#fff", "#ffffff")).toBeCloseTo(1, 5);
  expect(contrast("not a colour", "#ffffff")).toBe(1);
});

test("a colour that is partly see-through is judged as it looks on the background", () => {
  expect(contrast("#ffffff00", "#282c33")).toBeCloseTo(1, 5);
  expect(contrast("#ffffff80", "#000000")).toBeLessThan(contrast("#ffffff", "#000000"));
  expect(parseHex("#12345")).toBeNull();
});

test("a colour that already reads is left exactly as the theme wrote it", () => {
  expect(readable("#abb2bf", "#282c33", "#dce0e5", 3)).toBe("#abb2bf");
  expect(readable("#5d636f", "#282c33", "#dce0e5", 2)).toBe("#5d636f");
});

test("a faint colour is lifted just to the floor, towards the text colour", () => {
  const comment = "#5d636f", background = "#282c33", text = "#dce0e5";
  expect(contrast(comment, background)).toBeLessThan(3);
  const lifted = readable(comment, background, text, 3.5);
  expect(contrast(lifted, background)).toBeGreaterThanOrEqual(3.5);
  expect(contrast(lifted, background)).toBeLessThan(3.7);
});

test("it works on a light theme too, and gives up quietly when the text colour is no better", () => {
  const lifted = readable("#c0c0c0", "#fafafa", "#383a41", 3.5);
  expect(contrast(lifted, "#fafafa")).toBeGreaterThanOrEqual(3.5);
  expect(readable("#5d636f", "#282c33", "#2a2e35", 3.5)).toBe("#5d636f");
  expect(readable("oops", "#282c33", "#ffffff", 3.5)).toBe("oops");
});

// The edge of a field, before a theme is chosen: the tokens in ui/src/styles/desktop.css, light
// (the first :root) and dark (the :root inside the prefers-color-scheme block).
test("a field's edge stands out 3:1 from every surface a field sits on, light and dark", () => {
  const css = readFileSync(join(import.meta.dir, "..", "ui", "src", "styles", "desktop.css"), "utf8");
  const light = css.slice(css.indexOf(":root {"));
  const dark = css.slice(css.indexOf("@media (prefers-color-scheme: dark)"));
  const token = (block: string, name: string) => block.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`))?.[1] ?? "";
  for (const block of [light, dark]) {
    const edge = token(block, "control");
    for (const surface of ["surface", "raised", "overlay", "surface-2", "chrome", "canvas"]) {
      expect(contrast(edge, token(block, surface))).toBeGreaterThanOrEqual(3);
    }
  }
});
