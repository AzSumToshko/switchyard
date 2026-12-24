/// <reference path="../d3-force-3d.d.ts" />
// Where the notes stand on the board. Every project is a region of its own; in it linked notes pull
// together, notes of one type lean to the same side, and each has the room its card takes when one
// is near enough to read. The same notes always give the same board, and a note that was placed
// before, or moved by hand, stays about where it was.
import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY, type SimNode } from "d3-force-3d";

/** The size of a note's card, in the board's own units. */
export const CARD = { wide: 184, high: 80 };
/** Cards are wider than high, so up and down count for more than across: the room each takes is round once stretched by this. */
export const STRETCH = 1.5;
const ROOM = 101;
/** The edge of a region stands this far from the cards in it. */
export const MARGIN = 44;
const GAP = 46;

export interface Spot { id: string; group: string; x: number; y: number; links: number; ghost: boolean }
export interface Region { key: string; notes: number; hull: [number, number][]; box: Box }
export interface Box { left: number; top: number; right: number; bottom: number }
export interface Board { spots: Map<string, Spot>; regions: Map<string, Region> }
export interface BoardNote { id: string; group: string; type: string; links: number; ghost?: boolean }
export interface Pull { from: string; to: string; weak?: boolean }

const GOLDEN = Math.PI * (3 - Math.sqrt(5));

export function arrange(notes: BoardNote[], pulls: Pull[], before?: Board): Board {
  const groups = new Map<string, BoardNote[]>();
  for (const note of notes) groups.set(note.group, [...(groups.get(note.group) ?? []), note]);
  const local = [...groups].map(([key, list]) => {
    const places = settle(key, list, pulls, before);
    const box = around([...places.values()]);
    // Each region is measured from its own middle, so it can be put anywhere.
    const [mx, my] = [(box.left + box.right) / 2, (box.top + box.bottom) / 2];
    for (const place of places.values()) { place[0] -= mx; place[1] -= my; }
    return { key, list, places, wide: box.right - box.left + CARD.wide + MARGIN * 2, high: box.bottom - box.top + CARD.high + MARGIN * 2 };
  });
  const at = placeRegions(local);
  const spots = new Map<string, Spot>();
  const regions = new Map<string, Region>();
  for (const { key, list, places } of local) {
    const [cx, cy] = at.get(key)!;
    for (const note of list) { const [x, y] = places.get(note.id)!; spots.set(note.id, { id: note.id, group: key, x: cx + x, y: cy + y, links: note.links, ghost: note.ghost === true }); }
    regions.set(key, regionOf(key, [...spots.values()].filter((spot) => spot.group === key)));
  }
  return { spots, regions };
}

const around = (points: [number, number][]): Box => ({ left: Math.min(...points.map((one) => one[0])), right: Math.max(...points.map((one) => one[0])), top: Math.min(...points.map((one) => one[1])), bottom: Math.max(...points.map((one) => one[1])) });

/** The outline around the cards of these notes. */
export function regionOf(key: string, spots: Spot[]): Region {
  const hull = soften(outline(spots.flatMap(({ x, y }) => [-1, 1].flatMap((i) => [-1, 1].map((j): [number, number] => [x + (i * CARD.wide) / 2, y + (j * CARD.high) / 2])))));
  const box = around(hull.length ? spots.flatMap(({ x, y }): [number, number][] => [[x - CARD.wide / 2, y - CARD.high / 2], [x + CARD.wide / 2, y + CARD.high / 2]]) : [[0, 0]]);
  return { key, notes: spots.filter((spot) => !spot.ghost).length, hull, box: { left: box.left - MARGIN, right: box.right + MARGIN, top: box.top - MARGIN, bottom: box.bottom + MARGIN } };
}

