// What Catalina opens on this computer when she is asked to: a web page in the user's browser, or a
// program from the Start menu; and the media keys (play, next, louder).
//
// The address and the name come from a model that has read titles and texts other programs wrote,
// so they are not trusted. An address is where something could be carried out of here ("open
// example.com/?tasks=..."): only the sites below are opened at once, and every other address is
// shown and asked about first. A program is only ever one the Start menu has, started as a click
// there starts it, with nothing added to it.
import { webAddress } from "./jarvis-display";

/** Sites most people mean by their name. Their subdomains count (maps.google.com). */
const KNOWN = [
  "google.com", "google.bg", "youtube.com", "gmail.com", "wikipedia.org", "openstreetmap.org", "github.com", "gitlab.com", "stackoverflow.com", "npmjs.com", "pypi.org", "developer.mozilla.org",
  "chatgpt.com", "claude.ai", "spotify.com", "netflix.com", "twitch.tv", "imdb.com", "facebook.com", "messenger.com", "instagram.com", "whatsapp.com", "x.com", "reddit.com", "linkedin.com", "discord.com", "tiktok.com",
  "amazon.com", "amazon.de", "booking.com", "airbnb.com", "outlook.com", "office.com", "microsoft.com", "abv.bg", "olx.bg", "emag.bg", "mobile.bg", "imot.bg", "dnevnik.bg", "dir.bg", "mediapool.bg", "btvnovinite.bg", "nova.bg", "bnt.bg", "sinoptik.bg", "bdz.bg",
];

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
  const { hostname, protocol, pathname, search, port } = new URL(url);
  if (bare && !hostname.includes(".")) return undefined; // "spotify" is a program's name, not an address
  const name = hostname.replace(/^www\./, "");
  const site = KNOWN.some((one) => name === one || name.endsWith(`.${one}`));
  // A known site can send the browser on to another one, with whatever stands in the address.
  const onward = /https?(:|%3a)/i.test(pathname + search) || /^\/(url|l\.php|redirect|away)\b/i.test(pathname);
  return { url, name: port ? `${name}:${port}` : name, known: site && !port && protocol === "https:" && !onward };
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
export function linuxMedia(what: { key: MediaKey } | { volume: number }, which: (name: string) => string | null = Bun.which): string[] | undefined {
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
  if (process.platform === "win32") start(["rundll32", "url.dll,FileProtocolHandler", url]);
  else start([process.platform === "darwin" ? "open" : "xdg-open", url]);
}

/** A program whose name says it takes something away or resets it is asked about, though it is in the Start menu. */
export const drastic = (name: string): boolean => /uninstall|remove|reset|repair|recovery|деинстал|премахв|нулир/i.test(name);
