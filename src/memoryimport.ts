// Brings the notes Claude Code keeps by itself (~/.claude/projects/<folder>/memory/*.md) into the
// memory bank, where Codex and Cursor see them too. The originals are left as they are, and a note
// is brought in once: its file's path is kept as where it came from.
import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, parse } from "node:path";
import { firstSentence, parseHeader, samePath, slug, type MemoryStore, type NoteType } from "./memory";
import { projectRoot } from "./roots";
import { existsSync } from "./files";

const CLAUDE_PROJECTS = join(homedir(), ".claude", "projects");
const MAX_BYTES = 60_000;

interface Found {
  path: string;
  project: string;
  name: string;
  title: string;
  type: NoteType;
  summary: string;
  body: string;
  at: number;
  /** Its folder is one the user picked among several the name fits. */
  picked: boolean;
}

export interface ImportGroup {
  project: string;
  label: string;
  /** Notes that would be brought in, and how many are here already. */
  fresh: { title: string; type: NoteType; summary: string }[];
  known: number;
}

/**
 * How Claude Code names a project's folder: every character that is not a letter or digit becomes a
 * dash. A name longer than this is cut there and given a hash of the whole, which cannot be undone,
 * so only its beginning is compared.
 */
const LONGEST = 200;
const sanitized = (folder: string) => folder.replace(/[^a-zA-Z0-9]/g, "-");
/** Windows and macOS do not tell a folder's name from its name in other capitals. */
const caseless = process.platform === "win32" || process.platform === "darwin";
const fold = (text: string) => (caseless ? text.toLowerCase() : text);
/** Whether a folder is the one Claude Code means by `name`. */
function named(folder: string, name: string): boolean {
  const own = sanitized(folder);
  if (name.length > LONGEST && own.length > LONGEST) return fold(own.slice(0, LONGEST)) === fold(name.slice(0, LONGEST));
  return own === name || fold(own) === fold(name);
}

/** The most folders a name is matched with on disk before it counts as too unclear to offer. */
const MOST_CHOICES = 8;

/**
 * The real folders behind such a name. A session log names the folder its session ran in, which is
 * exact. Without one, every folder on disk the name fits is looked for: "my-app" may be "my-app",
 * "my app" or "my\app", and more than one of them may be there; then the user chooses.
 */
export function foldersBehind(name: string, dir: string): string[] {
  try {
    for (const file of readdirSync(dir).filter((one) => one.endsWith(".jsonl")).slice(0, 20)) {
      // The folder is named near the start of every log; a log may be very large.
      const head = readHead(join(dir, file));
      for (const [, cwd] of head.matchAll(/"cwd":("(?:[^"\\]|\\.)*")/g)) {
        const folder = JSON.parse(cwd!) as string;
        if (folder && named(folder, name)) return [folder];
      }
    }
  } catch {
    // look on disk instead
  }
  if (name.length > LONGEST) return [];
  const drive = name.match(/^([a-zA-Z])--/);
  const root = drive ? `${drive[1]!.toUpperCase()}:\\` : parse(homedir()).root;
  const found: string[] = [];
  descend(root, fold(drive ? name.slice(3) : name.replace(/^-/, "")), 0, found);
  return found;
}

/** The folder behind a name when there is exactly one. */
export function folderBehind(name: string, dir: string): string | undefined {
  const found = foldersBehind(name, dir);
  return found.length === 1 ? found[0] : undefined;
}

function readHead(path: string, bytes = 65_536): string {
  const handle = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(bytes);
    return buffer.toString("utf8", 0, readSync(handle, buffer, 0, bytes, 0));
  } finally {
    closeSync(handle);
  }
}

/** Follows the encoded name down the folders on disk, every way it fits. */
function descend(dir: string, rest: string, depth: number, found: string[]): void {
  if (found.length > MOST_CHOICES) return;
  if (!rest) {
    found.push(dir);
    return;
  }
  if (depth > 12) return;
  let names: string[];
  try {
    names = readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return;
  }
  for (const name of names) {
    const code = fold(sanitized(name));
    if (rest === code || rest.startsWith(`${code}-`)) descend(join(dir, name), rest.slice(code.length + 1), depth + 1, found);
  }
}

/** Claude's four kinds as ours. What it calls "project" is a decision when it says so, else knowledge. */
function typeOf(kind: string, text: string): NoteType {
  if (kind === "user" || kind === "feedback") return "preference";
  if (kind === "reference") return "reference";
  return /\bdecisions?\b|\bdecided\b|\bchose\b|\bagreed\b/i.test(text) ? "decision" : "knowledge";
}

interface Unsure {
  /** The folder's name as Claude Code wrote it. */
  folder: string;
  notes: number;
  /** The folders on this computer it may stand for. */
  choices: string[];
}

