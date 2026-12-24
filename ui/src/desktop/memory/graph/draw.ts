// Draws the board of the graph view on a canvas, and takes the pointer: moving and zooming the
// board, dragging a note, pressing one. From afar a note is a dot, nearer a badge with its name
// under it, and from close by a card that can be read; it grows from one into the other. What
// stands out is said by GraphView.tsx (`light`), which is told after each picture (`frame`).
import type { NoteType } from "../../../lib/types";
import type { Thread } from "../relations";
import { CORNERS } from "../types";
import { CARD, forces, MARGIN, regionOf, separate, STRETCH, type Board, type Body, type Box, type Spot } from "./layout";

export interface NoteLook { type: NoteType | null; title: string; summary: string; foot: string; pinned: boolean; outdated: boolean }
export interface View { x: number; y: number; k: number }
export interface Light {
  /** 0 is not drawn, 1 as usual. */
  note: (id: string) => number;
  region: (key: string) => number;
  thread: (thread: Thread) => { power: number; lit: boolean };
  /** The note pointed at, or else the open one; its links run while it is pointed at. */
  lead: string | null;
  open: string | null;
  running: boolean;
  /** Names that are shown however small the board is. */
  named: (id: string) => boolean;
  /** One whose name is told beside it already. */
  told: string | null;
}
export interface Hands { point: (id: string | null) => void; press: (id: string | null) => void; twice: (id: string) => void; region: (key: string) => void; moved: () => void }

export interface Chart {
  show(board: Board, looks: (id: string) => NoteLook, regionName: (key: string) => string, threads: Thread[]): void;
  light(light: Light): void;
  view(): View;
  /** Glides there; at once without a time. */
  glide(to: View, ms?: number): void;
  fit(box: Box, most?: number): View;
  zoom(factor: number): void;
  onScreen(id: string): { x: number; y: number; r: number; card: boolean } | null;
  resize(): void;
  recolour(): void;
  stop(): void;
}

const LEAST = 0.06;
const MOST = 2.1;
/** Between these zooms a badge becomes a card. */
const CARDS: [number, number] = [0.98, 1.22];

type Rgb = [number, number, number];
const smooth = (from: number, to: number, x: number) => { const t = Math.max(0, Math.min(1, (x - from) / (to - from))); return t * t * (3 - 2 * t); };
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
/** Comes to its size with a little too much, and back. */
const spring = (t: number) => (t >= 1 ? 1 : t <= 0 ? 0 : 1 + 2.2 * Math.pow(t - 1, 3) + 1.2 * Math.pow(t - 1, 2));
const css = ([r, g, b]: Rgb, a = 1) => `rgba(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)}, ${a})`;
const mix = (a: Rgb, b: Rgb, t: number): Rgb => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];

interface Node extends Spot { look: NoteLook; bright: number; wanted: number; lift: number; born: number }
interface Line extends Thread { a: Node; b: Node; power: number; wantedPower: number; lit: number; wantedLit: number; /** To which side it bends. */ side: number }

