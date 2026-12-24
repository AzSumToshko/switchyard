// The graph of the Memory page: where regions and cards are placed (ui/src/desktop/memory/graph/layout.ts).
import { describe, expect, test } from "bun:test";
import { arrange, CARD, outline, type Board, type BoardNote } from "../ui/src/desktop/memory/graph/layout";
import { nextOn } from "../ui/src/desktop/memory/nearest";

const TYPES = ["decision", "gotcha", "howto"];
const notes = (group: string, count: number): BoardNote[] => Array.from({ length: count }, (_, i) => ({ id: `${group}-${i}`, group, type: TYPES[i % 3]!, links: i === 0 ? 3 : 0 }));
const overlaps = ({ spots }: Board) => {
  const all = [...spots.values()];
  return all.flatMap((a, i) => all.slice(i + 1).filter((b) => Math.abs(a.x - b.x) < CARD.wide - 2 && Math.abs(a.y - b.y) < CARD.high - 2).map((b) => [a.id, b.id]));
};

describe("the graph of notes", () => {
  test("no two cards lie on each other", () => {
    const board = arrange([...notes("shop", 40), ...notes("api", 9), ...notes("", 3)], [{ from: "shop-0", to: "shop-1" }, { from: "shop-0", to: "shop-2" }, { from: "shop-1", to: "shop-2" }, { from: "shop-0", to: "api-0" }]);
    expect(board.spots.size).toBe(52);
    expect(overlaps(board)).toEqual([]);
  });

  test("every card is inside its project's region, and regions do not touch", () => {
    const { spots, regions } = arrange([...notes("shop", 30), ...notes("api", 12), ...notes("app", 5), ...notes("one", 1)], []);
    for (const spot of spots.values()) {
      const { box } = regions.get(spot.group)!;
      expect(spot.x - CARD.wide / 2 >= box.left && spot.x + CARD.wide / 2 <= box.right && spot.y - CARD.high / 2 >= box.top && spot.y + CARD.high / 2 <= box.bottom).toBe(true);
    }
    // No card of one project is within the outline of another.
    const inside = ([x, y]: [number, number], hull: [number, number][]) => hull.every((a, i) => { const b = hull[(i + 1) % hull.length]!; return (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]) >= 0; });
    for (const region of regions.values()) for (const spot of spots.values()) if (spot.group !== region.key) expect(inside([spot.x, spot.y], region.hull)).toBe(false);
  });

  test("the same notes always give the same board", () => {
    const make = () => arrange(notes("shop", 20), [{ from: "shop-1", to: "shop-9" }]);
    expect(make()).toEqual(make());
  });

  test("a note that is added leaves the others about where they were", () => {
    const before = arrange(notes("shop", 30), []);
    const after = arrange(notes("shop", 31), [], before);
    const moved = [...before.spots.values()].map((spot) => Math.hypot(spot.x - after.spots.get(spot.id)!.x, spot.y - after.spots.get(spot.id)!.y));
    expect(moved.reduce((sum, one) => sum + one, 0) / moved.length).toBeLessThan(60);
    expect(overlaps(after)).toEqual([]);
  });

  test("a thousand notes are placed quickly", () => {
    const start = performance.now();
    expect(arrange([...notes("a", 600), ...notes("b", 400)], []).spots.size).toBe(1000);
    expect(performance.now() - start).toBeLessThan(5000);
  });

  test("the outline leaves out the points within", () => {
    expect(outline([[0, 0], [4, 0], [4, 4], [0, 4], [2, 2], [1, 3]]).length).toBe(4);
  });

  test("the arrow keys go to the nearest note on that side", () => {
    const spots = [{ id: "right", x: 50, y: 5 }, { id: "far", x: 200, y: 0 }, { id: "above", x: 0, y: -30 }];
    expect(nextOn({ x: 0, y: 0 }, true, [1, 0], spots)).toBe("right");
    expect(nextOn({ x: 0, y: 0 }, true, [0, -1], spots)).toBe("above");
    expect(nextOn({ x: 0, y: 0 }, true, [-1, 0], spots)).toBeNull();
  });
});
