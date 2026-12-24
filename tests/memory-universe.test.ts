// The universe of the Memory page: where galaxies and stars are placed (ui/src/desktop/memory/layout.ts).
import { describe, expect, test } from "bun:test";
import { layout, placeGalaxies, type LayoutNote, type Vec } from "../ui/src/desktop/memory/layout";

const notes = (galaxy: string, count: number): LayoutNote[] => Array.from({ length: count }, (_, i) => ({ id: `${galaxy}-${i}`, galaxy, links: i === 0 ? 3 : 0 }));
const apart = (a: Vec, b: Vec) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

describe("the universe of notes", () => {
  test("galaxies do not touch, and what holds everywhere is in the middle", () => {
    const placed = [...placeGalaxies([{ key: "a", r: 80 }, { key: "b", r: 300 }, { key: "", r: 60 }, { key: "d", r: 60 }, { key: "e", r: 200 }]).entries()];
    expect(placed.find(([key]) => key === "")![1].at).toEqual([0, 0, 0]);
    for (const [k, a] of placed) for (const [l, b] of placed) if (k !== l) expect(apart(a.at, b.at)).toBeGreaterThanOrEqual(a.r + b.r);
  });

  test("without such notes the largest galaxy is in the middle", () => {
    expect(placeGalaxies([{ key: "a", r: 80 }, { key: "b", r: 300 }]).get("b")!.at).toEqual([0, 0, 0]);
  });

  test("notes stay in their project's galaxy, near its disc, and do not lie on each other", () => {
    const { stars, galaxies } = layout([...notes("shop", 60), ...notes("api", 9), ...notes("", 5)], [{ from: "shop-0", to: "shop-1" }, { from: "shop-0", to: "api-0" }]);
    const all = [...stars.values()];
    expect(all.length).toBe(74);
    for (const star of all) expect(apart(star.at, galaxies.get(star.galaxy)!.at)).toBeLessThanOrEqual(galaxies.get(star.galaxy)!.r);
    for (const star of all) if (star.galaxy) expect(Math.abs(star.local[2])).toBeLessThan(galaxies.get(star.galaxy)!.r * 0.45);
    for (const a of all) for (const b of all) if (a.id !== b.id) expect(apart(a.at, b.at)).toBeGreaterThan(a.r + b.r);
  });

  test("linked notes stand nearer to each other than others do", () => {
    const { stars } = layout(notes("shop", 40), [{ from: "shop-7", to: "shop-31" }]);
    const all = [...stars.values()];
    const usual = all.flatMap((a, i) => all.slice(i + 1).map((b) => apart(a.at, b.at)));
    expect(apart(stars.get("shop-7")!.at, stars.get("shop-31")!.at)).toBeLessThan(usual.reduce((sum, one) => sum + one, 0) / usual.length);
  });

  test("the same notes always give the same sky", () => {
    const make = () => [...layout(notes("shop", 20), [{ from: "shop-1", to: "shop-9" }]).stars.values()];
    expect(make()).toEqual(make());
  });

  test("a note that is added leaves the others about where they were", () => {
    const before = layout(notes("shop", 30), []);
    const after = layout(notes("shop", 31), [], before);
    const moved = [...before.stars.values()].map((star) => apart(star.at, after.stars.get(star.id)!.at));
    expect(moved.reduce((sum, one) => sum + one, 0) / moved.length).toBeLessThan(20);
  });

  test("a thousand notes are placed quickly", () => {
    const start = performance.now();
    expect(layout([...notes("a", 600), ...notes("b", 400)], []).stars.size).toBe(1000);
    expect(performance.now() - start).toBeLessThan(5000);
  });
});
