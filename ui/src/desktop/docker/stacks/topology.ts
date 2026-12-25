// Where the services of a stack stand on the page and how the lines between them run. Pure: the
// same stack in the same room always gives the same picture, so nothing jumps when a figure
// changes.
//
// What is needed first is at the left (or at the top, when that fits the room better): a column
// holds what can start together. Each part of the stack that hangs together is laid out by
// itself, in the usual steps: columns by who waits for whom, an order within them with few
// crossing lines, then places close to what a service is tied to. Services tied to nothing stand
// in a grid after them.
//
// It is worked out along two axes, "main" (the direction the stack comes up in) and "cross", and
// turned into x and y at the end, so both directions are one piece of code.

export type When = "started" | "healthy" | "completed";
export interface TopoNode {
  id: string;
  needs: { id: string; when: When }[];
  /** The card with what hangs under it. */
  height: number;
}
export interface Box { x: number; y: number; width: number; height: number }
/** A line from what is needed to what waits for it. `back` is one that closes a circle: it runs against the direction. */
export interface Edge { from: string; to: string; when: When; path: string; back: boolean }
/** The word on the line that leaves a service: "healthy". One for all lines that leave with it. */
export interface Tag { from: string; when: "healthy" | "completed"; x: number; y: number; to: string[] }
/** Where lines arrive: the point of the arrow, and which way it points in degrees. */
export interface Head { id: string; from: string[]; x: number; y: number; turn: number }
export interface Layout {
  width: number;
  height: number;
  /** What is needed first is at the left; else at the top. */
  across: boolean;
  boxes: Map<string, Box>;
  edges: Edge[];
  tags: Tag[];
  heads: Head[];
  /** The parts, and in each its columns (rows, when it runs down) with their services in order. */
  blocks: string[][][];
}

export const CARD = { width: 176, height: 76 };
/** Between two cards of a column. The outlines of networks run in it. */
const GAP = 32;
/** Between a card and a line that passes it, and between two such lines. */
const PASS = 20;
const LINES = 12;
/** Between two parts that have nothing to do with each other. */
const PARTS = 48;
/** Between two columns: room for a word at the start of the line and for the line to bend. */
const STEP = { across: { word: 128, plain: 80 }, down: { word: 68, plain: 48 } };
const STEM = { across: { word: 60, plain: 8 }, down: { word: 24, plain: 6 } };
const PORT = { across: 22, down: 60 };
const GRID = 4;

interface Item { id: string; node: TopoNode | null; at: number; up: Map<Item, number>; down: Map<Item, number> }
interface Link { from: string; to: string; when: When; back: boolean }

/** The ties between services that are there, each once. One that closes a circle is turned round, so that columns can be made. */
function links(nodes: TopoNode[]): Link[] {
  const by = new Map(nodes.map((node) => [node.id, node]));
  const needs = (id: string) => by.get(id)!.needs.filter((need, index, all) => need.id !== id && by.has(need.id) && all.findIndex((other) => other.id === need.id) === index);
  const found: Link[] = [];
  const state = new Map<string, "open" | "done">();
  const visit = (id: string) => {
    state.set(id, "open");
    for (const need of needs(id)) {
      const circle = state.get(need.id) === "open";
      found.push(circle ? { from: id, to: need.id, when: need.when, back: true } : { from: need.id, to: id, when: need.when, back: false });
      if (!state.has(need.id)) visit(need.id);
    }
    state.set(id, "done");
  };
  for (const node of nodes) if (!state.has(node.id)) visit(node.id);
  return found;
}

/** Services in groups that hang together, the largest first. */
function parts(nodes: TopoNode[], ties: Link[]): string[][] {
  const group = new Map(nodes.map((node) => [node.id, node.id]));
  const root = (id: string): string => { let at = id; while (group.get(at) !== at) at = group.get(at)!; return at; };
  for (const tie of ties) group.set(root(tie.to), root(tie.from));
  const found = new Map<string, string[]>();
  for (const node of nodes) { const key = root(node.id); found.set(key, [...(found.get(key) ?? []), node.id]); }
  return [...found.values()].sort((a, b) => b.length - a.length || a[0]!.localeCompare(b[0]!));
}

