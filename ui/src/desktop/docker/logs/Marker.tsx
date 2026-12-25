// What tells a service's lines apart: a shape and a tint, the same wherever its logs are shown.
// The name always stands beside it; neither the shape nor the tint says how the service is doing.
import { docker, type ContainerRow } from "../data";

const SHAPES = [
  "M5 .8a4.2 4.2 0 1 0 0 8.4 4.2 4.2 0 0 0 0-8.4z",
  "M1.3 1.3h7.4v7.4H1.3z",
  "M5 .6L9.6 9H.4z",
  "M5 .2L9.8 5 5 9.8.2 5z",
  "M3.4.8h3.2v2.6h2.6v3.2H6.6v2.6H3.4V6.6H.8V3.4h2.6z",
  "M.4 1h9.2L5 9.4z",
  "M2.6.9h4.8L9.8 5 7.4 9.1H2.6L.2 5z",
];
const TINTS = 6;

export interface MarkerLook { shape: number; tint: number }

/**
 * Services of one stack get one after the other, so no two of them look alike; each stack begins
 * at another place, so neither do the first ones of two stacks.
 */
export function looksOf(rows: Pick<ContainerRow, "id" | "name" | "stack">[]): Map<string, MarkerLook> {
  const looks = new Map<string, MarkerLook>();
  const counts = new Map<string, number>();
  for (const row of [...rows].sort((a, b) => a.name.localeCompare(b.name))) {
    const at = counts.get(row.stack) ?? 0;
    counts.set(row.stack, at + 1);
    let start = 0;
    for (const letter of row.stack) start = (start * 31 + letter.charCodeAt(0)) % 9973;
    looks.set(row.id, { shape: (start + at) % SHAPES.length, tint: (start + at) % TINTS });
  }
  return looks;
}

let known: { of: ContainerRow[]; looks: Map<string, MarkerLook> } = { of: [], looks: new Map() };
const NONE: MarkerLook = { shape: 0, tint: 5 };
export function markerOf(id: string): MarkerLook {
  const { containers } = docker.get();
  // One that was removed keeps its look while its lines are there.
  if (known.of !== containers) known = { of: containers, looks: new Map([...known.looks, ...looksOf(containers)]) };
  return known.looks.get(id) ?? NONE;
}

export function Marker({ id }: { id: string }) {
  const { shape, tint } = markerOf(id);
  return <svg className={`dk-log-marker tint-${tint}`} width={10} height={10} viewBox="0 0 10 10" fill="currentColor" aria-hidden="true"><path d={SHAPES[shape]} /></svg>;
}
