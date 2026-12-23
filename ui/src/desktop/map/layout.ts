// Where everything on the map goes: each project's cards below it like the roots of a tree, the
// projects packed across the width, and the lines between cards. Arithmetic only, no React and
// no DOM: the same model and the same width give the same numbers.
import { BUSY, CARD_H, CARD_W, HUB_H, HUB_W, cardH, cardW, type MapNode } from "./model";

export const MAP_INDENT = 28;
export const MAP_ROW = CARD_H + 12;
/** How far below the project its first agents start: room for the lines to fan out. */
export const MAP_DROP = 44;
/** The fewest rows a column may hold before its cards are spread over one more column. */
export const MAP_COLUMN_ROWS = 6;
/** Between columns that stand side by side. */
export const MAP_GAP = 40;
/** Between cards one under another: the project's own agents, and the agents one of them started. */
export const MAP_ROOT_STACK = 20;
export const MAP_STACK = 12;
/** How far below a card its agents start when they are spread over k columns: room for k lines to turn apart. */
export const mapFan = (k: number): number => (k > 1 ? 22 + 7 * (k - 2) : MAP_STACK);

export interface Point { x: number; y: number }
/** Where a column's line comes from. `swing` says it first runs out sideways, turning `turn` below its start. */
export interface Lead extends Point { swing?: boolean; turn?: number }
/** One agent's piece of the line it hangs from, relative to its project's centre. */
export interface MapEdge { node: MapNode; trunk: number; start: Lead; swing: boolean; to: Point; busy: boolean }
/** A card's centre relative to its project's centre, and the column it stands in. */
export interface Placed { node: MapNode; x: number; y: number; column: number }
export interface Box { left: number; right: number; top: number; bottom: number }

export interface ProjectLayout<P extends { nodes: MapNode[] } = { nodes: MapNode[] }> {
  project: P;
  placed: Placed[];
  edges: MapEdge[];
  /** Everything it covers, relative to the project's centre. */
  box: Box;
  /** What it really covers: its cards and its lines. */
  shapes: Box[];
  width: number;
  height: number;
  /** Where the project's centre is on the map, once packProjects has placed it. */
  cx: number;
  cy: number;
}

interface Size { w: number; h: number }
interface Column { items: MapNode[]; width: number; height: number }
interface Group { columns: Column[]; gap: number; width: number; height: number }

/**
 * Places one project's agents below it like the roots of a tree: the project on top, the agents
 * working on it directly underneath, and the agents those started below them, one step further
 * in. Every agent has a place of its own, so cards never overlap however many there are.
 *
 * Any group of brothers that would run past the bottom of the window (the project's own agents,
 * or the twenty tasks one agent handed out) is spread over more columns side by side, as many as
 * the width allows, so a busy map fills the screen instead of growing one long column. Within a
 * group the order still reads top to bottom, then left to right: what is alive first.
 */
