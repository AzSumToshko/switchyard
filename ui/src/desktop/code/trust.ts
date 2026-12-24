// Trusting the open folders, on the page: asking the daemon, telling it the user's choice, and
// starting or taking down language servers when a folder's trust changes. The daemon decides
// and enforces (src/ide/trust.ts); what is here is so the page shows it and follows it without
// a reload. The words and the small decisions are in lib/foldertrust.ts.
import { attempt, confirmAction, toast } from "../../components/overlay";
import { stopTrusting, trustChanges, trustMap } from "../../lib/foldertrust";
import { fileName, ide, pathKey } from "./api";
import { allBuffers, attachServer } from "./buffers";
import { readTrust, stopServersIn } from "./lsp";
import { code, rootFor } from "./state";

/** Reads from the daemon which open folders are trusted. What follows from a change is done by the listener below. */
export async function refreshTrust(): Promise<void> {
  await readTrust();
}

/**
 * A folder's trust changed. The page's side of its servers is taken down and each of its open
 * files asks for a server again: with trust they start, without it the editors are left
 * without one. What the servers had said about its files goes with them.
 */
async function follow(root: string): Promise<void> {
  const inside = (path: string) => { const at = rootFor(path); return at !== undefined && pathKey(at.path) === pathKey(root); };
  await stopServersIn(root);
  const prefix = `${pathKey(root)}|`;
  code.set((state) => ({
    // A server the daemon ended first is still listed as stopped: it is not this folder's any more.
    servers: Object.fromEntries(Object.entries(state.servers).filter(([key]) => !key.startsWith(prefix))),
    problems: Object.fromEntries(Object.entries(state.problems).filter(([, list]) => !(list[0] && inside(list[0].path)))),
  }));
  for (const buffer of allBuffers()) if (inside(buffer.path)) void attachServer(buffer);
}

// Wherever the daemon's answer is read (here, or by a file asking for its server), a folder
// whose trust is not what it was is followed up once.
let seen = code.get().trust;
code.subscribe(() => {
  const now = code.get().trust;
  if (now === seen) return;
  const changed = trustChanges(seen, now);
  seen = now;
  for (const root of changed) void follow(root);
});

/** The user trusts an open folder: its language servers start for the files that are open. */
export async function trustFolder(root: string): Promise<void> {
  const answer = await attempt(() => ide.setTrust(root, true));
  if (!answer) return;
  code.set({ trust: trustMap(answer.folders, pathKey) });
  if (code.get().trust[pathKey(root)]?.trusted) toast(`${fileName(root)} is trusted`);
}

/** The user stops trusting an open folder, after being told what that does. A project's trust is explained instead: it is not ended here. */
export async function stopTrustingFolder(root: string): Promise<void> {
  const trust = (await readTrust())?.[pathKey(root)];
  if (!trust?.trusted) return void toast(`${fileName(root)} is not trusted.`);
  const { can, text } = stopTrusting(trust);
  if (!can) return void toast(text);
  confirmAction(`Stop trusting ${fileName(root)}?`, text, "Stop trusting", async () => {
    const answer = await attempt(() => ide.setTrust(root, false));
    if (answer) code.set({ trust: trustMap(answer.folders, pathKey) });
  });
}

/**
 * Zed's "toggle worktree security": for a folder that is not trusted, asks whether to trust it;
 * for a trusted one, whether to stop. Both ask first, since this comes from a key.
 */
export async function toggleTrust(root: string | undefined): Promise<void> {
  if (!root) return void toast("Open a folder first.");
  const trust = (await readTrust())?.[pathKey(root)];
  if (!trust) return void toast("The background service did not say whether this folder is trusted.", "error");
  if (trust.trusted) return stopTrustingFolder(root);
  confirmAction(`Trust ${fileName(root)}?`, "Language servers are started in it for completions, errors and go-to-definition. Some of them run the folder's own code, so trust it only if you know where its code comes from.", "Trust this folder", () => trustFolder(root));
}

/** "Not now": the bar is put away for this folder until the page is loaded anew. The status bar goes on saying it. */
export function hideTrustBar(root: string): void {
  const key = pathKey(root);
  code.set((state) => ({ trustHidden: state.trustHidden.includes(key) ? state.trustHidden : [...state.trustHidden, key] }));
}

/**
 * Whether a file or folder is in an open folder known to be trusted. A folder the daemon has
 * not answered for counts as not: this is for what the page itself holds back (run.ts), where
 * not knowing must not be taken for a yes.
 */
export function inTrusted(path: string): boolean {
  const root = rootFor(path);
  return root !== undefined && code.get().trust[pathKey(root.path)]?.trusted === true;
}

/** Makes sure the daemon has been asked about every open folder, for a caller that is about to decide by it. */
export async function trustKnown(): Promise<void> {
  if (code.get().roots.some((root) => code.get().trust[pathKey(root.path)] === undefined)) await readTrust();
}

/** Whether a file is in a folder known not to be trusted. */
export function inUntrusted(path: string): boolean {
  const root = rootFor(path);
  return root !== undefined && code.get().trust[pathKey(root.path)]?.trusted === false;
}

/** What to say when a file has no language server: the folder's trust is the reason when it is. */
export const noServerText = (path: string | undefined): string => (path !== undefined && inUntrusted(path) ? "Language servers are off here: this folder is not trusted yet." : "There is no language server for this file.");
