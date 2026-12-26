// What the app and the command line ask of the memory bank, as answers to the daemon's /memory
// routes. Only the user's own token reaches them; agents go through the memory tools instead.
import { type MemoryStore, type Note, type NoteInput } from "./memory";
import type { MemoryAgent } from "./memoryagent";
import { importNotes, importable } from "./memoryimport";
import { projectRoot } from "./roots";

interface Parts {
  store: MemoryStore;
  agent: MemoryAgent;
  label: (root: string) => string;
}

const list = (value: unknown) => (Array.isArray(value) ? value.map(String) : undefined);
const text = (value: unknown) => (typeof value === "string" ? value : undefined);
const flag = (value: unknown) => (typeof value === "boolean" ? value : undefined);

function fields(body: any): NoteInput {
  return { title: text(body.title), type: text(body.type), project: text(body.project), summary: text(body.summary), tags: list(body.tags), files: list(body.files), pinned: flag(body.pinned), outdated: flag(body.outdated), body: text(body.body) };
}

export function memoryRoutes(path: string, post: boolean, query: URLSearchParams, body: any, { store, agent, label }: Parts): unknown {
  const brief = ({ body: said, ...note }: Note) => ({ ...note, length: said.length, reads: store.usageOf(note.id).reads });
  const whole = (id: string) => {
    const note = store.get(id);
    if (!note) return { error: "There is no such note." };
    return {
      ...note, reads: store.usageOf(id).reads, lastRead: store.usageOf(id).lastRead, label: note.project ? label(note.project) : "",
      files: store.fileStates(note), path: store.pathOf(id), versions: store.versions(id),
      backlinks: store.backlinks(id).map((one) => ({ id: one.id, title: one.title, type: one.type })),
    };
  };

  if (path === "/memory" && !post) {
    const all = store.all();
    // The page asks every few seconds; as long as nothing changed it is told only that.
    if (query.get("version") === String(store.version)) return { version: store.version, on: agent.on };
    const projects = new Map<string, { path: string; label: string; notes: number }>();
    for (const note of all) {
      const key = note.project.toLowerCase();
      const entry = projects.get(key) ?? { path: note.project, label: note.project ? label(note.project) : "All projects", notes: 0 };
      entry.notes++;
      projects.set(key, entry);
    }
    return { version: store.version, on: agent.on, dir: store.dir, notes: all.map(brief), ...store.links(), related: store.related(), projects: [...projects.values()].sort((a, b) => b.notes - a.notes) };
  }
  if (path === "/memory/note" && !post) return whole(query.get("id") ?? "");
  if (path === "/memory/search" && !post) {
    const cwd = query.get("cwd");
    const among = cwd ? store.about(projectRoot(cwd)) : store.all();
    return store.search(query.get("q") ?? "", among, Math.min(Number(query.get("limit")) || 30, 200)).map(({ note, snippet, score }) => ({ ...brief(note), snippet, score }));
  }
  if (path === "/memory/brief" && !post) return agent.overview(projectRoot(query.get("cwd") ?? ""), query.get("prompt") ?? "");
  if (path === "/memory/trash" && !post) return store.trash();
  if (path === "/memory/import" && !post) return importable(store, label);
  if (path === "/memory/import" && post) {
    // For a folder name that fits several folders, the one the user picked from those offered.
    const chosen = body.folders && typeof body.folders === "object" ? Object.fromEntries(Object.entries(body.folders).filter(([, folder]) => typeof folder === "string")) as Record<string, string> : {};
    return { imported: importNotes(store, list(body.projects), undefined, chosen) };
  }
  if (path === "/memory/save" && post) {
    const input = fields(body);
    if (input.project) input.project = projectRoot(input.project);
    const id = text(body.id);
    // The page says which version it edited: a note an agent changed meanwhile is not written over (MemoryConflict, 409).
    const base = typeof body.base === "number" ? body.base : undefined;
    return whole((id ? store.update(id, input, "you", undefined, base) : store.create(input, "you")).id);
  }
  if (path === "/memory/delete" && post) return { removed: store.remove(String(body.id ?? ""), "you").id };
  // The user vouches again for the notes the memory can no longer vouch for (all, or those named).
  if (path === "/memory/trust" && post) return { trusted: store.trust(list(body.ids)) };
  if (path === "/memory/restore" && post) return whole(store.restore(String(body.id ?? "")).id);
  if (path === "/memory/revert" && post) return whole(store.revert(String(body.id ?? ""), String(body.version ?? ""), "you").id);
  return undefined;
}
