// What Catalina opens on this computer when she is asked to: a web page in the user's browser, or a
// program from the Start menu; and the media keys (play, next, louder).
//
// The address and the name come from a model that has read titles and texts other programs wrote,
// so they are not trusted. An address is where something could be carried out of here ("open
// example.com/?tasks=..."): only the sites below are opened at once, as a plain page or with their
// own search, and every other address is shown and asked about first. A program is only ever one the Start menu has, started as a click
// there starts it, with nothing added to it.
import { system32 } from "./config";
import { webAddress } from "./jarvis-display";
import { plain } from "./jarvis-words";
import { which as findProgram } from "./files";

/**
 * Sites most people mean by their name: each host exactly as it stands here, with or without
 * "www.". Never a whole domain with all below it, since some hosts there run or collect what
 * anybody put on them (script.google.com, a form on docs.google.com).
 */
const KNOWN = new Set([
  "google.com", "google.bg", "youtube.com", "gmail.com", "wikipedia.org", "openstreetmap.org", "github.com", "gitlab.com", "stackoverflow.com", "npmjs.com", "pypi.org", "developer.mozilla.org",
  "chatgpt.com", "claude.ai", "spotify.com", "netflix.com", "twitch.tv", "imdb.com", "facebook.com", "messenger.com", "instagram.com", "whatsapp.com", "x.com", "reddit.com", "linkedin.com", "discord.com", "tiktok.com",
  "amazon.com", "amazon.de", "booking.com", "airbnb.com", "outlook.com", "office.com", "microsoft.com", "abv.bg", "olx.bg", "emag.bg", "mobile.bg", "imot.bg", "dnevnik.bg", "dir.bg", "mediapool.bg", "btvnovinite.bg", "nova.bg", "bnt.bg", "sinoptik.bg", "bdz.bg",
  "maps.google.com", "mail.google.com", "calendar.google.com", "m.youtube.com", "music.youtube.com", "open.spotify.com", "en.wikipedia.org", "bg.wikipedia.org",
]);

/**
 * The only addresses with something after a "?" that are opened without asking: a known site's own
 * search and its player, each with the words it takes there. What stands behind a "?" is where
 * something could be sent along, and where a site is told which other one to go on to.
 */
const GOOGLE: [path: string, words: string[]][] = [["/search", ["q", "tbm", "udm", "hl"]], ["/maps", ["q"]], ["/maps/search", ["api", "query"]], ["/maps/dir", ["api", "origin", "destination", "travelmode"]]];
const YOUTUBE: [path: string, words: string[]][] = [["/results", ["search_query"]], ["/watch", ["v", "list", "t"]], ["/playlist", ["list"]]];
const SEARCHES: Record<string, [path: string, words: string[]][]> = {
  "google.com": GOOGLE, "google.bg": GOOGLE, "maps.google.com": [["/", ["q"]], ["/maps", ["q"]]],
  "youtube.com": YOUTUBE, "m.youtube.com": YOUTUBE, "music.youtube.com": [["/search", ["q"]], ["/watch", ["v", "list"]]],
  "wikipedia.org": [["/w/index.php", ["search"]]], "en.wikipedia.org": [["/w/index.php", ["search"]]], "bg.wikipedia.org": [["/w/index.php", ["search"]]],
  "github.com": [["/search", ["q", "type"]]], "stackoverflow.com": [["/search", ["q"]]], "npmjs.com": [["/search", ["q"]]], "pypi.org": [["/search", ["q"]]],
  "openstreetmap.org": [["/search", ["query"]]], "reddit.com": [["/search", ["q"]]], "imdb.com": [["/find", ["q"]]], "netflix.com": [["/search", ["q"]]],
  "amazon.com": [["/s", ["k"]]], "amazon.de": [["/s", ["k"]]], "booking.com": [["/searchresults.html", ["ss"]]],
};

