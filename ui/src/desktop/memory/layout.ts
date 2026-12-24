// Where the notes stand in space. Every project is a galaxy: a flat, tilted disc in which linked
// notes pull together and all others keep their distance. What holds for every project is a round
// cluster in the middle of it all. The same notes always give the same sky, and a note that was
// placed before stays about where it was, so a place can be remembered.
import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY, forceZ } from "d3-force-3d";

export type Vec = [x: number, y: number, z: number];
/** One note: where it is in the whole and within its own galaxy, and how large its star is. */
export interface Star { id: string; galaxy: string; at: Vec; local: Vec; r: number; ghost: boolean }
export interface Galaxy { key: string; at: Vec; r: number; /** The two directions the disc lies in, and the one it turns around. */ axes: [Vec, Vec, Vec]; seed: number; round: boolean; notes: number }
export interface Universe { stars: Map<string, Star>; galaxies: Map<string, Galaxy>; r: number }
export interface LayoutNote { id: string; galaxy: string; links: number; reads?: number; ghost?: boolean }
export interface Spring { from: string; to: string; weak?: boolean }

const GOLDEN = Math.PI * (3 - Math.sqrt(5));
/** The room one note takes. */
const ROOM = 30;
const GAP = 34;

/** A star is larger the more it is linked, and a little for being read. */
export const sizeOf = (links: number, reads = 0, ghost = false): number => (ghost ? 1.5 : 2.3 + Math.min(2.6, Math.sqrt(links) * 0.75) + Math.min(1.1, Math.log2(1 + reads) * 0.2));

const discRadius = (many: number) => ROOM * 1.08 * Math.sqrt(many) + 46;
const ballRadius = (many: number) => ROOM * 1.25 * Math.cbrt(many) + 24;

/** The same number between 0 and 1 for the same text, every time. */
export function chance(text: string, salt = 0): number {
  let hash = 2166136261 ^ salt;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  hash = Math.imul(hash ^ (hash >>> 15), 2246822507);
  hash = Math.imul(hash ^ (hash >>> 13), 3266489909);
  return ((hash ^ (hash >>> 16)) >>> 0) / 4294967296;
}

/** The axes of a disc: leaning by an angle of its own, so no two galaxies are seen from the same side. */
function axesOf(key: string, round: boolean): Galaxy["axes"] {
  if (round) return [[1, 0, 0], [0, 0, 1], [0, 1, 0]];
  // Mostly towards where the camera first stands: a disc seen from its edge shows nothing.
  const lean = 0.12 + chance(key, 1) * 0.6;
  const turn = Math.PI / 2 + (chance(key, 2) - 0.5) * 3.4;
  const up: Vec = [Math.sin(lean) * Math.cos(turn), Math.cos(lean), Math.sin(lean) * Math.sin(turn)];
  const across = Math.hypot(up[1], up[2]);
  const u: Vec = [0, up[2] / across, -up[1] / across];
  const v: Vec = [up[1] * u[2] - up[2] * u[1], up[2] * u[0] - up[0] * u[2], up[0] * u[1] - up[1] * u[0]];
  return [u, v, up];
}

/** `middle` is the galaxy that is round and in the middle: the notes that belong to no project. */
export function layout(notes: LayoutNote[], springs: Spring[], before?: Universe, middle = ""): Universe {
  const byGalaxy = new Map<string, LayoutNote[]>();
  for (const note of notes) byGalaxy.set(note.galaxy, [...(byGalaxy.get(note.galaxy) ?? []), note]);
  const places = placeGalaxies([...byGalaxy].map(([key, list]) => ({ key, r: key === middle ? ballRadius(list.length) : discRadius(list.length) })), middle);
  const stars = new Map<string, Star>();
  const galaxies = new Map<string, Galaxy>();
  for (const [key, list] of byGalaxy) {
    const { at, r } = places.get(key)!;
    const round = key === middle;
    const galaxy: Galaxy = { key, at, r, round, axes: axesOf(key, round), seed: chance(key), notes: list.filter((note) => !note.ghost).length };
    galaxies.set(key, galaxy);
    const local = settle(list, springs, galaxy, before);
    const [u, v, w] = galaxy.axes;
    for (const note of list) {
      const [a, b, c] = local.get(note.id)!;
      const put = (i: 0 | 1 | 2) => at[i] + u[i] * a + v[i] * b + w[i] * c;
      stars.set(note.id, { id: note.id, galaxy: key, at: [put(0), put(1), put(2)], local: [a, b, c], r: sizeOf(note.links, note.reads, note.ghost), ghost: note.ghost === true });
    }
  }
  return { stars, galaxies, r: Math.max(120, ...[...galaxies.values()].map((one) => Math.hypot(...one.at) + one.r)) };
}

interface Body { id: string; x: number; y: number; z: number; r: number }

