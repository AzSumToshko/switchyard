// Trusting a folder on the Code page: what the page works out from the daemon's answer about
// each open folder (src/ide/trust.ts), and the words it says about it. The daemon decides and
// enforces; nothing here lets a server start. Nothing here touches the page either, so it can
// be tested on its own (tests/foldertrust.test.ts).
import type { FolderTrust } from "../../../src/ide/trust";

export type { FolderTrust };
/** The daemon's last answer for each open folder, by the folder's key (the page's one spelling of a path). */
export type TrustMap = Record<string, FolderTrust>;

/** The bar's words: the owner's, with source control added when it was held to the trust too. */
export const NOT_TRUSTED_TEXT = "This folder is not trusted yet. Language servers and source control are off, so there are no completions, errors, go-to-definition or git marks. Trust it only if you know where its code comes from.";

/** What stands in the place of git in a folder that is not trusted, and why it is so. */
export const GIT_OFF_TEXT = "Source control is off until you trust this folder";
export const GIT_OFF_WHY = "Git can run programs that a folder's own settings name. Trust the folder only if you know where its code comes from.";
/** What stands over the box for an agent in such a folder. */
export const AGENT_OFF_TEXT = "Agents are not started here until you trust this folder.";
/** What a trusted folder is allowed, for the questions that ask before trusting one. */
export const TRUSTING_TEXT = "Trusting it turns on language servers and source control, and lets agents work there. All of these can run the folder's own code, so trust it only if you know where its code comes from.";
/** Said over a terminal that was asked for in such a folder. */
export const TERMINAL_HOME_TEXT = "The folder is not trusted yet, so this terminal started in your home folder.";

/** The daemon's list as a table by folder. An answer that is not such a list makes an empty table: nothing is then known, and nothing is said. */
export function trustMap(folders: unknown, key: (path: string) => string): TrustMap {
  const map: TrustMap = {};
  for (const folder of Array.isArray(folders) ? (folders as Partial<FolderTrust>[]) : []) {
    if (folder && typeof folder.path === "string" && typeof folder.trusted === "boolean") map[key(folder.path)] = folder as FolderTrust;
  }
  return map;
}

/**
 * The open folders known not to be trusted, in the order they are open. A folder the daemon has
 * not answered for yet is left out: nothing is said about a folder before it is known.
 */
export function untrustedOf<R extends { path: string }>(roots: R[], trust: TrustMap, key: (path: string) => string): R[] {
  return roots.filter((root) => trust[key(root.path)]?.trusted === false);
}

/**
 * The folder the bar asks about: the one the active file is in when that one is not trusted,
 * otherwise the first that is not. A folder the bar was hidden for ("Not now") is passed over.
 */
export function askedAbout<R extends { path: string }>(roots: R[], trust: TrustMap, hidden: string[], current: string | undefined, key: (path: string) => string): R | undefined {
  const open = untrustedOf(roots, trust, key).filter((root) => !hidden.includes(key(root.path)));
  return open.find((root) => current !== undefined && key(root.path) === key(current)) ?? open[0];
}

/**
 * The folders whose trust is not what it was a moment ago: their language servers are to be
 * started, or the page's side of them taken down. A folder heard of for the first time is not
 * among them; its files find out when they ask for a server.
 */
export function trustChanges(before: TrustMap, after: TrustMap): string[] {
  return Object.entries(after).filter(([key, now]) => before[key] !== undefined && before[key]!.trusted !== now.trusted).map(([, now]) => now.path);
}

/** Why a folder is trusted, as a sentence. */
export function whyTrusted(trust: FolderTrust): string {
  if (trust.reason === "project") return trust.by ? `It is inside ${trust.by}, a project in Switchyard.` : "It is a project in Switchyard.";
  if (trust.reason === "parent") return trust.by ? `It is inside ${trust.by}, which you trusted.` : "It is inside a folder you trusted.";
  return "You trusted it.";
}

/**
 * What can be done about a trusted folder's trust. A project's is not the editor's to end, so
 * that is only explained; the other two can be ended, and `text` says what ending it does.
 */
export function stopTrusting(trust: FolderTrust): { can: boolean; text: string } {
  if (trust.reason === "project") return { can: false, text: `${whyTrusted(trust)} Agents already run code there, so the editor trusts it too. To change that, take the project out of Settings.` };
  const servers = "Its language servers are stopped, and source control is off, until you trust it again.";
  if (trust.reason === "parent" && trust.by) return { can: true, text: `${servers} This also ends the trust of ${trust.by}, which it is inside.` };
  return { can: true, text: servers };
}
