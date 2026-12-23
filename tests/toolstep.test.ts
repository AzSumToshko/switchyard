// What a task's log keeps about a step: arguments, result, kind and end, all cut short (src/toolstep.ts).
import { describe, expect, test } from "bun:test";
import { stepFacts } from "../src/toolstep";

const text = (value: string) => [{ type: "content", content: { type: "text", text: value } }];

describe("a step in the log", () => {
  test("keeps what it was called with, short, and leaves a command to `detail`", () => {
    const facts = stepFacts({ kind: "read", status: "in_progress", rawInput: { path: "src/a.ts", note: "x".repeat(5000) } });
    expect(facts.kind).toBe("read");
    expect(JSON.parse(facts.args!)).toEqual({ path: "src/a.ts", note: `${"x".repeat(200)}…` });
    expect(facts.endedAt).toBeUndefined();
    expect(stepFacts({ rawInput: { command: "bun test" } }).args).toBeUndefined();
    expect(stepFacts({ rawInput: { list: Array.from({ length: 900 }, (_, i) => i) } }).args!.length).toBeLessThanOrEqual(1001);
  });

  test("keeps the result once it ended, without fences and terminal colours", () => {
    expect(stepFacts({ status: "in_progress", content: text("half") }).result).toBeUndefined();
    const facts = stepFacts({ status: "completed", content: text("```console\n\x1b[32m14 pass\x1b[0m\n```") }, {}, 500);
    expect(facts).toEqual({ result: "14 pass", endedAt: 500 });
    expect(stepFacts({ status: "completed" }, { endedAt: 100 }, 500)).toEqual({});
  });

  test("keeps the start and the end of a long result", () => {
    const { result } = stepFacts({ status: "failed", rawOutput: { output: `first${"-".repeat(9000)}1 fail` } });
    expect(result!.length).toBeLessThan(1700);
    expect(result!.startsWith("first")).toBe(true);
    expect(result!.endsWith("1 fail")).toBe(true);
  });

  test("a kind that is not a plain word is not taken", () => {
    expect(stepFacts({ kind: "<b>read</b>" }).kind).toBeUndefined();
  });
});
