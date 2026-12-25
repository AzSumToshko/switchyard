// Deleting from the editor's Explorer moves things to the Recycle Bin, as Explorer itself does, so
// a slip of the Delete key can be taken back. Windows does the moving (src/toolbox/system/trash.ts
// asks its shell to, and checks first that the bin would take the thing at all: told to be silent,
// Windows deletes for good what does not fit or where there is no bin).
import { lstatSync } from "node:fs";
import { Shell } from "../toolbox/system/ps";
import { sizeOf, toRecycleBin } from "../toolbox/system/trash";
import { IdeError } from "./workspace";

/**
 * Moves a file or folder to the Recycle Bin. Resolves to nothing when it went, or to why it could
 * not go there without being deleted for good (the page may then offer exactly that); throws when
 * Windows tried and did not move it. Tests pass one of their own, so they never fill the real bin.
 */
export type Recycle = (path: string) => Promise<string | undefined>;

const present = (path: string): boolean => Boolean(lstatSync(path, { throwIfNoEntry: false }));

/** Windows' Recycle Bin, through a PowerShell process started the first time something is deleted. */
export function windowsRecycleBin(): { recycle: Recycle; stop(): void } {
  let shell: Shell | undefined;
  const recycle: Recycle = async (path) => {
    if (process.platform !== "win32") return "This computer has no Recycle Bin that Switchyard can use.";
    shell ??= new Shell();
    let answer;
    try {
      answer = await toRecycleBin(shell, path, (await sizeOf(path)).size);
    } catch (err) {
      throw new IdeError(`Windows did not move it to the Recycle Bin: ${(err as Error).message}`);
    }
    if (answer.no === "drive") return "This drive has no Recycle Bin.";
    if (answer.no === "off") return "The Recycle Bin is switched off for this drive.";
    if (answer.no === "size") return "It is larger than the Recycle Bin holds.";
    if (answer.no === "nuke") return "Windows would delete it for good rather than keep it in the Recycle Bin. Its path may be too long for the bin.";
    if (answer.code !== 0 || present(path)) throw new IdeError("Windows did not move it to the Recycle Bin. It may be open in a program; close it there and try again.", 409);
    return undefined;
  };
  return { recycle, stop: () => shell?.close() };
}
