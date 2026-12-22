// Draws Switchyard's brand pictures from the numbers in this file: the logo and the two
// empty-state illustrations the interface shows (as SVG), and the icon in every size the desktop
// app wants (as PNG and ICO). The SVG mark and the drawn icon share one geometry: a rounded tile,
// a track going straight up, a branch curving off it, and a green dot where they part. The small
// icon sizes are not the big one shrunk; they are drawn again, heavier and lined up with the
// pixels, so the mark still reads at 16 pixels.
//
// Usage: bun tools/build-assets.ts [--icons] [--out <folder>]
//
// Writes the two illustrations, ui/public/img/empty-tasks.svg and empty-usage.svg. With --icons it
// also writes the mark drawn from these numbers: ui/src/assets/img/logo.svg, app/icons/icon.png
// (1024), app/icons/tray.png (64) and app/icons/icon.ico (16 to 256). With --out the same paths are
// written under that folder instead of the repository, to look at the result without replacing
// anything.
//
// The icons in the repository are NOT these: they come from the drawn artwork in app/icons/source,
// through tools/apply-icon.ts. --icons replaces them with the older, computed mark, so it is only
// for looking (with --out) or for going back to that mark on purpose.
//
// Needs nothing but bun: the PNG and ICO writing and the resizing are in tools/lib/image.ts.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createImage, encodeIco, encodePng, resize, type Image } from "./lib/image.ts";

type Colour = readonly [number, number, number, number];
type Point = readonly [number, number];

const TILE: Colour = [24, 24, 27, 255]; // #18181B
const EDGE: Colour = [42, 42, 48, 255]; // #2A2A30
const INK: Colour = [237, 237, 240, 255]; // #EDEDF0
const SIGNAL: Colour = [70, 176, 108, 255]; // #46B06C

const LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none">
  <path d="M11.4 20.25V3.75" stroke="currentColor" stroke-width="2.25" stroke-linecap="round"/>
  <path d="M11.4 11.25C13.45 10.85 14.85 7.45 18.8 4.85" stroke="currentColor" stroke-width="2.25" stroke-linecap="round"/>
  <circle cx="11.4" cy="11.25" r="1.40625" fill="currentColor"/>
</svg>
`;

const EMPTY_TASKS_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180" fill="none">
  <g stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
    <g opacity="0.42" stroke-width="1.5">
      <path d="M28 42H292M28 54H292M28 84H292M28 96H292M28 126H292M28 138H292"/>
      <path d="M42 38V58M62 38V58M82 38V58M102 38V58M122 38V58M142 38V58M162 38V58M182 38V58M202 38V58M222 38V58M242 38V58M262 38V58M282 38V58"/>
      <path d="M42 80V100M62 80V100M82 80V100M102 80V100M122 80V100M142 80V100M162 80V100M182 80V100M202 80V100M222 80V100M242 80V100M262 80V100M282 80V100"/>
      <path d="M42 122V142M62 122V142M82 122V142M102 122V142M122 122V142M142 122V142M162 122V142M182 122V142M202 122V142M222 122V142M242 122V142M262 122V142M282 122V142"/>
    </g>
    <path d="M28 42H292M28 54H292M28 84H292M28 96H292M28 126H292M28 138H292"/>
    <path d="M86 54C119 55 143 75 166 84M84 42C120 43 149 69 174 84"/>
    <path d="M176 96C201 111 222 125 258 126M168 96C197 117 219 137 258 138"/>
    <g opacity="0.58">
      <path d="M72 28V39M67 28H77V19H67Z"/>
      <circle cx="72" cy="23.5" r="1.6" fill="currentColor" stroke="none"/>
      <path d="M248 141V153M243 153H253V162H243Z"/>
      <circle cx="248" cy="157.5" r="1.6" fill="currentColor" stroke="none"/>
    </g>
    <circle cx="86" cy="48" r="2.4" fill="currentColor" stroke="none"/>
    <circle cx="172" cy="90" r="2.4" fill="currentColor" stroke="none"/>
  </g>
</svg>
`;

const EMPTY_USAGE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180" fill="none">
  <g stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
    <g opacity="0.42" stroke-width="1.5">
      <path d="M42 139H278M42 151H278"/>
      <path d="M58 135V155M80 135V155M102 135V155M124 135V155M146 135V155M168 135V155M190 135V155M212 135V155M234 135V155M256 135V155"/>
    </g>
    <path d="M42 139H278M42 151H278"/>
    <path d="M160 48V136M151 136H169M154 139V132H166V139"/>
    <rect x="153" y="25" width="14" height="24" rx="7"/>
    <circle cx="160" cy="33" r="2.1" fill="currentColor" stroke="none" opacity="0.58"/>
    <path d="M68 77H252M68 72V82M252 72V82"/>
    <g opacity="0.58" stroke-width="1.5">
      <path d="M86 74V80M104 74V80M122 74V80M140 72V82M160 70V84M180 72V82M198 74V80M216 74V80M234 74V80"/>
    </g>
    <path d="M205 66V88M199 66H211M202 62H208L211 66H199Z"/>
    <circle cx="205" cy="77" r="2.5" fill="currentColor" stroke="none"/>
    <path d="M133 98H187M139 103H181" opacity="0.42"/>
  </g>
