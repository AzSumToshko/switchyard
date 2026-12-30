// The editor's side of the daemon: the folders that are open, their files, search, git, the
// language servers, and what changes on disk. Everything under /ide/ comes here.
//
// Every route is for Switchyard's own programs only (src/peer.ts): these routes read and write
// files wherever the person opened a folder, so the daemon's token alone, which an agent can
// read, must not be enough to call them.
import { homedir } from "node:os";
import { canonical } from "../gitops";
import { cleanMessage, commitPrompt, type WrittenMessage } from "./commitmessage";
import { Files } from "./files";
import { Finder } from "./finder";
import { Git, type GitTimeouts } from "./git";
import { GitRunner } from "./gitrun";
import { ExtensionLanguages } from "./languages";
import { LanguageServers } from "./lsp";
import { windowsRecycleBin, type Recycle } from "./recycle";
import { Search } from "./search";
import { Trust, type FolderTrust } from "./trust";
import { Unsaved } from "./unsaved";
import { UserFiles } from "./userfiles";
import { Watcher } from "./watch";
import { IdeError, localPath, Workspace } from "./workspace";
import { existsSync } from "../files";

export { IdeError } from "./workspace";

export interface IdeRequest {
  method: string;
  /** The path after "/ide", starting with "/". */
  path: string;
  query: URLSearchParams;
  body: any;
}

/** How long a request that waits for news (events, a language server's messages) may be held. The app gives up on a call after 30 seconds. */
const MAX_WAIT_MS = 20_000;
/** How many files one agent may put in front of the user in a minute. */
const MAX_SHOWN_A_MINUTE = 6;

/** What the daemon answers (with 423) when the app asks for an agent in an open folder that is not trusted. */
export const AGENT_OFF_TEXT = "This folder is not trusted yet, so no agent is started in it. Trust the folder on the Code page first.";

/**
 * Gets a short text from an agent: the daemon's helper for small jobs (Hub.oneShot), handed in
 * so that this folder does not reach for the hub. `folder` is where the agent runs; `stop` ends it.
 */
export type AskAgent = (folder: string, prompt: string, stop: AbortSignal) => Promise<string>;

export class IdeService {
  readonly workspace: Workspace;
  readonly trust: Trust;
  readonly files: Files;
  /** The one place git is started from, and only for a trusted folder (src/ide/gitrun.ts). */
  readonly gitRunner: GitRunner;
  readonly finder: Finder;
  readonly search: Search;
  readonly git: Git;
  readonly servers: LanguageServers;
  readonly watcher = new Watcher();
  readonly languages: ExtensionLanguages;
  /** The user's keymap and snippets: two files in Switchyard's own folder, not in any open one. */
  readonly userFiles: UserFiles;
  /** Copies of the text of files with unsaved changes, so closing the window does not lose them. */
  readonly unsaved: Unsaved;

  private readonly ask: AskAgent | undefined;
  /** The commit messages being written, by folder, so that one can be stopped and a second asking replaces the first. */
  private writing = new Map<string, AbortController>();
  /** Ends the PowerShell process the Recycle Bin is reached through, when it was started here. */
  private stopRecycle: () => void = () => {};

  /**
   * `projects` are the folders known from Settings: offered when a folder is to be opened, and
   * trusted (src/ide/trust.ts). `ask` writes commit messages; without it that is refused.
   * `recycle` takes deleted files; without it they go to Windows' Recycle Bin (tests give their own).
   */
  constructor(private readonly projects: () => { path: string; name: string }[] = () => [], options: { statePath?: string; extensionsDir?: string; ripgrep?: boolean; ask?: AskAgent; userFilesDir?: string; unsavedDir?: string; gitNetworkTimeoutMs?: number; gitTimeouts?: Partial<GitTimeouts>; recycle?: Recycle; otherGit?: ConstructorParameters<typeof GitRunner>[2] } = {}) {
    this.ask = options.ask;
    this.workspace = new Workspace(options.statePath);
    this.trust = new Trust(this.workspace, projects);
    // `otherGit`: whether another git is at work in a repository (otherGitRunning); the tests give their own.
    this.gitRunner = new GitRunner(this.workspace, this.trust, options.otherGit);
    let recycle = options.recycle;
    if (!recycle) {
      const bin = windowsRecycleBin();
      recycle = bin.recycle;
      this.stopRecycle = bin.stop;
    }
    this.files = new Files(this.workspace, this.gitRunner, recycle);
    this.finder = new Finder(this.gitRunner);
    this.search = new Search(this.workspace, this.finder, options.ripgrep !== false);
    this.git = new Git(this.workspace, this.gitRunner, { ...(options.gitNetworkTimeoutMs ? { network: options.gitNetworkTimeoutMs } : {}), ...options.gitTimeouts });
    this.servers = new LanguageServers(this.workspace, this.trust);
    this.languages = new ExtensionLanguages(options.extensionsDir);
    this.userFiles = new UserFiles(options.userFilesDir);
    this.unsaved = new Unsaved(this.workspace, options.unsavedDir);
    this.watcher.onChange = (root) => this.finder.changed(root);
    this.watcher.sync(this.workspace.paths());
  }

