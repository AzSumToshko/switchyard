// The instructions agents get: the built-in texts, the user's own in their place, and that neither
// can break what depends on them.
import "./home";
import { afterEach, describe, expect, test } from "bun:test";
import { PROMPTS, fillIn, listPrompts, prompt, resetPrompt, savePrompt } from "../src/prompts";

afterEach(() => PROMPTS.forEach((one) => resetPrompt(one.id)));

describe("filling in", () => {
  test("a name with nothing to say takes its line with it, and what is filled in is left alone", () => {
    expect(fillIn("In {{cwd}}. {{more}} Then:\n\n{{gone}}\n\n{{task}}", { cwd: "C:\\x", more: "", gone: " ", task: "Use {{cwd}} and $& as they are\n\n\n\nend" }))
      .toBe("In C:\\x. Then:\n\nUse {{cwd}} and $& as they are\n\n\n\nend");
    expect(fillIn("{{unknown}} stays", {})).toBe("{{unknown}} stays");
  });
});

describe("every built-in text", () => {
  test("uses only names it explains, and has what it must", () => {
    expect(new Set(PROMPTS.map((one) => one.id)).size).toBe(PROMPTS.length);
    for (const one of PROMPTS) {
      for (const [, name] of one.text.matchAll(/\{\{(\w+)\}\}/g)) expect(`${one.id}:${name! in one.vars}`).toBe(`${one.id}:true`);
      for (const need of one.needs ?? []) expect(`${one.id}:${one.text.includes(need.text)}`).toBe(`${one.id}:true`);
      expect(one.when.length).toBeGreaterThan(20);
    }
  });

  test("the brief reads as it always has", () => {
    const text = prompt("brief", { manager: "claude", cwd: "C:\\work", isolated: "", project: "", check: "", extra: "", pictures: "", tools: "TOOLS", memory: "", agents: "ALONE", task: "Do it" });
    expect(text).toBe("You are a worker agent. The task below was delegated to you by claude through Switchyard.\nDo the work in C:\\work. When finished, end with a short report: what you did, files changed, anything left open.\n\nTOOLS\n\nALONE\n\nTask:\nDo it");
  });
});

describe("the user's own texts", () => {
  test("take the place of the built-in one until reset; an empty one leaves that part out", () => {
    savePrompt("extra", "Answer in Bulgarian.");
    expect(prompt("extra")).toBe("Answer in Bulgarian.");
    savePrompt("pictures", "");
    expect(prompt("pictures")).toBe("");
    expect(listPrompts().find((one) => one.id === "pictures")).toMatchObject({ edited: true, outdated: false, current: "" });
    resetPrompt("pictures");
    expect(prompt("pictures").length).toBeGreaterThan(40);
  });

  test("saving the built-in text again is no change", () => {
    const one = PROMPTS.find((each) => each.id === "resumed")!;
    savePrompt("resumed", `${one.text}\r\n`);
    expect(listPrompts().find((each) => each.id === "resumed")!.edited).toBe(false);
  });

  test("a text that would break what reads it is refused, with the reason", () => {
    expect(() => savePrompt("brief", "Just do {{cwd}}")).toThrow(/\{\{task\}\}/);
    expect(() => savePrompt("review", "Look at {{task}}")).toThrow(/VERDICT: READY/);
    expect(() => savePrompt("resumed", "Go on, {{name}}")).toThrow(/not known here/);
    expect(() => savePrompt("nope", "x")).toThrow(/no instruction/);
    expect(() => savePrompt("resumed", "x".repeat(20_001))).toThrow(/at most/);
  });
});
