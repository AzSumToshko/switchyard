// The editor's calls to the daemon (src/ide), each with the type of its answer.
import { bridge } from "../../lib/bridge";
import type { WrittenMessage } from "../../../../src/ide/commitmessage";
import type { Entry, FileContent } from "../../../../src/ide/files";
import type { FoundFile } from "../../../../src/ide/finder";
import type { CommitDetail, FileAtCommit, FileHistory, GitHead, GitStatus, Stash } from "../../../../src/ide/git";
import type { ExtensionLanguage } from "../../../../src/ide/languages";
import type { ServerInfo } from "../../../../src/ide/lsp";
import type { SearchQuery, SearchResult, SkipReason } from "../../../../src/ide/search";
import type { UnsavedCopy } from "../../../../src/ide/unsaved";
import type { FolderTrust } from "../../../../src/ide/trust";
import type { UserFile } from "../../../../src/ide/userfiles";
import type { IdeEvent } from "../../../../src/ide/watch";
import type { Root } from "../../../../src/ide/workspace";

export type { Entry, FileContent, FoundFile, FolderTrust, GitHead, GitStatus, ExtensionLanguage, ServerInfo, SearchQuery, SearchResult, IdeEvent, Root, UserFile };
export type { FileText } from "../../../../src/ide/files";
export type { CommitDetail, CommitFile, FileCommit, FileHistory, GitFile, Stash } from "../../../../src/ide/git";
export type { SearchMatch, SkipReason } from "../../../../src/ide/search";
export type { UnsavedCopy } from "../../../../src/ide/unsaved";

export interface WorkspaceView { roots: Root[]; recent: string[]; projects: { path: string; name: string }[]; /** The user's home folder: where a terminal starts that is not to start in an untrusted folder. */ home: string }
export type LspSession = { id: string; server: string; name: string; rootUri: string; initializationOptions?: unknown } | { missing: true; name: string; hint: string };

const q = (params: Record<string, string | number | undefined>) => {
  const parts = Object.entries(params).filter(([, value]) => value !== undefined).map(([key, value]) => `${key}=${encodeURIComponent(String(value))}`);
  return parts.length ? `?${parts.join("&")}` : "";
};

/** A delete that did not happen because the Recycle Bin cannot take the file; the message says why. */
export class NotRecycled extends Error {}

