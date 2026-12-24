// The memory bank: notes that agents write for the agents after them.
//
// A note is one Markdown file with a short header (type, project, summary, tags, the files it is
// about) and a body whose [[links]] point at other notes. The files are the truth and live in
// ~/.switchyard/memory, one folder per project and one ("global") for what holds everywhere, so
// the folder can be opened in Obsidian or any editor, and what is changed there is picked up here.
//
// This file keeps the notes: reading and writing them, finding them, how they link, their earlier
// versions. What agents are told, and the tools they use, is in src/memoryagent.ts.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { canonical } from "./gitops";
import { basename, join } from "node:path";
import { HOME } from "./config";
import { redact } from "./reportkit";
import { readJson, writeJson, writeText } from "./store";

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
  /** Given to every agent in full. Only the user pins. */
  pinned: boolean;
  /** No longer true; kept because it explains something. */
  outdated: boolean;
  created: number;
  updated: number;
  /** Who changed it last: "you", an agent ("claude"), or "switchyard". */
  by: string;
  /** Where it came from: "task:<id>", "claude:<session>", or an imported file's path. */
  source: string;
  body: string;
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

interface Stored {
  note: Note;
  path: string;
  mtime: number;
  size: number;
  /** Header lines Switchyard does not know (an Obsidian plugin's, say), kept as they are. */
  extra: string[];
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
    const parts = raw.split(/_+|(?<=[\p{Ll}\p{N}])(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})/u).filter(Boolean);
    const all = parts.length > 1 ? [raw.replace(/_/g, ""), ...parts] : parts;
    for (const part of all) {
      const word = part.toLowerCase();
      if (word.length < 2 || STOP.has(word)) continue;
      out.push(stem(word));
    }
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

const KNOWN = new Set(["title", "type", "project", "summary", "tags", "files", "pinned", "outdated", "created", "updated", "by", "source"]);
export const isType = (value: unknown): value is NoteType => NOTE_TYPES.includes(value as NoteType);
const time = (value: unknown, fallback: number) => {
  const at = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? at : fallback;
};

function readNote(id: string, text: string, mtime: number): { note: Note; extra: string[] } {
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
  return {
    note: {
      id,
      title: oneLine(one("title") || heading || id.replace(/-/g, " "), MAX_TITLE),
      type: isType(type) ? type : "knowledge",
      project: one("project"),
      summary: oneLine(one("summary"), MAX_SUMMARY),
      tags: many("tags").slice(0, MAX_TAGS),
      files: many("files").slice(0, MAX_FILES),
      pinned: one("pinned") === "true",
      outdated: one("outdated") === "true",
      created: time(one("created"), mtime),
      updated: time(one("updated"), mtime),
      by: one("by") || "you",
      source: one("source"),
      body,
    },
    extra: [...header.entries()].filter(([key]) => !KNOWN.has(key)).flatMap(([, entry]) => entry.lines),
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
    note.source ? `source: ${str(note.source)}` : "",
    ...extra,
  ].filter(Boolean);
  return `---\n${lines.join("\n")}\n---\n\n${note.body.trim()}\n`;
}

// ---------------- the store ----------------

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
  /** For likeness: each term's weight, and the length of that vector. */
  norm: number;
}

export class MemoryStore {
  private notes = new Map<string, Stored>();
  private scannedAt = 0;
  private index = new Map<string, Indexed>();
  private frequency = new Map<string, number>();
  private averageLength = 1;
  private indexedVersion = -1;
  /** Counts changes, so anything worked out from the notes knows when to work it out again. */
  version = Date.now() % 1_000_000_000;
  private usage: Record<string, Usage>;
  private usageTimer?: ReturnType<typeof setTimeout>;
  private relatedCache = { version: -1, pairs: [] as { from: string; to: string; score: number }[] };

  constructor(readonly dir = VAULT) {
    this.usage = readJson<Record<string, Usage>>(join(dir, ".usage.json"), {});
  }

  // ---- reading the folder ----

