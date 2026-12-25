// The look the small windows (popup, gauge, terminal) take from what the main window remembered.
import { expect, test } from "bun:test";
import { coloursFor, type ThemeColours } from "../ui/src/lib/theme-colours";

const light: ThemeColours = { name: "One Light", appearance: "light", vars: { "--z-editor-background": "#fafafa" } };
const dark: ThemeColours = { name: "One Dark", appearance: "dark", vars: { "--z-editor-background": "#282c34" } };

test("while the look follows the system, the variant for the system's setting is taken, whichever was on when it was remembered", () => {
  const remembered = { ...dark, system: { light, dark } };
  expect(coloursFor(remembered, false)?.name).toBe("One Light");
  expect(coloursFor(remembered, true)?.name).toBe("One Dark");
});

test("a theme the user chose stays as it is when the system changes", () => {
  const chosen: ThemeColours = { name: "Gruvbox Dark", appearance: "dark", vars: { "--z-editor-background": "#282828" } };
  expect(coloursFor(chosen, false)?.name).toBe("Gruvbox Dark");
  expect(coloursFor(chosen, true)?.name).toBe("Gruvbox Dark");
});

test("what is read back from storage is checked: nothing usable gives nothing, a broken variant falls back to the colours themselves", () => {
  expect(coloursFor(null, true)).toBeNull();
  expect(coloursFor("text", true)).toBeNull();
  expect(coloursFor({ name: "x" }, true)).toBeNull();
  expect(coloursFor({ ...dark, system: { light: "oops", dark } }, false)?.name).toBe("One Dark");
});