/** How many lines between two columns cross. */
function crossings(columns: Item[][]): number {
  let count = 0;
  for (const column of columns.slice(1)) {
    const lines = column.flatMap((item, index) => [...item.up.keys()].map((above) => [above.at, index] as const));
    for (let a = 0; a < lines.length; a++) for (let b = a + 1; b < lines.length; b++) if ((lines[a]![0] - lines[b]![0]) * (lines[a]![1] - lines[b]![1]) < 0) count++;
  }
  return count;
}
const number = (column: Item[]): void => column.forEach((item, index) => { item.at = index; });

/** Puts each column in the order in which few lines cross: again and again by where an item's neighbours are, keeping the best, then by swapping two that stand side by side. */
function order(columns: Item[][]): void {
  columns.forEach(number);
  let best = columns.map((column) => [...column]);
  let least = crossings(columns);
  const middle = (item: Item, side: "up" | "down") => { const at = [...item[side].keys()].map((other) => other.at); return at.length ? at.reduce((sum, one) => sum + one, 0) / at.length : item.at; };
  for (let turn = 0; turn < 12 && least; turn++) {
    const side = turn % 2 ? "down" : "up";
    for (const column of side === "up" ? columns.slice(1) : columns.slice(0, -1).reverse()) {
      const place = new Map(column.map((item) => [item, middle(item, side)]));
      column.sort((a, b) => place.get(a)! - place.get(b)! || a.at - b.at);
      number(column);
    }
    const now = crossings(columns);
    if (now < least) { least = now; best = columns.map((column) => [...column]); }
  }
  best.forEach((column, index) => { columns[index]!.splice(0, column.length, ...column); number(columns[index]!); });
  for (let better = true; better && least; ) {
    better = false;
    for (const column of columns) for (let index = 0; index + 1 < column.length; index++) {
      const swap = () => { [column[index], column[index + 1]] = [column[index + 1]!, column[index]!]; number(column); };
      swap();
      const now = crossings(columns);
      if (now < least) { least = now; better = true; } else swap();
    }
  }
}

/** The places nearest to the wished ones that keep the order and the distances: neighbours that would be too close move together. */
export function spread(wished: number[], weights: number[], apart: number[]): number[] {
  // With the distances taken away it is the nearest list that never goes down.
  let sum = 0;
  const offsets = wished.map((_, index) => (index ? (sum += apart[index - 1]!) : 0));
  const blocks: { value: number; weight: number; count: number }[] = [];
  wished.forEach((wish, index) => {
    blocks.push({ value: wish - offsets[index]!, weight: weights[index]!, count: 1 });
    while (blocks.length > 1 && blocks.at(-2)!.value > blocks.at(-1)!.value) {
      const [last, before] = [blocks.pop()!, blocks.at(-1)!];
      before.value = (before.value * before.weight + last.value * last.weight) / (before.weight + last.weight);
      before.weight += last.weight;
      before.count += last.count;
    }
  });
  return blocks.flatMap((block) => Array.from({ length: block.count }, () => block.value)).map((value, index) => value + offsets[index]!);
}

interface Part {
  columns: Item[][];
  /** The middle of each item across the direction, from the part's edge. */
  cross: Map<Item, number>;
  size: number;
  ties: Link[];
  /** The items a line of a tie passes on its way, by "from|when" and column. */
  passing: Map<string, Item>;
  column: Map<string, number>;
}

/** How far a card reaches on both sides of the point its lines come to. */
const reach = (item: Item, across: boolean): [number, number] => (!item.node ? [0, 0] : across ? [CARD.height / 2, item.node.height - CARD.height / 2] : [CARD.width / 2, CARD.width / 2]);

