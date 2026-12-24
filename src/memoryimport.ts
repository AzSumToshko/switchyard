// Brings the notes Claude Code keeps by itself (~/.claude/projects/<folder>/memory/*.md) into the
// memory bank, where Codex and Cursor see them too. The originals are left as they are, and a note
// is brought in once: its file's path is kept as where it came from.
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, parse } from "node:path";
import { firstSentence, parseHeader, samePath, slug, type MemoryStore, type NoteType } from "./memory";
import { projectRoot } from "./roots";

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
}

export interface ImportGroup {
  project: string;
  label: string;
  /** Notes that would be brought in, and how many are here already. */
  fresh: { title: string; type: NoteType; summary: string }[];
  known: number;
}

/** How Claude Code names a project's folder: every character that is not a letter or digit becomes a dash. */
const encoded = (text: string) => text.replace(/[^a-zA-Z0-9]/g, "-").toLowerCase();

/** The real folder behind such a name: from a session log if there is one, else by looking for it on disk. */
export function folderBehind(name: string, dir: string): string | undefined {
  try {
    for (const file of readdirSync(dir).filter((one) => one.endsWith(".jsonl")).slice(0, 5)) {
      // The folder is named near the start of every log; a log may be very large.
      const head = readHead(join(dir, file));
      const cwd = head.match(/"cwd":("(?:[^"\\]|\\.)*")/)?.[1];
      const folder = cwd ? (JSON.parse(cwd) as string) : "";
      if (folder && encoded(folder) === name.toLowerCase()) return folder;
    }
  } catch {
    // look on disk instead
  }
  const drive = name.match(/^([a-zA-Z])--/);
  const root = drive ? `${drive[1]!.toUpperCase()}:\\` : parse(homedir()).root;
  return descend(root, (drive ? name.slice(3) : name.replace(/^-/, "")).toLowerCase(), 0);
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

/** Follows the encoded name down the folders on disk: several folders can look alike in it, so each that fits is tried. */
function descend(dir: string, rest: string, depth: number): string | undefined {
  if (!rest) return dir;
  if (depth > 12) return undefined;
  let names: string[];
  try {
    names = readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return undefined;
  }
  const fits = names.map((name) => ({ name, code: encoded(name) })).filter(({ code }) => rest === code || rest.startsWith(`${code}-`)).sort((a, b) => b.code.length - a.code.length);
  for (const { name, code } of fits) {
    const found = descend(join(dir, name), rest.slice(code.length + 1), depth + 1);
    if (found) return found;
  }
  return undefined;
}

/** Claude's four kinds as ours. What it calls "project" is a decision when it says so, else knowledge. */
function typeOf(kind: string, text: string): NoteType {
  if (kind === "user" || kind === "feedback") return "preference";
  if (kind === "reference") return "reference";
  return /\bdecisions?\b|\bdecided\b|\bchose\b|\bagreed\b/i.test(text) ? "decision" : "knowledge";
}

function find(base: string): { notes: Found[]; gone: { folder: string; notes: number }[] } {
  const out: Found[] = [];
  const gone: { folder: string; notes: number }[] = [];
  if (!existsSync(base)) return { notes: out, gone };
  for (const name of readdirSync(base)) {
    const dir = join(base, name, "memory");
    if (!existsSync(dir)) continue;
    const files = readdirSync(dir).filter((file) => file.endsWith(".md") && file !== "MEMORY.md");
    if (!files.length) continue;
    const folder = folderBehind(name, join(base, name));
    // Without its folder a note has no project to belong to; what was in a temporary folder is not worth keeping.
    if (!folder) {
      gone.push({ folder: name, notes: files.length });
      continue;
    }
    if (base === CLAUDE_PROJECTS && encoded(folder).startsWith(encoded(tmpdir()))) continue;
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
          type: typeOf(field("metadata.type") || field("type"), `${own} ${summary}`), summary, body: body.trim(), at: stat.mtimeMs,
        });
      } catch {
        // a file that cannot be read is left out
      }
    }
  }
  return { notes: out, gone };
}

const cameFrom = (store: MemoryStore) => new Set([...store.all().map((note) => note.source)].map((source) => source.toLowerCase()));

export interface Importable {
  groups: ImportGroup[];
  /** Folders with notes that are no longer on this computer under that name, as Claude Code spells them. */
  gone: { folder: string; notes: number }[];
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
  return { groups: [...groups.values()].sort((a, b) => b.fresh.length - a.fresh.length || a.label.localeCompare(b.label)), gone: found.gone };
}

/** Brings them in, for the given projects or all. Returns how many. */
export function importNotes(store: MemoryStore, projects?: string[], base = CLAUDE_PROJECTS): number {
  const known = cameFrom(store);
  const wanted = find(base).notes.filter((one) => !known.has(one.path.toLowerCase()) && (!projects || projects.some((project) => samePath(project, one.project))));
  // Notes link to each other by name. A name that is taken here gets a number, and the links to it follow.
  const ids = new Map<string, string>();
  const taken = new Set(store.all().map((note) => note.id));
  for (const one of wanted) {
    const wish = slug(one.name) || "note";
    let id = wish;
    for (let n = 2; taken.has(id); n++) id = `${wish}-${n}`;
    taken.add(id);
    ids.set(`${one.project.toLowerCase()}|${one.name.toLowerCase()}`, id);
  }
  for (const one of wanted) {
    const idOf = (name: string) => ids.get(`${one.project.toLowerCase()}|${name.trim().toLowerCase()}`);
    const body = one.body.replace(/\[\[([^\[\]\n|#]+)\]\]/g, (all, name: string) => {
      const id = idOf(name);
      return id && id !== name.trim() ? `[[${id}|${name.trim()}]]` : all;
    });
    store.create({ title: one.title, type: one.type, project: one.project, summary: one.summary, body: body.slice(0, 19_000), tags: ["imported"] }, "claude", one.path, { created: one.at, updated: one.at, id: idOf(one.name) });
  }
  return wanted.length;
}