export function createChart(canvas: HTMLCanvasElement, map: HTMLCanvasElement, hands: Hands, frameDone: () => void): Chart {
  const context = canvas.getContext("2d")!;
  const small = map.getContext("2d")!;
  const calmMedia = matchMedia("(prefers-reduced-motion: reduce)");
  const calm = () => calmMedia.matches;
  let [wide, high, ratio] = [1, 1, 1];
  let view: View = { x: 0, y: 0, k: 0.5 };
  let flight: { from: View; to: View; start: number; ms: number } | null = null;
  let board: Board = { spots: new Map(), regions: new Map() };
  let nodes = new Map<string, Node>();
  let lines: Line[] = [];
  let names = new Map<string, string>();
  const regionLight = new Map<string, { now: number; wanted: number }>();
  let light: Light = { note: () => 1, region: () => 1, thread: () => ({ power: 0.5, lit: false }), lead: null, open: null, running: false, named: () => false, told: null };
  let whole: Box = { left: -100, right: 100, top: -100, bottom: 100 };

  // ---------------- colours ----------------
  let colours: { back: Rgb; region: Rgb; line: Rgb; strong: Rgb; text: Rgb; text2: Rgb; text3: Rgb; card: Rgb; focus: Rgb; types: Record<string, Rgb>; dark: boolean; sans: string; display: string };
  const recolour = () => {
    const style = getComputedStyle(canvas);
    const dot = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    // The theme's colours come in any notation; the canvas itself turns them into numbers.
    const read = (name: string): Rgb => {
      dot.fillStyle = "#808080";
      dot.fillStyle = style.getPropertyValue(name).trim();
      dot.clearRect(0, 0, 1, 1);
      dot.fillRect(0, 0, 1, 1);
      const [r, g, b] = dot.getImageData(0, 0, 1, 1).data;
      return [r!, g!, b!];
    };
    const [surface, text] = [read("--surface"), read("--text")];
    const dark = surface[0] + surface[1] + surface[2] < 384;
    const types: Record<string, Rgb> = {};
    for (const type of Object.keys(CORNERS)) types[type] = read(`--note-${type}`);
    colours = {
      back: dark ? mix(surface, [0, 0, 0], 0.2) : mix(surface, text, 0.035), region: dark ? mix(surface, text, 0.025) : surface, line: dark ? mix(surface, text, 0.1) : mix(surface, text, 0.1),
      strong: mix(surface, text, 0.2), text, text2: read("--text-2"), text3: read("--text-3"), card: dark ? mix(surface, text, 0.075) : surface, focus: read("--focus"), types, dark,
      sans: style.getPropertyValue("--sans") || "sans-serif", display: style.getPropertyValue("--display") || "sans-serif",
    };
    wake();
  };

  // ---------------- text ----------------
  const wrapped = new Map<string, string[]>();
  /** A text in at most so many lines of a width, the last one cut short when there is more. */
  const wrap = (text: string, font: string, width: number, most: number): string[] => {
    const key = `${font}|${Math.round(width)}|${most}|${text}`;
    const known = wrapped.get(key);
    if (known) return known;
    if (wrapped.size > 6000) wrapped.clear();
    context.font = font;
    const fits = (part: string) => context.measureText(part).width <= width;
    const out: string[] = [];
    let line = "";
    const words = text.split(/\s+/).filter(Boolean);
    for (let i = 0; i < words.length; i++) {
      const next = line ? `${line} ${words[i]}` : words[i]!;
      if (fits(next)) { line = next; continue; }
      if (line && out.length + 1 < most) { out.push(line); line = words[i]!; if (fits(line)) continue; }
      let cut = line === words[i] || !line ? words[i]! : next;
      while (cut && !fits(`${cut}…`)) cut = cut.slice(0, -1);
      line = `${cut.trimEnd()}…`;
      break;
    }
    if (line) out.push(line);
    wrapped.set(key, out);
    return out;
  };

  // ---------------- one picture ----------------
  const sx = (x: number) => (x - view.x) * view.k + wide / 2;
  const sy = (y: number) => (y - view.y) * view.k + high / 2;
  const boardAt = (x: number, y: number): [number, number] => [(x - wide / 2) / view.k + view.x, (y - high / 2) / view.k + view.y];
  const badge = (node: Node) => (node.ghost ? 9 : 13 + Math.min(7, Math.sqrt(node.links) * 2.6)) * Math.max(0.16, Math.min(1.35, view.k / 0.62));
  const cardness = () => smooth(...CARDS, view.k);
  const glyph = (type: NoteType, x: number, y: number, r: number) => {
    const corners = CORNERS[type];
    context.beginPath();
    if (corners) corners.forEach(([cx, cy], i) => (i ? context.lineTo(x + cx * r, y + cy * r) : context.moveTo(x + cx * r, y + cy * r)));
    else context.arc(x, y, r * 1.05, 0, Math.PI * 2);
    context.closePath();
  };
  /** The bend of a line: a point beside its middle. */
  const bend = (line: Line): [number, number, number, number, number, number] => {
    const [ax, ay, bx, by] = [sx(line.a.x), sy(line.a.y), sx(line.b.x), sy(line.b.y)];
    return [ax, ay, (ax + bx) / 2 - (by - ay) * 0.13 * line.side, (ay + by) / 2 + (bx - ax) * 0.13 * line.side, bx, by];
  };
  const tint = (node: Node): Rgb => (node.look.type ? colours.types[node.look.type]! : colours.text3);

  const drawGround = () => {
    context.fillStyle = css(colours.back);
    context.fillRect(0, 0, wide, high);
    // The dots keep about the same distance on the screen, whatever the zoom.
    const step = 32 * Math.pow(2, Math.round(Math.log2(0.85 / view.k)));
    const gap = step * view.k;
    const [left, top] = [((sx(0) % gap) + gap) % gap, ((sy(0) % gap) + gap) % gap];
    context.fillStyle = css(mix(colours.back, colours.text, colours.dark ? 0.13 : 0.14));
    for (let x = left; x < wide; x += gap) for (let y = top; y < high; y += gap) context.fillRect(x - 0.75, y - 0.75, 1.5, 1.5);
  };
  let signs: { key: string; box: [number, number, number, number] }[] = [];
  const drawRegions = (alphaOf: (key: string) => number) => {
    context.lineJoin = "round";
    for (const region of board.regions.values()) {
      const alpha = alphaOf(region.key);
      if (alpha < 0.01) continue;
      const path = () => { context.beginPath(); region.hull.forEach(([x, y], i) => (i ? context.lineTo(sx(x), sy(y)) : context.moveTo(sx(x), sy(y)))); context.closePath(); };
      const edge = MARGIN * 2 * view.k;
      const shape = (colour: string, more: number) => { path(); context.fillStyle = context.strokeStyle = colour; context.lineWidth = edge + more; context.stroke(); context.fill(); };
      if (!colours.dark) { context.save(); context.shadowColor = `rgba(20, 20, 40, ${0.07 * alpha})`; context.shadowBlur = 24 * ratio; context.shadowOffsetY = 6 * ratio; shape(css(mix(colours.back, colours.line, alpha)), 2); context.restore(); }
      else shape(css(mix(colours.back, colours.line, alpha)), 2);
      shape(css(mix(colours.back, colours.region, alpha)), 0);
    }
  };
  /** The projects' names, on the upper edge of their regions; inside one, its name stays at the top of the window. */
  const drawSigns = (alphaOf: (key: string) => number) => {
    signs = [];
    context.textBaseline = "middle";
    context.textAlign = "left";
    for (const { key, box, notes } of [...board.regions.values()].sort((a, b) => b.notes - a.notes)) {
      const alpha = alphaOf(key);
      if (alpha < 0.05) continue;
      const [top, bottom] = [sy(box.top), sy(box.bottom)];
      if (bottom < 40 || top > high || sx(box.right) < 0 || sx(box.left) > wide) continue;
      const large = Math.max(12, Math.min(15, 9 + view.k * 11));
      const font = `600 ${large}px ${colours.display}`;
      context.font = font;
      const name = names.get(key) ?? key;
      const w = context.measureText(name).width;
      context.font = `400 11px ${colours.sans}`;
      const many = String(notes);
      const c = context.measureText(many).width;
      const full = w + 8 + c + 24;
      // It moves along the edge to stay in the window, but never off its own region.
      const [own, reach] = [(sx(box.left) + sx(box.right)) / 2, Math.max(0, ((box.right - box.left) / 2) * view.k - full * 0.75)];
      const middle = Math.max(full / 2 + 10, Math.min(wide - full / 2 - 10, own));
      if (Math.abs(middle - own) > reach) continue;
      const y = Math.max(22, top);
      const rect: [number, number, number, number] = [middle - full / 2, y - 14, middle + full / 2, y + 14];
      if (signs.some(({ box: one }) => rect[0] < one[2] && rect[2] > one[0] && rect[1] < one[3] && rect[3] > one[1])) continue;
      signs.push({ key, box: rect });
      context.globalAlpha = Math.max(0.35, alpha);
      context.beginPath();
      context.roundRect(rect[0], rect[1], full, 28, 14);
      context.fillStyle = css(colours.card);
      context.fill();
      context.strokeStyle = css(overSign === key ? colours.text3 : colours.strong);
      context.lineWidth = 1;
      context.stroke();
      context.fillStyle = css(colours.text);
      context.font = font;
      context.fillText(name, rect[0] + 12, y + 0.5);
      context.fillStyle = css(colours.text3);
      context.font = `400 11px ${colours.sans}`;
      context.fillText(many, rect[0] + 12 + w + 8, y + 1);
      context.globalAlpha = 1;
    }
  };
  const drawLine = (line: Line, now: number) => {
    const alpha = line.power * Math.min(1, line.a.born, line.b.born);
    if (alpha < 0.01) return;
    const [ax, ay, mx, my, bx, by] = bend(line);
    if (Math.max(ax, bx, mx) < 0 || Math.min(ax, bx, mx) > wide || Math.max(ay, by, my) < 0 || Math.min(ay, by, my) > high) return;
    context.globalAlpha = Math.min(1, alpha);
    context.lineWidth = lerp(1.25, 2, line.lit) * Math.max(0.5, Math.min(1, view.k / 0.4));
    const blend = context.createLinearGradient(ax, ay, bx, by);
    const strength = 0.4 + 0.6 * line.lit;
    blend.addColorStop(0, css(mix(colours.text3, tint(line.a), strength)));
    blend.addColorStop(1, css(mix(colours.text3, tint(line.b), strength)));
    context.strokeStyle = blend;
    context.setLineDash(line.dotted ? [1, 6] : line.b.ghost ? [5, 5] : []);
    context.lineCap = "round";
    context.beginPath();
    context.moveTo(ax, ay);
    context.quadraticCurveTo(mx, my, bx, by);
    context.stroke();
    context.setLineDash([]);
    if (line.lit < 0.4 || line.dotted) { context.globalAlpha = 1; return; }
    const on = (t: number): [number, number] => [(1 - t) * (1 - t) * ax + 2 * (1 - t) * t * mx + t * t * bx, (1 - t) * (1 - t) * ay + 2 * (1 - t) * t * my + t * t * by];
    if (light.running && !calm()) {
      // Small lights run the way the link points.
      for (const offset of [0, 0.5]) {
        const t = (now / 1900 + offset) % 1;
        const [x, y] = on(t);
        context.globalAlpha = alpha * line.lit * Math.sin(Math.PI * t);
        context.fillStyle = css(mix(tint(line.a), tint(line.b), t));
        context.beginPath();
        context.arc(x, y, 3.2, 0, Math.PI * 2);
        context.fill();
      }
    } else {
      const [x, y] = on(0.5);
      const angle = Math.atan2(by - ay, bx - ax);
      context.save();
      context.translate(x, y);
      context.rotate(angle);
      context.globalAlpha = alpha * line.lit;
      context.fillStyle = css(mix(tint(line.a), tint(line.b), 0.5));
      context.beginPath();
      context.moveTo(6, 0); context.lineTo(-4, -4.5); context.lineTo(-2, 0); context.lineTo(-4, 4.5);
      context.closePath();
      context.fill();
      context.restore();
    }
    context.globalAlpha = 1;
  };
  const drawNode = (node: Node, t: number, ring: number) => {
    const alpha = Math.min(1, node.bright);
    const grown = spring(node.born) * (1 + node.lift * 0.06);
    if (alpha < 0.01 || grown < 0.02) return;
    const r = badge(node) * grown;
    const { k } = view;
    const [x, y] = [sx(node.x), sy(node.y)];
    const [w, h] = [lerp(r * 2, CARD.wide * k * grown, t), lerp(r * 2, CARD.high * k * grown, t)];
    if (x + w / 2 + 40 < 0 || x - w / 2 - 40 > wide || y + h / 2 + 50 < 0 || y - h / 2 - 10 > high) return;
    const { look } = node;
    const colour = look.outdated ? mix(tint(node), colours.region, 0.55) : tint(node);
    const [left, top] = [x - w / 2, y - h / 2];
    const pad = 11 * k;
    context.globalAlpha = alpha;
    const round = lerp(r, 10 * k, t);
    const shape = (more = 0) => { context.beginPath(); context.roundRect(left - more, top - more, w + more * 2, h + more * 2, round + more); };
    // The card opens out from behind the badge, while the badge goes to its corner.
    if (t > 0.01) {
      context.save();
      context.shadowColor = `rgba(0, 0, 0, ${(colours.dark ? 0.4 : 0.1) + 0.12 * node.lift})`;
      context.shadowBlur = (10 + 14 * node.lift) * ratio;
      context.shadowOffsetY = (2 + 4 * node.lift) * ratio;
      context.fillStyle = css(node.ghost ? colours.region : colours.card);
      shape();
      context.fill();
      context.restore();
      context.strokeStyle = css(mix(colours.strong, colour, 0.12 + node.lift * 0.6));
      context.lineWidth = 1;
      context.setLineDash(node.ghost || look.outdated ? [4, 4] : []);
      shape();
      context.stroke();
      context.setLineDash([]);
    }
    if (ring > 0) {
      context.globalAlpha = ring;
      context.strokeStyle = css(colours.focus);
      context.lineWidth = 2;
      shape(lerp(5, 3.5, t));
      context.stroke();
      context.globalAlpha = alpha;
    }
    const [gx, gy, gr] = [lerp(x, left + pad + 7 * k, t), lerp(y, top + pad + 7 * k, t), lerp(r, 7.5 * k, t)];
    const mark = smooth(5, 9, r);
    if (t < 0.5) {
      // A little of the ground around each badge, so lines end before it.
      context.beginPath();
      context.arc(gx, gy, gr + Math.min(3.5, gr * 0.3), 0, Math.PI * 2);
      context.fillStyle = css(colours.region);
      context.fill();
    }
    context.beginPath();
    context.arc(gx, gy, gr, 0, Math.PI * 2);
    if (node.ghost) {
      context.strokeStyle = css(colours.text3);
      context.lineWidth = 1.25;
      context.setLineDash([3, 3]);
      context.stroke();
      context.setLineDash([]);
      context.beginPath();
      context.moveTo(gx - gr * 0.4, gy); context.lineTo(gx + gr * 0.4, gy); context.moveTo(gx, gy - gr * 0.4); context.lineTo(gx, gy + gr * 0.4);
      context.stroke();
    } else {
      if (node.lift > 0.02 && t < 0.5) { context.save(); context.shadowColor = css(colour, 0.65 * node.lift); context.shadowBlur = 22 * ratio; }
      const face = context.createLinearGradient(gx, gy - gr, gx, gy + gr);
      face.addColorStop(0, css(mix(colour, [255, 255, 255], colours.dark ? 0.16 : 0.2)));
      face.addColorStop(1, css(colour));
      context.fillStyle = face;
      context.fill();
      if (node.lift > 0.02 && t < 0.5) context.restore();
      if (mark > 0.02 && look.type) {
        context.globalAlpha = alpha * mark * (look.outdated ? 0.6 : 0.96);
        context.fillStyle = "#ffffff";
        glyph(look.type, gx, gy, gr * 0.42);
        context.fill();
      }
    }
    context.globalAlpha = alpha;
    if (look.pinned && r > 7) {
      const [px, py, pr] = [lerp(x + r * 0.76, left + w - pad - 2 * k, t), lerp(y - r * 0.76, top + pad + 5 * k, t), lerp(4.5, 3 * k, t)];
      context.beginPath();
      context.arc(px, py, pr + 2 * (1 - t), 0, Math.PI * 2);
      context.fillStyle = css(colours.region, 1 - t);
      context.fill();
      context.beginPath();
      context.arc(px, py, pr, 0, Math.PI * 2);
      context.fillStyle = css(colours.text);
      context.fill();
    }
    const written = smooth(0.55, 1, t);
    if (written < 0.02) return;
    context.globalAlpha = alpha * written;
    context.textAlign = "left";
    context.textBaseline = "alphabetic";
    const bold = `600 ${(10 * k).toFixed(2)}px ${colours.sans}`;
    const usual = `400 ${(8.6 * k).toFixed(2)}px ${colours.sans}`;
    const inner = CARD.wide * k - pad * 2;
    const title = wrap(look.title, bold, inner - 21 * k - (look.pinned ? 10 * k : 0), 2);
    context.fillStyle = css(node.ghost || look.outdated ? colours.text2 : colours.text);
    context.font = bold;
    title.forEach((line, i) => context.fillText(line, left + pad + 21 * k, top + pad + (10.4 + i * 13) * k));
    context.font = usual;
    context.fillStyle = css(colours.text2);
    wrap(look.summary, usual, inner, title.length > 1 ? 1 : 2).forEach((line, i) => context.fillText(line, left + pad, top + pad + (13 + title.length * 13 + i * 11) * k));
    context.fillStyle = css(colours.text3);
    context.font = `400 ${(7.6 * k).toFixed(2)}px ${colours.sans}`;
    context.fillText(wrap(look.foot, context.font, inner, 1)[0] ?? "", left + pad, top + h - 8.5 * k);
    context.globalAlpha = 1;
  };
  const drawNames = (t: number) => {
    if (t > 0.98) return;
    const room = 196 * view.k;
    const all = room >= 78;
    const taken = signs.map(({ box }) => box);
    const font = `400 12px ${colours.sans}`;
    const strong = `600 12px ${colours.sans}`;
    const rank = (node: Node) => (node.id === light.lead || node.id === light.open ? 1e6 : light.named(node.id) ? 1e4 : 0) + (node.look.pinned ? 30 : 0) + node.links * 6;
    const wanted = [...nodes.values()].filter((node) => node.bright > 0.2 && node.id !== light.told && (all || rank(node) >= 1e4 || (room > 34 && rank(node) >= 18))).sort((a, b) => rank(b) - rank(a) || a.id.localeCompare(b.id));
    context.textAlign = "center";
    context.textBaseline = "alphabetic";
    context.lineJoin = "round";
    let shown = 0;
    for (const node of wanted) {
      const [x, y] = [sx(node.x), sy(node.y)];
      if (x < -60 || x > wide + 60 || y < -40 || y > high + 20) continue;
      const main = rank(node) >= 1e6;
      const text = wrap(node.look.title, main ? strong : font, main ? 190 : all ? Math.min(150, room - 10) : 130, all || main ? 2 : 1);
      context.font = main ? strong : font;
      const w = Math.max(...text.map((line) => context.measureText(line).width));
      const y0 = y + badge(node) * (1 + node.lift * 0.06) + 16;
      const rect: [number, number, number, number] = [x - w / 2 - 3, y0 - 12, x + w / 2 + 3, y0 + text.length * 15 - 11];
      if (!main && taken.some((one) => rect[0] < one[2] && rect[2] > one[0] && rect[1] < one[3] && rect[3] > one[1])) continue;
      taken.push(rect);
      if (++shown > 220) break;
      context.globalAlpha = Math.min(1, node.bright) * Math.min(1, node.born) * (1 - smooth(0, 0.5, t));
      context.strokeStyle = css(colours.region, 0.9);
      context.lineWidth = 4;
      context.fillStyle = css(node.ghost ? colours.text3 : main ? colours.text : mix(colours.text2, colours.text, 0.35));
      text.forEach((line, i) => { context.strokeText(line, x, y0 + i * 15); context.fillText(line, x, y0 + i * 15); });
    }
    context.globalAlpha = 1;
  };

  /** The whole board in the corner, with what the window shows of it. Only there when that is not everything. */
  let mapScale = { k: 1, x: 0, y: 0 };
  const drawMap = (alphaOf: (key: string) => number) => {
    const [left, top] = boardAt(0, 0);
    const [right, bottom] = boardAt(wide, high);
    const beyond = left > whole.left + 60 || top > whole.top + 60 || right < whole.right - 60 || bottom < whole.bottom - 60;
    map.classList.toggle("on", beyond);
    if (!beyond) return;
    const [w, h] = [map.clientWidth, map.clientHeight];
    if (map.width !== Math.round(w * ratio)) { map.width = Math.round(w * ratio); map.height = Math.round(h * ratio); }
    small.setTransform(ratio, 0, 0, ratio, 0, 0);
    small.clearRect(0, 0, w, h);
    const k = Math.min((w - 16) / (whole.right - whole.left), (h - 16) / (whole.bottom - whole.top));
    mapScale = { k, x: w / 2 - ((whole.left + whole.right) / 2) * k, y: h / 2 - ((whole.top + whole.bottom) / 2) * k };
    const [mx, my] = [(x: number) => x * k + mapScale.x, (y: number) => y * k + mapScale.y];
    small.lineJoin = "round";
    for (const region of board.regions.values()) {
      small.beginPath();
      region.hull.forEach(([x, y], i) => (i ? small.lineTo(mx(x), my(y)) : small.moveTo(mx(x), my(y))));
      small.closePath();
      small.fillStyle = small.strokeStyle = css(mix(colours.card, colours.text, 0.05 + 0.07 * alphaOf(region.key)));
      small.lineWidth = MARGIN * 2 * k;
      small.stroke();
      small.fill();
    }
    for (const node of nodes.values()) {
      if (node.bright < 0.05 || node.ghost) continue;
      small.globalAlpha = Math.min(1, node.bright);
      small.fillStyle = css(tint(node));
      small.beginPath();
      small.arc(mx(node.x), my(node.y), 1.6, 0, Math.PI * 2);
      small.fill();
    }
    small.globalAlpha = 1;
    const [x1, y1, x2, y2] = [Math.max(1, mx(left)), Math.max(1, my(top)), Math.min(w - 1, mx(right)), Math.min(h - 1, my(bottom))];
    small.beginPath();
    small.roundRect(x1, y1, Math.max(4, x2 - x1), Math.max(4, y2 - y1), 3);
    small.fillStyle = css(colours.focus, 0.1);
    small.fill();
    small.strokeStyle = css(colours.focus);
    small.lineWidth = 1.5;
    small.stroke();
  };

  // ---------------- time ----------------
  let frame = 0;
  let last = 0;
  let stopped = false;
  const wake = () => { if (!frame && !stopped) frame = requestAnimationFrame(tick); };
  function tick(now: number): void {
    frame = 0;
    const step = Math.min(0.05, (now - last) / 1000 || 0.016);
    last = now;
    let moving = false;
    const pull = calm() ? 1 : 1 - Math.exp(-step * 11);
    const near = (value: number, wanted: number) => { if (value === wanted) return value; if (Math.abs(value - wanted) < 0.005) return wanted; moving = true; return value + (wanted - value) * pull; };
    if (flight) {
      const t = Math.min(1, (now - flight.start) / flight.ms);
      const e = ease(t);
      const k = Math.exp(lerp(Math.log(flight.from.k), Math.log(flight.to.k), e));
      // The way across is walked at the pace it has on the screen, so zooming in does not overshoot.
      const even = Math.abs(flight.to.k / flight.from.k - 1) < 0.01 ? e : (1 / k - 1 / flight.from.k) / (1 / flight.to.k - 1 / flight.from.k);
      view = { x: lerp(flight.from.x, flight.to.x, even), y: lerp(flight.from.y, flight.to.y, even), k };
      if (t >= 1) { view = flight.to; flight = null; } else moving = true;
    }
    for (const node of nodes.values()) {
      node.bright = near(node.bright, node.wanted);
      node.lift = near(node.lift, node.id === light.lead && light.running ? 1 : 0);
      if (node.born < 1) { node.born = calm() ? 1 : Math.min(1, node.born + step * 2.6); moving = true; }
    }
    for (const line of lines) { line.power = near(line.power, line.wantedPower); line.lit = near(line.lit, line.wantedLit); }
    for (const one of regionLight.values()) one.now = near(one.now, one.wanted);
    if (physics()) moving = true;

    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    const alphaOf = (key: string) => regionLight.get(key)?.now ?? 1;
    const t = cardness();
    drawGround();
    drawRegions(alphaOf);
    for (const line of lines) if (line.lit < 0.05) drawLine(line, now);
    for (const line of lines) if (line.lit >= 0.05) drawLine(line, now);
    const top = [light.open, light.lead].flatMap((id) => { const node = id ? nodes.get(id) : undefined; return node ? [node] : []; });
    for (const node of nodes.values()) if (!top.includes(node)) drawNode(node, t, 0);
    for (const node of new Set(top)) drawNode(node, t, node.id === light.open ? 1 : light.running ? 0 : 0.55);
    drawSigns(alphaOf);
    drawNames(t);
    drawMap(alphaOf);
    frameDone();
    if (moving || (light.running && light.lead && !calm() && lines.some((line) => line.wantedLit && !line.dotted))) wake();
  }

  // ---------------- a note in the hand ----------------
  let hold: { node: Node; bodies: Map<string, Body & { hx: number; hy: number }>; simulation: ReturnType<typeof forces>; left: number } | null = null;
  const take = (node: Node) => {
    const group = [...nodes.values()].filter((one) => one.group === node.group);
    const bodies = group.map((one) => ({ id: one.id, x: one.x, y: one.y * STRETCH, hx: one.x, hy: one.y * STRETCH }));
    // The others are drawn along by their links, and want to stay where they were.
    const simulation = forces(bodies, lines.map((line) => ({ from: line.from, to: line.to, weak: line.dotted }))).alphaDecay(0).alpha(0.35)
      .force("home", (alpha) => { for (const body of bodies as (Body & { hx: number; hy: number })[]) { body.vx = (body.vx ?? 0) + (body.hx - body.x) * 0.2 * alpha; body.vy = (body.vy ?? 0) + (body.hy - body.y) * 0.2 * alpha; } });
    hold = { node, simulation, bodies: new Map(bodies.map((body) => [body.id, body])), left: Infinity };
  };
  const spread = (group: string) => {
    board.regions.set(group, regionOf(group, [...nodes.values()].filter((one) => one.group === group)));
    measure();
  };
  /** One step of the notes that move because one is held. Says whether they still do. */
  const physics = (): boolean => {
    if (!hold) return false;
    hold.simulation.tick(1);
    for (const [id, body] of hold.bodies) { const node = nodes.get(id); if (node) { node.x = body.x; node.y = body.y / STRETCH; } }
    const { group, id } = hold.node;
    if (--hold.left <= 0) { separate([...nodes.values()].filter((one) => one.group === group), id); hold = null; }
    spread(group);
    for (const node of nodes.values()) { const spot = board.spots.get(node.id); if (spot) { spot.x = node.x; spot.y = node.y; } }
    return hold !== null;
  };
  const measure = () => {
    const boxes = [...board.regions.values()].map((region) => region.box);
    if (boxes.length) whole = { left: Math.min(...boxes.map((box) => box.left)), right: Math.max(...boxes.map((box) => box.right)), top: Math.min(...boxes.map((box) => box.top)) - 20, bottom: Math.max(...boxes.map((box) => box.bottom)) };
  };

  // ---------------- the pointer ----------------
  const noteAt = (x: number, y: number): Node | null => {
    const t = cardness();
    let best: Node | null = null;
    let score = Infinity;
    for (const node of nodes.values()) {
      if (node.wanted < 0.12) continue;
      const [dx, dy] = [Math.abs(sx(node.x) - x), Math.abs(sy(node.y) - y)];
      const r = badge(node);
      const inside = t > 0.5 ? dx < (CARD.wide / 2) * view.k && dy < (CARD.high / 2) * view.k : Math.hypot(dx, dy) < Math.max(r + 5, 9);
      const far = Math.hypot(dx, dy);
      if (inside && far < score) [best, score] = [node, far];
    }
    return best;
  };
  const signAt = (x: number, y: number) => signs.find(({ box }) => x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3])?.key ?? null;
  let overSign: string | null = null;
  let press: { x: number; y: number; from: View; node: Node | null; sign: string | null; moved: boolean } | null = null;
  let throwing: { x: number; y: number; at: number }[] = [];
  const where = (event: PointerEvent | WheelEvent | MouseEvent): [number, number] => { const box = canvas.getBoundingClientRect(); return [event.clientX - box.left, event.clientY - box.top]; };
  const onDown = (event: PointerEvent) => {
    if (event.button !== 0 && event.button !== 1) return;
    const [x, y] = where(event);
    canvas.setPointerCapture(event.pointerId);
    flight = null;
    press = { x, y, from: { ...view }, node: event.button === 0 ? noteAt(x, y) : null, sign: event.button === 0 ? signAt(x, y) : null, moved: false };
    throwing = [];
  };
  const onMove = (event: PointerEvent) => {
    const [x, y] = where(event);
    if (!press) {
      const sign = signAt(x, y);
      if (sign !== overSign) { overSign = sign; wake(); }
      const node = sign ? null : noteAt(x, y);
      canvas.style.cursor = node || sign ? "pointer" : "";
      hands.point(node?.id ?? null);
      return;
    }
    if (!press.moved) {
      if (Math.hypot(x - press.x, y - press.y) < 5) return;
      press.moved = true;
      hands.moved();
      canvas.style.cursor = "grabbing";
      if (press.node) take(press.node); else hands.point(null);
    }
    if (press.node && hold) {
      const [bx, by] = boardAt(x, y);
      const [ox, oy] = [(press.x - wide / 2) / press.from.k + press.from.x, (press.y - high / 2) / press.from.k + press.from.y];
      const body = hold.bodies.get(press.node.id)!;
      const spot = held ?? (held = { x: press.node.x, y: press.node.y });
      body.fx = spot.x + bx - ox;
      body.fy = (spot.y + by - oy) * STRETCH;
      [body.hx, body.hy] = [body.fx, body.fy];
    } else {
      view = { ...press.from, x: press.from.x - (x - press.x) / view.k, y: press.from.y - (y - press.y) / view.k };
      throwing.push({ x, y, at: performance.now() });
      if (throwing.length > 6) throwing.shift();
    }
    wake();
  };
  let held: { x: number; y: number } | null = null;
  const onUp = (event: PointerEvent) => {
    const was = press;
    press = null;
    held = null;
    if (!was) return;
    canvas.style.cursor = "";
    if (hold) {
      const body = hold.bodies.get(hold.node.id)!;
      body.fx = body.fy = null;
      hold.left = calm() ? 1 : 45;
      wake();
      return;
    }
    if (was.moved) {
      // Let go while moving, the board glides on a little.
      const first = throwing[0];
      const lastOne = throwing.at(-1);
      if (first && lastOne && !calm() && performance.now() - lastOne.at < 40 && lastOne.at > first.at) {
        const [vx, vy] = [(lastOne.x - first.x) / (lastOne.at - first.at), (lastOne.y - first.y) / (lastOne.at - first.at)];
        if (Math.hypot(vx, vy) > 0.3) glideOut({ ...view, x: view.x - (vx * 160) / view.k, y: view.y - (vy * 160) / view.k }, 520);
      }
      return;
    }
    if (event.button !== 0) return;
    if (was.sign) hands.region(was.sign); else hands.press(was.node?.id ?? null);
  };
  // Zooming and gliding on start fast and end slowly: they answer a movement of the hand.
  const glideOut = (to: View, ms: number) => {
    const from = { ...view };
    const begun = performance.now();
    const go = () => {
      if (press || flight || stopped || out !== go) return;
      const t = Math.min(1, (performance.now() - begun) / ms);
      const e = 1 - Math.pow(1 - t, 3);
      const k = Math.exp(lerp(Math.log(from.k), Math.log(to.k), e));
      const even = Math.abs(to.k / from.k - 1) < 0.001 ? e : (1 / k - 1 / from.k) / (1 / to.k - 1 / from.k);
      view = { x: lerp(from.x, to.x, even), y: lerp(from.y, to.y, even), k };
      wake();
      if (t < 1) requestAnimationFrame(go); else goal = null;
    };
    out = go;
    go();
  };
  let out: (() => void) | null = null;
  let goal: View | null = null;
  const zoomAt = (x: number, y: number, factor: number, ms: number) => {
    const from = goal ?? view;
    const k = Math.max(LEAST, Math.min(MOST, from.k * factor));
    // The point under the pointer stays there.
    const [bx, by] = [(x - wide / 2) / from.k + from.x, (y - high / 2) / from.k + from.y];
    flight = null;
    goal = { k, x: bx - (x - wide / 2) / k, y: by - (y - high / 2) / k };
    if (calm()) { view = goal; goal = null; wake(); } else glideOut(goal, ms);
  };
  const onWheel = (event: WheelEvent) => {
    event.preventDefault();
    hands.moved();
    const [x, y] = where(event);
    const amount = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 100 : 1);
    zoomAt(x, y, Math.exp(-Math.max(-160, Math.min(160, amount)) * (event.ctrlKey ? 0.01 : 0.0022)), 260);
  };
  const onTwice = (event: MouseEvent) => {
    const [x, y] = where(event);
    const node = noteAt(x, y);
    if (node) hands.twice(node.id); else if (!signAt(x, y)) zoomAt(x, y, 1.9, 360);
  };
  const onLeave = () => { if (!press) { hands.point(null); overSign = null; wake(); } };
  // In the small picture of the whole, the window is taken where the pointer is.
  let mapping = false;
  const onMap = (event: PointerEvent) => {
    if (event.type === "pointerdown") { mapping = true; map.setPointerCapture(event.pointerId); }
    if (event.type === "pointerup" || event.type === "pointercancel") mapping = false;
    if (!mapping) return;
    const box = map.getBoundingClientRect();
    const to = { ...view, x: (event.clientX - box.left - mapScale.x) / mapScale.k, y: (event.clientY - box.top - mapScale.y) / mapScale.k };
    out = null;
    if (event.type === "pointerdown") glideOut(to, 260); else { view = to; wake(); }
  };
  canvas.addEventListener("pointerdown", onDown);
  canvas.addEventListener("pointermove", onMove);
  canvas.addEventListener("pointerup", onUp);
  canvas.addEventListener("pointercancel", onUp);
  canvas.addEventListener("pointerleave", onLeave);
  canvas.addEventListener("wheel", onWheel, { passive: false });
  canvas.addEventListener("dblclick", onTwice);
  for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel"] as const) map.addEventListener(type, onMap);

  const resize = () => {
    [wide, high, ratio] = [canvas.clientWidth || 1, canvas.clientHeight || 1, window.devicePixelRatio || 1];
    canvas.width = Math.round(wide * ratio);
    canvas.height = Math.round(high * ratio);
    if (colours) { cancelAnimationFrame(frame); frame = 0; tick(performance.now()); }
  };
  resize();
  recolour();

  return {
    show: (next, looks, nameOf, threads) => {
      const before = nodes;
      board = next;
      hold = null;
      names = new Map([...next.regions.keys()].map((key) => [key, nameOf(key)]));
      nodes = new Map([...next.spots.values()].map((spot) => {
        const old = before.get(spot.id);
        // The first time, the notes come up from the middle of the board outwards.
        const late = before.size ? 0 : Math.min(1.6, Math.hypot(spot.x, spot.y) / 900) * 0.9;
        return [spot.id, { ...spot, look: looks(spot.id), bright: old?.bright ?? 1, wanted: old?.wanted ?? 1, lift: old?.lift ?? 0, born: old?.born ?? -late }];
      }));
      lines = threads.flatMap((thread) => {
        const [a, b] = [nodes.get(thread.from), nodes.get(thread.to)];
        return a && b ? [{ ...thread, a, b, power: 0, wantedPower: 0, lit: 0, wantedLit: 0, side: 1 }] : [];
      });
      for (const key of regionLight.keys()) if (!next.regions.has(key)) regionLight.delete(key);
      measure();
      wake();
    },
    light: (next) => {
      light = next;
      for (const node of nodes.values()) node.wanted = next.note(node.id);
      for (const key of board.regions.keys()) { const one = regionLight.get(key); const wanted = next.region(key); if (one) one.wanted = wanted; else regionLight.set(key, { now: wanted, wanted }); }
      for (const line of lines) { const { power, lit } = next.thread(line); line.wantedPower = power; line.wantedLit = lit ? 1 : 0; }
      wake();
    },
    view: () => flight?.to ?? goal ?? view,
    glide: (to, ms = 0) => {
      out = null;
      goal = null;
      if (!ms || calm()) { view = to; flight = null; } else flight = { from: { ...view }, to, start: performance.now(), ms };
      wake();
    },
    // Room is left above for the name of a region and below for the tools.
    fit: (box, most = 1) => {
      const k = Math.max(LEAST, Math.min(most, (wide - 56) / (box.right - box.left), (high - 104) / (box.bottom - box.top)));
      return { x: (box.left + box.right) / 2, y: (box.top + box.bottom) / 2 + 18 / k, k };
    },
    zoom: (factor) => zoomAt(wide / 2, high / 2, factor, 280),
    onScreen: (id) => { const node = nodes.get(id); if (!node) return null; const card = cardness() > 0.5; return { x: sx(node.x), y: sy(node.y), r: card ? (CARD.wide / 2) * view.k : badge(node), card }; },
    resize,
    recolour,
    stop: () => {
      stopped = true;
      cancelAnimationFrame(frame);
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerup", onUp);
      canvas.removeEventListener("pointercancel", onUp);
      canvas.removeEventListener("pointerleave", onLeave);
      canvas.removeEventListener("wheel", onWheel);
      canvas.removeEventListener("dblclick", onTwice);
      for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel"] as const) map.removeEventListener(type, onMap);
    },
  };
}
