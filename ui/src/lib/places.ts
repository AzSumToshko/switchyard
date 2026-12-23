// Where the cursor has been, so that Alt+Left goes back there and Alt+Right forward again (Zed's
// pane::GoBack and pane::GoForward). A place is remembered when the cursor leaves it for another
// file or for somewhere more than a few lines away: walking through a file is one place still.
// Nothing here touches the page, so it can be tested on its own (tests/places.test.ts).

/** Line and column count from one. */
export interface Place { path: string; line: number; column: number }

const MAX = 60;
/** A move within a file of at most this many lines is not a new place (Zed's number). */
const NEAR = 10;
/**
 * A place the cursor was in for less than this was only passed through: a file opens with the
 * cursor on its first line a moment before the jump to the line that was asked for.
 */
const PASSING_MS = 300;
/** After going back or forward, what the cursor reports for this long is that journey and no new place. */
const JOURNEY_MS = 2000;

let back: Place[] = [];
let forward: Place[] = [];
let here: Place | null = null;
let since = 0;
let going: { to: Place; until: number } | null = null;

const key = (path: string): string => path.split("/").join("\\").toLowerCase();
const same = (a: Place, b: Place): boolean => key(a.path) === key(b.path) && a.line === b.line;
const near = (a: Place, b: Place): boolean => key(a.path) === key(b.path) && Math.abs(a.line - b.line) <= NEAR;

function push(list: Place[], place: Place): void {
  const top = list[list.length - 1];
  if (top && same(top, place)) return;
  list.push(place);
  if (list.length > MAX) list.shift();
}

/** Told by the editor that has the keyboard where its cursor is, every time it moves. */
export function visited(place: Place, now = Date.now()): void {
  if (going) {
    const arrived = same(place, going.to);
    if (!arrived && now <= going.until) return;
    going = null;
    if (arrived) { here = place; since = now; return; }
  }
  if (!here) { here = place; since = now; return; }
  if (near(here, place)) { here = place; return; }
  if (now - since >= PASSING_MS) push(back, here);
  forward = [];
  here = place;
  since = now;
}

/** The place to go back (-1) or forward (1) to. The caller puts the cursor there. Undefined at the end of the list. */
export function step(direction: -1 | 1, now = Date.now()): Place | undefined {
  const from = direction < 0 ? back : forward;
  const place = from.pop();
  if (!place) return undefined;
  if (here) push(direction < 0 ? forward : back, here);
  here = place;
  since = now;
  going = { to: place, until: now + JOURNEY_MS };
  return place;
}

/** A file is gone or would not open: its places are forgotten. */
export function forget(path: string): void {
  const gone = key(path);
  back = back.filter((place) => key(place.path) !== gone);
  forward = forward.filter((place) => key(place.path) !== gone);
  if (here && key(here.path) === gone) here = null;
  going = null;
}

/** Forgets everything (the tests start from nothing). */
export function clearPlaces(): void {
  back = [];
  forward = [];
  here = null;
  going = null;
  since = 0;
}