function layPart(ids: string[], by: Map<string, TopoNode>, all: Link[], across: boolean): Part {
  const inside = new Set(ids);
  const ties = all.filter((tie) => inside.has(tie.from));
  // Its column is one after the last of what it needs.
  const column = new Map<string, number>();
  const depth = (id: string): number => {
    const known = column.get(id);
    if (known !== undefined) return known;
    const found = Math.max(-1, ...ties.filter((tie) => tie.to === id).map((tie) => depth(tie.from))) + 1;
    column.set(id, found);
    return found;
  };
  ids.forEach(depth);
  const columns: Item[][] = Array.from({ length: Math.max(...column.values()) + 1 }, () => []);
  const items = new Map<string, Item>();
  const add = (id: string, node: TopoNode | null, at: number): Item => { const item: Item = { id, node, at: 0, up: new Map(), down: new Map() }; columns[at]!.push(item); return item; };
  for (const id of ids) items.set(id, add(id, by.get(id)!, column.get(id)!));
  // A line over several columns has a place of its own in each it passes; lines that leave a service together share it.
  const passing = new Map<string, Item>();
  const tie = (a: Item, b: Item) => { const weight = a.node && b.node ? 1 : a.node || b.node ? 2 : 8; a.down.set(b, weight); b.up.set(a, weight); };
  for (const link of ties) {
    let last = items.get(link.from)!;
    for (let at = column.get(link.from)! + 1; at < column.get(link.to)!; at++) {
      const key = `${link.from}|${link.when}|${at}`;
      if (!passing.has(key)) passing.set(key, add(key, null, at));
      const next = passing.get(key)!;
      tie(last, next);
      last = next;
    }
    tie(last, items.get(link.to)!);
  }
  order(columns);

  // Places: as close as may be to the middle of what each is tied to, first from one side, then from the other, then from both.
  const apart = (a: Item, b: Item) => reach(a, across)[1] + reach(b, across)[0] + (a.node && b.node ? GAP : a.node || b.node ? PASS : LINES);
  const cross = new Map<Item, number>();
  for (const list of columns) { let at = 0; list.forEach((item, index) => { if (index) at += apart(list[index - 1]!, item); cross.set(item, at); }); }
  const settle = (list: Item[], sides: ("up" | "down")[]) => {
    const wished: number[] = [];
    const weights: number[] = [];
    for (const item of list) {
      let sum = 0;
      let weight = 0;
      for (const side of sides) for (const [other, share] of item[side]) { sum += cross.get(other)! * share; weight += share; }
      wished.push(weight ? sum / weight : cross.get(item)!);
      weights.push(weight || 0.1);
    }
    spread(wished, weights, list.slice(1).map((item, index) => apart(list[index]!, item))).forEach((value, index) => cross.set(list[index]!, value));
  };
  for (let turn = 0; turn < 6; turn++) { columns.slice(1).forEach((list) => settle(list, ["up"])); columns.slice(0, -1).reverse().forEach((list) => settle(list, ["down"])); }
  for (let turn = 0; turn < 4; turn++) columns.forEach((list) => settle(list, ["up", "down"]));

  const start = Math.min(...[...cross].map(([item, at]) => at - reach(item, across)[0]));
  // The cards' edges come to stand on the grid, not the points their lines come to.
  for (const [item, at] of cross) { const [before] = reach(item, across); cross.set(item, Math.round((at - start - before) / GRID) * GRID + before); }
  return { columns, cross, size: Math.max(...[...cross].map(([item, at]) => at + reach(item, across)[1])), ties, passing, column };
}

const spot = (across: boolean, main: number, cross: number): string => (across ? `${main} ${cross}` : `${cross} ${main}`);
function bend(across: boolean, m0: number, c0: number, m1: number, c1: number): string {
  if (Math.abs(c0 - c1) < 1) return `L${spot(across, m1, c1)}`;
  const middle = (m0 + m1) / 2;
  return `C${spot(across, middle, c0)} ${spot(across, middle, c1)} ${spot(across, m1, c1)}`;
}

