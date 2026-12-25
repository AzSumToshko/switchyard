// Undoing an agent's edit from the editor's agent panel. Claude's Edit tool reports the piece of
// a file it replaced and what it put there, not the whole file: the daemon records that it is a
// piece, and Undo puts back only that piece, or refuses, and never writes a piece over a file.
import "./home";
import { afterAll, describe, expect, test } from "bun:test";
import { ensureHome, type Config } from "../src/config";
import { Hub } from "../src/hub";
import type { Task } from "../src/types";
import { undoneText } from "../ui/src/desktop/code/undo";

ensureHome();
const config = {
  port: 47989, default_agent: "alpha", max_depth: 2, max_concurrent: 4, idle_minutes: 1, usage_refresh_seconds: 30, read_usage: false, turn_timeout_minutes: 0, stuck_minutes: 0,
  wait_for_reset: true, notify_outside: true, auto_update: true, auto_resume: false, utility_agent: "alpha",
  budget: { enabled: false, protect: "alpha", keep_kinds: [], effort: "" },
  remote: { enabled: false, port: 47988, screen: false, roots: [], device_days: 30 },
  agents: {},
} as unknown as Config;
const hub = new Hub(config, { command: "bun", args: [] });
afterAll(() => hub.shutdown());

const task = (): Task => ({ changes: [], filesChanged: [] }) as unknown as Task;
const collect = (on: Task, call: object) => (hub as unknown as { collectChanges(task: Task, call: object): void }).collectChanges(on, call);
const edit = (id: string, path: string, oldText: string, newText: string) => ({ toolCallId: id, rawInput: { file_path: path, old_string: oldText, new_string: newText }, content: [{ type: "diff", path, oldText, newText }] });
const write = (id: string, path: string, oldText: string | null, newText: string) => ({ toolCallId: id, rawInput: { file_path: path, content: newText }, content: [{ type: "diff", path, oldText, newText }] });