/** An address as it reads once every %2F in it is a slash, also one hidden twice over. */
function unwrapped(text: string): string {
  let now = text;
  for (let i = 0; i < 5; i++) {
    try {
      const next = decodeURIComponent(now);
      if (next === now) break;
      now = next;
    } catch {
      break; // a "%" of the text itself
    }
  }
  return now;
}

/** Whether an address of a known site stays on it and carries nothing but what was searched for. */
function staysThere(name: string, { pathname, search, searchParams, hash }: URL): boolean {
  // "https:" or "//" inside an address is another address.
  if (hash || /https?:|[\\/]{2}/i.test(unwrapped(pathname + search))) return false;
  const path = pathname.replace(/(.)\/$/, "$1");
  if (search) return SEARCHES[name]?.some(([at, words]) => at === path && [...searchParams.keys()].every((word) => words.includes(word))) === true;
  // A part of the path that reads like a host is one too, as in google.com/amp/s/example.com.
  return !unwrapped(path).split("/").some((part) => /\.\p{L}[\p{L}\p{N}-]+(:\d+)?$/u.test(part));
}

export interface Page {
  url: string;
  /** As it is said: "youtube.com". */
  name: string;
  /** Opened without asking. */
  known: boolean;
}

/** The page an address or a bare host names ("youtube.com", "https://…"), or undefined when it is none. */
export function pageOf(target: string | undefined): Page | undefined {
  const said = (target ?? "").trim();
  if (!said || /\s/.test(said)) return undefined;
  const bare = !/^[a-z][a-z0-9+.-]*:/i.test(said) || /^[\w.-]+:\d+(\/|$)/.test(said);
  const url = webAddress(bare ? `https://${said}` : said);
  if (!url) return undefined;
  const address = new URL(url);
  const { hostname, protocol, port } = address;
  if (bare && !hostname.includes(".")) return undefined; // "spotify" is a program's name, not an address
  const name = hostname.replace(/^www\./, "");
  return { url, name: port ? `${name}:${port}` : name, known: KNOWN.has(name) && !port && protocol === "https:" && staysThere(name, address) };
}

export type MediaKey = "play_pause" | "next" | "previous" | "louder" | "quieter" | "silence";
export const MEDIA_KEYS: MediaKey[] = ["play_pause", "next", "previous", "louder", "quieter", "silence"];

/** "volume:40" or one of the keys; undefined for anything else. */
export function mediaOf(target: string | undefined): { key: MediaKey } | { volume: number } | undefined {
  const said = (target ?? "").trim().toLowerCase();
  const level = /^volume:\s*(\d{1,3})\s*%?$/.exec(said);
  if (level) return { volume: Math.min(100, Number(level[1])) };
  return MEDIA_KEYS.includes(said as MediaKey) ? { key: said as MediaKey } : undefined;
}

/** Windows' own numbers for the keys of a media keyboard. */
const CODES: Record<MediaKey, number> = { silence: 0xad, quieter: 0xae, louder: 0xaf, next: 0xb0, previous: 0xb1, play_pause: 0xb3 };
/** One press of a volume key is two percent. */
const STEP = 2;
/** "Louder" is five presses: one is hardly heard. */
const PRESSES = 5;

/** The presses that do what was asked. A level is reached from the bottom, since the keys only step. */
export function presses(what: { key: MediaKey } | { volume: number }): [MediaKey, number][] {
  if ("volume" in what) return [["quieter", 100 / STEP], ["louder", Math.round(what.volume / STEP)]];
  return [[what.key, what.key === "louder" || what.key === "quieter" ? PRESSES : 1]];
}

let press: ((code: number) => void) | undefined;
function pressOnWindows(code: number): void {
  if (!press) {
    // Loaded lazily: bun:ffi is only needed, and only present, where this runs.
    const { dlopen, FFIType } = require("bun:ffi") as typeof import("bun:ffi");
    const user32 = dlopen("user32.dll", { keybd_event: { args: [FFIType.u8, FFIType.u8, FFIType.u32, FFIType.u64], returns: FFIType.void } });
    press = (key) => {
      user32.symbols.keybd_event(key, 0, 1, 0n); // an extended key, down
      user32.symbols.keybd_event(key, 0, 3, 0n); // and up
    };
  }
  press(code);
}

