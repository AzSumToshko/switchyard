// Running a project's scripts (Zed's tasks): what the open folders offer to run is read from the
// files at their top, and the one chosen is typed into a new terminal docked under the editor.
// Which lines can be offered at all is decided in lib/runnables.ts; this file only reads the
// files and hands the line on.
//
// A folder that is not trusted offers nothing to run (src/ide/trust.ts): the scripts are the
// folder's own programs, and the list would put them one key away. A terminal can still be
// opened there and anything typed into it; that is the user's own doing.
import { isLockFile, runFile, runnablesOf, type Runnable } from "../../lib/runnables";
import { ide, joinPath, pathKey } from "./api";
import { code, rootFor } from "./state";
import { toast } from "../../components/overlay";
import { runInTerminal } from "./terminal";
import { inTrusted, trustKnown } from "./trust";
import { currentRoot } from "./workbench";

/** The files at the top of a folder that say what can be run there, by name, with the text of the ones that have to be read. */
async function topFiles(folder: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const { entries } = await ide.list(folder);
  await Promise.all(entries.map(async (entry) => {
    const need = entry.kind === "file" ? runFile(entry.name) : null;
    if (need === "there") files[entry.name] = "";
    if (need !== "text") return;
    const content = await ide.read(joinPath(folder, entry.name)).catch(() => null);
    if (content?.kind === "text") files[entry.name] = content.text;
  }));
  return files;
}

/**
 * What can be run: in one folder (the tree's menu on a package.json names it), or in every open
 * folder, the one the active file is in first. A folder that cannot be read offers nothing.
 */
export async function findRunnables(only?: string): Promise<Runnable[]> {
  await trustKnown();
  if (only) {
    if (!inTrusted(only)) return [];
    const files = await topFiles(only).catch((): Record<string, string> => ({}));
    // A package inside a larger project: the lock file that names the package manager is at the project's top.
    const root = rootFor(only)?.path;
    if (root && pathKey(root) !== pathKey(only) && !Object.keys(files).some(isLockFile)) {
      const above = await ide.list(root).catch(() => null);
      for (const entry of above?.entries ?? []) if (entry.kind === "file" && isLockFile(entry.name)) files[entry.name] = "";
    }
    return runnablesOf(only, files);
  }
  const first = currentRoot();
  const folders = code.get().roots.map((root) => root.path).filter(inTrusted).sort((a, b) => Number(b === first) - Number(a === first));
  return (await Promise.all(folders.map((folder) => topFiles(folder).then((files) => runnablesOf(folder, files)).catch(() => [])))).flat();
}

let last: Runnable | null = null;
/** What was run last, for running it again and for showing it first in the list: while its folder is still open, and until the page is loaded anew. */
export const lastRun = (): Runnable | null => (last && rootFor(last.folder) && inTrusted(last.folder) ? last : null);

/** Opens a terminal in the runnable's folder, named after it, and types its line there. */
export function run(item: Runnable): void {
  // Checked here once more, whoever calls: the folder may have lost its trust since the list was made.
  if (!inTrusted(item.folder)) return void toast("This folder is not trusted yet, so nothing of it is run from here.", "error");
  last = item;
  runInTerminal(item.folder, item.label, item.command);
}
