// How much room Switchyard's own files take, by what they are, for Settings > Data and storage.
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { CONFIG_PATH, DAEMON_LOG_PATH, HOME, TASK_DIR } from "./config";

export interface StoragePart { id: string; title: string; text: string; bytes: number; files: number; /** More was there than was counted. */ more?: boolean }
export interface StorageView { home: string; config: string; parts: StoragePart[] }

const PARTS: { id: string; title: string; text: string; path: string }[] = [
  { id: "tasks", title: "Tasks", text: "What each task was asked and answered", path: TASK_DIR },
  { id: "reports", title: "Reports", text: "With their screenshots, changes and logs", path: join(HOME, "reports") },
  { id: "shots", title: "Pictures", text: "Pages and screens photographed for tasks", path: join(HOME, "shots") },
  { id: "tools", title: "Agents' tools", text: "What their browsers and servers left", path: join(HOME, "tools") },
  { id: "voice", title: "Voice assistant", text: "The speech service and its models", path: join(HOME, "voice") },
  { id: "adapters", title: "Agent adapters", text: "The programs that connect to each agent", path: join(HOME, "adapters") },
  { id: "worktrees", title: "Isolated copies", text: "Removed on the Cleanup page", path: join(HOME, "worktrees") },
  { id: "log", title: "Service log", text: "Trimmed by itself", path: DAEMON_LOG_PATH },
];
/** Counting stops here: a copy of a project can hold hundreds of thousands of files. */
const MAX_FILES = 40_000;
const KEPT_MS = 30_000;

async function sizeOf(path: string): Promise<{ bytes: number; files: number; more?: boolean }> {
  const total = { bytes: 0, files: 0 };
  const info = await stat(path).catch(() => null);
  if (!info) return total;
  if (!info.isDirectory()) return { bytes: info.size, files: 1 };
  const open = [path];
  while (open.length) {
    const entries = await readdir(open.pop()!, { withFileTypes: true }).catch(() => []);
    const dir = entries[0]?.parentPath;
    // A link is neither followed nor counted: what it points at is not Switchyard's.
    for (const entry of entries) if (entry.isDirectory()) open.push(join(dir!, entry.name));
    const sizes = await Promise.all(entries.filter((entry) => entry.isFile()).map((entry) => stat(join(dir!, entry.name)).then((file) => file.size, () => 0)));
    total.files += sizes.length;
    total.bytes += sizes.reduce((sum, size) => sum + size, 0);
    if (total.files >= MAX_FILES) return { ...total, more: true };
  }
  return total;
}

let last: { at: number; view: Promise<StorageView> } | undefined;
export function storage(): Promise<StorageView> {
  if (!last || Date.now() - last.at > KEPT_MS) {
    const view = Promise.all(PARTS.map(async ({ path, ...part }) => ({ ...part, ...(await sizeOf(path)) }))).then((parts) => ({ home: HOME, config: CONFIG_PATH, parts: parts.filter((part) => part.files).sort((a, b) => b.bytes - a.bytes) }));
    last = { at: Date.now(), view };
  }
  return last.view;
}