/** The whole picture for one direction and one width of the grid of services that are tied to nothing. */
function arrange(nodes: TopoNode[], ties: Link[], groups: Part[], loose: string[], across: boolean, wide: number): Layout {
  const by = new Map(nodes.map((node) => [node.id, node]));
  const layout: Layout = { width: 0, height: 0, across, boxes: new Map(), edges: [], tags: [], heads: [], blocks: [] };
  const word = ties.some((tie) => tie.when !== "started" && !tie.back);
  const step = STEP[across ? "across" : "down"][word ? "word" : "plain"];
  const stem = STEM[across ? "across" : "down"];
  let edge = 0;

  for (const part of groups) {
    const thick = part.columns.map((list) => (across ? CARD.width : Math.max(...list.map((item) => item.node?.height ?? 0))));
    const starts: number[] = [];
    thick.forEach((_, index) => starts.push(index ? starts[index - 1]! + thick[index - 1]! + step : 0));
    const place = (item: Item) => edge + part.cross.get(item)!;
    const item = new Map(part.columns.flat().filter((one) => one.node).map((one) => [one.id, one]));
    for (const [index, list] of part.columns.entries()) for (const one of list) {
      if (!one.node) continue;
      const [main, cross] = [starts[index]!, place(one) - reach(one, across)[0]];
      layout.boxes.set(one.id, { x: across ? main : cross, y: across ? cross : main, width: CARD.width, height: one.node.height });
    }
    // Lines leave a service at one point for each condition, in the order of where they go.
    const leaves = new Map<string, number>();
    for (const id of item.keys()) {
      const own = part.ties.filter((tie) => tie.from === id);
      const goal = (tie: Link) => place(part.passing.get(`${tie.from}|${tie.when}|${part.column.get(tie.from)! + 1}`) ?? item.get(tie.to)!);
      const kinds = [...new Set(own.map((tie) => `${tie.when}|${tie.back}`))].map((kind) => { const goals = own.filter((tie) => `${tie.when}|${tie.back}` === kind).map(goal); return { kind, at: goals.reduce((sum, one) => sum + one, 0) / goals.length }; }).sort((a, b) => a.at - b.at);
      kinds.forEach(({ kind }, index) => {
        const at = place(item.get(id)!) + (index - (kinds.length - 1) / 2) * PORT[across ? "across" : "down"];
        leaves.set(`${id}|${kind}`, at);
        const [when, back] = kind.split("|") as [When, string];
        if (when === "started" || back === "true") return;
        const main = starts[part.column.get(id)!]! + (across ? CARD.width : by.get(id)!.height) + stem.word / 2;
        layout.tags.push({ from: id, when, x: across ? main : at, y: across ? at : main, to: own.filter((tie) => tie.when === when && !tie.back).map((tie) => tie.to) });
      });
    }
    for (const tie of part.ties) {
      const [from, to] = [part.column.get(tie.from)!, part.column.get(tie.to)!];
      // From the card itself: what hangs under it lies over the line.
      let main = starts[from]! + (across ? CARD.width : CARD.height);
      let cross = leaves.get(`${tie.from}|${tie.when}|${tie.back}`)!;
      let path = `M${spot(across, main, cross)}`;
      const go = (m: number, c: number) => { path += bend(across, main, cross, m, c); main = m; cross = c; };
      go(starts[from]! + thick[from]! + (tie.when !== "started" && !tie.back ? stem.word : stem.plain), cross);
      for (let at = from + 1; at < to; at++) { const pass = place(part.passing.get(`${tie.from}|${tie.when}|${at}`)!); go(starts[at]!, pass); go(starts[at]! + thick[at]!, pass); }
      go(starts[to]! - 6, place(item.get(tie.to)!));
      go(starts[to]!, cross);
      layout.edges.push({ from: tie.back ? tie.to : tie.from, to: tie.back ? tie.from : tie.to, when: tie.when, path, back: tie.back });
      // One that closes a circle points at the service its line begins at.
      if (tie.back) { const at = starts[from]! + (across ? CARD.width : CARD.height); const c = leaves.get(`${tie.from}|${tie.when}|true`)!; layout.heads.push({ id: tie.from, from: [tie.to], x: across ? at : c, y: across ? c : at, turn: across ? 180 : 270 }); }
    }
    for (const [id, one] of item) {
      const from = part.ties.filter((tie) => tie.to === id && !tie.back).map((tie) => tie.from);
      if (from.length) { const [main, cross] = [starts[part.column.get(id)!]!, place(one)]; layout.heads.push({ id, from, x: across ? main : cross, y: across ? cross : main, turn: across ? 0 : 90 }); }
    }
    layout.blocks.push(part.columns.map((list) => list.filter((one) => one.node).map((one) => one.id)));
    const long = starts.at(-1)! + thick.at(-1)!;
    layout.width = Math.max(layout.width, across ? long : edge + part.size);
    layout.height = Math.max(layout.height, across ? edge + part.size : long);
    edge += part.size + PARTS;
  }

  if (loose.length) {
    const [left, top] = across ? [0, edge] : [edge, 0];
    const rows: string[][] = [];
    for (let at = 0; at < loose.length; at += wide) rows.push(loose.slice(at, at + wide));
    let y = top;
    for (const row of rows) {
      row.forEach((id, index) => layout.boxes.set(id, { x: left + index * (CARD.width + GAP), y, width: CARD.width, height: by.get(id)!.height }));
      y += Math.max(...row.map((id) => by.get(id)!.height)) + GAP;
    }
    layout.blocks.push(across ? Array.from({ length: Math.min(wide, loose.length) }, (_, index) => rows.flatMap((row) => row[index] ?? [])) : rows);
    layout.width = Math.max(layout.width, left + Math.min(wide, loose.length) * (CARD.width + GAP) - GAP);
    layout.height = Math.max(layout.height, y - GAP);
  }
  return layout;
}

