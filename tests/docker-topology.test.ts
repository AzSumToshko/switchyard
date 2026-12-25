// How the services of a stack are laid out on the Docker page (ui/src/desktop/docker/stacks/topology.ts),
// and where a complaint of compose is in its file (stacks/problem.ts).
import { describe, expect, test } from "bun:test";
import { lineOf } from "../ui/src/desktop/docker/stacks/problem";
import { CARD, fitting, kin, layoutStack, outline, spread, type Layout, type TopoNode, type When } from "../ui/src/desktop/docker/stacks/topology";

const WIDE = { width: 952, height: 560 };
const NARROW = { width: 540, height: 480 };
/** "api: db healthy, cache" */
const stack = (...lines: string[]): TopoNode[] => lines.map((line) => {
  const [id = "", needs = ""] = line.split(":");
  return { id: id.trim(), height: CARD.height, needs: needs.split(",").map((one) => one.trim()).filter(Boolean).map((one) => { const [other = "", when = "started"] = one.split(" "); return { id: other, when: when as When }; }) };
});
/** The same numbers for the same seed, so a failure can be looked at again. */
const dice = (seed: number) => () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };

function overlaps(layout: Layout): string[] {
  const boxes = [...layout.boxes];
  return boxes.flatMap(([a, one], index) => boxes.slice(index + 1).filter(([, other]) => one.x < other.x + other.width && other.x < one.x + one.width && one.y < other.y + other.height && other.y < one.y + one.height).map(([b]) => `${a} and ${b}`));
}
/** Where a service begins in the direction the stack comes up in. */
const along = (layout: Layout, id: string) => { const box = layout.boxes.get(id)!; return layout.across ? box.x : box.y; };
const inside = (layout: Layout) => [...layout.boxes.values()].every((box) => box.x >= 0 && box.y >= 0 && box.x + box.width <= layout.width && box.y + box.height <= layout.height);

const SHOP = stack("web: api healthy", "api: postgres healthy, redis, migrate completed", "worker: redis, postgres healthy, migrate completed", "postgres", "redis", "migrate: postgres healthy", "seed: migrate completed");
const NIGHT = stack("scheduler: db healthy", "webserver: db healthy, scheduler", "triggerer: db healthy", "db", "house", "orders: db healthy", "customers: db healthy", "stock: db healthy", "transform: orders completed, customers completed, stock completed", "load: transform completed, house", "reconcile: load completed", "mail: reconcile completed");

describe("the places of services", () => {
  test("what is needed first comes first, and nothing overlaps", () => {
    for (const nodes of [SHOP, NIGHT]) for (const room of [WIDE, NARROW]) {
      const layout = layoutStack(nodes, room);
      expect(layout.boxes.size).toBe(nodes.length);
      expect(overlaps(layout)).toEqual([]);
      expect(inside(layout)).toBe(true);
      for (const node of nodes) for (const need of node.needs) expect(along(layout, need.id)).toBeLessThan(along(layout, node.id));
    }
  });
  test("any stack of up to twenty services, circles included, has a place for each", () => {
    for (let seed = 1; seed <= 120; seed++) {
      const roll = dice(seed);
      const count = 1 + Math.floor(roll() * 20);
      const nodes: TopoNode[] = Array.from({ length: count }, (_, index) => ({ id: `s${index}`, height: roll() < 0.4 ? CARD.height + 28 : CARD.height, needs: Array.from({ length: Math.floor(roll() * 3) }, () => ({ id: `s${Math.floor(roll() * count)}`, when: (["started", "healthy", "completed"] as const)[Math.floor(roll() * 3)]! })) }));
      const layout = layoutStack(nodes, seed % 2 ? WIDE : NARROW);
      expect({ seed, overlaps: overlaps(layout), inside: inside(layout), boxes: layout.boxes.size }).toEqual({ seed, overlaps: [], inside: true, boxes: count });
      expect(layout.edges.every((edge) => !/NaN|undefined|Infinity/.test(edge.path))).toBe(true);
      // Every line that is not part of a circle runs in the direction the stack comes up in.
      for (const edge of layout.edges) if (!edge.back) expect(along(layout, edge.from)).toBeLessThan(along(layout, edge.to));
    }
  });
  test("the same stack is laid out the same way, in whatever order it is given", () => {
    const plain = (layout: Layout) => ({ ...layout, boxes: [...layout.boxes].sort(([a], [b]) => a.localeCompare(b)) });
    expect(plain(layoutStack([...NIGHT].reverse(), WIDE))).toEqual(plain(layoutStack(NIGHT, WIDE)));
  });
  test("a chain is a straight line", () => {
    const layout = layoutStack(stack("a", "b: a", "c: b"), WIDE);
    expect(layout.across).toBe(true);
    expect(new Set([...layout.boxes.values()].map((box) => box.y)).size).toBe(1);
  });
  test("two that need each other are told, and both are drawn", () => {
    const layout = layoutStack(stack("a: b", "b: a", "c: a, c"), WIDE);
    expect(overlaps(layout)).toEqual([]);
    expect(layout.edges.filter((edge) => edge.back).length).toBe(1);
    expect(layout.edges.map((edge) => `${edge.from}>${edge.to}`).sort()).toEqual(["a>b", "a>c", "b>a"]);
  });
  test("services tied to nothing stand in a tidy grid after the others", () => {
    const grid = layoutStack(stack("a", "b", "c", "d", "e", "f"), WIDE);
    const [columns, rows] = [new Set([...grid.boxes.values()].map((box) => box.x)), new Set([...grid.boxes.values()].map((box) => box.y))];
    expect(columns.size * rows.size).toBe(6);
    expect(columns.size).toBeGreaterThan(1);
    const mixed = layoutStack(stack("web: api", "api", "mail", "docs"), WIDE);
    const edge = mixed.across ? Math.max(mixed.boxes.get("web")!.y, mixed.boxes.get("api")!.y) + CARD.height : Math.max(mixed.boxes.get("web")!.x, mixed.boxes.get("api")!.x) + CARD.width;
    for (const id of ["mail", "docs"]) expect(mixed.across ? mixed.boxes.get(id)!.y : mixed.boxes.get(id)!.x).toBeGreaterThan(edge);
  });
  test("a stack that is too long for the room runs down instead", () => {
    const layout = layoutStack(NIGHT, NARROW);
    expect(layout.across).toBe(false);
    expect(fitting(layout, NARROW)).toBeGreaterThan(0.4);
  });
  test("one service, and none", () => {
    expect(layoutStack(stack("only"), WIDE)).toMatchObject({ width: CARD.width, height: CARD.height });
    expect(layoutStack([], WIDE).boxes.size).toBe(0);
  });
  test("the word stands once on lines that leave together", () => {
    const layout = layoutStack(SHOP, WIDE);
    expect(layout.tags.filter((tag) => tag.from === "postgres").map((tag) => [tag.when, tag.to.sort()])).toEqual([["healthy", ["api", "migrate", "worker"]]]);
    expect(layout.tags.some((tag) => tag.from === "redis")).toBe(false);
  });
});

