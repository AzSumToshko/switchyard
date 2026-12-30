// The memory bank: notes that agents write for the agents after them.
//
// A note is one Markdown file with a short header (type, project, summary, tags, the files it is
// about) and a body whose [[links]] point at other notes. The files are the truth and live in
// ~/.switchyard/memory, one folder per project and one ("global") for what holds everywhere, so
// the folder can be opened in Obsidian or any editor, and what is changed there is picked up here.
//
// This file keeps the notes: reading and writing them, finding them, how they link, their earlier
// versions. What agents are told, and the tools they use, is in src/memoryagent.ts.
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync, readdirSync, renameSync, statSync, writeFileSync, type Dirent, type FSWatcher, type Stats } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { canonical } from "./gitops";
import { HOME } from "./config";
import { detach } from "./memuse";
import { redact } from "./reportkit";
import { readJson, writeJson, writeText } from "./store";
import { existsSync, mkdirSync, rmSync, watchFolder } from "./files";
import { localPath } from "./ide/netlink";

export const VAULT = join(HOME, "memory");

/** What kinds of notes there are, most binding first. The journal is written by Switchyard itself. */
export const NOTE_TYPES = ["preference", "decision", "gotcha", "howto", "knowledge", "reference", "journal"] as const;
export type NoteType = (typeof NOTE_TYPES)[number];
export const TYPE_HELP: Record<NoteType, string> = {
  preference: "how the user wants things done",
  decision: "what was settled, and why",
  gotcha: "a trap, and the way around it",
  howto: "steps or commands that work",
  knowledge: "how something works that the code does not show",
  reference: "where to find something: an address, a dashboard, a document",
  journal: "what was worked on, written by Switchyard",
};

const MAX_TITLE = 140;
const MAX_SUMMARY = 300;
const MAX_BODY = 20_000;
const MAX_TAGS = 12;
const MAX_FILES = 20;
const MAX_NOTES = 5000;
/** Earlier versions kept of each note. */
const KEEP_VERSIONS = 12;
/** The folder is looked at again at most this often; edits made outside Switchyard show up after that. */
const RESCAN_MS = 2500;
const GLOBAL = "global";

/** A request about the memory that cannot be carried out; the message says why. */
export class MemoryError extends Error {}

export interface Note {
  /** Its name in links and the name of its file. Never changes, whatever the title becomes. */
  id: string;
  title: string;
  type: NoteType;
  /** Root folder of the project it is about; "" when it holds everywhere. */
  project: string;
  /** One sentence that says what the note says: what lists and briefs show. */
  summary: string;
  tags: string[];
  /** Files it is about, relative to the project, with forward slashes. */
  files: string[];
  /** Given to every agent in full. Only the user pins, in the app; see `signed`. */
  pinned: boolean;
  /** No longer true; kept because it explains something. */
  outdated: boolean;
  created: number;
  updated: number;
  /** Who wrote what it says last: "you", an agent ("claude"), "switchyard", or "" when nobody is known (a file made by hand). */
  by: string;
  /**
   * Who last pinned, unpinned, or marked it outdated or true again, when that was not its writer:
   * the user pinning an agent's note leaves the agent as the one who wrote it. "" when nobody did.
   */
  markedBy?: string;
  /** Where it came from: "task:<id>", "claude:<session>", or an imported file's path. */
  source: string;
  body: string;
  /**
   * True while the note is as Switchyard last wrote it (its signature, kept apart from the notes,
   * holds), so `by` and `pinned` can be believed. A note changed in an editor, or written by an
   * agent's own shell, is false whatever its header says: agents get it as data from somebody unknown.
   */
  signed: boolean;
}

export interface NoteInput {
  title?: string;
  type?: string;
  project?: string;
  summary?: string;
  tags?: string[];
  files?: string[];
  pinned?: boolean;
  outdated?: boolean;
  body?: string;
}

export interface Hit {
  note: Note;
  score: number;
  /** How many different words of the question it holds. */
  matched: number;
  /** The line that fits best. */
  snippet: string;
}

export interface Usage {
  reads: number;
  lastRead?: number;
}

// ---------------- text ----------------

const FOLD: Record<string, string> = { ß: "ss", ø: "o", ł: "l", đ: "d" };

/** A file-safe name: lower case, words joined by dashes. Letters of any alphabet are kept. */
export function slug(text: string, max = 60): string {
  const plain = text.normalize("NFKD").replace(/[\u0300-\u0305\u0307-\u036f]/g, "").normalize("NFC").toLowerCase().replace(/[ßøłđ]/g, (c) => FOLD[c]!);
  const words = plain.replace(/['’`]/g, "").replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");
  if (words.length <= max) return words;
  const cut = words.slice(0, max);
  return cut.slice(0, cut.lastIndexOf("-") > max / 2 ? cut.lastIndexOf("-") : max);
}

const oneLine = (text: string, max: number) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
};

const STOP = new Set("a an and are as at be been but by can could did do does for from had has have how i if in into is it its just like make me my need new no not of on or our out please should so some that the their them then there these they this to up use used using want was we were what when where which who why will with would you your also all any get about more".split(" "));

/** The words a text is found by: lower case, identifiers split into their parts, common endings dropped. */
export function words(text: string): string[] {
  const out: string[] = [];
  for (const [raw] of text.matchAll(/[\p{L}\p{N}_]+/gu)) {
    let found = wordCache.get(raw);
    if (!found) {
      found = wordsOf(raw);
      // The same words come back in note after note; working each out once makes reading a large memory quick.
      if (wordCache.size > 200_000) wordCache.clear();
      // Copies: a word matched in a long prompt would keep the whole prompt alive for as long as
      // the cache holds it (src/memuse.ts).
      found = found.map(detach);
      wordCache.set(detach(raw), found);
    }
    for (const word of found) out.push(word);
  }
  return out;
}

const wordCache = new Map<string, string[]>();

function wordsOf(raw: string): string[] {
  const parts = /^[a-z0-9]+$/.test(raw) ? [raw] : raw.split(/_+|(?<=[\p{Ll}\p{N}])(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})/u).filter(Boolean);
  const all = parts.length > 1 ? [raw.replace(/_/g, ""), ...parts] : parts;
  const out: string[] = [];
  for (const part of all) {
    const word = part.toLowerCase();
    if (word.length < 2 || STOP.has(word)) continue;
    out.push(stem(word));
  }
  return out;
}

function stem(word: string): string {
  if (word.length < 5 || !/^[a-z]+$/.test(word)) return word;
  const base = word.replace(/(?:ies)$/, "y").replace(/(?:sses)$/, "ss").replace(/([^s])s$/, "$1");
  const cut = base.replace(/(?:ing|ed)$/, "");
  // "settings" and "setting" meet, and so do "restarted" and "restart"; "string" stays a string.
  return cut.length >= 4 ? cut.replace(/([b-df-hj-np-tv-z])\1$/, "$1") : base;
}

