// Back and forward in the editor (ui/src/lib/places.ts): which places are remembered, and the
// order they come back in.
import { beforeEach, expect, test } from "bun:test";
import { clearPlaces, forget, step, visited } from "../ui/src/lib/places";

const at = (path: string, line: number) => ({ path, line, column: 1 });
beforeEach(clearPlaces);

test("a jump is remembered, a walk through the file is not", () => {
  visited(at("a.ts", 5), 0);
  for (let line = 6; line <= 40; line++) visited(at("a.ts", line), 1000 + line);
  // Forty lines walked one by one: still one place, so there is nothing to go back to.
  expect(step(-1, 2000)).toBeUndefined();
  visited(at("a.ts", 300), 3000);
  expect(step(-1, 4000)).toEqual(at("a.ts", 40));
  expect(step(1, 5000)).toEqual(at("a.ts", 300));
  expect(step(1, 6000)).toBeUndefined();
});

test("a file that opens at its first line before the jump to the line asked for leaves no stop there", () => {
  visited(at("a.ts", 50), 0);
  visited(at("b.ts", 1), 5000);
  visited(at("b.ts", 200), 5010);
  expect(step(-1, 9000)).toEqual(at("a.ts", 50));
  expect(step(-1, 9100)).toBeUndefined();
  expect(step(1, 9200)).toEqual(at("b.ts", 200));
});

test("what the cursor reports on the way back is not a new place, and a new jump ends the way forward", () => {
  visited(at("a.ts", 1), 0);
  visited(at("b.ts", 1), 1000);
  visited(at("c.ts", 1), 2000);
  const to = step(-1, 3000)!;
  expect(to).toEqual(at("b.ts", 1));
  // The editor reports the old cursor of the file first, then the place gone to.
  visited(at("b.ts", 77), 3010);
  visited(to, 3020);
  expect(step(-1, 4000)).toEqual(at("a.ts", 1));
  visited(at("a.ts", 1), 4010);
  // Somewhere new from here: c.ts and b.ts are no longer ahead.
  visited(at("d.ts", 9), 8000);
  expect(step(1, 9000)).toBeUndefined();
  expect(step(-1, 9100)).toEqual(at("a.ts", 1));
});

test("a file that is gone is left out", () => {
  visited(at("a.ts", 1), 0);
  visited(at("gone.ts", 1), 1000);
  visited(at("b.ts", 1), 2000);
  forget("GONE.ts");
  expect(step(-1, 3000)).toEqual(at("a.ts", 1));
});