export function layoutProject<P extends { nodes: MapNode[] }>(project: P, available = 1200, tall = 800, rows = 0): ProjectLayout<P> {
  const children = new Map<string, MapNode[]>();
  for (const node of project.nodes) {
    const parent = node.parent && project.nodes.some((other) => other.id === node.parent) ? node.parent : "hub";
    children.set(parent, [...(children.get(parent) ?? []), node]);
  }
  // What is alive comes first, what is over or yet to come after it; a plan's steps keep their order.
  // What it waits on hangs right under it, oldest first.
  const weight = (node: MapNode) => (node.wait ? -1 : BUSY.has(node.state) || node.needs ? 0 : node.ghost ? 2 : node.past ? 3 : 1);
  for (const list of children.values()) list.sort((a, b) => weight(a) - weight(b) || (a.wait && b.wait ? a.wait.since - b.wait.since : 0) || (a.tag?.startsWith("step") && b.tag?.startsWith("step") ? a.tag.localeCompare(b.tag, undefined, { numeric: true }) : a.title.localeCompare(b.title)));

  // How tall a column may grow: as far as the window reaches below the project, never fewer than a
  // few rows; or, for a shorter and wider version that may fit into a gap, the rows asked for.
  const reach = rows ? rows * MAP_ROW : Math.max(MAP_COLUMN_ROWS * MAP_ROW, tall - HUB_H - MAP_DROP - 64);

  // Each card's subtree: how wide (from the card's left edge) and how tall it is with everything it started.
  const sizes = new Map<string, Size>();
  const groups = new Map<string, Group | null>();
  // Every card is measured before it is asked about.
  const sizeOf = (node: MapNode): Size => sizes.get(node.id)!;
  /** Cuts a list into at most k columns in order, each about as tall as the others. */
  const split = (list: MapNode[], k: number, gap: number): Column[] => {
    const total = list.reduce((sum, node) => sum + sizeOf(node).h, 0) + gap * (list.length - 1);
    const target = total / k;
    const columns: MapNode[][] = [[]];
    let last = columns[0]!;
    let used = 0;
    for (const node of list) {
      const h = sizeOf(node).h;
      if (last.length && columns.length < k && used + gap + h / 2 > target) {
        columns.push((last = []));
        used = 0;
      }
      used += (last.length ? gap : 0) + h;
      last.push(node);
    }
    return columns.map((items) => ({
      items,
      width: 16 + Math.max(...items.map((node) => sizeOf(node).w)),
      height: items.reduce((sum, node) => sum + sizeOf(node).h, 0) + gap * (items.length - 1),
    }));
  };
  /** The fewest columns that keep a list within `limit` in height, as many as fit in `room` when none do. */
  const arrange = (list: MapNode[], room: number, limit: number, gap: number): Group | null => {
    if (!list.length) return null;
    const widest = 16 + Math.max(...list.map((node) => sizeOf(node).w));
    const most = Math.max(1, Math.min(list.length, Math.floor((room + MAP_GAP) / (widest + MAP_GAP))));
    let columns = split(list, 1, gap);
    for (let k = 2; k <= most && Math.max(...columns.map((column) => column.height)) > limit; k++) columns = split(list, k, gap);
    return {
      columns,
      gap,
      width: columns.reduce((sum, column) => sum + column.width, 0) + MAP_GAP * (columns.length - 1),
      height: Math.max(...columns.map((column) => column.height)),
    };
  };
  const measure = (node: MapNode, room: number, limit: number): void => {
    const kids = children.get(node.id) ?? [];
    const below = Math.max(MAP_COLUMN_ROWS * MAP_ROW, limit - cardH(node) - MAP_STACK);
    for (const kid of kids) measure(kid, room - MAP_INDENT, below);
    const group = arrange(kids, room - MAP_INDENT, below, MAP_STACK);
    groups.set(node.id, group);
    sizes.set(node.id, {
      // A clash's file name is written to the right of the card.
      w: Math.max(cardW(node) + (node.clash ? 104 : 0), group ? MAP_INDENT - 16 + group.width : 0),
      h: cardH(node) + (group ? mapFan(group.columns.length) + group.height : 0),
    });
  };
  const roots = children.get("hub") ?? [];
  for (const root of roots) measure(root, available - 80, reach);
  const top = arrange(roots, available - 80, reach, MAP_ROOT_STACK);

  const placed: Placed[] = [];
  const edges: MapEdge[] = [];
  let columnId = 0;
  /**
   * Hangs a group's columns side by side from `left`, their first cards' tops at `top`. Brothers
   * in a column share the line they hang from: each one's piece of it runs from the brother above
   * (or from where `lead` says the column's line comes from) down to its own card, so no two
   * pieces lie on top of each other; a piece counts as busy when anything further down it is working.
   */
  const place = (group: Group, left: number, top: number, lead: (index: number, trunk: number) => Lead): void => {
    group.columns.forEach((column, index) => {
      const id = columnId++;
      const trunk = left + 6;
      const from = lead(index, trunk);
      let y = top;
      let above: Lead | null = null;
      column.items.forEach((node, i) => {
        const cardLeft = left + 16;
        const at = { x: cardLeft + cardW(node) / 2, y: y + cardH(node) / 2 };
        placed.push({ node, x: at.x, y: at.y, column: id });
        edges.push({ node, trunk, start: above ?? from, swing: !above && Boolean(from.swing), to: { x: cardLeft, y: at.y }, busy: column.items.slice(i).some((later) => BUSY.has(later.state)) });
        above = { x: trunk, y: at.y - 8 };
        const kids = groups.get(node.id);
        if (kids) {
          // Its own agents hang from lines that drop from its lower edge, a little in from its left.
          // The first column hangs straight down; the others leave side by side and turn right,
          // the outer ones first, so no two lines cross.
          const k = kids.columns.length;
          const bottom = y + cardH(node);
          const step = k > 1 ? Math.min(22, (CARD_W - 60) / (k - 1)) : 0;
          place(kids, cardLeft + MAP_INDENT - 16, bottom + mapFan(k), (j, t) => (j === 0 ? { x: t, y: bottom } : { x: cardLeft + MAP_INDENT - 10 + j * step, y: bottom, swing: true, turn: 8 + (k - 1 - j) * 7 }));
        }
        y += sizeOf(node).h + group.gap;
      });
      left += column.width + MAP_GAP;
    });
  };
  if (top) {
    // One column hangs straight down from the project's lower left, like a folder's contents; several are centred under it.
    const k = top.columns.length;
    const single = k === 1;
    // Several columns leave the project side by side and turn towards their own; the outer ones turn first, so no two lines cross.
    place(top, single ? -HUB_W / 2 + 32 : -top.width / 2, HUB_H / 2 + MAP_DROP, (index, trunk) => ({
      x: single ? trunk : ((index + 0.5) / k - 0.5) * (HUB_W - 96), y: HUB_H / 2, swing: true, turn: 12 + Math.min(index, k - 1 - index) * 7,
    }));
  }
  const box: Box = { left: -HUB_W / 2, right: HUB_W / 2, top: -HUB_H / 2, bottom: HUB_H / 2 };
  for (const { node, x, y } of placed) {
    box.left = Math.min(box.left, x - cardW(node) / 2 - 16);
    box.right = Math.max(box.right, x + cardW(node) / 2 + (node.clash ? 104 : 0));
    box.bottom = Math.max(box.bottom, y + cardH(node) / 2);
  }
  // What the project really covers: its cards and its lines. Another project may sit in the room left between them.
  const shapes: Box[] = [{ left: -HUB_W / 2, right: HUB_W / 2, top: -HUB_H / 2, bottom: HUB_H / 2 }];
  for (const { node, x, y } of placed) shapes.push({ left: x - cardW(node) / 2, right: x + cardW(node) / 2 + (node.clash ? 104 : 0), top: y - cardH(node) / 2, bottom: y + cardH(node) / 2 });
  for (const edge of edges) {
    const xs = [edge.start.x, edge.trunk, edge.to.x];
    shapes.push({ left: Math.min(...xs) - 2, right: Math.max(...xs) + 2, top: Math.min(edge.start.y, edge.to.y), bottom: Math.max(edge.start.y, edge.to.y) });
  }
  return { project, placed, edges, box, shapes, width: box.right - box.left, height: box.bottom - box.top, cx: 0, cy: 0 };
}

