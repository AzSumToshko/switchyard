// What a window opens when the assistant is asked to show something: each request once, and none from before the window was there.
import { describe, expect, test } from "bun:test";
import { shownNext } from "../ui/src/lib/voice-status";

describe("what she was asked to show", () => {
  test("a request from before the window opened is not acted on", () => {
    expect(shownNext(undefined, { at: 50, target: "map" })).toEqual({ seen: 50 });
    expect(shownNext(undefined, null)).toEqual({ seen: 0 });
  });

  test("a new one is opened once", () => {
    expect(shownNext(0, { at: 60, target: "task:t1" })).toEqual({ seen: 60, target: "task:t1" });
    expect(shownNext(60, { at: 60, target: "task:t1" })).toEqual({ seen: 60 });
    // The daemon started anew and has nothing to show: what was seen stays seen.
    expect(shownNext(60, null)).toEqual({ seen: 60 });
  });
});