  /** When each caller last had a file shown, so one agent cannot fill the editor with tabs. */
  private shown = new Map<string, number[]>();

  /**
   * An agent asks to show the user a file in the editor (the open_for_user tool). Taken only when
   * an editor is open to hear it and the file is inside a folder open in it; the caller then
   * falls back to the editor installed on the computer. Nothing is read or returned: the agent
   * learns only that the file was shown.
   */
  show(request: { path: string; line?: number; changes?: boolean; from: string; key: string; taskId?: string }): boolean {
    if (!this.watcher.heard()) return false;
    let at: { root: string; path: string };
    try {
      at = this.workspace.resolve(request.path);
    } catch {
      return false;
    }
    const now = Date.now();
    const recent = (this.shown.get(request.key) ?? []).filter((time) => now - time < 60_000);
    if (recent.length >= MAX_SHOWN_A_MINUTE) throw new IdeError("You have shown the user several files in the last minute. Tell them about the rest in your answer.", 429);
    this.shown.set(request.key, [...recent, now]);
    const line = Number.isInteger(request.line) && request.line! > 0 ? request.line : undefined;
    this.watcher.show({ path: at.path, ...(line ? { line } : {}), ...(request.changes ? { changes: true } : {}), from: request.from.slice(0, 120), ...(request.taskId ? { taskId: request.taskId } : {}), at: now });
    return true;
  }

  /**
   * Why no agent is to be started in `folder` from the app, or undefined when one may be: the
   * folder is, or is inside, a folder open in the editor that is not trusted. An agent reads the
   * settings a folder has for agents (its instructions, for some agents commands and servers to
   * run) and runs what the folder holds, so a folder the user has not vouched for gets no agent
   * from the app until they have. A folder that is not open in the editor is not the editor's to
   * judge, and a folder of a registered project is trusted already. The daemon asks this for every
   * request of the desktop app's that starts an agent (agentFolders in src/daemon.ts) and answers
   * 423 with these words.
   */
  agentRefusal(folder: unknown): string | undefined {
    if (typeof folder !== "string" || !folder.trim()) return undefined;
    // Windows' long spelling of a path on this computer (\\?\C:\code) names the same folder.
    const given = folder.trim().replace(/^[\\/]{2}[?.][\\/](?=[A-Za-z]:)/, "");
    // A path that is not on this computer's drives is in no open folder, and is not looked at.
    if (!localPath(given)) return undefined;
    const root = this.workspace.rootOf(canonical(given));
    return root && !this.trust.of(root).trusted ? AGENT_OFF_TEXT : undefined;
  }

  private view() {
    const roots = this.workspace.list();
    const open = new Set(roots.map((root) => root.path.toLowerCase()));
    return {
      roots,
      // Where the page starts a terminal that was asked for in a folder that is not trusted.
      home: homedir(),
      recent: this.workspace.recentFolders().filter((path) => existsSync(path)).slice(0, 12),
      projects: this.projects().filter((project) => !open.has(project.path.toLowerCase())),
    };
  }