describe("places close to the wished ones", () => {
  test("keep the order and the distances, and move no more than they must", () => {
    expect(spread([0, 100, 200], [1, 1, 1], [50, 50])).toEqual([0, 100, 200]);
    expect(spread([100, 100], [1, 1], [50])).toEqual([75, 125]);
    expect(spread([100, 0], [1, 1], [50])).toEqual([25, 75]);
    expect(spread([], [], [])).toEqual([]);
  });
});

describe("the outline of a network", () => {
  /** The boxes an outline is made of; the bands between them stand where no service does. */
  const held = (layout: Layout, members: string[]) => outline(layout, new Set(members), 12).shapes.flatMap((shape) => {
    const found = /^M([\d.-]+) ([\d.-]+)h([\d.-]+)a.*?v([\d.-]+)a/.exec(shape);
    return found ? [{ x: Number(found[1]) - 12, y: Number(found[2]), width: Number(found[3]) + 24, height: Number(found[4]) + 24 }] : [];
  });
  test("holds its members and nobody else", () => {
    for (const members of [["web", "api"], ["postgres", "redis", "api", "worker", "migrate", "seed"], ["web", "postgres"], ["seed"]]) for (const room of [WIDE, NARROW]) {
      const layout = layoutStack(SHOP, room);
      const boxes = held(layout, members);
      for (const [id, box] of layout.boxes) expect({ id, held: boxes.some((one) => box.x < one.x + one.width && one.x < box.x + box.width && box.y < one.y + one.height && one.y < box.y + box.height) }).toEqual({ id, held: members.includes(id) });
    }
  });
  test("of everybody is one box round all of it", () => {
    const layout = layoutStack(NIGHT, WIDE);
    expect(outline(layout, new Set(NIGHT.map((node) => node.id)), 12)).toMatchObject({ shapes: [expect.any(String)], names: [expect.any(Object)] });
  });
});

test("who needs a service and whom it needs, near and far", () => {
  expect([...kin(SHOP, "migrate")].sort()).toEqual(["api", "migrate", "postgres", "seed", "web", "worker"]);
  expect([...kin(SHOP, "redis")].sort()).toEqual(["api", "redis", "web", "worker"]);
  expect([...kin(stack("a: b", "b: a"), "a")].sort()).toEqual(["a", "b"]);
});

describe("where a complaint is in the file", () => {
  const file = ["name: shop", "", "services:", "  web:", "    image: nginx", "    ports:", "      - \"80:80\"", "      - \"wrong\"", "  # the database", "  db:", "    imagee: postgres", "volumes:", "  data:"].join("\n");
  test("by the line it names", () => {
    expect(lineOf("yaml: line 5: found character that cannot start any token", file)).toBe(5);
    expect(lineOf("[line 11, column 5] mapping key already defined", file)).toBe(11);
    expect(lineOf("yaml: line 400: did not find expected key", file)).toBe(13);
  });
  test("by the part it names", () => {
    expect(lineOf("validating compose.yaml: services.db additional properties 'imagee' not allowed", file)).toBe(11);
    expect(lineOf("services.web.ports.1 is wrong", file)).toBe(8);
    expect(lineOf('service "db" refers to undefined volume other: invalid compose project', file)).toBe(10);
  });
  test("not at all when it names nothing that is there", () => {
    expect(lineOf("no service selected", file)).toBeNull();
    expect(lineOf("services.nothing.here is wrong", "")).toBeNull();
  });
});
