// Keeping unsaved text across a closed window (buffers.ts, src/ide/unsaved.ts): how soon a copy
// that could not be kept is tried again, and what the question before closing says about it. Kept
// apart from the editor so it can be tested without one.

/** Why a file's latest text is not kept: sending it failed, or it is too large to keep. */
export type NotKept = "failed" | "too large";

/** The first wait before a failed copy is sent again, and the longest. */
export const KEEP_RETRY_FIRST_MS = 1000;
export const KEEP_RETRY_MAX_MS = 60_000;

/** How long to wait before the `attempt`th try again (1 for the first): doubling, up to a minute. */
export function keepRetryDelay(attempt: number): number {
  return Math.min(KEEP_RETRY_MAX_MS, KEEP_RETRY_FIRST_MS * 2 ** Math.max(0, Math.min(attempt - 1, 16)));
}

const name = (path: string): string => path.split(/[\\/]/).pop() || path;
const files = (paths: string[], one: string, many: string): string => (paths.length === 1 ? `${name(paths[0]!)} ${one}` : `${paths.length} files ${many}`);

/**
 * What the question before closing says about unsaved files: which are kept and come back next
 * time, and which are not, so that nobody is told a file is kept when it is not. `notKept` holds
 * the files whose latest text the daemon does not hold.
 */
export function unsavedSummary(unsaved: string[], notKept: ReadonlyMap<string, NotKept>, key: (path: string) => string = (path) => path): string {
  const lost = unsaved.filter((path) => notKept.has(key(path)));
  const kept = unsaved.filter((path) => !notKept.has(key(path)));
  const tooLarge = lost.filter((path) => notKept.get(key(path)) === "too large");
  const failed = lost.filter((path) => notKept.get(key(path)) !== "too large");
  const parts: string[] = [];
  if (kept.length) parts.push(`${files(kept, "has", "have")} changes that are not saved. ${kept.length === 1 ? "They are" : "Those are"} kept, and come back in their tabs when you open the Code page again.`);
  if (failed.length) parts.push(`${files(failed, "has", "have")} changes that could not be kept, and ${failed.length === 1 ? "are" : "are all"} lost unless you save them.`);
  // The editor saves files of up to 4 MB, the same limit as for keeping: such a file cannot be saved here either.
  if (tooLarge.length) parts.push(`${files(tooLarge, "is", "are")} too large to keep or to save here (over 4 MB): ${tooLarge.length === 1 ? "its" : "their"} changes are lost if you go on.`);
  return parts.join(" ");
}
