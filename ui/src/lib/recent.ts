// A short list of what was used last, newest first: the commands run from the palette, the files
// opened in the editor. Kept apart from the page so it can be tested without one.

/** The list with `value` moved (or put) at the front, no value twice by `same`, and no longer than `limit`. */
export function bump<T>(list: readonly T[], value: T, limit: number, same: (a: T, b: T) => boolean = (a, b) => a === b): T[] {
  return [value, ...list.filter((other) => !same(other, value))].slice(0, Math.max(0, limit));
}

/** `all` with the ones named in `recent` first, in the order of `recent`, and the rest as they were. */
export function recentFirst<T>(all: readonly T[], recent: readonly string[], id: (item: T) => string): { recent: T[]; rest: T[] } {
  const byId = new Map(all.map((item) => [id(item), item]));
  const first = recent.map((name) => byId.get(name)).filter((item): item is T => item !== undefined);
  const taken = new Set(first);
  return { recent: first, rest: all.filter((item) => !taken.has(item)) };
}
