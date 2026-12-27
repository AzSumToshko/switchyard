// Closing a shell docked under the editor (ui/src/desktop/code/terminal.ts) asks first while a
// program runs in it, as the app counts it (terminal_busy in app/src/terminal.rs), whichever way it
// is closed: its ✕, a middle click on its tab, or Ctrl+Shift+W. An idle shell closes at once.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { asksBeforeClosing } from "../ui/src/lib/term-close";

const read = (path: string) => readFileSync(join(import.meta.dir, "..", path), "utf8");

test("a shell with a program at work asks before it closes; an idle or ended one does not", () => {
  expect(asksBeforeClosing(true, true)).toBe(true);
  expect(asksBeforeClosing(undefined, true)).toBe(true);
  // The app could not be asked: taken as busy.
  expect(asksBeforeClosing(true, null)).toBe(true);
  expect(asksBeforeClosing(undefined, undefined)).toBe(true);
  // Waiting at its prompt, or already ended.
  expect(asksBeforeClosing(true, false)).toBe(false);
  expect(asksBeforeClosing(false, true)).toBe(false);
});

test("every way of closing a docked shell goes through the question", () => {
  const terminal = read("ui/src/desktop/code/terminal.ts");
  const panel = read("ui/src/desktop/code/TerminalPanel.tsx");
  // Only closeNow ends a shell, and only closeTerminal reaches it, after asking the app whether it is busy.
  expect(terminal.match(/invoke\("terminal_close"/g)?.length).toBe(1);
  const closeTerminal = terminal.slice(terminal.indexOf("export async function closeTerminal"), terminal.indexOf("async function closeNow"));
  expect(closeTerminal).toContain('invoke<boolean>("terminal_busy"');
  expect(closeTerminal).toContain("asksBeforeClosing(");
  expect(closeTerminal).toContain("confirmAction(");
  expect(terminal.slice(terminal.indexOf("async function closeNow"))).toContain('invoke("terminal_close"');
  // Ctrl+Shift+W, the tab's ✕ and a middle click.
  expect(terminal).toMatch(/stroke === "ctrl-shift-w"\) \{ if \(tab\) void closeTerminal\(/);
  expect(panel.match(/void closeTerminal\(info\.id\)/g)?.length).toBe(2);
  expect(panel).not.toContain("terminal_close");
});