/** The notes, by the folders they are for. Where a name fits several folders, those are left out unless `chosen` says which. */
function find(base: string, chosen: Record<string, string> = {}): { notes: Found[]; gone: { folder: string; notes: number }[]; unsure: Unsure[] } {
  const out: Found[] = [];
  const gone: { folder: string; notes: number }[] = [];
  const unsure: Unsure[] = [];
  if (!existsSync(base)) return { notes: out, gone, unsure };
  for (const name of readdirSync(base)) {
    const dir = join(base, name, "memory");
    if (!existsSync(dir)) continue;
    const files = readdirSync(dir).filter((file) => file.endsWith(".md") && file !== "MEMORY.md");
    if (!files.length) continue;
    const choices = foldersBehind(name, join(base, name));
    // Without its folder a note has no project to belong to; with several it is not guessed which.
    const picked = choices.find((one) => one === chosen[name]);
    if (!choices.length) {
      gone.push({ folder: name, notes: files.length });
      continue;
    }
    if (choices.length > 1 && !picked) {
      if (choices.length <= MOST_CHOICES) unsure.push({ folder: name, notes: files.length, choices });
      else gone.push({ folder: name, notes: files.length });
      continue;
    }
    const folder = picked ?? choices[0]!;
    // What was in a temporary folder is not worth keeping.
    if (base === CLAUDE_PROJECTS && fold(sanitized(folder)).startsWith(fold(sanitized(tmpdir())))) continue;
    const project = projectRoot(folder);
    for (const file of files) {
      const path = join(dir, file);
      try {
        const stat = statSync(path);
        if (stat.size > MAX_BYTES) continue;
        const { header, body } = parseHeader(readFileSync(path, "utf8"));
        const field = (key: string) => {
          const value = header.get(key)?.value;
          return typeof value === "string" ? value.trim() : "";
        };
        if (!body.trim()) continue;
        const own = field("name") || basename(file, ".md");
        const summary = field("description") || firstSentence(body);
        const heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim();
        const plain = own.replace(/[-_]+/g, " ").trim();
        out.push({
          path, project, name: own, title: heading || plain.charAt(0).toUpperCase() + plain.slice(1),
          type: typeOf(field("metadata.type") || field("type"), `${own} ${summary}`), summary, body: body.trim(), at: stat.mtimeMs, picked: Boolean(picked),
        });
      } catch {
        // a file that cannot be read is left out
      }
    }
  }
  return { notes: out, gone, unsure };
}

const cameFrom = (store: MemoryStore) => new Set([...store.all().map((note) => note.source)].map((source) => source.toLowerCase()));

export interface Importable {
  groups: ImportGroup[];
  /** Folders with notes that are no longer on this computer under that name, as Claude Code spells them. */
  gone: { folder: string; notes: number }[];
  /** Folders whose name fits more than one folder here: brought in only once the user says which. */
  unsure: Unsure[];
}

/** What could be brought in, by project. */
export function importable(store: MemoryStore, label: (root: string) => string, base = CLAUDE_PROJECTS): Importable {
  const known = cameFrom(store);
  const groups = new Map<string, ImportGroup>();
  const found = find(base);
  for (const one of found.notes) {
    const key = one.project.toLowerCase();
    const group = groups.get(key) ?? { project: one.project, label: label(one.project), fresh: [], known: 0 };
    if (known.has(one.path.toLowerCase())) group.known++;
    else group.fresh.push({ title: one.title, type: one.type, summary: one.summary });
    groups.set(key, group);
  }
  return { groups: [...groups.values()].sort((a, b) => b.fresh.length - a.fresh.length || a.label.localeCompare(b.label)), gone: found.gone, unsure: found.unsure };
}

/**
 * Brings them in, for the given projects or all. `chosen` says, for a folder name that fits several
 * folders, which one it is. Returns how many.
 */
export function importNotes(store: MemoryStore, projects?: string[], base = CLAUDE_PROJECTS, chosen: Record<string, string> = {}): number {
  const known = cameFrom(store);
  const wanted = find(base, chosen).notes.filter((one) => !known.has(one.path.toLowerCase()) && (!projects || one.picked || projects.some((project) => samePath(project, one.project))));
  // Notes link to each other by name. A name that is taken here gets a number, and the links to it follow.
  const ids = new Map<string, string>();
  const taken = new Set(store.all().map((note) => note.id.split("/").pop()!.toLowerCase()));
  for (const one of wanted) {
    const wish = slug(one.name) || "note";
    let id = wish;
    for (let n = 2; taken.has(id); n++) id = `${wish}-${n}`;
    taken.add(id);
    ids.set(`${one.project.toLowerCase()}|${one.name.toLowerCase()}`, id);
  }
  // All at once: what is kept beside the notes is written once, not once a note.
  store.batch(() => {
    for (const one of wanted) {
      const idOf = (name: string) => ids.get(`${one.project.toLowerCase()}|${name.trim().toLowerCase()}`);
      const body = one.body.replace(/\[\[([^\[\]\n|#]+)\]\]/g, (all, name: string) => {
        const id = idOf(name);
        return id && id !== name.trim() ? `[[${id}|${name.trim()}]]` : all;
      });
      store.create({ title: one.title, type: one.type, project: one.project, summary: one.summary, body: body.slice(0, 19_000), tags: ["imported"] }, "claude", one.path, { created: one.at, updated: one.at, id: idOf(one.name) });
    }
  });
  return wanted.length;
}