  /**
   * Has an agent write the commit message for what is staged in an open folder (for every change,
   * when nothing is staged). Nothing is committed and nothing in the folder is changed: the text
   * comes back for the commit box. The folder is checked before anything is read or anyone is asked.
   * In a folder that is not trusted no agent is started: an agent reads the settings a folder has
   * for agents (its instructions, and for some agents commands to run), which there are a stranger's.
   */
  private async writeMessage(body: { root?: unknown }): Promise<WrittenMessage> {
    // Before git reads anything: neither git nor an agent is started in a folder that is not trusted.
    this.trust.require(this.workspace.root(body?.root), "This folder is not trusted yet, so no agent is started in it. Trust the folder first.");
    const change = await this.git.pending(body?.root);
    if (!change.diff.trim() && !change.fresh.length) throw new IdeError("There is nothing to commit.");
    if (!this.ask) throw new IdeError("No agent is set up to write it.", 503);
    this.writing.get(change.root)?.abort();
    const stop = new AbortController();
    this.writing.set(change.root, stop);
    try {
      const message = cleanMessage(await this.ask(change.root, commitPrompt(change), stop.signal));
      if (stop.signal.aborted) throw new IdeError("Stopped.", 409);
      if (!message) throw new IdeError("The agent answered with nothing.", 502);
      return { message, staged: change.staged, cut: change.diffLength > change.diff.length };
    } catch (err) {
      // Stopped on purpose: however the agent's ending shows up, that is the reason to give.
      if (stop.signal.aborted) throw new IdeError("Stopped.", 409);
      if (err instanceof IdeError) throw err;
      throw new IdeError(`The message was not written: ${(err as Error)?.message ?? String(err)}`, 502);
    } finally {
      if (this.writing.get(change.root) === stop) this.writing.delete(change.root);
    }
  }

  /**
   * The gate before every route under /git/: each folder or file the request names must lie in an
   * open folder that is trusted. A request that names none is refused, so that a route added later
   * which takes its folder under another name does not work until it is taught here.
   */
  private requireGit(query: URLSearchParams, body: { root?: unknown; path?: unknown } | undefined): void {
    const named = [query.get("root"), query.get("path"), body?.root, body?.path].filter((given) => given !== null && given !== undefined);
    if (!named.length) throw new IdeError("No folder was given.");
    for (const given of named) this.gitRunner.require(this.workspace.resolve(given).root);
  }

  /** Stops the writing of a folder's commit message, if one is being written. */
  private stopMessage(body: { root?: unknown }): { stopped: boolean } {
    const stop = this.writing.get(this.workspace.root(body?.root));
    stop?.abort();
    return { stopped: Boolean(stop) };
  }

  /**
   * The user trusts an open folder, or stops trusting one. Stopping ends the language servers of
   * every folder that is left without trust. `root` must be an open folder; `trusted` must be
   * said outright, so that a request with a field missing changes nothing.
   */
  private setTrust(body: { root?: unknown; trusted?: unknown }): { folders: FolderTrust[] } {
    if (typeof body?.trusted !== "boolean") throw new IdeError("Say whether the folder is trusted.");
    const folders = body.trusted ? this.trust.trust(body.root) : this.trust.forget(body.root);
    if (!body.trusted) {
      this.servers.endUntrusted();
      // A commit message being written for a folder that is no longer trusted is stopped with its agent.
      for (const [root, stop] of this.writing) if (!this.trust.of(root).trusted) stop.abort();
    }
    // The list of a folder's files comes from git with trust and from walking the folder without: it is read again.
    for (const root of this.workspace.paths()) this.finder.changed(root);
    return { folders };
  }

  private setRoots(paths: unknown) {
    this.workspace.set(paths);
    const roots = this.workspace.paths();
    this.watcher.sync(roots);
    this.finder.keep(roots);
    this.servers.keep(roots);
    return this.view();
  }