/** On Linux: playerctl for the player, wpctl (PipeWire) or pactl for the sound, whichever is there. */
export function linuxMedia(what: { key: MediaKey } | { volume: number }, which: (name: string) => string | null = findProgram): string[] | undefined {
  if ("key" in what && ["play_pause", "next", "previous"].includes(what.key)) {
    const player = which("playerctl");
    return player ? [player, { play_pause: "play-pause", next: "next", previous: "previous" }[what.key as "next"]] : undefined;
  }
  const pipewire = which("wpctl"), pulse = which("pactl");
  if (!pipewire && !pulse) return undefined;
  if ("key" in what && what.key === "silence") return pipewire ? [pipewire, "set-mute", "@DEFAULT_AUDIO_SINK@", "toggle"] : [pulse!, "set-sink-mute", "@DEFAULT_SINK@", "toggle"];
  const by = STEP * PRESSES;
  if (pipewire) return [pipewire, "set-volume", "-l", "1.0", "@DEFAULT_AUDIO_SINK@", "volume" in what ? `${what.volume}%` : `${by}%${what.key === "louder" ? "+" : "-"}`];
  return [pulse!, "set-sink-volume", "@DEFAULT_SINK@", "volume" in what ? `${what.volume}%` : `${what.key === "louder" ? "+" : "-"}${by}%`];
}

/** Plays, skips or changes the loudness. False where this computer has no way to. */
export async function media(what: { key: MediaKey } | { volume: number }): Promise<boolean> {
  if (process.platform === "win32") {
    for (const [key, times] of presses(what)) for (let i = 0; i < times; i++) pressOnWindows(CODES[key]);
    return true;
  }
  const argv = linuxMedia(what);
  if (!argv) return false;
  return (await Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited) === 0;
}

/** Hands an address to the user's browser: through the system's handler for them, as one argument and never through a shell. */
export function openPage(url: string, start: (argv: string[]) => void = (argv) => Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true }).unref()): void {
  if (process.platform === "win32") start([system32("rundll32.exe"), "url.dll,FileProtocolHandler", url]);
  else start([process.platform === "darwin" ? "open" : "xdg-open", url]);
}

/**
 * Opens a page (`url`) or a program of the Start menu (`program`) for the user, and notes what was
 * opened. With `start` not true a program is only looked up: nothing is opened, so nothing is noted.
 */
export async function openForUser(
  body: { url?: unknown; program?: unknown; start?: unknown },
  deps: { start: (program: string, start: boolean) => Promise<{ name?: string; among?: string[] }>; note: (tool: string, args: object, ok: boolean, outcome: string) => void; page?: (url: string) => void },
): Promise<{ name?: string; among?: string[] }> {
  const page = typeof body.url === "string" ? pageOf(body.url) : undefined;
  if (page) {
    (deps.page ?? openPage)(page.url);
    deps.note("open_for_user", { target: page.url }, true, "Catalina opened it for you.");
    return { name: page.name };
  }
  const program = String(body.program ?? "").trim().slice(0, 100);
  if (!program) throw new Error("Nothing to open.");
  const start = body.start === true;
  try {
    const found = await deps.start(program, start);
    if (start && found.name) deps.note("app_launch", { name: found.name }, true, "Catalina started it for you.");
    return found;
  } catch (err) {
    if (start) deps.note("app_launch", { name: program }, false, `Catalina could not start it: ${plain((err as Error).message, 200)}`);
    throw err;
  }
}

/** A program whose name says it takes something away or resets it is asked about, though it is in the Start menu. */
export const drastic = (name: string): boolean => /uninstall|remove|reset|repair|recovery|деинстал|премахв|нулир/i.test(name);
