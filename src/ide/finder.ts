// Every file of the open folders, for "go to file": typed letters in, the likeliest files out.
// The list comes from git where there is a repository (so ignored files stay out, as in Zed),
// and from walking the folder where there is none.
import { readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { EXCLUDED } from "./files";
import { matchPaths } from "./fuzzy";
import { inGit } from "./workspace";

const MAX_FILES = 150_000;
/** Folders nobody means when they look for a file, skipped where git cannot say what is ignored. */
const HEAVY = new Set(["node_modules", "target", "dist", "build", ".venv", "venv", "__pycache__", ".next", ".gradle", ".idea"]);

export interface FoundFile {
  root: string;
  /** Path inside the root, with "/" between folders. */
  path: string;
  /** Places in `path` where the typed letters matched. */
  positions: number[];
  score: number;
}

async function gitFiles(root: string): Promise<string[] | undefined> {
  try {
    // Tracked files and untracked ones that are not ignored. -z: names as they are, whatever characters they hold.
    const child = Bun.spawn(["git", "-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { stdout: "pipe", stderr: "ignore", stdin: "ignore", windowsHide: true });
    const out = await new Response(child.stdout).text();
    if ((await child.exited) !== 0) return undefined;
    return out.split("\0").filter(Boolean).slice(0, MAX_FILES);
  } catch {
    return undefined;
  }
}

function walk(root: string): string[] {
  const files: string[] = [];
  const queue = [""];
  while (queue.length && files.length < MAX_FILES) {
    const rel = queue.shift()!;
    let entries;
    try {
      entries = readdirSync(join(root, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (EXCLUDED.has(entry.name)) continue;
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!HEAVY.has(entry.name)) queue.push(path);
      } else if (entry.isFile()) files.push(path);
    }
  }
  return files;
}

export class Finder {
  private lists = new Map<string, { files: string[]; at: number; stale: boolean; loading?: Promise<string[]> }>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();

  /** The files of a root. Read again when something in the root changed, at most every two seconds. */
  async files(root: string): Promise<string[]> {
    const known = this.lists.get(root);
    if (known && (!known.stale || Date.now() - known.at < 2000)) return known.files;
    if (known?.loading) return known.files.length ? known.files : known.loading;
    const loading = (async () => {
      const files = (inGit(root) ? await gitFiles(root) : undefined) ?? walk(root);
      this.lists.set(root, { files, at: Date.now(), stale: false });
      return files;
    })();
    this.lists.set(root, { files: known?.files ?? [], at: known?.at ?? 0, stale: true, loading });
    // A list that exists is answered from while the new one is read; the first one is waited for.
    return known?.files.length ? known.files : loading;
  }

  /**
   * Something in a root changed. Its list is read again once the changes have stopped for a
   * moment, so a file that was just made is found by the first search for it.
   */
  changed(root: string): void {
    const known = this.lists.get(root);
    if (!known) return;
    known.stale = true;
    clearTimeout(this.timers.get(root));
    const timer = setTimeout(() => {
      this.timers.delete(root);
      if (this.lists.has(root)) void this.files(root).catch(() => {});
    }, 1500);
    timer.unref?.();
    this.timers.set(root, timer);
  }

  keep(roots: string[]): void {
    for (const root of this.lists.keys()) if (!roots.includes(root)) this.lists.delete(root);
  }

  /**
   * The files that best match what was typed, across the open folders. With several folders
   * open, each path is matched with its folder's name in front, so "api/main" finds main in api.
   */
  async find(roots: string[], query: string, limit: number): Promise<FoundFile[]> {
    const all = await Promise.all(roots.map(async (root) => ({ root, files: await this.files(root) })));
    const text = query.trim();
    if (!text) return all.flatMap(({ root, files }) => files.slice(0, Math.ceil(limit / Math.max(all.length, 1))).map((path) => ({ root, path, positions: [], score: 0 }))).slice(0, limit);
    const found: FoundFile[] = [];
    for (const { root, files } of all) {
      const prefix = all.length > 1 ? `${basename(root)}/` : "";
      for (const match of matchPaths(files, text, (path) => path, limit, prefix)) {
        // Positions count from the start of the prefix; the interface shows the path alone.
        found.push({ root, path: match.item, score: match.score, positions: match.positions.filter((at) => at >= prefix.length).map((at) => at - prefix.length) });
      }
    }
    return found.sort((a, b) => b.score - a.score || a.path.length - b.path.length).slice(0, limit);
  }
}