/** How large it can be drawn so that all of it is in the room; never larger than it is. */
export const fitting = (layout: Pick<Layout, "width" | "height">, room: { width: number; height: number }): number => Math.min(1, room.width / Math.max(1, layout.width), room.height / Math.max(1, layout.height));

/** Lays a stack out for a room: in the direction, and with the grid as wide, as lets it be drawn largest. */
export function layoutStack(given: TopoNode[], room: { width: number; height: number }): Layout {
  const nodes = [...given].sort((a, b) => a.id.localeCompare(b.id)).filter((node, index, all) => !index || all[index - 1]!.id !== node.id);
  const by = new Map(nodes.map((node) => [node.id, node]));
  const ties = links(nodes);
  const groups = parts(nodes, ties);
  const loose = groups.filter((group) => group.length === 1).map((group) => group[0]!);
  const tied = groups.filter((group) => group.length > 1);
  const shape = Math.log(room.width / Math.max(1, room.height));
  let best: { layout: Layout; scale: number; off: number } | undefined;
  for (const across of [true, false]) {
    if (!across && !tied.length) break;
    const laid = tied.map((ids) => layPart(ids, by, ties, across));
    for (let wide = 1; wide <= Math.max(1, loose.length); wide++) {
      const layout = arrange(nodes, ties, laid, loose, across, wide);
      // From left to right is how it is read: running down has to be worth it.
      const scale = fitting(layout, room) * (across ? 1.08 : 1);
      const off = Math.abs(Math.log(Math.max(1, layout.width) / Math.max(1, layout.height)) - shape);
      if (!best || scale > best.scale + 0.005 || (scale > best.scale - 0.005 && off < best.off)) best = { layout, scale, off };
    }
  }
  return best!.layout;
}

// ---------------- networks ----------------

export interface Outline {
  /** Shapes that lie over one another; their common edge is the outline. */
  shapes: string[];
  /** Where its name stands, once for each piece. */
  names: { x: number; y: number }[];
}

const round = (x: number, y: number, width: number, height: number, r = 12): string => `M${x + r} ${y}h${width - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${height - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}h${-(width - 2 * r)}a${r} ${r} 0 0 1 ${-r} ${-r}v${-(height - 2 * r)}a${r} ${r} 0 0 1 ${r} ${-r}z`;