/** Rounds an outline by cutting its corners a few times. What that takes off is less than the margin around it. */
function soften(points: [number, number][]): [number, number][] {
  let out = points;
  for (const cut of [0.16, 0.25, 0.25]) out = out.flatMap((a, i): [number, number][] => { const b = out[(i + 1) % out.length]!; return [[a[0] + (b[0] - a[0]) * cut, a[1] + (b[1] - a[1]) * cut], [b[0] - (b[0] - a[0]) * cut, b[1] - (b[1] - a[1]) * cut]]; });
  return out;
}

/** The tightest outline without dents around some points, in order. */
export function outline(points: [number, number][]): [number, number][] {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const half = (list: [number, number][]) => {
    const out: [number, number][] = [];
    for (const p of list) {
      while (out.length > 1) {
        const [a, b] = [out[out.length - 2]!, out[out.length - 1]!];
        if ((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]) > 0) break;
        out.pop();
      }
      out.push(p);
    }
    out.pop();
    return out;
  };
  return [...half(sorted), ...half(sorted.reverse())];
}

export interface Body extends SimNode { id: string; x: number; y: number }

/** What keeps the cards of a region apart and draws linked ones together. Bodies are stretched up and down. */
export function forces(bodies: Body[], pulls: Pull[]) {
  const here = new Set(bodies.map((body) => body.id));
  const links = pulls.filter((pull) => here.has(pull.from) && here.has(pull.to)).map((pull) => ({ source: pull.from, target: pull.to, weak: pull.weak === true }));
  return forceSimulation(bodies, 2).stop()
    .force("room", forceCollide<Body>(ROOM).strength(0.9).iterations(2))
    .force("links", forceLink<Body, (typeof links)[number]>(links).id((body) => body.id).distance(ROOM * 2.12).strength((link) => (link.weak ? 0.03 : 0.4)));
}

function settle(group: string, list: BoardNote[], pulls: Pull[], before?: Board): Map<string, [number, number]> {
  const types = [...new Set(list.map((note) => note.type))].sort();
  const reach = ROOM * 0.95 * Math.sqrt(list.length);
  const lean = new Map(types.map((type, i) => { const angle = (i / types.length) * 2 * Math.PI - Math.PI / 2; const out = types.length > 1 ? reach * 0.62 : 0; return [type, [Math.cos(angle) * out, Math.sin(angle) * out] as const]; }));
  const old = before?.regions.get(group)?.box;
  let known = 0;
  const bodies = [...list].sort((a, b) => b.links - a.links || a.id.localeCompare(b.id)).map((note, i) => {
    const was = before?.spots.get(note.id);
    const [lx, ly] = lean.get(note.type)!;
    if (was && old && was.group === group) { known++; return { id: note.id, lx, ly, x: was.x - (old.left + old.right) / 2, y: (was.y - (old.top + old.bottom) / 2) * STRETCH }; }
    const far = ROOM * 0.9 * Math.sqrt(i);
    return { id: note.id, lx, ly, x: Math.cos(i * GOLDEN) * far + lx * 0.3, y: Math.sin(i * GOLDEN) * far + ly * 0.3 };
  });
  const stays = known > bodies.length / 2;
  const steps = stays ? 24 : Math.round(Math.max(50, Math.min(260, (260 * 90) / bodies.length)));
  const simulation = forces(bodies, pulls).alpha(stays ? 0.1 : 1).alphaDecay(1 - Math.pow(0.01, 1 / steps));
  // Those already placed are only made room among; the rest find their side first.
  if (!stays) simulation
    .force("apart", forceManyBody().strength(-60).distanceMax(ROOM * 5))
    .force("x", forceX<Body>().strength(0.05)).force("y", forceY<Body>().strength(0.06))
    .force("lean", (alpha) => { for (const body of bodies as (Body & { lx: number; ly: number })[]) { body.vx = (body.vx ?? 0) + (body.lx - body.x) * 0.05 * alpha; body.vy = (body.vy ?? 0) + (body.ly - body.y) * 0.05 * alpha; } });
  simulation.tick(steps);
  const cards = bodies.map(({ id, x, y }) => ({ id, x, y: y / STRETCH }));
  separate(cards);
  return new Map(cards.map(({ id, x, y }) => [id, [x, y]]));
}