  /** Looks at the folder again when the last look is old enough: notes may be edited in any editor. */
  refresh(force = false): void {
    if (!force && Date.now() - this.scannedAt < RESCAN_MS) return;
    this.scannedAt = Date.now();
    if (!existsSync(this.dir)) {
      if (this.notes.size) this.changed(() => this.notes.clear());
      return;
    }
    const seen = new Set<string>();
    let changes = false;
    for (const folder of readdirSync(this.dir, { withFileTypes: true })) {
      // .trash, .history and an editor's own folders (.obsidian) hold no notes.
      if (!folder.isDirectory() || folder.name.startsWith(".")) continue;
      const loaded: Stored[] = [];
      for (const file of readdirSync(join(this.dir, folder.name), { withFileTypes: true })) {
        if (!file.isFile() || !/\.md$/i.test(file.name)) continue;
        const path = join(this.dir, folder.name, file.name);
        const id = file.name.replace(/\.md$/i, "");
        try {
          const stat = statSync(path);
          const known = this.notes.get(id);
          // The same name in two folders: the one already known keeps it, the other is not listed.
          if (seen.has(id) || (known && known.path !== path && existsSync(known.path))) continue;
          seen.add(id);
          if (known && known.path === path && known.mtime === stat.mtimeMs && known.size === stat.size) continue;
          const stored: Stored = { ...readNote(id, readFileSync(path, "utf8"), stat.mtimeMs), path, mtime: stat.mtimeMs, size: stat.size };
          // Changed in an editor: its header still names the last change made here.
          if (known && known.note.body !== stored.note.body && stored.note.updated === known.note.updated) stored.note.updated = Math.round(stat.mtimeMs);
          this.notes.set(id, stored);
          loaded.push(stored);
          changes = true;
        } catch {
          // being written or removed right now; the next look gets it
        }
      }
      // A note made by hand has no project in its header: it belongs with the others in its folder.
      if (folder.name !== GLOBAL) {
        const orphans = loaded.filter((one) => !one.note.project);
        const project = orphans.length ? [...this.notes.values()].find((one) => one.note.project && basename(join(one.path, "..")) === folder.name)?.note.project : undefined;
        if (project) for (const one of orphans) one.note.project = project;
      }
    }
    for (const [id, one] of [...this.notes]) {
      if (seen.has(id) || existsSync(one.path)) continue;
      this.notes.delete(id);
      changes = true;
    }
    if (changes) this.version++;
  }

