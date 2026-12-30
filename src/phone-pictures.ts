// Pictures a paired phone sends with a task or a message: a screenshot of what is wrong, a photo
// of a sketch. An agent is given text only, so a picture is kept as a file here and its path is
// named in the text; it is also attached to the task, so it shows with the task's pictures.
//
// A phone's requests stay small (256 KB, src/remote.ts), so a picture comes in pieces. What is
// written is only what looks like a picture by its first bytes, under a name made here, in one
// folder of Switchyard's own; the phone never names a path and never reads one back.
import { randomBytes } from "node:crypto";
import { readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOME } from "./config";
import { existsSync, mkdirSync, rmSync } from "./files";

/** The page sends pieces of 180,000 characters. */
const MAX_PIECE_CHARS = 200_000;
const MAX_BYTES = 6 * 1024 * 1024;
/** How many pictures one task or message takes. */
export const MAX_PICTURES = 6;
/** Pictures arriving at once, each at most MAX_BYTES in memory. */
const MAX_ARRIVING = 6;
const ARRIVING_MS = 5 * 60_000;
/** One that no task used is removed after this long. */
const UNUSED_MS = 60 * 60_000;
/** One that was used stays while its task may still read it: a task can be set for weeks ahead. */
const KEPT_MS = 60 * 86_400_000;
const MAX_FILES = 400;

/** The file type by the first bytes, whatever the phone called it. */
function kindOf(bytes: Buffer): string | undefined {
  if (bytes.length < 16) return undefined;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return ".jpg";
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return ".png";
  if (bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP") return ".webp";
  return undefined;
}

export class PhonePictures {
  private arriving = new Map<string, { at: number; size: number; pieces: Buffer[] }>();
  private kept = new Map<string, { at: number; path: string; used: boolean }>();

  constructor(readonly dir = join(HOME, "phone-pictures"), private now: () => number = Date.now) {}

  /** Takes one piece (base64). The first has no id and is given one; the one marked `last` completes the picture. */
  add(piece: { id?: unknown; data?: unknown; last?: unknown }): { id: string } {
    this.tidy();
    const data = piece.data;
    if (typeof data !== "string" || !data || data.length > MAX_PIECE_CHARS || data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw new Error("That is not a piece of a picture.");
    let id: string;
    if (piece.id === undefined) {
      if (this.arriving.size >= MAX_ARRIVING) throw new Error("Other pictures are still arriving. Try again in a moment.");
      id = randomBytes(8).toString("hex");
      this.arriving.set(id, { at: this.now(), size: 0, pieces: [] });
    } else {
      if (typeof piece.id !== "string" || !this.arriving.has(piece.id)) throw new Error("That picture stopped arriving. Add it again.");
      id = piece.id;
    }
    const picture = this.arriving.get(id)!;
    const bytes = Buffer.from(data, "base64");
    picture.size += bytes.length;
    if (picture.size > MAX_BYTES) {
      this.arriving.delete(id);
      throw new Error("That picture is too large (6 MB at most).");
    }
    picture.pieces.push(bytes);
    picture.at = this.now();
    if (piece.last !== true) return { id };
    this.arriving.delete(id);
    const whole = Buffer.concat(picture.pieces);
    const ext = kindOf(whole);
    if (!ext) throw new Error("Only JPEG, PNG and WebP pictures can be sent.");
    if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true });
    const path = join(this.dir, `${id}${ext}`);
    writeFileSync(path, whole, { mode: 0o600 });
    this.kept.set(id, { at: this.now(), path, used: false });
    return { id };
  }

  /** The files behind the ids a phone sent with a task or a message; none when it sent none. */
  take(ids: unknown): string[] {
    if (ids === undefined || ids === null) return [];
    if (!Array.isArray(ids) || ids.length > MAX_PICTURES) throw new Error(`At most ${MAX_PICTURES} pictures can be sent at once.`);
    const found = ids.map((id) => (typeof id === "string" ? this.kept.get(id) : undefined));
    if (found.some((one) => !one || !existsSync(one.path))) throw new Error("A picture is no longer here. Add it again.");
    for (const one of found) one!.used = true;
    return found.map((one) => one!.path);
  }

  private tidy(): void {
    const now = this.now();
    for (const [id, one] of this.arriving) if (now - one.at > ARRIVING_MS) this.arriving.delete(id);
    for (const [id, one] of this.kept) {
      if (one.used || now - one.at < UNUSED_MS) continue;
      rmSync(one.path, { force: true });
      this.kept.delete(id);
    }
    try {
      const files = readdirSync(this.dir).map((name) => ({ path: join(this.dir, name), at: statSync(join(this.dir, name)).mtimeMs })).sort((a, b) => b.at - a.at);
      files.forEach((file, index) => { if (index >= MAX_FILES || now - file.at > KEPT_MS) rmSync(file.path, { force: true }); });
    } catch {
      // nothing was sent yet
    }
  }
}

/** The text an agent gets when pictures come with it. */
export const withPictures = (text: string, paths: string[]): string =>
  paths.length ? `${text}\n\n${paths.length === 1 ? "A picture" : "Pictures"} from the user, sent with this. Open ${paths.length === 1 ? "it" : "them"} before you start:\n${paths.map((path) => `- ${path}`).join("\n")}` : text;