/** The notes a text links to: [[id]], [[id|shown]] or [[Title#part]]. Links inside code do not count. */
export function linksIn(body: string): string[] {
  const prose = body.replace(/```[\s\S]*?(?:```|$)/g, "").replace(/`[^`\n]*`/g, "");
  return [...new Set([...prose.matchAll(/\[\[([^\[\]\n|#]+)(?:#[^\[\]\n|]*)?(?:\|[^\[\]\n]*)?\]\]/g)].map((match) => match[1]!.trim()).filter(Boolean))];
}

// ---------------- the file format ----------------

type Header = Map<string, { value: string | string[]; lines: string[] }>;

const scalar = (text: string): string => {
  const value = text.trim();
  if (/^".*"$/.test(value)) {
    try {
      return String(JSON.parse(value));
    } catch {
      return value.slice(1, -1);
    }
  }
  return /^'.*'$/.test(value) ? value.slice(1, -1).replace(/''/g, "'") : value;
};

/** Splits [a, "b, c"] at its commas, leaving those inside quotes alone. */
const inlineList = (text: string) => (text.match(/"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^,]+/g) ?? []).map(scalar).filter(Boolean);

/** Reads the header between the two --- lines: the simple part of YAML that notes use. Nested keys come out as "outer.inner". */
export function parseHeader(text: string): { header: Header; body: string } {
  const header: Header = new Map();
  const match = text.replace(/^\uFEFF/, "").match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/);
  if (!match) return { header, body: text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trim() };
  let key = "";
  for (const line of match[1]!.split(/\r?\n/)) {
    const top = line.match(/^([\w-]+):[ \t]*(.*)$/);
    if (top) {
      key = top[1]!;
      const value = top[2]!.trim();
      header.set(key, { value: /^\[.*\]$/.test(value) ? inlineList(value.slice(1, -1)) : scalar(value), lines: [line] });
      continue;
    }
    const known = header.get(key);
    if (!known) continue;
    known.lines.push(line);
    const item = line.match(/^\s*-\s+(.*)$/);
    const inner = line.match(/^\s+([\w-]+):[ \t]*(.*)$/);
    if (item) known.value = [...(Array.isArray(known.value) ? known.value : []), scalar(item[1]!)];
    else if (inner) header.set(`${key}.${inner[1]}`, { value: scalar(inner[2]!), lines: [] });
  }
  return { header, body: match[2]!.replace(/\r\n/g, "\n").trim() };
}

const KNOWN = new Set(["title", "type", "project", "summary", "tags", "files", "pinned", "outdated", "created", "updated", "by", "marked-by", "source"]);
export const isType = (value: unknown): value is NoteType => NOTE_TYPES.includes(value as NoteType);
const time = (value: unknown, fallback: number) => {
  const at = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? at : fallback;
};

/** A note as its file says. `ownProject` is false when the header names no project: where it lies decides then. */
function readNote(id: string, text: string, mtime: number): { note: Note; extra: string[]; ownProject: boolean } {
  const { header, body } = parseHeader(text);
  const one = (key: string) => {
    const value = header.get(key)?.value;
    return Array.isArray(value) ? value.join(", ") : value ?? "";
  };
  const many = (key: string) => {
    const value = header.get(key)?.value;
    return (Array.isArray(value) ? value : value ? value.split(",") : []).map((item) => item.trim().replace(/^#/, "")).filter(Boolean);
  };
  const heading = body.match(/^#\s+(.+)$/m)?.[1];
  const type = one("type").toLowerCase();
  const project = one("project").trim();
  return {
    note: {
      id,
      title: oneLine(one("title") || heading || id.replace(/-/g, " "), MAX_TITLE),
      type: isType(type) ? type : "knowledge",
      project,
      summary: oneLine(one("summary"), MAX_SUMMARY),
      tags: many("tags").slice(0, MAX_TAGS),
      files: many("files").slice(0, MAX_FILES),
      pinned: one("pinned") === "true",
      outdated: one("outdated") === "true",
      created: time(one("created"), mtime),
      updated: time(one("updated"), mtime),
      // Nobody is assumed: a file without its writer's name was not written here.
      by: one("by"),
      markedBy: one("marked-by"),
      source: one("source"),
      body,
      signed: false,
    },
    extra: [...header.entries()].filter(([key]) => !KNOWN.has(key)).flatMap(([, entry]) => entry.lines),
    ownProject: project !== "",
  };
}

export function writeNote(note: Note, extra: string[] = []): string {
  const str = JSON.stringify;
  const lines = [
    `title: ${str(note.title)}`,
    `type: ${note.type}`,
    `project: ${str(note.project)}`,
    `summary: ${str(note.summary)}`,
    note.tags.length ? `tags: [${note.tags.map((tag) => str(tag)).join(", ")}]` : "",
    note.files.length ? `files: [${note.files.map((file) => str(file)).join(", ")}]` : "",
    note.pinned ? "pinned: true" : "",
    note.outdated ? "outdated: true" : "",
    `created: ${new Date(note.created).toISOString()}`,
    `updated: ${new Date(note.updated).toISOString()}`,
    `by: ${str(note.by)}`,
    note.markedBy ? `marked-by: ${str(note.markedBy)}` : "",
    note.source ? `source: ${str(note.source)}` : "",
    ...extra,
  ].filter(Boolean);
  return `---\n${lines.join("\n")}\n---\n\n${note.body.trim()}\n`;
}

// ---------------- the store ----------------

/**
 * Whether the user pinned a note in the app and it was not changed since. A note pinned before who
 * pinned it was kept apart from who wrote it counts when the user wrote it.
 */
export const pinnedByUser = (note: Note): boolean => note.pinned && note.signed && (note.markedBy ? note.markedBy === "you" : note.by === "you");
/** Whether the user pinned it, or marked it outdated or true again, in the app: then only they change it. */
export const markedByUser = (note: Note): boolean => note.signed && note.markedBy === "you";

export const samePath = (a: string, b: string) => fold(a) === fold(b);
/** One spelling per folder: Windows can name a folder two ways (RUNNER~1 and runneradmin). */
const longNames = new Map<string, string>();
const longName = (path: string) => {
  if (process.platform !== "win32" || !path.includes("~")) return path;
  let known = longNames.get(path);
  if (known === undefined) {
    known = canonical(path);
    if (longNames.size > 2000) longNames.clear();
    longNames.set(path, known);
  }
  return known;
};
const fold = (path: string) => {
  const plain = longName(path).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? plain.toLowerCase() : plain;
};

/** What a note's words count for, by where they stand. */
const WEIGHT = { title: 4, tags: 3, summary: 2.5, files: 1.5, body: 1 };

interface Indexed {
  terms: Map<string, number>;
  length: number;
  /** For likeness: the length of the note's weighted vector, as of `normAt`. */
  norm: number;
}

interface Stored {
  note: Note;
  path: string;
  /** The folder it lies in, and its file's name without ".md": together they are what makes it one note. */
  folder: string;
  name: string;
  mtime: number;
  size: number;
  /** Header lines Switchyard does not know (an Obsidian plugin's, say), kept as they are. */
  extra: string[];
  /** Whether its header names its project; if not, the folder it lies in decides. */
  ownProject: boolean;
  entry: Indexed;
  /** The names its [[links]] use, read once each time it changes. */
  refs?: string[];
}

/**
 * What only Switchyard writes, beside the notes: a signature for each note as it last wrote it, and
 * which project each folder is for. A note whose signature holds is as Switchyard wrote it, so who
 * wrote it and whether the user pinned it can be believed; a note changed in an editor or by a
 * program is not, whatever its header says.
 */
interface Ledger {
  signed: Record<string, string>;
  folders: Record<string, string>;
}

/** A note that was changed since the one it was written over: the app says so instead of overwriting. */
export class MemoryConflict extends MemoryError {
  constructor(readonly current: Note) {
    super(`"${current.title}" was changed meanwhile${current.by && current.by !== "you" ? ` by ${current.by}` : ""}. Look at what it says now before saving over it.`);
  }
}

/** The whole folder is looked at again this often even when the folder's own changes are heard: some go unheard. */
const FULL_RESCAN_MS = 60_000;
/** Work done in one go before the daemon answers others again, when likeness is worked out in the background. */
const SLICE_MS = 8;
/** Two notes at least this alike are shown as related. */
const RELATED = 0.22;

const keyOf = (folder: string, name: string) => `${folder}/${name}`.toLowerCase();
/** How the record of the user's notes names one of theirs that is in the trash, by its id there ("<folder>/<name>"). */
const trashKey = (id: string) => `.trash/${id}`.toLowerCase();
/** The file a temporary copy is written to (src/store.ts writeText): "<name>.md.<pid>.<n>.tmp". */
const TEMP_OF = /^(.+\.md)\.\d+\.\d+\.tmp$/i;

export class MemoryStore {
  /** By id: the file's name, or "<folder>/<name>" for a name that more than one folder holds. */
  private notes = new Map<string, Stored>();
  private byPath = new Map<string, Stored>();
  private byName = new Map<string, Stored[]>();
  private byTitle = new Map<string, Stored[]>();
  /** Which project a folder is for, as the notes in it say. */
  private owners = new Map<string, string>();
  private loaded = false;
  private scannedAt = 0;
  private frequency = new Map<string, number>();
  private totalLength = 0;
  private normAt = -1;
  /** Counts changes to the notes themselves; what is worked out from them is kept until it moves. */
  private content = 0;
  /** Counts changes to anything shown: the notes, and the likeness worked out in the background. */
  version = Date.now() % 1_000_000_000;
  private usage: Record<string, Usage>;
  private usageTimer?: ReturnType<typeof setTimeout>;
  private linkCache = { at: -1, edges: [] as { from: string; to: string }[], missing: [] as { from: string; name: string }[] };
  private relatedCache = { at: -1, pairs: [] as { from: string; to: string; score: number }[] };
  private relatedJob?: Promise<void>;
  private ledger: Ledger;
  /**
   * What notes are signed with. Undefined when it could not be read or kept: then nothing is signed
   * this run, rather than signed with a key that is gone at the next start.
   */
  private key?: Buffer;
  /** The ledger could not be read: it is not written over this run. */
  private ledgerHeld = false;
  private batching = 0;
  private ledgerDirty = false;
  private watcher?: FSWatcher;
  private watchFailed = false;
  /** Files heard to change, as "<folder>/<file>", read again before the notes are next used. */
  private dirty = new Set<string>();
  /** Folders heard to change without saying which file: looked at again in the background. */
  private suspect = new Set<string>();
  private suspectTimer?: ReturnType<typeof setTimeout>;
  private scanning = false;
  private warming?: Promise<void>;

  /**
   * The notes that were the user's (written, pinned or marked by them in the app), as
   * "<folder>/<name>": kept in Switchyard's own folder, apart from the notes and their ledger, so a
   * ledger that is lost or damaged does not let agents change what was the user's (see usersBefore),
   * and trusting the notes again (trust) gives back "you" only where it was true.
   */
  private usersNotes: Set<string>;
  private usersFile: string;
  private usersDirty = false;
  private usersTimer?: ReturnType<typeof setTimeout>;

  constructor(readonly dir = VAULT, private options: { keyFile?: string; watch?: boolean; usersFile?: string } = {}) {
    this.usage = readJson<Record<string, Usage>>(join(dir, ".usage.json"), {});
    this.usersFile = options.usersFile ?? join(options.keyFile ? dirname(options.keyFile) : HOME, "memory-owners.json");
    const record = readJson<{ vaults?: Record<string, unknown> }>(this.usersFile, {});
    const mine = record.vaults?.[this.vaultKey()];
    this.usersNotes = new Set(Array.isArray(mine) ? mine.filter((one): one is string => typeof one === "string") : []);
    // A ledger or key that is lost or cannot be read vouches for nothing: every note is then from
    // somebody unknown until the user saves it in the app. Taking what is found as it stands would
    // believe whatever an agent wrote into a header meanwhile.
    let kept: Partial<Ledger> = {};
    try {
      kept = readJson<Partial<Ledger>>(join(dir, ".ledger.json"), {}, () => console.error("the memory's signatures were damaged; no note is taken as the user's until it is saved in the app"));
      this.key = memoryKey(options.keyFile ?? join(HOME, "memory.key"));
    } catch (err) {
      // Held by another program: saving over it now would lose every signature in it for good.
      this.ledgerHeld = true;
      console.error(`the memory's signatures could not be read, so no note is signed until Switchyard starts again: ${(err as Error).message}`);
    }
    this.ledger = { signed: { ...kept.signed }, folders: { ...kept.folders } };
  }

  // ---- reading the folder ----

  /**
   * Brings the notes up to date with the folder: notes may be edited in any editor. Changes the
   * folder reports are read at once, file by file; the whole folder is looked at again now and then
   * in the background, and every few seconds where changes cannot be heard. `force` looks at once.
   */
  refresh(force = false): void {
    if (force || !this.loaded) return this.scanAll();
    this.listen();
    if (!this.watcher) {
      if (Date.now() - this.scannedAt >= RESCAN_MS) this.scanAll();
      return;
    }
    if (this.dirty.size) {
      const files = [...this.dirty];
      this.dirty.clear();
      let changes = false;
      for (const file of files) changes = this.reload(file) || changes;
      if (changes) this.touched();
    }
    if (Date.now() - this.scannedAt >= FULL_RESCAN_MS) {
      this.scannedAt = Date.now();
      void this.lookAgain(undefined);
    }
  }

  /** Hears the folder's changes, where the system can tell. Not hearing them only means looking more often. */
  private listen(): void {
    if (this.watcher || this.watchFailed || this.options.watch === false || !existsSync(this.dir)) return;
    try {
      const watcher: FSWatcher = watchFolder(this.dir, { recursive: true }, (_event, file) => this.heard(file), (error) => {
        if (this.watcher === watcher) this.watcher = undefined;
        // A folder deleted (or moved away) is listened to again when it is back, and all of it is
        // looked at then, as what changed meanwhile was not heard. One that cannot be heard is looked at instead.
        this.scannedAt = 0;
        if (error) this.watchFailed = true;
      });
      this.watcher = watcher;
      watcher.unref?.();
    } catch {
      this.watchFailed = true;
    }
  }

  private heard(file: string): void {
    const parts = file.split(/[\\/]/).filter(Boolean);
    const folder = parts[0];
    // The trash, earlier versions, Switchyard's own files and an editor's folder (.obsidian) hold no notes.
    if (!folder || folder.startsWith(".")) return;
    if (parts.length === 2) {
      const temp = parts[1]!.match(TEMP_OF)?.[1];
      if (/\.md$/i.test(parts[1]!) || temp) {
        this.dirty.add(`${folder}/${temp ?? parts[1]}`);
        return;
      }
    }
    // A folder that came or went, or a file renamed into place: which note it was is not said.
    this.suspect.add(folder);
    this.lookSoon();
  }

  /** Looks at the folders heard about once they have been quiet a moment: a burst of changes is one look. */
  private lookSoon(): void {
    clearTimeout(this.suspectTimer);
    this.suspectTimer = setTimeout(() => {
      const folders = [...this.suspect];
      this.suspect.clear();
      void this.lookAgain(folders);
    }, 300);
    this.suspectTimer.unref?.();
  }

  /** Looks at folders (all when none are named) in the background, and marks what changed to be read. */
  private async lookAgain(folders: string[] | undefined): Promise<void> {
    if (this.scanning) {
      for (const folder of folders ?? []) this.suspect.add(folder);
      return;
    }
    this.scanning = true;
    try {
      const names = folders ?? (await readdir(this.dir, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).map((entry) => entry.name);
      const found = new Set<string>();
      for (const folder of names) {
        const files = (await readdir(join(this.dir, folder)).catch(() => [] as string[])).filter((file) => /\.md$/i.test(file));
        for (let i = 0; i < files.length; i += 64) {
          await Promise.all(files.slice(i, i + 64).map(async (file) => {
            found.add(keyOf(folder, file.slice(0, -3)));
            const now = await stat(join(this.dir, folder, file)).catch(() => undefined);
            const known = this.byPath.get(keyOf(folder, file.slice(0, -3)));
            if (now && (!known || known.mtime !== now.mtimeMs || known.size !== now.size)) this.dirty.add(`${folder}/${file}`);
          }));
        }
      }
      const looked = new Set(names.map((name) => name.toLowerCase()));
      for (const [key, one] of this.byPath) if (looked.has(one.folder.toLowerCase()) && !found.has(key)) this.dirty.add(`${one.folder}/${one.name}.md`);
      // A folder that is gone is not listed, so the notes in folders not listed are looked for too.
      if (!folders) for (const one of this.byPath.values()) if (!looked.has(one.folder.toLowerCase())) this.dirty.add(`${one.folder}/${one.name}.md`);
    } finally {
      this.scanning = false;
      if (this.suspect.size) this.lookSoon();
    }
  }

  /** Reads the whole folder now. */
  private scanAll(): void {
    this.listen();
    this.scannedAt = Date.now();
    this.dirty.clear();
    const seen = new Set<string>();
    let changes = false;
    if (existsSync(this.dir)) {
      for (const folder of readdirSync(this.dir, { withFileTypes: true })) {
        if (!folder.isDirectory() || folder.name.startsWith(".")) continue;
        let files: Dirent[];
        try {
          files = readdirSync(join(this.dir, folder.name), { withFileTypes: true });
        } catch {
          continue;
        }
        for (const file of files) {
          if (!file.isFile() || !/\.md$/i.test(file.name)) continue;
          seen.add(keyOf(folder.name, file.name.slice(0, -3)));
          changes = this.reload(`${folder.name}/${file.name}`) || changes;
        }
      }
    }
    for (const [key, one] of [...this.byPath]) {
      if (seen.has(key)) continue;
      this.drop(one);
      changes = true;
    }
    this.settle();
    if (changes) this.touched();
  }

  /** After a look at the whole folder. */
  private settle(): void {
    // Read before the notes that name the project of their folder: placed now that those are known.
    for (const one of this.byPath.values()) if (!one.ownProject && one.folder !== GLOBAL) one.note.project = this.ownerOf(one.folder);
    this.loaded = true;
  }

  /**
   * Reads the folder the first time in the background, a little at a time: a large memory takes
   * seconds to read, and the daemon answers others meanwhile. Whoever needs the notes before that
   * reads them at once instead.
   */
  warm(): Promise<void> {
    this.warming ??= (async () => {
      this.listen();
      const files: string[] = [];
      for (const folder of await readdir(this.dir, { withFileTypes: true }).catch(() => [])) {
        if (!folder.isDirectory() || folder.name.startsWith(".")) continue;
        for (const file of await readdir(join(this.dir, folder.name)).catch(() => [] as string[])) if (/\.md$/i.test(file)) files.push(`${folder.name}/${file}`);
      }
      let slice = performance.now();
      for (let i = 0; i < files.length && !this.loaded; i += 32) {
        const read = await Promise.all(files.slice(i, i + 32).map(async (file) => {
          const path = join(this.dir, ...file.split("/"));
          const [stats, text] = await Promise.all([stat(path), readFile(path, "utf8")]).catch(() => [undefined, ""] as const);
          return { file, stats, text };
        }));
        if (this.loaded) break;
        // A note read meanwhile (written, or asked for) is newer than what was read here.
        for (const one of read) if (one.stats && !this.byPath.has(one.file.slice(0, -3).toLowerCase())) this.reload(one.file, { stats: one.stats, text: one.text });
        if (performance.now() - slice > SLICE_MS) {
          await new Promise((resolve) => setImmediate(resolve));
          slice = performance.now();
        }
      }
      if (this.loaded) return;
      this.scannedAt = Date.now();
      const seen = new Set(files.map((file) => file.slice(0, -3).toLowerCase()));
      for (const [key, one] of [...this.byPath]) if (!seen.has(key)) this.drop(one);
      this.settle();
      this.touched();
    })();
    return this.warming;
  }

  /**
   * Reads one file again if it changed; true when something did. "<folder>/<file>" as on disk.
   * `read` is the file as it was just read in the background, when it was.
   */
  private reload(file: string, read?: { stats: Stats; text: string }): boolean {
    const [folder, base] = file.split("/") as [string, string];
    const name = base.replace(/\.md$/i, "");
    const path = join(this.dir, folder, base);
    const known = this.byPath.get(keyOf(folder, name));
    let now: Stats;
    try {
      now = read?.stats ?? statSync(path);
    } catch {
      if (!known) return false;
      this.drop(known);
      return true;
    }
    if (!now.isFile() || (known && known.mtime === now.mtimeMs && known.size === now.size)) return false;
    let text: string;
    try {
      text = read?.text ?? readFileSync(path, "utf8");
    } catch {
      return false; // being written right now; the next look gets it
    }
    const { note, extra, ownProject } = readNote(name, text, now.mtimeMs);
    // Changed in an editor: its header still names the last change made here.
    if (known && known.note.body !== note.body && note.updated === known.note.updated) note.updated = Math.round(now.mtimeMs);
    // A note without a project in its header belongs with the others in its folder, never everywhere.
    if (!ownProject && folder !== GLOBAL) note.project = this.ownerOf(folder);
    note.signed = this.vouched(folder, name, note);
    // Notes the user had before the record was kept are put into it as they are read.
    if (note.signed) {
      this.noteUsers(known?.folder ?? folder, known?.name ?? name, note);
      this.saveUsersSoon();
    }
    this.put({ note, extra, path, folder: known?.folder ?? folder, name: known?.name ?? name, mtime: now.mtimeMs, size: now.size, ownProject, entry: { terms: new Map(), length: 0, norm: 1 } }, known);
    return true;
  }

  /** The project a folder is for: as Switchyard recorded it, else as its notes say. A folder nobody claims is a project of its own. */
  private ownerOf(folder: string): string {
    return this.ledger.folders[folder.toLowerCase()] ?? this.owners.get(folder.toLowerCase()) ?? join(this.dir, folder);
  }

  /** The vault as the record of the user's notes names it. */
  private vaultKey(): string {
    return resolve(this.dir).toLowerCase();
  }

  /** Keeps in the record whether a signed note is the user's: written, pinned or marked by them. */
  private noteUsers(folder: string, name: string, note: Note): void {
    if (!note.signed) return;
    const key = keyOf(folder, name);
    const theirs = note.by === "you" || note.markedBy === "you";
    if (theirs === this.usersNotes.has(key)) return;
    if (theirs) this.usersNotes.add(key);
    else this.usersNotes.delete(key);
    this.usersDirty = true;
  }

  private saveUsers(): void {
    clearTimeout(this.usersTimer);
    this.usersTimer = undefined;
    if (this.batching || !this.usersDirty) return;
    this.usersDirty = false;
    try {
      const record = readJson<{ vaults?: Record<string, unknown> }>(this.usersFile, {});
      const vaults = record.vaults && typeof record.vaults === "object" ? record.vaults : {};
      mkdirSync(dirname(this.usersFile), { recursive: true });
      writeJson(this.usersFile, { vaults: { ...vaults, [this.vaultKey()]: [...this.usersNotes].sort() } });
    } catch (err) {
      this.usersDirty = true;
      console.error(`the record of the user's notes could not be saved: ${(err as Error).message}`);
    }
  }

  private saveUsersSoon(): void {
    if (!this.usersDirty || this.usersTimer) return;
    this.usersTimer = setTimeout(() => this.saveUsers(), 1000);
    this.usersTimer.unref?.();
  }

  /**
   * Whether a note that is no longer vouched for was the user's before: its signature was lost (the
   * ledger or the key went), but Switchyard's own record says the user wrote, pinned or marked it.
   * Agents leave such a note alone until the user trusts it again.
   */
  usersBefore(id: string): boolean {
    const stored = this.notes.get(id);
    return Boolean(stored && !stored.note.signed && this.usersNotes.has(keyOf(stored.folder, stored.name)));
  }

  /**
   * Who wrote and marked a note that is vouched for again: as its header says, but "you" only where
   * the record says so. A pin stays only where the user is believed to have given it.
   */
  private believed(folder: string, name: string, note: Note): { by: string; markedBy: string; pinned: boolean } {
    const users = this.usersNotes.has(keyOf(folder, name));
    const by = note.by === "you" && !users ? "" : note.by;
    const markedBy = note.markedBy === "you" && !users ? "" : note.markedBy ?? "";
    return { by, markedBy, pinned: note.pinned && (markedBy ? markedBy === "you" : by === "you") };
  }

  /**
   * The user vouches for notes as they stand: those not vouched for now (changed outside, or the
   * memory's signatures were lost), all of them or the ones named. Each keeps the writer and the
   * marker its header names, except that "you" is believed only where Switchyard's record says the
   * note was the user's; elsewhere it is nobody. The text is not changed and no version is kept.
   */
  trust(ids?: string[]): number {
    this.refresh(true);
    const wanted = ids ? new Set(ids) : undefined;
    let count = 0;
    this.batch(() => {
      for (const stored of [...this.notes.values()]) {
        if (stored.note.signed || (wanted && !wanted.has(stored.note.id))) continue;
        const next: Note = { ...stored.note, ...this.believed(stored.folder, stored.name, stored.note), signed: true };
        this.write(next, stored.extra, stored);
        count++;
      }
    });
    return count;
  }

  /** Whether the ledger's signature for a note holds. */
  private vouched(folder: string, name: string, note: Note): boolean {
    const signature = this.mac(name, note);
    return signature !== undefined && this.ledger.signed[keyOf(folder, name)] === signature;
  }

  private touched(): void {
    this.content++;
    this.version++;
  }

  private put(stored: Stored, known?: Stored): void {
    if (known) this.drop(known);
    stored.entry = this.indexOf(stored.note);
    this.byPath.set(keyOf(stored.folder, stored.name), stored);
    const group = this.byName.get(stored.name.toLowerCase()) ?? [];
    group.push(stored);
    this.byName.set(stored.name.toLowerCase(), group);
    this.name(group);
    const title = stored.note.title.toLowerCase();
    this.byTitle.set(title, [...(this.byTitle.get(title) ?? []), stored]);
    if (stored.ownProject && stored.folder !== GLOBAL && !this.owners.has(stored.folder.toLowerCase())) this.owners.set(stored.folder.toLowerCase(), stored.note.project);
  }

  private drop(stored: Stored): void {
    const key = keyOf(stored.folder, stored.name);
    if (this.byPath.get(key) !== stored) return;
    this.byPath.delete(key);
    this.notes.delete(stored.note.id);
    const group = (this.byName.get(stored.name.toLowerCase()) ?? []).filter((one) => one !== stored);
    if (group.length) this.byName.set(stored.name.toLowerCase(), group);
    else this.byName.delete(stored.name.toLowerCase());
    this.name(group);
    const title = stored.note.title.toLowerCase();
    const titled = (this.byTitle.get(title) ?? []).filter((one) => one !== stored);
    if (titled.length) this.byTitle.set(title, titled);
    else this.byTitle.delete(title);
    for (const word of stored.entry.terms.keys()) {
      const left = (this.frequency.get(word) ?? 0) - 1;
      if (left > 0) this.frequency.set(word, left);
      else this.frequency.delete(word);
    }
    this.totalLength -= stored.entry.length;
  }

  /**
   * The ids of the notes of one name. A name in one folder is the id; when a second folder has a
   * file of the same name, each is named with its folder, so one project's note never stands in
   * for another's, whichever was there first.
   */
  private name(group: Stored[]): void {
    for (const one of group) if (this.notes.get(one.note.id) === one) this.notes.delete(one.note.id);
    for (const one of group) {
      one.note.id = group.length === 1 ? one.name : `${one.folder}/${one.name}`;
      this.notes.set(one.note.id, one);
    }
  }

  all(): Note[] {
    this.refresh();
    return [...this.notes.values()].map((one) => one.note);
  }

  /** Notes about a project and those that hold everywhere; with no project given, only the latter. */
  about(project: string): Note[] {
    return this.all().filter((note) => !note.project || (project !== "" && samePath(note.project, project)));
  }

  get(id: string): Note | undefined {
    this.refresh();
    return this.notes.get(id)?.note;
  }

  pathOf(id: string): string | undefined {
    return this.notes.get(id)?.path;
  }

  /**
   * The note a link or an agent means: its id, or its title in any case. A note of the same project
   * comes first, then one that holds everywhere; another project's only when nothing nearer has that name.
   */
  resolve(ref: string, project = ""): Note | undefined {
    this.refresh();
    const name = ref.trim().replace(/^\[\[|\]\]$/g, "").split(/[|#]/)[0]!.trim();
    if (!name) return undefined;
    const exact = this.notes.get(name);
    if (exact && name.includes("/")) return exact.note;
    const named = [...new Set([...(this.byName.get(name.toLowerCase()) ?? []), ...(this.byName.get(slug(name)) ?? [])])];
    const titled = this.byTitle.get(name.toLowerCase()) ?? [];
    const here = (one: Stored) => (project ? samePath(one.note.project, project) : !one.note.project);
    const everywhere = (one: Stored) => !one.note.project;
    return (named.find(here) ?? named.find(everywhere) ?? titled.find(here) ?? titled.find(everywhere) ?? named[0] ?? titled[0])?.note;
  }

  // ---- writing ----

  /** The folder a project's notes are in. Two projects whose folders have the same name get folders of their own. */
  private folderFor(project: string): string {
    if (!project) return GLOBAL;
    const taken = new Map<string, string>([...this.owners, ...Object.entries(this.ledger.folders)]);
    for (const [folder, owner] of taken) if (samePath(owner, project)) return this.folderName(folder);
    const base = slug(basename(project.replace(/[\\/]+$/, "")), 40) || "project";
    for (let n = 1; ; n++) {
      const name = n === 1 ? base : `${base}-${n}`;
      // A folder that is there already, made by hand say, is somebody else's.
      if (name !== GLOBAL && !taken.has(name) && !existsSync(join(this.dir, name))) return name;
    }
  }

  /** A folder as it is spelled on disk. */
  private folderName(lower: string): string {
    for (const one of this.byPath.values()) if (one.folder.toLowerCase() === lower) return one.folder;
    return lower;
  }

  /** A name no note has yet, in any folder, nor in the trash of its folder. */
  private freeName(wish: string, folder: string): boolean {
    return !this.byName.has(wish.toLowerCase()) && !existsSync(join(this.dir, ".trash", `${wish}.md`)) && !existsSync(join(this.dir, ".trash", folder, `${wish}.md`)) && !existsSync(join(this.dir, folder, `${wish}.md`));
  }

  private freeId(title: string, folder: string): string {
    const base = slug(title) || "note";
    // Names Windows keeps for its devices cannot be files.
    const safe = /^(?:con|prn|aux|nul|com\d|lpt\d)$/.test(base) ? `${base}-note` : base;
    for (let n = 1; ; n++) {
      const id = n === 1 ? safe : `${safe}-${n}`;
      if (this.freeName(id, folder)) return id;
    }
  }

  /** The given fields, cut to size and cleaned of anything that grants access. */
  private clean(input: NoteInput): Partial<Note> {
    const out: Partial<Note> = {};
    const list = (value: unknown, max: number) => (Array.isArray(value) ? [...new Set(value.map((item) => oneLine(String(item), 200)).filter(Boolean))].slice(0, max) : undefined);
    if (input.title !== undefined) out.title = redact(oneLine(String(input.title), MAX_TITLE));
    if (input.summary !== undefined) out.summary = redact(oneLine(String(input.summary), MAX_SUMMARY));
    if (input.body !== undefined) {
      const body = String(input.body).replace(/\r\n/g, "\n").trim();
      if (body.length > MAX_BODY) throw new MemoryError(`A note holds at most ${MAX_BODY} characters. Split it into several, one idea each, and link them.`);
      out.body = redact(body);
    }
    if (input.type !== undefined) {
      if (!isType(input.type)) throw new MemoryError(`Unknown type "${input.type}". Use one of: ${NOTE_TYPES.filter((type) => type !== "journal").join(", ")}.`);
      out.type = input.type;
    }
    const tags = list(input.tags, MAX_TAGS)?.map((tag) => slug(tag, 40)).filter(Boolean);
    if (tags) out.tags = [...new Set(tags)];
    // A note is about files inside its project: a path that leads out of it is not kept.
    const files = list(input.files, MAX_FILES)?.map((file) => file.replace(/\\/g, "/").replace(/^\.\//, "")).filter(insideProject);
    if (files) out.files = files;
    if (input.pinned !== undefined) out.pinned = input.pinned === true;
    if (input.outdated !== undefined) out.outdated = input.outdated === true;
    if (input.project !== undefined) out.project = String(input.project).trim();
    return out;
  }

  /** Makes a note. */
  create(input: NoteInput, by: string, source = "", stamps: { created?: number; updated?: number; id?: string } = {}): Note {
    this.refresh();
    if (this.notes.size >= MAX_NOTES) throw new MemoryError(`The memory is full (${MAX_NOTES} notes). Delete some that are no longer needed.`);
    const fields = this.clean(input);
    if (!fields.title) throw new MemoryError("Give the note a title.");
    if (!fields.body) throw new MemoryError("The note is empty.");
    const now = Date.now();
    const project = fields.project ?? "";
    const folder = this.folderFor(project);
    const name = stamps.id && slug(stamps.id) === stamps.id && this.freeName(stamps.id, folder) ? stamps.id : this.freeId(fields.title, folder);
    const note: Note = {
      id: name, title: fields.title, type: fields.type ?? "knowledge", project,
      summary: fields.summary || firstSentence(fields.body), tags: fields.tags ?? [], files: fields.files ?? [],
      pinned: fields.pinned ?? false, outdated: fields.outdated ?? false,
      created: stamps.created ?? now, updated: stamps.updated ?? now, by, markedBy: "", source, body: fields.body, signed: true,
    };
    this.write(note, [], undefined, name);
    return note;
  }

  /**
   * Changes a note; what is not given stays. The version before is kept. With `base`, the time of
   * the change the writer last saw: a note changed after that is not written over (MemoryConflict).
   */
  update(id: string, input: NoteInput, by: string, source?: string, base?: number): Note {
    this.refresh();
    let stored = this.notes.get(id);
    if (!stored) throw new MemoryError(`There is no note "${id}".`);
    // Changed on disk since it was last read: that is what is changed now.
    const key = keyOf(stored.folder, stored.name);
    if (this.reload(`${stored.folder}/${stored.name}.md`)) {
      this.touched();
      stored = this.byPath.get(key);
      if (!stored) throw new MemoryError(`There is no note "${id}".`);
    }
    if (base !== undefined && stored.note.updated !== base) throw new MemoryConflict(stored.note);
    const fields = this.clean(input);
    if (fields.title === "") throw new MemoryError("Give the note a title.");
    if (fields.body === "") throw new MemoryError("The note is empty. Delete it instead.");
    // A summary nobody wrote follows the text it was taken from.
    if (fields.body && !fields.summary && stored.note.summary === firstSentence(stored.note.body)) fields.summary = firstSentence(fields.body);
    const was = stored.note;
    const differs = (key: keyof Note) => key in fields && JSON.stringify(fields[key]) !== JSON.stringify(was[key]);
    const content = (["title", "type", "project", "summary", "tags", "files", "body"] as const).some(differs);
    const marked = differs("pinned") || differs("outdated");
    // Pinning a note, or marking it outdated, does not make its text the marker's: whoever wrote it
    // stays its writer, and the mark is kept apart. A header changed outside names nobody that can
    // be believed, its writer or its marker. Saving a note unchanged is the user taking it as theirs.
    // A note no longer vouched for that the user saves as it stands is vouched for again, as trust
    // does: its writer stays whoever the header names ("you" only where it was the user's).
    const vouching = !was.signed && !marked && by === "you";
    const believed = vouching ? this.believed(stored.folder, stored.name, was) : undefined;
    const writer = content || (!marked && by === "you" && was.signed) ? by : believed ? believed.by : was.signed ? was.by : "";
    const marker = marked ? by : believed ? believed.markedBy : was.signed ? was.markedBy ?? "" : "";
    const next: Note = { ...was, ...(believed ? { pinned: believed.pinned } : {}), ...fields, updated: Date.now(), by: writer, markedBy: marker, source: writer === by ? source ?? was.source : was.source, signed: true };
    const plain = (note: Note) => JSON.stringify({ ...note, updated: 0, by: "", markedBy: "", source: "", signed: true });
    // Nothing new: unless it was changed outside, and the user now says it is theirs as it stands.
    if (plain(next) === plain(stored.note) && (stored.note.signed || by !== "you")) return stored.note;
    // The journal grows with every task; its earlier versions would only repeat it.
    if (stored.note.type !== "journal") this.keepVersion(stored);
    this.write(next, stored.extra, stored);
    return next;
  }

  private write(note: Note, extra: string[], known?: Stored, wish = note.id): void {
    // Moved to another project, or new: into that project's folder. Otherwise it stays where it is.
    const stay = known && samePath(known.note.project, note.project);
    const folder = stay ? known.folder : this.folderFor(note.project);
    const name = known?.name ?? wish;
    const path = join(this.dir, folder, `${name}.md`);
    mkdirSync(join(path, ".."), { recursive: true });
    writeText(path, writeNote(note, extra));
    const now = statSync(path);
    const signature = this.mac(name, note);
    note.signed = signature !== undefined;
    if (signature) this.ledger.signed[keyOf(folder, name)] = signature;
    else delete this.ledger.signed[keyOf(folder, name)];
    if (note.project && folder !== GLOBAL) this.ledger.folders[folder.toLowerCase()] ??= note.project;
    this.noteUsers(folder, name, note);
    if (known && known.path !== path) {
      rmSync(known.path, { force: true });
      delete this.ledger.signed[keyOf(known.folder, known.name)];
      if (this.usersNotes.delete(keyOf(known.folder, known.name))) this.usersDirty = true;
      // Its earlier versions go with it to its new folder.
      const before = this.historyDir(known.folder, name);
      const after = this.historyDir(folder, name);
      if (existsSync(before) && !existsSync(after)) {
        try {
          mkdirSync(join(after, ".."), { recursive: true });
          renameSync(before, after);
        } catch {
          // still found where they were, under the folder it left
        }
      }
      this.drop(known);
    }
    this.put({ note, extra, path, folder, name, mtime: now.mtimeMs, size: now.size, ownProject: note.project !== "", entry: { terms: new Map(), length: 0, norm: 1 } }, this.byPath.get(keyOf(folder, name)));
    this.ledgerDirty = true;
    this.saveLedger();
    this.saveUsers();
    this.touched();
  }

  /** Many writes at once (an import): what is kept beside the notes is written once, at the end. */
  batch<T>(work: () => T): T {
    this.batching++;
    try {
      return work();
    } finally {
      if (--this.batching === 0) {
        this.saveLedger();
        this.saveUsers();
      }
    }
  }

  private saveLedger(): void {
    if (this.batching || !this.ledgerDirty || this.ledgerHeld || !existsSync(this.dir)) return;
    this.ledgerDirty = false;
    try {
      writeJson(join(this.dir, ".ledger.json"), this.ledger);
    } catch (err) {
      this.ledgerDirty = true;
      console.error(`the memory's signatures could not be saved: ${(err as Error).message}`);
    }
  }

  /** What makes a note the one Switchyard wrote: everything in it but its dates. Undefined when there is no key to sign with. */
  private mac(name: string, note: Note): string | undefined {
    if (!this.key) return undefined;
    const { title, type, project, summary, tags, files, pinned, outdated, by, markedBy, source, body } = note;
    // Who marked it is added only when somebody did, so notes signed before it was kept still hold.
    const fields = [name.toLowerCase(), title, type, project, summary, tags, files, pinned, outdated, by, source, body, ...(markedBy ? [markedBy] : [])];
    return createHmac("sha256", this.key).update(JSON.stringify(fields)).digest("hex").slice(0, 40);
  }

  // ---- earlier versions, and notes thrown away ----

  /**
   * Where a note's earlier versions are kept: by its folder and its name, as the note is one by
   * both. Two projects' notes of the same name never share their versions.
   */
  private historyDir(folder: string, name: string): string {
    return join(this.dir, ".history", folder, name);
  }

  /**
   * Versions kept before they were kept by folder lay in ".history/<name>". Moved to the note they
   * belong to: the one note of that name, or among notes of the same name the one whose project
   * the version names. A version no note can be told from stays where it is, shown to none.
   */
  private adoptOldVersions(stored: Stored): void {
    const old = join(this.dir, ".history", stored.name);
    let files: Dirent[];
    try {
      files = readdirSync(old, { withFileTypes: true }).filter((one) => one.isFile() && /^\d+\.md$/.test(one.name));
    } catch {
      return;
    }
    if (!files.length) return;
    const twins = this.byName.get(stored.name.toLowerCase()) ?? [stored];
    for (const file of files) {
      let owner: Stored | undefined = twins.length === 1 ? twins[0] : undefined;
      if (!owner) {
        try {
          const { note } = readNote(stored.name, readFileSync(join(old, file.name), "utf8"), 0);
          const matching = twins.filter((one) => note.project ? samePath(one.note.project, note.project) : !one.note.project);
          if (matching.length === 1) owner = matching[0];
        } catch {
          // unreadable: left where it is
        }
      }
      if (!owner) continue;
      const dir = this.historyDir(owner.folder, owner.name);
      try {
        mkdirSync(dir, { recursive: true });
        if (existsSync(join(dir, file.name))) rmSync(join(old, file.name), { force: true });
        else renameSync(join(old, file.name), join(dir, file.name));
      } catch {
        // tried again the next time
      }
    }
  }

  private keepVersion(stored: Stored): void {
    this.adoptOldVersions(stored);
    const dir = this.historyDir(stored.folder, stored.name);
    mkdirSync(dir, { recursive: true });
    writeText(join(dir, `${stored.note.updated}.md`), writeNote(stored.note, stored.extra));
    const files = readdirSync(dir).filter((name) => /^\d+\.md$/.test(name)).sort((a, b) => parseInt(a) - parseInt(b));
    for (const name of files.slice(0, Math.max(0, files.length - KEEP_VERSIONS))) rmSync(join(dir, name), { force: true });
  }

  /** A note's earlier versions, newest first. */
  versions(id: string): { version: string; at: number; by: string; title: string; summary: string; body: string }[] {
    const stored = this.notes.get(id);
    if (!stored) return [];
    this.adoptOldVersions(stored);
    const dir = this.historyDir(stored.folder, stored.name);
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((name) => /^\d+\.md$/.test(name)).sort((a, b) => parseInt(b) - parseInt(a)).flatMap((name) => {
      try {
        const { note } = readNote(stored.name, readFileSync(join(dir, name), "utf8"), parseInt(name));
        return [{ version: name.slice(0, -3), at: parseInt(name), by: note.by, title: note.title, summary: note.summary, body: note.body }];
      } catch {
        return [];
      }
    });
  }

  /** Puts an earlier version back. The one it replaces is kept like any other. */
  revert(id: string, version: string, by: string): Note {
    const found = this.versions(id).find((one) => one.version === version);
    if (!found) throw new MemoryError("That version is no longer kept.");
    return this.update(id, { title: found.title, summary: found.summary, body: found.body }, by);
  }

  /** Takes a note out. It can be brought back until its place in the trash is emptied by hand. */
  remove(id: string, by: string): Note {
    this.refresh();
    const stored = this.notes.get(id);
    if (!stored) throw new MemoryError(`There is no note "${id}".`);
    // In the trash by folder too: a note of the same name in another project never takes its place there.
    const trash = join(this.dir, ".trash", stored.folder);
    mkdirSync(trash, { recursive: true });
    // Its writer stays its writer; who threw it away is said beside it.
    writeText(join(trash, `${stored.name}.md`), writeNote({ ...stored.note, updated: Date.now() }, [...stored.extra.filter((line) => !/^removed-by:/.test(line)), `removed-by: ${JSON.stringify(by)}`]));
    rmSync(stored.path, { force: true });
    delete this.ledger.signed[keyOf(stored.folder, stored.name)];
    this.ledgerDirty = true;
    this.saveLedger();
    // The record of the user's notes no longer names its place: a file written there later, by
    // anyone, is not the user's (nor pinned by them) when the user trusts the notes again. Whether
    // it was theirs goes with it to the trash, in the record, so bringing it back believes it as before.
    const place = keyOf(stored.folder, stored.name);
    const trashed = trashKey(`${stored.folder}/${stored.name}`);
    const theirs = this.usersNotes.delete(place);
    if (theirs || this.usersNotes.has(trashed)) {
      if (theirs) this.usersNotes.add(trashed);
      else this.usersNotes.delete(trashed);
      this.usersDirty = true;
      this.saveUsers();
    }
    this.drop(stored);
    this.touched();
    return stored.note;
  }

  /**
   * What is in the trash. Its id is "<folder>/<name>"; a bare name is one thrown away before the
   * trash was kept by folder.
   */
  trash(): { id: string; title: string; type: NoteType; project: string; summary: string; by: string; at: number }[] {
    const dir = join(this.dir, ".trash");
    if (!existsSync(dir)) return [];
    const files: { id: string; name: string; path: string }[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".md")) files.push({ id: entry.name.slice(0, -3), name: entry.name.slice(0, -3), path: join(dir, entry.name) });
      else if (entry.isDirectory()) {
        for (const inner of readdirSync(join(dir, entry.name), { withFileTypes: true })) {
          if (inner.isFile() && inner.name.endsWith(".md")) files.push({ id: `${entry.name}/${inner.name.slice(0, -3)}`, name: inner.name.slice(0, -3), path: join(dir, entry.name, inner.name) });
        }
      }
    }
    return files.flatMap(({ id, name, path }) => {
      try {
        const text = readFileSync(path, "utf8");
        const { note } = readNote(name, text, statSync(path).mtimeMs);
        // Who threw it away; a note thrown away before that was kept apart names them as its writer.
        const removedBy = parseHeader(text).header.get("removed-by")?.value;
        return [{ id, title: note.title, type: note.type, project: note.project, summary: note.summary, by: typeof removedBy === "string" && removedBy ? removedBy : note.by, at: note.updated }];
      } catch {
        return [];
      }
    }).sort((a, b) => b.at - a.at);
  }

  /**
   * Brings a note back from the trash. The trash is a folder anything may write to, so the note
   * keeps the writer its file names ("you" only where Switchyard's record says it was the user's),
   * and comes back neither pinned nor marked: a pin is the user's to give again.
   */
  restore(id: string): Note {
    this.refresh();
    // The id comes from outside; only one that is in the trash's own list is opened.
    if (!this.trash().some((one) => one.id === id)) throw new MemoryError("That note is not in the trash.");
    const parts = id.split("/");
    const name = parts.at(-1)!;
    const from = join(this.dir, ".trash", ...parts.slice(0, -1), `${name}.md`);
    const { note, extra } = readNote(name, readFileSync(from, "utf8"), Date.now());
    const folder = this.folderFor(note.project);
    if (this.byPath.has(keyOf(folder, name)) || existsSync(join(this.dir, folder, `${name}.md`))) throw new MemoryError("There is a note with that name again.");
    // The record said it was the user's when it was thrown away (remove): it is believed so again.
    if (this.usersNotes.delete(trashKey(id))) {
      this.usersNotes.add(keyOf(folder, name));
      this.usersDirty = true;
    }
    note.by = this.believed(folder, name, note).by;
    note.markedBy = "";
    note.pinned = false;
    this.write(note, extra.filter((line) => !/^removed-by:/.test(line)), undefined, name);
    rmSync(from, { force: true });
    return note;
  }

  // ---- how often notes are read ----

  read(ids: string[]): void {
    for (const id of ids) this.usage[id] = { reads: (this.usage[id]?.reads ?? 0) + 1, lastRead: Date.now() };
    if (this.usageTimer) return;
    this.usageTimer = setTimeout(() => this.saveUsage(), 2000);
    this.usageTimer.unref?.();
  }

  usageOf(id: string): Usage {
    return this.usage[id] ?? { reads: 0 };
  }

  saveUsage(): void {
    clearTimeout(this.usageTimer);
    this.usageTimer = undefined;
    if (!existsSync(this.dir)) return;
    try {
      writeJson(join(this.dir, ".usage.json"), Object.fromEntries(Object.entries(this.usage).filter(([id]) => this.notes.has(id))));
    } catch {
      // only a count; the notes themselves are safe
    }
  }

  /** Stops hearing the folder. */
  close(): void {
    this.watcher?.close();
    this.watcher = undefined;
    clearTimeout(this.suspectTimer);
    this.saveUsage();
    this.saveUsers();
  }

  // ---- finding ----

  /** One note's words and what they weigh, worked out once each time the note changes. */
  private indexOf(note: Note): Indexed {
    const terms = new Map<string, number>();
    let length = 0;
    const add = (text: string, weight: number) => {
      for (const word of words(text)) {
        terms.set(word, (terms.get(word) ?? 0) + weight);
        length += weight;
      }
    };
    add(note.title, WEIGHT.title);
    add(note.tags.join(" "), WEIGHT.tags);
    add(note.summary, WEIGHT.summary);
    add(note.files.join(" "), WEIGHT.files);
    add(note.body, WEIGHT.body);
    for (const word of terms.keys()) this.frequency.set(word, (this.frequency.get(word) ?? 0) + 1);
    this.totalLength += length;
    return { terms, length, norm: 1 };
  }

  private get averageLength(): number {
    return this.totalLength / Math.max(1, this.byPath.size) || 1;
  }

  /** The lengths of the notes' vectors move as words become more or less common; worked out again when asked after a change. */
  private norms(): void {
    if (this.normAt === this.content) return;
    this.normAt = this.content;
    for (const { entry } of this.byPath.values()) {
      let sum = 0;
      for (const [word, count] of entry.terms) sum += (this.weight(word) * Math.log1p(count)) ** 2;
      entry.norm = Math.sqrt(sum) || 1;
    }
  }

  /** How telling a word is: high when few notes have it. */
  private rarity(word: string): number {
    const seen = this.frequency.get(word) ?? 0;
    return Math.log(1 + (this.byPath.size - seen + 0.5) / (seen + 0.5));
  }

  /**
   * The same for comparing two notes, where a word both have must count even if there are no other
   * notes to make it rare: in a new memory the first two notes may already say the same.
   */
  private weight(word: string): number {
    return 1 + Math.log((this.byPath.size + 1) / ((this.frequency.get(word) ?? 0) + 1));
  }

  /**
   * The notes that fit a text best (BM25), best first. `among` limits it to some notes. A note that
   * is outdated, or is only a journal, has to fit much better to be shown.
   */
  search(query: string, among: Note[] = this.all(), limit = 10): Hit[] {
    this.refresh();
    const wanted = [...new Set(words(query))];
    if (!wanted.length) return [];
    const hits: Hit[] = [];
    // Only for a short question: a whole task's text has words enough, and trying each as a beginning takes long.
    const open = wanted.length <= 8;
    const average = this.averageLength;
    // The longer words that begin with a word, of all the notes' words: found once, not in each note.
    const forms = new Map<string, string[]>();
    const longer = (word: string) => {
      let found = forms.get(word);
      if (!found) forms.set(word, (found = [...this.frequency.keys()].filter((term) => term !== word && term.startsWith(word))));
      return found;
    };
    for (const note of among) {
      const entry = this.notes.get(note.id)?.entry;
      if (!entry) continue;
      let score = 0;
      let matched = 0;
      for (const word of wanted) {
        let count = entry.terms.get(word) ?? 0;
        // A word still being typed, or a longer form of one, finds the words that begin with it.
        if (!count && open && word.length >= 3) {
          const forms = longer(word);
          if (forms.length < entry.terms.size) for (const term of forms) count = Math.max(count, (entry.terms.get(term) ?? 0) * 0.6);
          else for (const [term, n] of entry.terms) if (term.startsWith(word)) count = Math.max(count, n * 0.6);
        }
        if (!count) continue;
        matched++;
        score += this.rarity(word) * ((count * 2.2) / (count + 1.2 * (0.25 + 0.75 * (entry.length / average))));
      }
      if (!score) continue;
      if (note.outdated) score *= 0.35;
      if (note.type === "journal") score *= 0.4;
      // Pinned counts only where the user pinned it (see Note.signed).
      if (pinnedByUser(note)) score *= 1.1;
      score *= 1 + Math.min(0.15, Math.log1p(this.usageOf(note.id).reads) * 0.03);
      hits.push({ note, score, matched, snippet: "" });
    }
    const best = hits.sort((a, b) => b.score - a.score || b.note.updated - a.note.updated).slice(0, limit);
    for (const hit of best) hit.snippet = bestLine(hit.note, wanted);
    return best;
  }

  /** How alike two notes are, 0 to 1, by the words they share and how telling those are. */
  private likeness(a: Indexed, b: Indexed): number {
    const [small, large] = a.terms.size < b.terms.size ? [a, b] : [b, a];
    let dot = 0;
    for (const [word, count] of small.terms) {
      const other = large.terms.get(word);
      if (other) dot += this.weight(word) ** 2 * Math.log1p(count) * Math.log1p(other);
    }
    return dot / (a.norm * b.norm);
  }

  /** Notes that say much the same as this text would: what a second note about the same thing is caught by. */
  similar(title: string, text: string, among: Note[]): { note: Note; score: number }[] {
    this.refresh();
    this.norms();
    const terms = new Map<string, number>();
    for (const word of words(title)) terms.set(word, (terms.get(word) ?? 0) + WEIGHT.title);
    for (const word of words(text)) terms.set(word, (terms.get(word) ?? 0) + 1);
    let sum = 0;
    for (const [word, count] of terms) sum += (this.weight(word) * Math.log1p(count)) ** 2;
    const probe: Indexed = { terms, length: 0, norm: Math.sqrt(sum) || 1 };
    return among.flatMap((note) => {
      const entry = this.notes.get(note.id)?.entry;
      return entry && note.type !== "journal" ? [{ note, score: this.likeness(probe, entry) }] : [];
    }).sort((a, b) => b.score - a.score);
  }

  /**
   * Pairs of notes that are about the same things though neither links to the other: at most two
   * per note. Comparing every note with every other takes long in a large memory, so it is worked
   * out in the background, a little at a time, and what was worked out last is given meanwhile;
   * `version` goes up when a newer answer is ready.
   */
  related(): { from: string; to: string; score: number }[] {
    this.refresh();
    if (this.relatedCache.at !== this.content && !this.relatedJob) {
      this.relatedJob = this.workOutRelated().finally(() => (this.relatedJob = undefined));
    }
    return this.relatedCache.pairs;
  }

  /** The pairs as of now, once they are worked out. */
  async relatedNow(): Promise<{ from: string; to: string; score: number }[]> {
    for (let i = 0; i < 5 && this.relatedCache.at !== this.content; i++) {
      this.related();
      await this.relatedJob;
    }
    return this.relatedCache.pairs;
  }

  private async workOutRelated(): Promise<void> {
    await new Promise((resolve) => setImmediate(resolve));
    const at = this.content;
    const linked = new Set(this.links().edges.map(({ from, to }) => [from, to].sort().join("|")));
    const notes = [...this.notes.values()].filter((one) => one.note.type !== "journal");
    // Each note as a list of its words' weights; each word with the notes that have it, in order.
    const ids = new Map<string, number>();
    const weights = new Map<string, number>();
    const vectors: { terms: number[]; values: number[]; norm: number }[] = [];
    let slice = performance.now();
    const pause = async () => {
      if (performance.now() - slice < SLICE_MS) return;
      await new Promise((resolve) => setImmediate(resolve));
      slice = performance.now();
    };
    for (const one of notes) {
      const terms: number[] = [];
      const values: number[] = [];
      let sum = 0;
      for (const [word, count] of one.entry.terms) {
        let id = ids.get(word);
        if (id === undefined) {
          ids.set(word, (id = ids.size));
          // As things are when the work starts: later changes are worked out the next time.
          weights.set(word, this.weight(word));
        }
        const value = weights.get(word)! * Math.log1p(count);
        terms.push(id);
        values.push(value);
        sum += value * value;
      }
      vectors.push({ terms, values, norm: Math.sqrt(sum) || 1 });
      await pause();
    }
    // In flat lists: with thousands of notes this is where the time goes.
    const counts = new Int32Array(ids.size + 1);
    for (const vector of vectors) for (const term of vector.terms) counts[term + 1]!++;
    for (let t = 0; t < ids.size; t++) counts[t + 1]! += counts[t]!;
    const starts = counts.slice();
    const holders = new Int32Array(counts[ids.size]!);
    const shares = new Float64Array(counts[ids.size]!);
    vectors.forEach((vector, index) => vector.terms.forEach((term, k) => {
      const at = starts[term]!++;
      holders[at] = index;
      shares[at] = vector.values[k]!;
    }));
    // Across projects a likeness is mostly shared vocabulary; and one client's notes are not another's.
    const project = notes.map((one) => (one.note.project ? fold(one.note.project) : ""));
    const best = new Map<number, { to: number; score: number }[]>();
    const keep = (from: number, to: number, score: number) => {
      const list = best.get(from) ?? [];
      if (list.length === 2 && list[1]!.score >= score) return;
      list.push({ to, score });
      list.sort((x, y) => y.score - x.score);
      if (list.length > 2) list.pop();
      best.set(from, list);
    };
    const dots = new Float64Array(notes.length);
    for (let i = 0; i < notes.length; i++) {
      const touched: number[] = [];
      const { terms, values } = vectors[i]!;
      for (let k = 0; k < terms.length; k++) {
        const term = terms[k]!;
        const value = values[k]!;
        // Later notes only: each pair is worked out once. The list is in order, so it is read from its end.
        for (let p = counts[term + 1]! - 1, first = counts[term]!; p >= first; p--) {
          const j = holders[p]!;
          if (j <= i) break;
          if (dots[j] === 0) touched.push(j);
          dots[j] = dots[j]! + value * shares[p]!;
        }
      }
      for (const j of touched) {
        const score = dots[j]! / (vectors[i]!.norm * vectors[j]!.norm);
        dots[j] = 0;
        if (score < RELATED || (project[i] && project[j] && project[i] !== project[j])) continue;
        const [a, b] = [notes[i]!.note.id, notes[j]!.note.id];
        if (linked.has([a, b].sort().join("|"))) continue;
        keep(i, j, score);
        keep(j, i, score);
      }
      await pause();
    }
    const seen = new Set<string>();
    const pairs: { from: string; to: string; score: number }[] = [];
    for (const [from, list] of best) {
      for (const { to, score } of list) {
        const [a, b] = [notes[from]!.note.id, notes[to]!.note.id];
        const key = [a, b].sort().join("|");
        if (seen.has(key)) continue;
        seen.add(key);
        pairs.push({ from: a, to: b, score: Math.round(score * 100) / 100 });
      }
    }
    // Ids may have moved meanwhile (a note removed): pairs of notes no longer there are left out.
    this.relatedCache = { at, pairs: pairs.filter((pair) => this.notes.has(pair.from) && this.notes.has(pair.to)) };
    this.version++;
  }

  // ---- links ----

  /** Which notes link where. A link to a note nobody has written is listed under `missing`, by the name it uses. */
  links(): { edges: { from: string; to: string }[]; missing: { from: string; name: string }[] } {
    this.refresh();
    if (this.linkCache.at === this.content) return { edges: this.linkCache.edges, missing: this.linkCache.missing };
    const edges: { from: string; to: string }[] = [];
    const missing: { from: string; name: string }[] = [];
    const seen = new Set<string>();
    for (const one of this.notes.values()) {
      const { note } = one;
      for (const ref of (one.refs ??= linksIn(note.body))) {
        const target = this.resolve(ref, note.project);
        if (!target) missing.push({ from: note.id, name: ref });
        else if (target.id !== note.id && !seen.has(`${note.id}|${target.id}`)) {
          seen.add(`${note.id}|${target.id}`);
          edges.push({ from: note.id, to: target.id });
        }
      }
    }
    this.linkCache = { at: this.content, edges, missing };
    return { edges, missing };
  }

  /** The notes that link to this one. */
  backlinks(id: string): Note[] {
    return this.links().edges.filter((edge) => edge.to === id).flatMap((edge) => this.notes.get(edge.from)?.note ?? []);
  }

  /**
   * How a note's files are now: gone, or changed after the note was. A changed file does not make a
   * note wrong, but it says what to check before relying on it. Only files inside the note's project
   * are looked at: a note does not tell whether a file elsewhere exists.
   */
  fileStates(note: Note): { path: string; state: "ok" | "changed" | "missing" }[] {
    // A note's header is text anyone may have written: a project on another computer is not looked at (localPath).
    const root = note.project && isAbsolute(note.project) && localPath(note.project) && existsSync(note.project) ? resolve(note.project) : "";
    return note.files.map((path) => {
      const full = root ? resolve(root, path) : "";
      const inside = full !== "" && insideProject(path) && !relative(root, full).startsWith("..") && !isAbsolute(relative(root, full));
      if (!inside) return { path, state: "ok" as const };
      try {
        const now = statSync(full);
        return { path, state: now.isFile() && now.mtimeMs > note.updated + 60_000 ? "changed" as const : "ok" as const };
      } catch {
        return { path, state: "missing" as const };
      }
    });
  }
}

/** A file named relative to its project that stays inside it: no "..", no drive or root of its own. */
function insideProject(path: string): boolean {
  return path !== "" && !isAbsolute(path) && !/^[a-zA-Z]:/.test(path) && !path.split(/[\\/]/).includes("..");
}

/** The key file as it is: the key, or why there is none. */
function readKey(path: string): Buffer | "missing" | "damaged" | "unreadable" {
  try {
    const kept = readFileSync(path, "utf8").trim();
    return /^[0-9a-f]{64}$/.test(kept) ? Buffer.from(kept, "hex") : "damaged";
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable";
  }
}

/**
 * The key notes are signed with: made once, kept in Switchyard's folder, never in the notes' own.
 * A new key vouches for no note signed before, so a lost or damaged key leaves every note unknown
 * until the user saves it. Undefined when no key can be kept: a key that lives only for this run
 * would sign notes no later run can check.
 */
export function memoryKey(path: string): Buffer | undefined {
  const kept = readKey(path);
  if (Buffer.isBuffer(kept)) return kept;
  // A key that is there but cannot be read now (locked, say) is not replaced: it may be readable again.
  if (kept === "unreadable") {
    console.error("the memory's key could not be read; no note is signed until Switchyard starts again");
    return undefined;
  }
  const fresh = randomBytes(32).toString("hex");
  try {
    mkdirSync(join(path, ".."), { recursive: true });
    // A damaged key is replaced; a missing one is made only if no other process made it meanwhile.
    writeFileSync(path, fresh, { flag: kept === "damaged" ? "w" : "wx", mode: 0o600 });
    if (kept === "damaged") console.error("the memory's key was damaged and was replaced; no note is taken as the user's until it is saved in the app");
    return Buffer.from(fresh, "hex");
  } catch {
    // Another process made it just now: that one counts.
    const again = readKey(path);
    if (Buffer.isBuffer(again)) return again;
    console.error("the memory's key could not be kept; no note is signed until Switchyard starts again");
    return undefined;
  }
}


/** What a note says in one sentence, when its writer gave no summary. */
export function firstSentence(body: string): string {
  const plain = (text: string) => text.split("\n")
    .map((one) => one.replace(/^(?:[#>*\-\s]+|\d+[.)]\s+)/, "").replace(/\*\*|`+\w*$|`/g, "").replace(/\[\[(?:[^[\]\n|]*\|)?([^[\]\n]+)\]\]/g, "$1").trim()).find((one) => /[\p{L}\p{N}]/u.test(one));
  // Prose says more than a command does; a note that is only code is summed up by its first line.
  const line = plain(body.replace(/```[\s\S]*?(?:```|$)/g, "")) ?? plain(body.replace(/^```.*$/gm, "")) ?? "";
  return oneLine(line.match(/^(.{20,}?[.!?])(?:\s|$)/)?.[1] ?? line, 200);
}

/** The line of a note that holds most of the wanted words. */
function bestLine(note: Note, wanted: string[]): string {
  let best = "";
  let most = 0;
  for (const line of note.body.split("\n")) {
    const text = line.trim();
    if (text.length < 3 || text.startsWith("```")) continue;
    const have = new Set(words(text));
    const count = wanted.filter((word) => have.has(word)).length;
    if (count > most) [best, most] = [text, count];
  }
  return oneLine(best.replace(/^[#>*\-\s]+/, ""), 220);
}