export const ide = {
  workspace: () => bridge.get<WorkspaceView>("/ide/workspace"),
  setRoots: (roots: string[]) => bridge.post<WorkspaceView>("/ide/workspace", { roots }),
  openRoots: (paths: string[]) => bridge.post<WorkspaceView>("/ide/workspace/open", { paths }),
  closeRoot: (path: string) => bridge.post<WorkspaceView>("/ide/workspace/close", { path }),
  /** Whether each open folder is trusted, and why (src/ide/trust.ts). */
  trust: () => bridge.get<{ folders: FolderTrust[] }>("/ide/trust"),
  /** Trusts an open folder, or stops trusting it. The answer is the same list, as it is afterwards. */
  setTrust: (root: string, trusted: boolean) => bridge.post<{ folders: FolderTrust[] }>("/ide/trust", { root, trusted }),
  /** The branch of an open folder as its .git/HEAD names it, read as a file: git is not run, so this answers for a folder that is not trusted too. */
  branch: (root: string) => bridge.get<GitHead>(`/ide/branch${q({ root })}`),
  events: (after: number, wait: number) => bridge.get<{ next: number; events: IdeEvent[]; reset?: true }>(`/ide/events${q({ after, wait })}`),

  list: (path: string) => bridge.get<{ path: string; entries: Entry[] }>(`/ide/fs/list${q({ path })}`),
  read: (path: string) => bridge.get<FileContent & { path: string }>(`/ide/fs/read${q({ path })}`),
  write: (body: { path: string; text: string; expect?: string; force?: boolean; eol?: string; bom?: boolean; encoding?: string }) => bridge.post<{ path: string; version: string }>("/ide/fs/write", body),
  create: (parent: string, name: string, kind: "file" | "dir") => bridge.post<{ path: string }>("/ide/fs/create", { parent, name, kind }),
  rename: (path: string, target: { name: string } | { to: string }) => bridge.post<{ path: string }>("/ide/fs/rename", { path, ...target }),
  copy: (path: string, to?: string) => bridge.post<{ path: string }>("/ide/fs/copy", { path, to }),
  /**
   * Moves a file or folder to the Recycle Bin; with `permanent`, deletes it for good. Throws
   * NotRecycled, having deleted nothing, when it cannot go to the bin (Files.remove in src/ide/files.ts).
   */
  remove: async (path: string, permanent = false) => {
    const done = await bridge.post<{ removed: string; recycled: boolean } | { kept: string; reason: string }>("/ide/fs/delete", { path, ...(permanent ? { permanent: true } : {}) });
    if ("kept" in done) throw new NotRecycled(done.reason);
    return done;
  },
  /** Unsaved text kept outside the page, so closing the window does not lose it (src/ide/unsaved.ts). Never written to the file. */
  unsaved: () => bridge.get<UnsavedCopy[]>("/ide/unsaved"),
  unsavedPut: (body: { path: string; text: string; version: string; eol: string; bom: boolean; encoding: string }) => bridge.post<{ kept: true }>("/ide/unsaved/put", body),
  unsavedDrop: (path: string) => bridge.post<{ dropped: boolean }>("/ide/unsaved/drop", { path }),

  find: (query: string, limit = 60) => bridge.get<FoundFile[]>(`/ide/find${q({ q: query, limit })}`),
  search: (query: SearchQuery) => bridge.post<SearchResult>("/ide/search", query),
  /** `files` are the files the search found, with the version it found each at: one that changed since is skipped and named in the answer. */
  replace: (query: SearchQuery & { replacement: string; files?: { path: string; version?: string }[] }) => bridge.post<{ files: number; replacements: number; skipped: { path: string; reason: SkipReason }[] }>("/ide/replace", query),

  gitStatus: (root: string) => bridge.get<GitStatus>(`/ide/git/status${q({ root })}`),
  gitVersions: (path: string) => bridge.get<{ repo: string; path: string; head: string | null; index: string | null }>(`/ide/git/versions${q({ path })}`),
  gitBranches: (root: string) => bridge.get<{ current: string; branches: { name: string; current: boolean; upstream?: string; at: number }[] }>(`/ide/git/branches${q({ root })}`),
  gitLog: (root: string, limit = 50) => bridge.get<{ hash: string; author: string; at: number; subject: string }[]>(`/ide/git/log${q({ root, limit })}`),
  gitStage: (root: string, paths: string[]) => bridge.post<GitStatus>("/ide/git/stage", { root, paths }),
  gitUnstage: (root: string, paths: string[]) => bridge.post<GitStatus>("/ide/git/unstage", { root, paths }),
  /** Puts `text` in the index as the staged version of a file: how one changed part is staged or unstaged. */
  gitStageText: (path: string, text: string) => bridge.post<GitStatus>("/ide/git/stage-text", { path, text }),
  gitBlame: (path: string, text?: string) => bridge.post<{ lines: string[]; commits: Record<string, { author: string; at: number; summary: string }> }>("/ide/git/blame", { path, ...(text === undefined ? {} : { text }) }),
  gitDiscard: (root: string, paths: string[]) => bridge.post<GitStatus>("/ide/git/discard", { root, paths }),
  gitCommit: (root: string, message: string, options: { all?: boolean; amend?: boolean } = {}) => bridge.post<GitStatus & { committed: string }>("/ide/git/commit", { root, message, ...options }),
  gitSwitch: (root: string, branch: string, create = false) => bridge.post<GitStatus>("/ide/git/switch", { root, branch, create }),
  gitSync: (root: string, action: "fetch" | "pull" | "push") => bridge.post<GitStatus & { output: string }>("/ide/git/sync", { root, action }),
  /** Has an agent write the commit message for what is staged in a folder (for every change, when nothing is). Nothing is committed. */
  gitMessage: (root: string) => bridge.post<WrittenMessage>("/ide/git/message", { root }),
  /** Stops that writing. The call that asked for the message then fails. */
  gitMessageStop: (root: string) => bridge.post<{ stopped: boolean }>("/ide/git/message/cancel", { root }),
  /** The commits that touched a file, newest first, `limit` of them after the first `skip`. */
  gitFileLog: (path: string, skip = 0, limit = 50) => bridge.post<FileHistory>("/ide/git/file-log", { path, skip, limit }),
  /** A file as it was at a commit, under the path it had then; no text when the commit has no such file. The daemon takes a hash of at most forty letters. */
  gitFileAt: (path: string, rev: string) => bridge.post<FileAtCommit>("/ide/git/file-at", { path, rev: rev.slice(0, 40) }),
  gitShow: (root: string, rev: string) => bridge.post<CommitDetail>("/ide/git/show", { root, rev: rev.slice(0, 40) }),
  /** A stash is named by its place in the list; `hash` says which one the page was looking at, so a list that moved since is noticed. */
  gitStash: (root: string, action: "list" | "push" | "apply" | "pop" | "drop", options: { index?: number; hash?: string; message?: string } = {}) => bridge.post<{ stashes: Stash[]; status?: GitStatus; conflicts?: true }>("/ide/git/stash", { root, action, ...options }),

  lspServers: (language?: string) => bridge.get<ServerInfo[]>(`/ide/lsp/servers${q({ language })}`),
  lspOpen: (root: string, language: string) => bridge.post<LspSession>("/ide/lsp/open", { root, language }),
  lspSend: (id: string, message: string) => bridge.post<{ ok: true }>("/ide/lsp/send", { id, message }),
  lspReceive: (id: string, after: number, wait: number) => bridge.get<{ next: number; messages: string[]; closed?: string }>(`/ide/lsp/receive${q({ id, after, wait })}`),
  lspClose: (id: string) => bridge.post<{ ok: true }>("/ide/lsp/close", { id }),

  /** The user's own keymap or snippets: one fixed file each, whose place the daemon decides. With no file yet, a text to start from. */
  userFile: (kind: "keymap" | "snippets") => bridge.get<UserFile>(`/ide/user/${kind}`),
  saveUserFile: (kind: "keymap" | "snippets", text: string) => bridge.post<UserFile>(`/ide/user/${kind}`, { text }),

  languages: () => bridge.get<ExtensionLanguage[]>("/ide/languages"),
  grammar: (name: string) => bridge.get<{ name: string; wasm: string }>(`/ide/languages/grammar${q({ name })}`),
};

