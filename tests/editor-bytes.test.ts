// The editor counts a text's size as the daemon does, in UTF-8 bytes (ui/src/desktop/code/bytes.ts).
import { describe, expect, test } from "bun:test";
import { overBytes, utf8Length } from "../ui/src/desktop/code/bytes";

describe("a text's size in bytes", () => {
  test("is counted as UTF-8, a character beyond ASCII taking two to four bytes", () => {
    for (const text of ["", "plain", "é", "✓", "😀", "a😀b", "Ж".repeat(1000), "\uD800 lone", "end \uDC00"]) expect([text.slice(0, 10), utf8Length(text)]).toEqual([text.slice(0, 10), new TextEncoder().encode(text).length]);
  });

  test("a text under the limit in characters can be over it in bytes", () => {
    const limit = 4 * 1024 * 1024;
    const text = "Ж".repeat(limit / 2 + 1);
    expect(text.length).toBeLessThan(limit);
    expect(overBytes(text, limit)).toBe(true);
    expect(overBytes("a".repeat(limit), limit)).toBe(false);
    expect(overBytes("a".repeat(limit + 1), limit)).toBe(true);
    expect(overBytes("Ж".repeat(limit / 2), limit)).toBe(false);
  });
});
