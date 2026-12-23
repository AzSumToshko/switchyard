// What the desktop's and the phone's view of a report share: the names of the kinds of work, and
// which of a report's links may be opened. No components, so the phone's page stays small.
import type { Report } from "./types";

type WorkKind = NonNullable<Report["work"]>["kind"];
type Location = NonNullable<Report["locations"]>[number];

export const WORK_KIND: Record<WorkKind, string> = { feature: "Feature", bugfix: "Bug fix", deploy: "Deploy", refactor: "Refactor", docs: "Docs", other: "Change" };

const THIS_COMPUTER = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Whether a link of a report may be opened. The address was written by an agent or by a command it
 * ran, so only https is taken, and plain http only for a server on this computer (a dev server).
 * Any other is shown as text, which can be copied.
 */
export function canOpenLink(url: string): boolean {
  try {
    const at = new URL(url);
    return at.protocol === "https:" || (at.protocol === "http:" && THIS_COMPUTER.has(at.hostname));
  } catch {
    return false;
  }
}

/** "14", or "16–18" for a stretch of lines. */
export const linesOf = (place: Pick<Location, "start" | "end">): string => (place.start === place.end ? `${place.start}` : `${place.start}–${place.end}`);

/** The places a change touched, gathered per file, in the order the files first appear. */
export function placesByFile<P extends { path: string }>(places: readonly P[] | undefined): [string, P[]][] {
  const files = new Map<string, P[]>();
  for (const place of places ?? []) files.set(place.path, [...(files.get(place.path) ?? []), place]);
  return [...files];
}

/** A report's changes.diff, cut into the lines of each file. */
export function diffByFile(diff: string): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const chunk of diff.split(/^(?=diff --git )/m)) {
    const name = chunk.match(/^diff --git a\/.+? b\/(.+)$/m)?.[1];
    if (name) found.set(name, chunk.split("\n"));
  }
  return found;
}
