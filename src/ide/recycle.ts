// Deleting from the editor's Explorer moves things to the Recycle Bin, as Explorer itself does, so
// a slip of the Delete key can be taken back. Windows does the moving (src/toolbox/system/trash.ts
// asks its shell to, and checks first that the bin would take the thing at all: told to be silent,
// Windows deletes for good what does not fit or where there is no bin).
import { lstatSync } from "node:fs";
import { Shell } from "../toolbox/system/ps";
import { sizeOf, toRecycleBin, type BinAnswer } from "../toolbox/system/trash";
import { IdeError } from "./workspace";

/**
 * Moves a file or folder to the Recycle Bin. Resolves to nothing when it went, or to why it could
 * not go there without being deleted for good (the page may then offer exactly that); throws when
 * Windows tried and did not move it. Tests pass one of their own, so they never fill the real bin.
 */
export type Recycle = (path: string) => Promise<string | undefined>;

const present = (path: string): boolean => Boolean(lstatSync(path, { throwIfNoEntry: false }));

const files = (n: number): string => (n === 1 ? "one file" : `${n} files`);

/**
 * What became of a move to the Recycle Bin, from Windows' answer and what is at `path` now:
 * nothing to say when it went; the reason it was not tried (it would have been deleted for good);
 * or an error when it stayed. Windows moves a folder piece by piece, and stops at a file a program
 * has open: what went before it is in the bin, the rest is still here. `before` is the folder's
 * count taken before the move, so that the answer says how much went.
 */
export async function binOutcome(path: string, before: { files: number; whole: boolean }, answer: BinAnswer): Promise<string | undefined> {
  if (answer.no === "drive") return "This drive has no Recycle Bin.";
  if (answer.no === "off") return "The Recycle Bin is switched off for this drive.";
  if (answer.no === "size") return "It is larger than the Recycle Bin holds.";
  if (answer.no === "nuke") return "Windows would delete it for good rather than keep it in the Recycle Bin. Its path may be too long for the bin.";
  if (!present(path)) {
    if (answer.code === 0) return undefined;
    throw new IdeError("Windows did not say that it moved it to the Recycle Bin, but it is no longer here. Look for it in the Recycle Bin.", 409);
  }
  const after = lstatSync(path).isDirectory() ? await sizeOf(path) : undefined;
  if (after && before.whole && after.files < before.files) {
    const went = before.files - after.files;
    throw new IdeError(`Only part of the folder went to the Recycle Bin: ${files(went)} of ${before.files} ${went === 1 ? "is" : "are"} there now, and ${files(after.files)} stayed here, most likely because a program has ${after.files === 1 ? "it" : "them"} open. Close that program and delete the folder again to move the rest. What went can be put back from the Recycle Bin.`, 409);
  }
  throw new IdeError("Windows did not move it to the Recycle Bin. It may be open in a program; close it there and try again.", 409);
}

/** Windows' Recycle Bin, through a PowerShell process started the first time something is deleted. */
export function windowsRecycleBin(): { recycle: Recycle; stop(): void } {
  let shell: Shell | undefined;
  const recycle: Recycle = async (path) => {
    if (process.platform !== "win32") return "This computer has no Recycle Bin that Switchyard can use.";
    shell ??= new Shell();
    const before = await sizeOf(path);
    let answer;
    try {
      answer = await toRecycleBin(shell, path, before.size);
    } catch (err) {
      throw new IdeError(`Windows did not move it to the Recycle Bin: ${(err as Error).message}`);
    }
    return binOutcome(path, before, answer);
  };
  return { recycle, stop: () => shell?.close() };
}