// ---- paths, as the interface shows and compares them ----

/** The last part of a path. */
export const fileName = (path: string): string => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? path;
/** The folder a path is in. */
export const parentOf = (path: string): string => path.replace(/[\\/]+$/, "").replace(/[\\/][^\\/]*$/, "");
/** A child of a folder, joined the way Windows writes it. */
export const joinPath = (folder: string, name: string): string => `${folder.replace(/[\\/]+$/, "")}\\${name.split("/").join("\\")}`;
/** The same file may be written with either slash and any case; this is the one spelling used to compare. */
export const pathKey = (path: string): string => path.split("/").join("\\").replace(/\\+$/, "").toLowerCase();
/** A path inside `root`, with "/" between folders; undefined when it is not inside. */
export function relativeTo(root: string, path: string): string | undefined {
  const base = pathKey(root);
  const key = pathKey(path);
  if (key === base) return "";
  return key.startsWith(`${base}\\`) ? path.split("/").join("\\").replace(/\\+$/, "").slice(base.length + 1).split("\\").join("/") : undefined;
}
/** A file's address as language servers name it: file:///c%3A/code/app.ts is also understood, this is the usual spelling. */
export function pathToUri(path: string): string {
  const parts = path.split("\\").join("/").split("/");
  return `file:///${parts.map((part, index) => (index === 0 && /^[A-Za-z]:$/.test(part) ? part : encodeURIComponent(part))).join("/")}`;
}
/** The path a file: address names, or undefined for any other kind of address. */
export function uriToPath(uri: string): string | undefined {
  if (!/^file:\/\/\//i.test(uri)) return undefined;
  try {
    return decodeURIComponent(uri.slice(8)).split("/").join("\\").replace(/^([a-z]):/, (_all, drive: string) => `${drive.toUpperCase()}:`);
  } catch {
    return undefined;
  }
}