/** One agent's piece of the line it hangs from: down the trunk, then a rounded turn into the card's left edge. */
export function edgePath(cx: number, cy: number, edge: Pick<MapEdge, "to" | "trunk" | "start" | "swing">): string {
  const r = 8;
  const [tx, ty] = [cx + edge.to.x, cy + edge.to.y];
  const trunk = cx + edge.trunk;
  const [sx, sy] = [cx + edge.start.x, cy + edge.start.y];
  const turn = `V${ty - r} Q${trunk},${ty} ${trunk + r},${ty} H${tx}`;
  if (!edge.swing) return `M${sx},${sy} ${turn}`;
  // From the project the line first runs out to its column: down a little, across, and down again.
  if (Math.abs(trunk - sx) < 2 * r) return `M${trunk},${sy} ${turn}`;
  // A line that swings always says how far down it turns.
  const across = sy + edge.start.turn!;
  const way = trunk < sx ? -1 : 1;
  return `M${sx},${sy} V${across - r} Q${sx},${across} ${sx + way * r},${across} H${trunk - way * r} Q${trunk},${across} ${trunk},${across + r} ${turn}`;
}

/**
 * Lays the projects out across the width that is there. Each one goes to the highest place where
 * it fits, then the leftmost: next to the ones before it, or into the room a wide tree leaves
 * empty beside its project (a project whose agents are spread far to the right leaves its upper
 * right free), so a busy map fills the screen rather than growing downwards.
 *
 * `choices` holds, for each project, the versions it may be drawn in. The one chosen gets its
 * place written into it (cx, cy).
 */
