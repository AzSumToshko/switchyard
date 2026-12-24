/** The nearest of these on one side of a point: how the arrow keys go from note to note. Without a note to start from, simply the nearest. */
export function nextOn(from: { x: number; y: number }, started: boolean, [x, y]: [number, number], spots: Iterable<{ id: string; x: number; y: number }>): string | null {
  let best: string | null = null;
  let score = Infinity;
  for (const spot of spots) {
    const [dx, dy] = [spot.x - from.x, spot.y - from.y];
    const along = dx * x + dy * y;
    const aside = Math.abs(dx * y - dy * x);
    if (started && (along <= 2 || aside > along * 2)) continue;
    const rank = started ? along + aside * 2 : Math.hypot(dx, dy);
    if (rank < score) [best, score] = [spot.id, rank];
  }
  return best;
}