  /** Answers one request. A request that names nothing here is answered with 404. */
  async handle({ method, path, query, body }: IdeRequest): Promise<unknown> {
    const get = method === "GET";
    const post = method === "POST";
    const wait = () => Math.min(Math.max(Number(query.get("wait")) || 0, 0), MAX_WAIT_MS);

    if (path === "/workspace" && get) return this.view();
    if (path === "/workspace" && post) return this.setRoots(body.roots);
    if (path === "/workspace/open" && post) return this.setRoots([...this.workspace.paths(), ...(Array.isArray(body.paths) ? body.paths : [body.path])]);
    if (path === "/workspace/close" && post) {
      const closing = this.workspace.root(body.path);
      return this.setRoots(this.workspace.paths().filter((root) => root !== closing));
    }
    if (path === "/trust" && get) return { folders: this.trust.list() };
    if (path === "/trust" && post) return this.setTrust(body);
    if (path === "/events" && get) return this.watcher.since(Number(query.get("after")) || 0, wait());

    if (path === "/fs/list" && get) return this.files.list(query.get("path"));
    if (path === "/fs/read" && get) return this.files.read(query.get("path"));
    if (path === "/fs/write" && post) return this.files.write(body);
    if (path === "/fs/create" && post) return this.files.create(body);
    if (path === "/fs/rename" && post) return this.files.rename(body);
    if (path === "/fs/copy" && post) return this.files.copy(body);
    if (path === "/fs/delete" && post) return this.files.remove(body);

    // Unsaved changes kept across a closed window. Never written to the files themselves.
    if (path === "/unsaved" && get) return this.unsaved.list();
    if (path === "/unsaved/put" && post) return this.unsaved.put(body);
    if (path === "/unsaved/drop" && post) return this.unsaved.drop(body);

    if (path === "/find" && get) return this.finder.find(this.workspace.paths(), query.get("q") ?? "", Math.min(Math.max(Number(query.get("limit")) || 60, 1), 200));
    if (path === "/search" && post) return this.search.search(body);
    if (path === "/replace" && post) return this.search.replace(body);

    // The branch as the folder's .git/HEAD names it: a file read, never git, so it is answered whatever the folder's trust.
    if (path === "/branch" && get) return this.git.head(query.get("root"));

    // Every route under /git/ answers 423 for a folder that is not trusted, before it looks at
    // anything else. A route that forgot to come through here would still start nothing: git is
    // started in one place only (GitRunner), which asks again at every start.
    if (path.startsWith("/git/")) this.requireGit(query, body);
    if (path === "/git/status" && get) return this.git.status(query.get("root"));
    if (path === "/git/versions" && get) return this.git.versions(query.get("path"));
    if (path === "/git/branches" && get) return this.git.branches(query.get("root"));
    if (path === "/git/log" && get) return this.git.log(query.get("root"), Number(query.get("limit")) || 50);
    if (path === "/git/stage" && post) return this.git.stage(body);
    if (path === "/git/unstage" && post) return this.git.unstage(body);
    if (path === "/git/stage-text" && post) return this.git.stageText(body);
    if (path === "/git/blame" && post) return this.git.blame(body);
    if (path === "/git/discard" && post) return this.git.discard(body);
    if (path === "/git/commit" && post) return this.git.commit(body);
    if (path === "/git/switch" && post) return this.git.switchTo(body);
    if (path === "/git/sync" && post) return this.git.sync(body);
    if (path === "/git/message" && post) return this.writeMessage(body);
    if (path === "/git/message/cancel" && post) return this.stopMessage(body);
    if (path === "/git/file-log" && post) return this.git.fileLog(body);
    if (path === "/git/file-at" && post) return this.git.fileAt(body);
    if (path === "/git/show" && post) return this.git.show(body);
    if (path === "/git/stash" && post) return this.git.stash(body);

    if (path === "/lsp/servers" && get) return this.servers.list(query.get("language") || undefined);
    if (path === "/lsp/open" && post) return this.servers.open(body);
    if (path === "/lsp/send" && post) return this.servers.send(body);
    if (path === "/lsp/receive" && get) return this.servers.receive(query.get("id"), Number(query.get("after")) || 0, wait());
    if (path === "/lsp/close" && post) return this.servers.close(body);

    if (path === "/languages" && get) return this.languages.list();
    if (path === "/languages/grammar" && get) {
      const grammar = this.languages.grammar(query.get("name") ?? "");
      if (!grammar) throw new IdeError("That grammar is not installed.", 404);
      return grammar;
    }

    // The user's own keys and snippets. Which file is meant is in the route and nowhere else: no
    // path comes from the page, and of what it sends only the text is taken.
    if (path === "/user/keymap" && get) return this.userFiles.read("keymap");
    if (path === "/user/keymap" && post) return this.userFiles.write("keymap", body);
    if (path === "/user/snippets" && get) return this.userFiles.read("snippets");
    if (path === "/user/snippets" && post) return this.userFiles.write("snippets", body);
    throw new IdeError("not found", 404);
  }

  stop(): void {
    for (const stop of this.writing.values()) stop.abort();
    this.watcher.stop();
    this.servers.stop();
    this.stopRecycle();
  }
}