/**
 * What is drawn round the services of one network. Those that stand together in a column are held
 * by one box, boxes of neighbouring columns are joined through the space between the columns, and
 * nothing else stands there: so the outline never holds a service that is not in the network,
 * and a network may be in several pieces.
 */
export function outline(layout: Layout, members: ReadonlySet<string>, pad: number): Outline {
  const { across, boxes } = layout;
  if (members.size && [...boxes.keys()].every((id) => members.has(id))) return { shapes: [round(-pad, -pad, layout.width + 2 * pad, layout.height + 2 * pad)], names: [{ x: -pad + 14, y: -pad }] };
  const shapes: string[] = [];
  const names: Outline["names"] = [];
  interface Run { from: number; to: number; start: number; end: number; piece: number }
  const pieces: Run[][] = [];
  for (const block of layout.blocks) {
    let before: Run[] = [];
    for (const line of block) {
      const runs: Run[] = [];
      let open: Run | null = null;
      for (const id of line) {
        const box = boxes.get(id)!;
        const [from, to, start, end] = across ? [box.y, box.y + box.height, box.x, box.x + box.width] : [box.x, box.x + box.width, box.y, box.y + box.height];
        if (!members.has(id)) { open = null; continue; }
        if (open) { open.to = to; open.end = Math.max(open.end, end); } else runs.push((open = { from, to, start, end, piece: -1 }));
      }
      for (const run of runs) {
        run.from -= pad; run.to += pad; run.start -= pad; run.end += pad;
        const [from, size, start, long] = [run.from, run.to - run.from, run.start, run.end - run.start];
        shapes.push(across ? round(start, from, long, size) : round(from, start, size, long));
        const middle = (run.from + run.to) / 2;
        const near = [...before].sort((a, b) => Math.abs((a.from + a.to) / 2 - middle) - Math.abs((b.from + b.to) / 2 - middle))[0];
        if (!near) { run.piece = pieces.push([run]) - 1; continue; }
        run.piece = near.piece;
        pieces[near.piece]!.push(run);
        // Where both reach, straight through; else a band that bends from one to the other.
        const [m0, m1] = [near.end - 13, run.start + 13];
        const [low, high] = [Math.max(near.from, run.from) + 12, Math.min(near.to, run.to) - 12];
        if (high - low >= 24) shapes.push(`M${spot(across, m0, low)}L${spot(across, m1, low)}L${spot(across, m1, high)}L${spot(across, m0, high)}z`);
        else { const [a, b] = [Math.max(near.from + 26, Math.min(near.to - 26, middle)), Math.max(run.from + 26, Math.min(run.to - 26, (near.from + near.to) / 2))]; shapes.push(`M${spot(across, m0, a - 14)}${bend(across, m0, a - 14, m1, b - 14)}L${spot(across, m1, b + 14)}${bend(across, m1, b + 14, m0, a + 14)}z`); }
      }
      before = runs;
    }
  }
  for (const piece of pieces) {
    const first = [...piece].sort((a, b) => (across ? a.start - b.start || a.from - b.from : a.start - b.start || a.from - b.from))[0]!;
    names.push(across ? { x: first.start + 14, y: first.from } : { x: first.from + 14, y: first.start });
  }
  return { shapes, names };
}

// ---------------- who needs whom ----------------

/** Everything a service needs to come up, and everything that waits for it, near and far. */
export function kin(nodes: Pick<TopoNode, "id" | "needs">[], id: string): Set<string> {
  const walk = (from: string, next: (id: string) => string[], found: Set<string>) => { for (const other of next(from)) if (!found.has(other)) { found.add(other); walk(other, next, found); } return found; };
  const needs = walk(id, (at) => nodes.find((node) => node.id === at)?.needs.map((need) => need.id) ?? [], new Set<string>());
  const waiting = walk(id, (at) => nodes.filter((node) => node.needs.some((need) => need.id === at)).map((node) => node.id), new Set<string>());
  return new Set([id, ...needs, ...waiting]);
}