</svg>
`;

// Halves go to the even neighbour (2.5 to 2, 3.5 to 4), where Math.round would always go up.
// The geometry below was settled with this rounding, so it is kept to land on the same pixels.
function roundHalfEven(value: number): number {
  const floor = Math.floor(value);
  const rest = value - floor;
  if (rest < 0.5) return floor;
  if (rest > 0.5) return floor + 1;
  return floor % 2 === 0 ? floor : floor + 1;
}

/** Places a centre line so that a stroke a whole number of pixels wide covers whole pixels. */
function snap(value: number, stroke: number): number {
  if (roundHalfEven(stroke) % 2 === 0) return roundHalfEven(value);
  return roundHalfEven(value - 0.5) + 0.5;
}

function cubicPoints(p0: Point, p1: Point, p2: Point, p3: Point, count = 48): Point[] {
  const points: Point[] = [];
  for (let i = 0; i <= count; i++) {
    const t = i / count;
    const u = 1 - t;
    const x = u ** 3 * p0[0] + 3 * u ** 2 * t * p1[0] + 3 * u * t ** 2 * p2[0] + t ** 3 * p3[0];
    const y = u ** 3 * p0[1] + 3 * u ** 2 * t * p1[1] + 3 * u * t ** 2 * p2[1] + t ** 3 * p3[1];
    points.push([x, y]);
  }
  return points;
}

// The drawing is done on a canvas several times the wanted size where a pixel is simply inside a
// shape or not (asked at the pixel's middle), and the smooth edges come from shrinking that
// canvas afterwards. The three helpers below each colour the pixels inside one kind of shape.

function paint(canvas: Image, x0: number, y0: number, x1: number, y1: number, colourAt: (x: number, y: number) => Colour | undefined): void {
  const left = Math.max(0, Math.floor(x0));
  const top = Math.max(0, Math.floor(y0));
  const right = Math.min(canvas.width, Math.ceil(x1));
  const bottom = Math.min(canvas.height, Math.ceil(y1));
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      const colour = colourAt(x + 0.5, y + 0.5);
      if (!colour) continue;
      const o = (y * canvas.width + x) * 4;
      canvas.data[o] = colour[0];
      canvas.data[o + 1] = colour[1];
      canvas.data[o + 2] = colour[2];
      canvas.data[o + 3] = colour[3];
    }
  }
}

/** A square with rounded corners, filled, with a border of the given width just inside its edge. */
function paintTile(canvas: Image, x0: number, y0: number, x1: number, y1: number, radius: number, fill: Colour, edge: Colour, edgeWidth: number): void {
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const hx = (x1 - x0) / 2 - radius;
  const hy = (y1 - y0) / 2 - radius;
  paint(canvas, x0, y0, x1, y1, (x, y) => {
    // How far outside the rounded outline the point is (negative: that far inside).
    const qx = Math.abs(x - cx) - hx;
    const qy = Math.abs(y - cy) - hy;
    const distance = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius;
    if (distance > 0) return undefined;
    return distance > -edgeWidth ? edge : fill;
  });
}

// A disc the way the icon was first drawn (with Pillow, which this script replaced): its bounding
// box is cut to whole pixels and takes in the pixel at each end, which puts the centre in the
// middle of a pixel, and the rim reaches about a third of a pixel further than the radius says.
// Kept so that the icons come out as they did.
function disc(cx: number, cy: number, radius: number): { x: number; y: number; reach: number } {
  const left = Math.trunc(cx - radius);
  const right = Math.trunc(cx + radius);
  const top = Math.trunc(cy - radius);
  const bottom = Math.trunc(cy + radius);
  return { x: (left + right + 1) / 2, y: (top + bottom + 1) / 2, reach: ((right - left) / 2 + 0.35) ** 2 };
}

function paintDisc(canvas: Image, cx: number, cy: number, radius: number, colour: Colour): void {
  const { x: mx, y: my, reach } = disc(cx, cy, radius);
  paint(canvas, cx - radius - 1, cy - radius - 1, cx + radius + 2, cy + radius + 2, (x, y) => ((x - mx) ** 2 + (y - my) ** 2 <= reach ? colour : undefined));
}

/** A line through the given points, `width` wide: a straight piece between each two, and a disc on every point to round the ends and the joins. */
function paintStroke(canvas: Image, points: Point[], width: number, colour: Colour): void {
  const half = width / 2;
  const discs = points.map(([x, y]) => disc(x, y, half));
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const [x, y] of points) {
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x);
    y1 = Math.max(y1, y);
  }
  paint(canvas, x0 - half - 1, y0 - half - 1, x1 + half + 2, y1 + half + 2, (x, y) => {
    for (const d of discs) {
      if ((x - d.x) ** 2 + (y - d.y) ** 2 <= d.reach) return colour;
    }
    for (let i = 0; i + 1 < points.length; i++) {
      const [ax, ay] = points[i]!;
      const [bx, by] = points[i + 1]!;
      const dx = bx - ax;
      const dy = by - ay;
      const length = dx * dx + dy * dy;
      if (length === 0) continue;
      const along = ((x - ax) * dx + (y - ay) * dy) / length;
      if (along < 0 || along > 1) continue;
      const across = ((x - ax) * dy - (y - ay) * dx) / Math.sqrt(length);
      if (Math.abs(across) <= half) return colour;
    }
    return undefined;
  });
}

/**
 * Draws the icon at one size. `small` is the variant for 64 pixels and under: a slightly larger
 * tile, a thicker mark, and centre lines moved onto the pixel grid.
 */
export function renderIcon(size: number, small = false): Image {
  return resize(drawIcon(size, small), size, size);
}

/** The icon on its oversized canvas, hard-edged, before it is shrunk to `size`. */
export function drawIcon(size: number, small: boolean): Image {
  // Drawn 8 times too large (4 for the big sizes, which need it less) and shrunk afterwards.
  const scale = size <= 128 ? 8 : 4;
  const canvas = createImage(size * scale, size * scale);

  let margin: number;
  let edgeWidth: number;
  if (small) {
    margin = Math.max(1, Math.round(size * 0.055 * 100) / 100);
    edgeWidth = Math.max(0.75, size / 64);
  } else {
    margin = size * (48 / 1024);
    edgeWidth = Math.max(1, size / 1024);
  }
  const radius = (size - 2 * margin) * 0.22;
  const tileStart = roundHalfEven(margin * scale);
  const tileEnd = roundHalfEven((size - margin) * scale) + 1;
  paintTile(canvas, tileStart, tileStart, tileEnd, tileEnd, (Math.trunc(radius * scale * 2) + 1) / 2, TILE, EDGE, Math.max(1, roundHalfEven(edgeWidth * scale)));

  let stroke: number;
  let mainX: number;
  let topY: number;
  let junctionY: number;
  let bottomY: number;
  let branchX: number;
  let branchY: number;
  let dotRadius: number;
  if (small) {
    stroke = Math.max(2, size * 0.094);
    mainX = snap(size * 0.48, stroke);
    topY = snap(size * 0.235, stroke);
    junctionY = snap(size * 0.515, stroke);
    bottomY = snap(size * 0.785, stroke);
    branchX = snap(size * 0.715, stroke);
    branchY = snap(size * 0.275, stroke);
    dotRadius = Math.max(1, stroke * (size <= 24 ? 0.5 : 0.625));
  } else {
    stroke = size * 0.068;
    mainX = size * 0.475;
    topY = size * 0.215;
    junctionY = size * 0.505;
    bottomY = size * 0.785;
    branchX = size * 0.72;
    branchY = size * 0.255;
    dotRadius = stroke * 0.625;
  }

  const strokeWidth = Math.max(1, roundHalfEven(stroke * scale));
  paintStroke(canvas, [[mainX * scale, bottomY * scale], [mainX * scale, topY * scale]], strokeWidth, INK);

  const curve = cubicPoints(
    [mainX, junctionY],
    [mainX + size * 0.08, junctionY - size * 0.012],
    [mainX + size * 0.12, branchY + size * 0.08],
    [branchX, branchY],
  );
  paintStroke(canvas, curve.map(([x, y]): Point => [x * scale, y * scale]), strokeWidth, INK);

  paintDisc(canvas, mainX * scale, junctionY * scale, dotRadius * scale, SIGNAL);
  return canvas;
}

/** Everything this script writes, as paths inside the repository and the bytes that go there. */
export function buildAssets(icons = false): Map<string, Uint8Array | string> {
  const files = new Map<string, Uint8Array | string>([
    ["ui/public/img/empty-tasks.svg", EMPTY_TASKS_SVG],
    ["ui/public/img/empty-usage.svg", EMPTY_USAGE_SVG],
  ]);
  if (!icons) return files;
  const icoSizes = [16, 20, 24, 32, 40, 48, 64, 128, 256];
  files.set("ui/src/assets/img/logo.svg", LOGO_SVG);
  files.set("app/icons/icon.png", encodePng(renderIcon(1024)));
  files.set("app/icons/tray.png", encodePng(renderIcon(64, true)));
  files.set("app/icons/icon.ico", encodeIco(icoSizes.map((size) => renderIcon(size, size <= 64))));
  return files;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const icons = args[0] === "--icons";
  if (icons) args.shift();
  let root = join(import.meta.dir, "..");
  if (args[0] === "--out" && args[1] && args.length === 2) root = args[1];
  else if (args.length > 0) {
    console.error("Usage: bun tools/build-assets.ts [--icons] [--out <folder>]");
    process.exit(1);
  }
  for (const [path, content] of buildAssets(icons)) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
    console.log(target);
  }
}