  private changed(work: () => void): void {
    work();
    this.version++;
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

  /** The note a link or an agent means: its id, or its title in any case. A note of the same project is preferred. */
  resolve(ref: string, project = ""): Note | undefined {
    this.refresh();
    const name = ref.trim().replace(/^\[\[|\]\]$/g, "").split(/[|#]/)[0]!.trim();
    const direct = this.notes.get(name) ?? this.notes.get(slug(name));
    if (direct) return direct.note;
    const wanted = name.toLowerCase();
    const titled = [...this.notes.values()].map((one) => one.note).filter((note) => note.title.toLowerCase() === wanted);
    return titled.find((note) => samePath(note.project, project)) ?? titled.find((note) => !note.project) ?? titled[0];
  }

  // ---- writing ----

  /** The folder a project's notes are in. Two projects whose folders have the same name get folders of their own. */
  private folderFor(project: string): string {
    if (!project) return GLOBAL;
    const taken = new Map<string, string>();
    for (const one of this.notes.values()) if (one.note.project) taken.set(basename(join(one.path, "..")), one.note.project);
    for (const [folder, owner] of taken) if (samePath(owner, project)) return folder;
    const base = slug(basename(project.replace(/[\\/]+$/, "")), 40) || "project";
    for (let n = 1; ; n++) {
      const name = n === 1 ? base : `${base}-${n}`;
      if (name !== GLOBAL && !taken.has(name)) return name;
    }
  }

  private freeId(title: string): string {
    const base = slug(title) || "note";
    // Names Windows keeps for its devices cannot be files.
    const safe = /^(?:con|prn|aux|nul|com\d|lpt\d)$/.test(base) ? `${base}-note` : base;
    for (let n = 1; ; n++) {
      const id = n === 1 ? safe : `${safe}-${n}`;
      if (!this.notes.has(id) && !existsSync(join(this.dir, ".trash", `${id}.md`))) return id;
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
    const files = list(input.files, MAX_FILES)?.map((file) => file.replace(/\\/g, "/").replace(/^\.\//, ""));
    if (files) out.files = files;
    if (input.pinned !== undefined) out.pinned = input.pinned === true;
    if (input.outdated !== undefined) out.outdated = input.outdated === true;
    if (input.project !== undefined) out.project = String(input.project).trim();
    return out;
  }

  /** Makes a note. */
  create(input: NoteInput, by: string, source = "", stamps: { created?: number; updated?: number; id?: string } = {}): Note {
    this.refresh(true);
    if (this.notes.size >= MAX_NOTES) throw new MemoryError(`The memory is full (${MAX_NOTES} notes). Delete some that are no longer needed.`);
    const fields = this.clean(input);
    if (!fields.title) throw new MemoryError("Give the note a title.");
    if (!fields.body) throw new MemoryError("The note is empty.");
    const now = Date.now();
    const id = stamps.id && !this.notes.has(stamps.id) ? stamps.id : this.freeId(fields.title);
    const note: Note = {
      id, title: fields.title, type: fields.type ?? "knowledge", project: fields.project ?? "",
      summary: fields.summary || firstSentence(fields.body), tags: fields.tags ?? [], files: fields.files ?? [],
      pinned: fields.pinned ?? false, outdated: fields.outdated ?? false,
      created: stamps.created ?? now, updated: stamps.updated ?? now, by, source, body: fields.body,
    };
    this.write(note, []);
    return note;
  }

  /** Changes a note; what is not given stays. The version before is kept. */
  update(id: string, input: NoteInput, by: string, source?: string): Note {
    this.refresh(true);
    const stored = this.notes.get(id);
    if (!stored) throw new MemoryError(`There is no note "${id}".`);
    const fields = this.clean(input);
    if (fields.title === "") throw new MemoryError("Give the note a title.");
    if (fields.body === "") throw new MemoryError("The note is empty. Delete it instead.");
    // A summary nobody wrote follows the text it was taken from.
    if (fields.body && !fields.summary && stored.note.summary === firstSentence(stored.note.body)) fields.summary = firstSentence(fields.body);
    const next: Note = { ...stored.note, ...fields, updated: Date.now(), by, source: source ?? stored.note.source };
    const same = JSON.stringify({ ...next, updated: 0, by: "", source: "" }) === JSON.stringify({ ...stored.note, updated: 0, by: "", source: "" });
    if (same) return stored.note;
    // The journal grows with every task; its earlier versions would only repeat it.
    if (stored.note.type !== "journal") this.keepVersion(stored);
    const old = stored.path;
    this.write(next, stored.extra);
    if (this.notes.get(id)!.path !== old) rmSync(old, { force: true });
    return next;
  }

  private write(note: Note, extra: string[]): void {
    const known = this.notes.get(note.id);
    // Moved to another project, or new: into that project's folder. Otherwise it stays where it is.
    const stay = known && samePath(known.note.project, note.project);
    const path = stay ? known.path : join(this.dir, this.folderFor(note.project), `${note.id}.md`);
    mkdirSync(join(path, ".."), { recursive: true });
    writeText(path, writeNote(note, extra));
    const stat = statSync(path);
    this.changed(() => this.notes.set(note.id, { note, path, extra, mtime: stat.mtimeMs, size: stat.size }));
  }

  // ---- earlier versions, and notes thrown away ----

  private keepVersion(stored: Stored): void {
    const dir = join(this.dir, ".history", stored.note.id);
    mkdirSync(dir, { recursive: true });
    writeText(join(dir, `${stored.note.updated}.md`), writeNote(stored.note, stored.extra));
    const files = readdirSync(dir).filter((name) => /^\d+\.md$/.test(name)).sort((a, b) => parseInt(a) - parseInt(b));
    for (const name of files.slice(0, Math.max(0, files.length - KEEP_VERSIONS))) rmSync(join(dir, name), { force: true });
  }

  /** A note's earlier versions, newest first. */
  versions(id: string): { version: string; at: number; by: string; title: string; summary: string; body: string }[] {
    if (!this.notes.has(id)) return [];
    const dir = join(this.dir, ".history", id);
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((name) => /^\d+\.md$/.test(name)).sort((a, b) => parseInt(b) - parseInt(a)).flatMap((name) => {
      try {
        const { note } = readNote(id, readFileSync(join(dir, name), "utf8"), parseInt(name));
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
    this.refresh(true);
    const stored = this.notes.get(id);
    if (!stored) throw new MemoryError(`There is no note "${id}".`);
    const trash = join(this.dir, ".trash");
    mkdirSync(trash, { recursive: true });
    writeText(join(trash, `${id}.md`), writeNote({ ...stored.note, by, updated: Date.now() }, stored.extra));
    rmSync(stored.path, { force: true });
    this.changed(() => this.notes.delete(id));
    return stored.note;
  }

  trash(): { id: string; title: string; type: NoteType; project: string; summary: string; by: string; at: number }[] {
    const dir = join(this.dir, ".trash");
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((name) => name.endsWith(".md")).flatMap((name) => {
      try {
        const { note } = readNote(name.slice(0, -3), readFileSync(join(dir, name), "utf8"), statSync(join(dir, name)).mtimeMs);
        return [{ id: note.id, title: note.title, type: note.type, project: note.project, summary: note.summary, by: note.by, at: note.updated }];
      } catch {
        return [];
      }
    }).sort((a, b) => b.at - a.at);
  }

  restore(id: string): Note {
    this.refresh(true);
    // The name comes from outside; only one that is in the trash's own list is opened.
    if (!this.trash().some((one) => one.id === id)) throw new MemoryError("That note is not in the trash.");
    if (this.notes.has(id)) throw new MemoryError("There is a note with that name again.");
    const from = join(this.dir, ".trash", `${id}.md`);
    const { note, extra } = readNote(id, readFileSync(from, "utf8"), Date.now());
    this.write(note, extra);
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

  // ---- finding ----

  private reindex(): void {
    this.refresh();
    if (this.indexedVersion === this.version) return;
    this.indexedVersion = this.version;
    this.index.clear();
    this.frequency.clear();
    let total = 0;
    for (const { note } of this.notes.values()) {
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
      this.index.set(note.id, { terms, length, norm: 0 });
      total += length;
    }
    this.averageLength = total / Math.max(1, this.index.size) || 1;
    for (const entry of this.index.values()) {
      let sum = 0;
      for (const [word, count] of entry.terms) sum += (this.weight(word) * Math.log1p(count)) ** 2;
      entry.norm = Math.sqrt(sum) || 1;
    }
  }

  /** How telling a word is: high when few notes have it. */
  private rarity(word: string): number {
    const seen = this.frequency.get(word) ?? 0;
    return Math.log(1 + (this.index.size - seen + 0.5) / (seen + 0.5));
  }

  /**
   * The same for comparing two notes, where a word both have must count even if there are no other
   * notes to make it rare: in a new memory the first two notes may already say the same.
   */
  private weight(word: string): number {
    return 1 + Math.log((this.index.size + 1) / ((this.frequency.get(word) ?? 0) + 1));
  }

  /**
   * The notes that fit a text best (BM25), best first. `among` limits it to some notes. A note that
   * is outdated, or is only a journal, has to fit much better to be shown.
   */
  search(query: string, among: Note[] = this.all(), limit = 10): Hit[] {
    this.reindex();
    const wanted = [...new Set(words(query))];
    if (!wanted.length) return [];
    const hits: Hit[] = [];
    // Only for a short question: a whole task's text has words enough, and trying each as a beginning takes long.
    const open = wanted.length <= 8;
    for (const note of among) {
      const entry = this.index.get(note.id);
      if (!entry) continue;
      let score = 0;
      let matched = 0;
      for (const word of wanted) {
        let count = entry.terms.get(word) ?? 0;
        // A word still being typed, or a longer form of one, finds the words that begin with it.
        if (!count && open && word.length >= 3) for (const [term, n] of entry.terms) if (term.startsWith(word)) count = Math.max(count, n * 0.6);
        if (!count) continue;
        matched++;
        score += this.rarity(word) * ((count * 2.2) / (count + 1.2 * (0.25 + 0.75 * (entry.length / this.averageLength))));
      }
      if (!score) continue;
      if (note.outdated) score *= 0.35;
      if (note.type === "journal") score *= 0.4;
      if (note.pinned) score *= 1.1;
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
    this.reindex();
    const terms = new Map<string, number>();
    for (const word of words(title)) terms.set(word, (terms.get(word) ?? 0) + WEIGHT.title);
    for (const word of words(text)) terms.set(word, (terms.get(word) ?? 0) + 1);
    let sum = 0;
    for (const [word, count] of terms) sum += (this.weight(word) * Math.log1p(count)) ** 2;
    const probe: Indexed = { terms, length: 0, norm: Math.sqrt(sum) || 1 };
    return among.flatMap((note) => {
      const entry = this.index.get(note.id);
      return entry && note.type !== "journal" ? [{ note, score: this.likeness(probe, entry) }] : [];
    }).sort((a, b) => b.score - a.score);
  }

  /** Pairs of notes that are about the same things though neither links to the other: at most two per note. */
  related(): { from: string; to: string; score: number }[] {
    this.reindex();
    if (this.relatedCache.version === this.version) return this.relatedCache.pairs;
    const notes = this.all().filter((note) => note.type !== "journal");
    const linked = new Set(this.links().edges.map(({ from, to }) => [from, to].sort().join("|")));
    const best = new Map<string, { to: string; score: number }[]>();
    for (let i = 0; i < notes.length; i++) {
      for (let j = i + 1; j < notes.length; j++) {
        const a = notes[i]!;
        const b = notes[j]!;
        // Across projects a likeness is mostly shared vocabulary; and one client's notes are not another's.
        if (a.project && b.project && !samePath(a.project, b.project)) continue;
        const score = this.likeness(this.index.get(a.id)!, this.index.get(b.id)!);
        if (score < 0.22 || linked.has([a.id, b.id].sort().join("|"))) continue;
        for (const [from, to] of [[a.id, b.id], [b.id, a.id]] as const) {
          const list = best.get(from) ?? [];
          list.push({ to, score });
          best.set(from, list.sort((x, y) => y.score - x.score).slice(0, 2));
        }
      }
    }
    const seen = new Set<string>();
    const pairs: { from: string; to: string; score: number }[] = [];
    for (const [from, list] of best) {
      for (const { to, score } of list) {
        const key = [from, to].sort().join("|");
        if (seen.has(key)) continue;
        seen.add(key);
        pairs.push({ from, to, score: Math.round(score * 100) / 100 });
      }
    }
    this.relatedCache = { version: this.version, pairs };
    return pairs;
  }

  // ---- links ----

  /** Which notes link where. A link to a note nobody has written is listed under `missing`, by the name it uses. */
  links(): { edges: { from: string; to: string }[]; missing: { from: string; name: string }[] } {
    const edges: { from: string; to: string }[] = [];
    const missing: { from: string; name: string }[] = [];
    const seen = new Set<string>();
    for (const note of this.all()) {
      for (const ref of linksIn(note.body)) {
        const target = this.resolve(ref, note.project);
        if (!target) missing.push({ from: note.id, name: ref });
        else if (target.id !== note.id && !seen.has(`${note.id}|${target.id}`)) {
          seen.add(`${note.id}|${target.id}`);
          edges.push({ from: note.id, to: target.id });
        }
      }
    }
    return { edges, missing };
  }

  /** The notes that link to this one. */
  backlinks(id: string): Note[] {
    return this.all().filter((note) => note.id !== id && linksIn(note.body).some((ref) => this.resolve(ref, note.project)?.id === id));
  }

  /**
   * How a note's files are now: gone, or changed after the note was. A changed file does not make a
   * note wrong, but it says what to check before relying on it.
   */
  fileStates(note: Note): { path: string; state: "ok" | "changed" | "missing" }[] {
    return note.files.map((path) => {
      if (!note.project || !existsSync(note.project)) return { path, state: "ok" as const };
      try {
        const stat = statSync(join(note.project, path));
        return { path, state: stat.isFile() && stat.mtimeMs > note.updated + 60_000 ? "changed" as const : "ok" as const };
      } catch {
        return { path, state: "missing" as const };
      }
    });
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