/** Lets the notes of one galaxy find their places: x and y in the disc, z above and below it. */
function settle(list: LayoutNote[], springs: Spring[], galaxy: Galaxy, before?: Universe): Map<string, Vec> {
  let placed = 0;
  // The most linked stand in the middle to begin with, the rest around them on a spiral.
  const bodies: Body[] = [...list].sort((a, b) => b.links - a.links || a.id.localeCompare(b.id)).map((note, i) => {
    const old = before?.stars.get(note.id);
    const r = sizeOf(note.links, note.reads, note.ghost);
    if (old && old.galaxy === galaxy.key) { placed++; return { id: note.id, x: old.local[0], y: old.local[1], z: old.local[2], r }; }
    const reach = galaxy.round ? ROOM * 0.9 * Math.cbrt(i) : 14 + ROOM * 0.86 * Math.sqrt(i);
    const high = (chance(note.id, 3) - 0.5) * (galaxy.round ? 2 : 0.35);
    const flat = galaxy.round ? Math.sqrt(1 - Math.min(1, high * high)) : 1;
    return { id: note.id, x: Math.cos(i * GOLDEN) * reach * flat, y: Math.sin(i * GOLDEN) * reach * flat, z: high * (galaxy.round ? reach : ROOM), r };
  });
  const here = new Set(bodies.map((body) => body.id));
  const links = springs.filter((spring) => here.has(spring.from) && here.has(spring.to)).map((spring) => ({ source: spring.from, target: spring.to, weak: spring.weak === true }));
  // Notes that were placed before are only nudged: the sky is not dealt anew for one more note.
  const known = placed > bodies.length / 2;
  // Fewer steps the more there are: this runs while the page opens, and a crowd settles well enough.
  const steps = known ? 24 : Math.round(Math.max(36, Math.min(220, (220 * 120) / bodies.length)));
  const inward = galaxy.round ? 0.05 : 0.035;
  forceSimulation(bodies, 3).stop()
    .alpha(known ? 0.12 : 0.9).alphaDecay(1 - Math.pow(0.02, 1 / steps))
    .force("apart", forceManyBody().strength(-26).distanceMax(ROOM * 5))
    .force("room", forceCollide<Body>((body) => body.r + ROOM * 0.36).iterations(1))
    .force("links", forceLink<Body, (typeof links)[number]>(links).id((body) => body.id).distance((link) => (link.weak ? ROOM * 1.7 : ROOM * 1.25)).strength((link) => (link.weak ? 0.04 : 0.32)))
    .force("x", forceX<Body>(0).strength(inward)).force("y", forceY<Body>(0).strength(inward)).force("z", forceZ<Body>(0).strength(galaxy.round ? inward : 0.3))
    .tick(steps);
  // The pull of a crowd leaves it huddled in the middle: it is spread out over the disc, as far as the arms go.
  const reach = bodies.map((body) => Math.hypot(body.x, body.y)).sort((a, b) => a - b)[Math.floor(bodies.length * 0.92)] ?? 0;
  const wide = galaxy.round || bodies.length < 6 || !reach ? 1 : Math.max(1, Math.min(1.9, (galaxy.r * 0.74) / reach));
  for (const body of bodies) { body.x *= wide; body.y *= wide; }
  // Whatever was pushed over the edge comes back inside it.
  const most = galaxy.r - 14;
  return new Map(bodies.map(({ id, x, y, z }) => {
    const out = Math.hypot(x, y, z);
    const back = out > most ? most / out : 1;
    return [id, [x * back, y * back, z * back]];
  }));
}

/** Puts the galaxies near each other without touching: the round one, or else the largest, in the middle. */
export function placeGalaxies(sizes: { key: string; r: number }[], middle = ""): Map<string, { at: Vec; r: number }> {
  const placed: { key: string; r: number; at: Vec }[] = [];
  const order = [...sizes].sort((a, b) => Number(b.key === middle) - Number(a.key === middle) || b.r - a.r || a.key.localeCompare(b.key));
  for (const { key, r } of order) {
    let best: Vec = [0, 0, 0];
    let score = Infinity;
    // Every spot at arm's length of one already placed is tried: wide rather than tall, as windows are.
    for (const other of placed) {
      const reach = other.r + r + GAP;
      for (let i = 0; i < 160; i++) {
        const y = 1 - (2 * i + 1) / 160;
        const flat = Math.sqrt(1 - y * y);
        const spot: Vec = [other.at[0] + Math.cos(i * GOLDEN) * flat * reach, other.at[1] + y * reach, other.at[2] + Math.sin(i * GOLDEN) * flat * reach];
        const distance = Math.hypot(spot[0] * 0.7, spot[1] * 1.9, spot[2] * 0.95);
        if (distance < score && placed.every((one) => Math.hypot(one.at[0] - spot[0], one.at[1] - spot[1], one.at[2] - spot[2]) >= one.r + r + GAP - 0.5)) [best, score] = [spot, distance];
      }
    }
    placed.push({ key, r, at: best });
  }
  return new Map(placed.map(({ key, at, r }) => [key, { at, r }]));
}