describe("what the daemon records of an agent's edits", () => {
  test("an Edit is recorded as a piece of the file, once, however often its call is reported", () => {
    const on = task();
    collect(on, edit("t1", "C:\\p\\a.ts", "return 1;", "return 2;"));
    // The same call, reported again as it ends, without its input.
    collect(on, { toolCallId: "t1", content: [{ type: "diff", path: "C:\\p\\a.ts", oldText: "return 1;", newText: "return 2;" }] });
    expect(on.changes.length).toBe(1);
    expect(on.changes[0]).toMatchObject({ oldText: "return 1;", newText: "return 2;", fragment: true, paired: true });
    expect(on.changes[0]!.several ?? false).toBe(false);
  });

  // What Claude's adapter (claude-agent-acp) sends for an Edit: first the replaced text and its
  // replacement, then, as the call ends, the same call again with the changed lines and three
  // lines around them on each side (one diff per hunk of the edit's structuredPatch).
  test("the longer last report of an Edit replaces both texts, so Undo keeps the lines around the change", () => {
    const before = "a\nb\nc\nreturn 1;\nd\ne\nf\ng\n";
    const after = "a\nb\nc\nreturn 2;\nd\ne\nf\ng\n";
    const on = task();
    collect(on, edit("t1", "C:\\p\\a.ts", "return 1;", "return 2;"));
    collect(on, { toolCallId: "t1", sessionUpdate: "tool_call_update", content: [{ type: "diff", path: "C:\\p\\a.ts", oldText: "a\nb\nc\nreturn 1;\nd\ne\nf", newText: "a\nb\nc\nreturn 2;\nd\ne\nf" }], locations: [{ path: "C:\\p\\a.ts", line: 1 }] });
    expect(on.changes.length).toBe(1);
    const change = on.changes[0]!;
    expect(change).toMatchObject({ oldText: "a\nb\nc\nreturn 1;\nd\ne\nf", newText: "a\nb\nc\nreturn 2;\nd\ne\nf", fragment: true, paired: true });
    expect(change.several ?? false).toBe(false);
    expect(undoneText({ ...change, fragment: true, several: false }, after)).toEqual({ text: before });
  });

  test("a Write is the whole file until its last report holds only the changed lines", () => {
    const on = task();
    // The first report claims a new file, as the adapter does for every Write.
    collect(on, write("w1", "C:\\p\\b.ts", null, "one\ntwo\nTHREE\nfour\n"));
    expect(on.changes[0]).toMatchObject({ oldText: null, newText: "one\ntwo\nTHREE\nfour\n", paired: true });
    expect(on.changes[0]!.fragment ?? false).toBe(false);
    collect(on, { toolCallId: "w1", content: [{ type: "diff", path: "C:\\p\\b.ts", oldText: "one\ntwo\nthree\nfour", newText: "one\ntwo\nTHREE\nfour" }] });
    expect(on.changes[0]).toMatchObject({ oldText: "one\ntwo\nthree\nfour", newText: "one\ntwo\nTHREE\nfour", fragment: true, paired: true });
    // Or, when the patch is empty, the whole file before and after.
    const whole = task();
    collect(whole, write("w2", "C:\\p\\c.ts", null, "new\n"));
    collect(whole, { toolCallId: "w2", content: [{ type: "diff", path: "C:\\p\\c.ts", oldText: "old\n", newText: "new\n" }] });
    expect(whole.changes[0]).toMatchObject({ oldText: "old\n", newText: "new\n", paired: true });
    expect(whole.changes[0]!.fragment ?? false).toBe(false);
  });

  test("a later call's report does not replace what an earlier call recorded", () => {
    const on = task();
    collect(on, edit("t1", "C:\\p\\a.ts", "one", "two"));
    collect(on, { toolCallId: "t1", content: [{ type: "diff", path: "C:\\p\\a.ts", oldText: "x\none", newText: "x\ntwo" }] });
    collect(on, edit("t2", "C:\\p\\a.ts", "two", "three"));
    collect(on, { toolCallId: "t2", content: [{ type: "diff", path: "C:\\p\\a.ts", oldText: "x\ntwo", newText: "x\nthree" }] });
    expect(on.changes[0]).toMatchObject({ oldText: "x\none", newText: "x\nthree", fragment: true, several: true });
    expect(on.changes[0]!.paired ?? false).toBe(false);
  });

  test("a second edit of a file where either was a piece cannot be put back from the record", () => {
    const on = task();
    collect(on, edit("t1", "C:\\p\\a.ts", "one", "two"));
    collect(on, edit("t2", "C:\\p\\a.ts", "three", "four"));
    expect(on.changes[0]).toMatchObject({ oldText: "one", newText: "four", fragment: true, several: true });
    const whole = task();
    collect(whole, write("w1", "C:\\p\\b.ts", "old\n", "new\n"));
    collect(whole, write("w2", "C:\\p\\b.ts", "new\n", "newer\n"));
    // Two writes of the whole file are still one change from the first text to the last.
    expect(whole.changes[0]).toMatchObject({ oldText: "old\n", newText: "newer\n" });
    expect(whole.changes[0]!.fragment ?? false).toBe(false);
    expect(whole.changes[0]!.several ?? false).toBe(false);
  });

  test("one call that reports two pieces of the same file changed it in several places", () => {
    const on = task();
    collect(on, { toolCallId: "m1", rawInput: { file_path: "C:\\p\\a.ts", edits: [] }, content: [{ type: "diff", path: "C:\\p\\a.ts", oldText: "a", newText: "b" }, { type: "diff", path: "C:\\p\\a.ts", oldText: "c", newText: "d" }] });
    expect(on.changes[0]).toMatchObject({ fragment: true, several: true });
  });
});

describe("the text Undo puts back", () => {
  const file = "import x from 'x';\nfunction f() {\n  return 2;\n}\n";

  test("a piece is put back where it is, and the rest of the file stays", () => {
    expect(undoneText({ oldText: "  return 1;", newText: "  return 2;", fragment: true, several: false, paired: true }, file)).toEqual({ text: "import x from 'x';\nfunction f() {\n  return 1;\n}\n" });
  });

  test("a piece recorded without both texts from one report is refused", () => {
    // What 0.18.0 recorded for a Claude Edit: the replaced text, with the longer reported replacement.
    expect("refused" in undoneText({ oldText: "  return 1;", newText: "function f() {\n  return 2;\n}", fragment: true, several: false }, file)).toBe(true);
  });

  test("a piece that is not in the file, or is in it twice, is refused and nothing is written", () => {
    expect("refused" in undoneText({ oldText: "a", newText: "return 3;", fragment: true, several: false, paired: true }, file)).toBe(true);
    expect("refused" in undoneText({ oldText: "a", newText: "x", fragment: true, several: false, paired: true }, "x and x")).toBe(true);
    // A piece that was taken out leaves nothing to find.
    expect("refused" in undoneText({ oldText: "gone", newText: "", fragment: true, several: false, paired: true }, file)).toBe(true);
    expect("refused" in undoneText({ oldText: "one", newText: "four", fragment: true, several: true }, "four")).toBe(true);
  });

  test("a whole file goes back only when it is still what the agent left", () => {
    expect(undoneText({ oldText: "old\r\n", newText: "new\r\n", fragment: false, several: false }, "new\n")).toEqual({ text: "old\n" });
    expect("refused" in undoneText({ oldText: "old\n", newText: "new\n", fragment: false, several: false }, "new\nand more\n")).toBe(true);
  });
});
