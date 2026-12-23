// How well one colour reads on another, and a colour made readable. Themes are other people's
// work and some give comments and line numbers so little contrast that they cannot be read on
// an ordinary screen; the editor lifts those towards the text colour until they can.

type Rgb = [number, number, number];

/** "#rgb", "#rrggbb" or "#rrggbbaa" as red, green, blue (0 to 255) and how solid it is (0 to 1). Anything else is null. */
export function parseHex(value: string): { rgb: Rgb; alpha: number } | null {
  const hex = /^#([0-9a-f]{3,8})$/i.exec(value)?.[1];
  if (!hex || hex.length === 5 || hex.length === 7) return null;
  const wide = hex.length <= 4 ? [...hex].map((digit) => digit + digit).join("") : hex;
  const part = (at: number) => parseInt(wide.slice(at, at + 2), 16);
  return { rgb: [part(0), part(2), part(4)], alpha: wide.length === 8 ? part(6) / 255 : 1 };
}

const toHex = (rgb: Rgb): string => `#${rgb.map((part) => Math.round(Math.min(255, Math.max(0, part))).toString(16).padStart(2, "0")).join("")}`;
const over = (top: Rgb, alpha: number, under: Rgb): Rgb => [0, 1, 2].map((i) => top[i]! * alpha + under[i]! * (1 - alpha)) as Rgb;

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((part) => { const c = part / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

const ratio = (a: Rgb, b: Rgb): number => { const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number]; return (light + 0.05) / (dark + 0.05); };

/** The contrast of a colour on a background, 1 (the same) to 21 (black on white). A colour that is partly see-through is put on the background first. */
export function contrast(colour: string, background: string): number {
  const c = parseHex(colour), b = parseHex(background);
  if (!c || !b) return 1;
  return ratio(over(c.rgb, c.alpha, b.rgb), b.rgb);
}

/**
 * The colour itself when it already reads on the background with at least `floor` contrast;
 * otherwise the nearest mix of it with `towards` (the text colour) that does. The hue stays as
 * close to the theme's as the floor allows. What cannot be read as a colour is given back as it is.
 */
export function readable(colour: string, background: string, towards: string, floor: number): string {
  const c = parseHex(colour), b = parseHex(background), t = parseHex(towards);
  if (!c || !b || !t) return colour;
  const from = over(c.rgb, c.alpha, b.rgb);
  if (ratio(from, b.rgb) >= floor) return colour;
  const goal = over(t.rgb, t.alpha, b.rgb);
  if (ratio(goal, b.rgb) <= ratio(from, b.rgb)) return colour;
  let low = 0, high = 1;
  for (let i = 0; i < 12; i++) {
    const mid = (low + high) / 2;
    if (ratio(over(goal, mid, from), b.rgb) >= floor) high = mid; else low = mid;
  }
  // Rounding to whole numbers can land a hair under the floor, so the mix is nudged until what is written out passes.
  const whole = (mix: number): Rgb => over(goal, mix, from).map(Math.round) as Rgb;
  while (high < 1 && ratio(whole(high), b.rgb) < floor) high = Math.min(1, high + 0.01);
  return toHex(whole(high));
}