export function packProjects<L extends ProjectLayout>(choices: L[][], available: number): { layouts: L[]; width: number; height: number } {
  const gap = 56;
  const margin = 40;
  const taken: Box[] = [];
  const layouts: L[] = [];
  let width = 0;
  let height = 0;
  // Where one version of a project would go: the highest free place, then the leftmost.
  const spot = (layout: L): Point => {
    const xs = [margin, ...taken.map((shape) => shape.right + gap)].filter((x) => x === margin || x + layout.width <= available - margin);
    const ys = [margin, ...taken.map((shape) => shape.bottom + gap)];
    let best: Point | null = null;
    for (const y of ys) {
      if (best && y >= best.y) continue;
      for (const x of xs) {
        if (best && y === best.y && x >= best.x) continue;
        const [cx, cy] = [x - layout.box.left, y - layout.box.top];
        const clear = layout.shapes.every((shape) => taken.every((other) =>
          cx + shape.right + gap <= other.left || cx + shape.left - gap >= other.right || cy + shape.bottom + gap <= other.top || cy + shape.top - gap >= other.bottom));
        if (clear) best = { x, y };
      }
    }
    return best ?? { x: margin, y: Math.max(margin, height + gap) };
  };
  for (const versions of choices) {
    // A project may be drawn shorter and wider when that lets it sit higher, in room another one left.
    let layout = versions[0];
    if (!layout) continue;
    let best = spot(layout);
    for (const other of versions.slice(1)) {
      const at = spot(other);
      if (at.y < best.y) [layout, best] = [other, at];
    }
    layouts.push(layout);
    layout.cx = best.x - layout.box.left;
    layout.cy = best.y - layout.box.top;
    for (const shape of layout.shapes) taken.push({ left: layout.cx + shape.left, right: layout.cx + shape.right, top: layout.cy + shape.top, bottom: layout.cy + shape.bottom });
    width = Math.max(width, best.x + layout.width + margin);
    height = Math.max(height, best.y + layout.height);
  }
  // Whatever is left over is centred, so a small map does not hug the left edge.
  const shift = Math.max(0, (available - width) / 2);
  for (const layout of layouts) layout.cx += shift;
  return { layouts, width: Math.max(width, available), height: height + margin };
}

// ---------------- the lines that are not part of a tree ----------------

/** A card's centre on the map, and the column it stands in (a project's key and the column's number). */
export interface Spot extends Point { column?: string }

/** The lines into a card come from the left, so what runs between two cards bows around their right. */
export function bow(a: Point, b: Point, reach: number): { x: number; d: string } {
  const x = Math.max(a.x, b.x) + CARD_W / 2;
  return { x, d: `M${a.x + CARD_W / 2},${a.y} C${x + reach},${a.y} ${x + reach},${b.y} ${b.x + CARD_W / 2 + 3},${b.y}` };
}

/** Where the name of the file two agents both edited is written. `anchor` says which way it reads from that point. */
export interface ClashNote { left: number; top: number; anchor: "" | "after"; file: string; claimed?: boolean }

/** Two agents in one file: a red line between them, and the file's name on it. */
export function clashLines(clashes: { file: string; ids: string[]; claimed?: boolean }[], at: Map<string, Spot>): { paths: string[]; notes: ClashNote[] } {
  const paths: string[] = [];
  const notes: ClashNote[] = [];
  for (const clash of clashes) {
    const points = clash.ids.map((id) => at.get(id)).filter((point): point is Spot => Boolean(point));
    const a = points[0];
    if (!a) continue;
    for (const b of points.slice(1)) {
      let left = (a.x + b.x) / 2;
      const top = (a.y + b.y) / 2;
      let anchor: ClashNote["anchor"] = "";
      if (a.column === b.column) {
        const line = bow(a, b, 26);
        paths.push(line.d);
        // The name sits on the bow, clear of the cards, reading away from them.
        left = line.x + 14;
        anchor = "after";
      } else {
        // In different columns or projects: straight from the right edge of the one to the left edge of the other.
        const [first, second] = a.x <= b.x ? [a, b] : [b, a];
        const [x1, x2] = [first.x + CARD_W / 2, second.x - CARD_W / 2];
        paths.push(`M${x1},${first.y} L${x2},${second.y}`);
        left = (x1 + x2) / 2;
      }
      notes.push({ left, top, anchor, file: clash.file, claimed: clash.claimed });
    }
  }
  return { paths, notes };
}