/** Pushes cards that lie on each other apart, each time the shorter way, until none do. */
export function separate(cards: { id: string; x: number; y: number }[], held?: string): void {
  // More room below than beside: as a badge, a note has its name under it.
  const [wide, high] = [CARD.wide + 14, CARD.high + 52];
  for (let round = 0; round < 400; round++) {
    let moved = false;
    cards.sort((a, b) => a.x - b.x || a.id.localeCompare(b.id));
    for (let i = 0; i < cards.length; i++) {
      const a = cards[i]!;
      for (let j = i + 1; j < cards.length; j++) {
        const b = cards[j]!;
        const [dx, dy] = [b.x - a.x, b.y - a.y];
        if (dx >= wide) break;
        const [over, under] = [wide - Math.abs(dx), high - Math.abs(dy)];
        if (over <= 0.5 || under <= 0.5) continue;
        moved = true;
        const sideways = over < under;
        const push = (sideways ? over : under) * 0.52 * (sideways ? (dx < 0 ? -1 : 1) : dy < 0 ? -1 : 1);
        // The one that is held stays under the hand; the other goes all the way.
        const [forA, forB] = a.id === held ? [0, 2] : b.id === held ? [2, 0] : [1, 1];
        if (sideways) { a.x -= push * forA; b.x += push * forB; } else { a.y -= push * forA; b.y += push * forB; }
      }
    }
    if (!moved) return;
  }
}

/** Puts the regions side by side as boxes, the largest first, so that together they fill a window: a little wider than high. */
export function placeRegions(sizes: { key: string; wide: number; high: number }[]): Map<string, [number, number]> {
  const placed: { key: string; x: number; y: number; wide: number; high: number }[] = [];
  for (const { key, wide, high } of [...sizes].sort((a, b) => b.wide * b.high - a.wide * a.high || a.key.localeCompare(b.key))) {
    let best: [number, number] = [0, 0];
    let score = placed.length ? Infinity : 0;
    for (const one of placed) {
      const [dx, dy] = [(one.wide + wide) / 2 + GAP, (one.high + high) / 2 + GAP];
      const [ex, ey] = [(one.wide - wide) / 2, (one.high - high) / 2];
      // On each side of one already placed: level with its middle, or with either of its ends.
      const spots = [-1, 1].flatMap((side) => [0, -1, 1, -0.5, 0.5].flatMap((at): [number, number][] => [[one.x + side * dx, one.y + at * ey], [one.x + at * ex, one.y + side * dy]]));
      for (const [x, y] of spots) {
        if (placed.some((other) => Math.abs(other.x - x) < (other.wide + wide) / 2 + GAP - 0.5 && Math.abs(other.y - y) < (other.high + high) / 2 + GAP - 0.5)) continue;
        const all = [...placed, { x, y, wide, high }];
        const across = Math.max(...all.map((other) => other.x + other.wide / 2)) - Math.min(...all.map((other) => other.x - other.wide / 2));
        const down = Math.max(...all.map((other) => other.y + other.high / 2)) - Math.min(...all.map((other) => other.y - other.high / 2));
        const [mx, my] = [all.reduce((sum, other) => sum + other.x, 0) / all.length, all.reduce((sum, other) => sum + other.y, 0) / all.length];
        const rank = Math.max(across / 1.18, down) + 0.12 * (across / 1.18 + down) + 0.05 * Math.hypot(x - mx, y - my);
        if (rank < score - 0.01) [best, score] = [[x, y], rank];
      }
    }
    placed.push({ key, wide, high, x: best[0], y: best[1] });
  }
  // The middle of them all is the middle of the board.
  const box = around(placed.flatMap((one): [number, number][] => [[one.x - one.wide / 2, one.y - one.high / 2], [one.x + one.wide / 2, one.y + one.high / 2]]));
  return new Map(placed.map((one) => [one.key, [one.x - (box.left + box.right) / 2, one.y - (box.top + box.bottom) / 2]]));
}
