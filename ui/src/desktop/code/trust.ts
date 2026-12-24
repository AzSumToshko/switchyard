// Trusting the open folders, on the page: asking the daemon, telling it the user's choice, and
// starting or taking down language servers and source control when a folder's trust changes;
// also what the page asks before it starts an agent or a terminal in a folder. The daemon decides
// and enforces (src/ide/trust.ts); what is here is so the page shows it and follows it without
// a reload. The words and the small decisions are in lib/foldertrust.ts.
import { attempt, confirmAction, toast } from "../../components/overlay";
import { TRUSTING_TEXT, stopTrusting, trustChanges, trustMap } from "../../lib/foldertrust";
import { fileName, ide, pathKey } from "./api";
import { askYes } from "./askyes";
import { allBuffers, attachServer } from "./buffers";
import { readTrust, stopServersIn } from "./lsp";
import { code, inUntrusted, rootFor } from "./state";

export { inUntrusted };

/** What the workbench does when a folder's trust changed: git's state, the marks in the open files and the tree are read again. Set by workbench.tsx, which this file must not import (it imports this one). */
export const trustHooks = { changed: (_root: string): void => {} };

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
  trustHooks.changed(root);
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

/** The user trusts an open folder: its language servers start for the files that are open, and source control comes on. Resolves to whether it is trusted now. */
export async function trustFolder(root: string): Promise<boolean> {
  const answer = await attempt(() => ide.setTrust(root, true));
  if (!answer) return false;
  code.set({ trust: trustMap(answer.folders, pathKey) });
  const trusted = code.get().trust[pathKey(root)]?.trusted === true;
  if (trusted) toast(`${fileName(root)} is trusted`);
  return trusted;
}

/**
 * Asked before something is done that waits for the trust of the folder `path` is in: an agent
 * started there, a git command. True at once when nothing stands in the way (or when it is not
 * known: the daemon decides then). In an untrusted folder the user is asked to trust it, with
 * `reason` saying what waits; true when they did.
 */
export async function trustedFor(path: string, reason: string): Promise<boolean> {
  await trustKnown();
  const root = rootFor(path);
  if (!root || !inUntrusted(path)) return true;
  return (await askYes(`Trust ${fileName(root.path)}?`, `${reason} ${TRUSTING_TEXT}`, "Trust this folder")) && trustFolder(root.path);
}

/**
 * Where a terminal asked for in `cwd` starts. A shell can run what a folder brings with it (a
 * prompt that asks git for the branch does so at once), so in an open folder that is not trusted,
 * or not known to be, it is the user's home folder. When that lies in such a folder itself, the
 * user is asked to trust it; null means they did not, and no terminal is started.
 */
export async function shellFolder(cwd: string): Promise<{ cwd: string; moved: boolean } | null> {
  await trustKnown();
  const held = (path: string) => rootFor(path) !== undefined && !inTrusted(path);
  if (!held(cwd)) return { cwd, moved: false };
  const { home } = code.get();
  if (home && !held(home)) return { cwd: home, moved: true };
  return (await trustedFor(cwd, "A terminal is not started in a folder that is not trusted.")) && !held(cwd) ? { cwd, moved: false } : null;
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
  confirmAction(`Trust ${fileName(root)}?`, TRUSTING_TEXT, "Trust this folder", () => trustFolder(root));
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

/** What to say when a file has no language server: the folder's trust is the reason when it is. */
export const noServerText = (path: string | undefined): string => (path !== undefined && inUntrusted(path) ? "Language servers are off here: this folder is not trusted yet." : "There is no language server for this file.");
