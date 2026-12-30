// Git for the editor's own panel: what changed, staging (whole files, or one changed part of a
// file), committing, branches, who last changed each line, and the text a file had at the last
// commit (for the marks beside changed lines and the side-by-side view). Also the past: the
// commits that touched a file, what one commit changed, a file as it was at a commit, and the
// stashes.
//
// Every command is an argument list with "--" before paths, never a shell line.
//
// Git obeys the repository's own config and hooks, which can name programs for it to start. So
// git is started only for an open folder that is trusted, and only through GitRunner
// (src/ide/gitrun.ts), which refuses with 423 before any process starts. Every method here first
// names the open folder it works for (`open`, `repo`), and nothing here can start git without
// one. In a trusted folder the repository's hooks and filters run as they do in a terminal.
import { readFileSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { canonical } from "../gitops";
import { MAX_DIFF, type PendingChange } from "./commitmessage";
import { MAX_TEXT_BYTES, SAVE_TEMP, SAVE_TEMP_PATHSPEC } from "./files";
import { lockAdvice, type GitRunner, type Ran, type RunOptions } from "./gitrun";
import { IdeError, within, type Workspace } from "./workspace";
import { existsSync, rmSync } from "../files";

export interface GitFile {
  /** Path inside the repository, with "/" between folders. */
  path: string;
  /** The staged side: "M" modified, "A" added, "D" deleted, "R" renamed, "." unchanged, "?" untracked, "U" conflicted. */
  index: string;
  /** The same for the working files. */
  worktree: string;
  /** Where a renamed file came from. */
  from?: string;
  /** For a file in a merge conflict: git's two letters for it ("UU" both changed it, "AA" both added it, "DU", "UD", "AU", "UA", "DD"). */
  conflict?: string;
}

export interface GitStatus {
  /** The repository's top folder. Paths in `files` are inside it. */
  repo: string;
  branch: string;
  /** True when HEAD is not on a branch. */
  detached: boolean;
  upstream?: string;
  ahead: number;
  behind: number;
  files: GitFile[];
}

/** The answer of GET /ide/branch: the branch as .git/HEAD names it, or null when that file does not say (or is not the folder's own). */
export interface GitHead {
  branch: string | null;
  /** True when HEAD is on a commit and not on a branch; `branch` is then the start of the commit's hash. */
  detached: boolean;
}

/** Who last changed the lines of a file. */
export interface Blame {
  /** For each line of the text, the commit it comes from; forty zeros for a line that is not committed yet. */
  lines: string[];
  commits: Record<string, { author: string; at: number; summary: string }>;
}

/** One commit among those that touched a file. */
export interface FileCommit {
  hash: string;
  /** The commit before it; null for the first commit of the repository. */
  parent: string | null;
  author: string;
  at: number;
  subject: string;
  /** Where the file was in the repository at this commit, and where before it when this commit renamed it. */
  path: string;
  from?: string;
  /** What the commit did to the file: "A" added, "M" changed, "D" deleted, "R" renamed; empty when git does not say. */
  status: string;
}

export interface FileHistory {
  repo: string;
  /** The file's path inside the repository today. */
  path: string;
  commits: FileCommit[];
  /** True when there are older commits after these. */
  more: boolean;
}

/** One file of a commit, with how many lines it added and took out; both null for a file that is not text. */
export interface CommitFile { path: string; from?: string; status: string; added: number | null; removed: number | null }

export interface CommitDetail {
  repo: string;
  hash: string;
  /** The first commit before it, which its files are compared with; null for the first commit of the repository. */
  parent: string | null;
  /** How many commits it was made from: two or more for a merge. */
  parents: number;
  author: string;
  at: number;
  subject: string;
  /** The whole message, first line included. */
  message: string;
  files: CommitFile[];
  /** How many more files the commit changed than are listed. */
  left: number;
}

/** A file as it was at a commit; `text` is null when the commit has no such file. */
export interface FileAtCommit { repo: string; path: string; rev: string; text: string | null }

export interface Stash {
  /** Its place in git's list: 0 is the newest. */
  index: number;
  hash: string;
  subject: string;
  at: number;
}

/** A commit named by the page: its hash or the start of one, and nothing that git could read as an option or as another kind of name. */
const REV = /^[0-9a-f]{7,40}$/;
const HASH = /^[0-9a-f]{40,64}$/;
/** How many files of one commit are listed. */
const MAX_COMMIT_FILES = 300;
const MAX_MESSAGE_CHARS = 20_000;
const MAX_STASHES = 200;

/**
 * Where git runs for one request. `root` is the open folder the request is for: its trust decides
 * whether git starts at all (GitRunner). `top` is the folder git is started in: the top of the
 * repository, which lies above `root` when a subfolder of a repository is what is open.
 */
interface Place { root: string; top: string }

/** How long a fetch, pull or push may take before it is stopped. */
export const NETWORK_TIMEOUT_MS = 5 * 60_000;

/**
 * How long git may run before it is stopped, so that a git that waits for something nobody sees
 * (a lock another program holds, a hook that hangs, a filter that asks for input) does not hold
 * the Git panel busy for good. Each is well under the 8 minutes the app waits for an answer
 * (timeout_for in app/src/main.rs), so the panel hears why instead of a dropped call.
 * - `network`: fetch, pull and push.
 * - `hooks`: a commit and a branch switch, which run the repository's own hooks (a pre-commit hook
 *   may run a project's linters or tests) and may fetch large files (Git LFS) while switching.
 * - `local`: everything else that changes the repository here: staging, unstaging, discarding,
 *   reading the status. Clean filters (Git LFS again) run while staging, so it is not seconds.
 */
export interface GitTimeouts { network: number; hooks: number; local: number }
export const GIT_TIMEOUTS: GitTimeouts = { network: NETWORK_TIMEOUT_MS, hooks: 5 * 60_000, local: 2 * 60_000 };

/** "2 minutes", "1 minute", or "2 seconds" in a test that waits less. */
const spoken = (ms: number) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} ${ms >= 90_000 ? "minutes" : "minute"}` : `${Math.max(1, Math.round(ms / 1000))} seconds`);

const capital = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

export class Git {
  private readonly timeouts: GitTimeouts;
  /** `timeouts` are shorter only in tests. */
  constructor(private readonly workspace: Workspace, private readonly runner: GitRunner, timeouts: Partial<GitTimeouts> = {}) {
    this.timeouts = { ...GIT_TIMEOUTS, ...timeouts };
  }

  private git(at: Place, args: string[], options: RunOptions = {}): Promise<Ran> {
    return this.runner.run(at.root, at.top, args, options);
  }

  /** A file as git stores it, byte for byte; null when git has none under that name. */
  private blob(at: Place, spec: string): Promise<Uint8Array | null> {
    return this.runner.bytes(at.root, at.top, ["cat-file", "blob", spec]);
  }

  private async must(at: Place, args: string[], what: string, timeoutMs = this.timeouts.local): Promise<string> {
    const ran = await this.git(at, args, { timeoutMs });
    if (ran.timedOut) throw new IdeError(`${what}: git took longer than ${spoken(timeoutMs)} and was stopped. Another program may be using the repository.${lockAdvice(ran)}`, 504);
    if (!ran.ok) throw new IdeError(`${what}: ${ran.err || ran.out.trim() || "git failed"}${lockAdvice(ran)}`);
    return ran.out;
  }

  /**
   * A path from the interface as a file inside an open folder whose git may be used. Refused
   * (423) when that folder is not trusted, before anything else about the request is looked at.
   */
  private open(given: unknown): { root: string; path: string } {
    const { root, path } = this.workspace.resolve(given);
    this.runner.require(root);
    return { root, path };
  }

  /** The repository a file or folder of the workspace is in. */
  private async repo(given: unknown): Promise<Place> {
    const { root, path } = this.open(given);
    const folder = existsSync(path) && statSync(path).isDirectory() ? path : join(path, "..");
    const top = await this.runner.run(root, folder, ["rev-parse", "--show-toplevel"]);
    if (!top.ok) throw new IdeError("This folder is not in a git repository.", 404);
    return { root, top: canonical(top.out.trim()) };
  }

  /** Paths from the interface as paths inside `repo`. Each must lie in the repository and in an open folder. */
  private inside(repo: string, paths: unknown): string[] {
    if (!Array.isArray(paths) || !paths.length) throw new IdeError("No files were named.");
    return paths.map((given) => {
      const full = canonical(join(repo, String(given)));
      if (!within(repo, full) || !this.workspace.rootOf(full)) throw new IdeError("That file is not inside an open folder.", 403);
      return relative(repo, full).split(sep).join("/");
    });
  }

  /**
   * The branch an open folder is on, read from its .git/HEAD as a plain file. No git is started,
   * so this answers for a folder that is not trusted too, where the status bar would otherwise
   * say nothing. Only a .git folder that is the open folder's own is read, through the same check
   * as every other file: a .git file that points elsewhere (a worktree, a submodule), a link that
   * leads out of the folder, and a repository that begins above the folder are not followed, and
   * the answer is then no branch. With HEAD on a commit and not on a branch, the start of its hash.
   */
  head(given: unknown): GitHead {
    const root = this.workspace.root(given);
    const none: GitHead = { branch: null, detached: false };
    const same = (a: string, b: string) => within(a, b) && within(b, a);
    try {
      const dir = this.workspace.resolve(join(root, ".git"));
      if (dir.root !== root || !same(dir.path, join(root, ".git")) || !statSync(dir.path).isDirectory()) return none;
      const file = this.workspace.resolve(join(dir.path, "HEAD"));
      if (file.root !== root || !same(file.path, join(dir.path, "HEAD"))) return none;
      const stat = statSync(file.path);
      if (!stat.isFile() || stat.size > 1024) return none;
      const text = readFileSync(file.path, "utf8").trim();
      const ref = /^ref: refs\/heads\/([^\s\x00-\x1f\x7f]{1,200})$/.exec(text);
      // A repository that keeps its branches in git's newer format (reftable) has this word here, and the branch elsewhere.
      if (ref) return ref[1] === ".invalid" ? none : { branch: ref[1]!, detached: false };
      return /^[0-9a-f]{40,64}$/.test(text) ? { branch: text.slice(0, 7), detached: true } : none;
    } catch {
      return none;
    }
  }

  async status(root: unknown): Promise<GitStatus> {
    return this.statusOf(await this.repo(root));
  }

  /**
   * The state of a repository that `repo()` already found. What is done in a repository answers
   * with this and not with `status`: the top of a repository is itself outside the open folders
   * when one of its subfolders is what is open, and `status` would refuse it.
   */
  private async statusOf(at: Place): Promise<GitStatus> {
    const repo = at.top;
    const out = await this.must(at, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"], "Could not read the changes");
    const status: GitStatus = { repo, branch: "", detached: false, ahead: 0, behind: 0, files: [] };
    const parts = out.split("\0");
    for (let i = 0; i < parts.length; i++) {
      const line = parts[i]!;
      if (line.startsWith("# branch.head ")) {
        status.branch = line.slice(14);
        status.detached = status.branch === "(detached)";
      } else if (line.startsWith("# branch.upstream ")) status.upstream = line.slice(18);
      else if (line.startsWith("# branch.ab ")) {
        const counts = line.match(/\+(\d+) -(\d+)/);
        status.ahead = Number(counts?.[1] ?? 0);
        status.behind = Number(counts?.[2] ?? 0);
      } else if (line.startsWith("1 ")) {
        const fields = line.split(" ");
        status.files.push({ path: fields.slice(8).join(" "), index: fields[1]![0]!, worktree: fields[1]![1]! });
      } else if (line.startsWith("2 ")) {
        const fields = line.split(" ");
        // A rename's old name is the next NUL-separated piece.
        status.files.push({ path: fields.slice(9).join(" "), index: fields[1]![0]!, worktree: fields[1]![1]!, from: parts[++i] });
      } else if (line.startsWith("u ")) {
        const fields = line.split(" ");
        status.files.push({ path: fields.slice(10).join(" "), index: "U", worktree: "U", conflict: fields[1]! });
      } else if (line.startsWith("? ")) status.files.push({ path: line.slice(2), index: "?", worktree: "?" });
    }
    // A save's temporary file is not a change of the person's (see SAVE_TEMP).
    status.files = status.files.filter((file) => !SAVE_TEMP.test(file.path.split("/").pop() ?? ""));
    return status;
  }

  /**
   * The text of a file at the last commit and as staged, for comparing with what is in the
   * editor. A side that does not exist (a new file, a deleted one) is null.
   */
  async versions(given: unknown): Promise<{ repo: string; path: string; head: string | null; index: string | null }> {
    const { path } = this.open(given);
    const at = await this.repo(path);
    const repo = at.top;
    const rel = relative(repo, path).split(sep).join("/");
    const show = async (spec: string): Promise<string | null> => {
      const size = await this.git(at, ["cat-file", "-s", spec]);
      if (!size.ok || Number(size.out.trim()) > MAX_TEXT_BYTES) return null;
      const ran = await this.git(at, ["show", "--no-textconv", spec]);
      return ran.ok && !ran.out.includes("\0") ? ran.out.replace(/\r\n?/g, "\n") : null;
    };
    return { repo, path: rel, head: await show(`HEAD:${rel}`), index: await show(`:${rel}`) };
  }

  /**
   * Puts `text` in the index as the staged version of one file. This is how one changed part of
   * a file is staged or unstaged: the page sends the staged text with that part put in or taken
   * out, and the rest of the file stays staged as it was. The working file is not touched.
   */
  async stageText(body: { path?: unknown; text?: unknown }): Promise<GitStatus> {
    const { path } = this.open(body.path);
    if (typeof body.text !== "string" || body.text.length > MAX_TEXT_BYTES) throw new IdeError("The text to stage is missing or too large.");
    const at = await this.repo(path);
    const repo = at.top;
    const rel = relative(repo, path).split(sep).join("/");
    // The file must be in the index already, as one plain file: its entry is replaced, never invented.
    const listed = await this.git(at, ["--literal-pathspecs", "ls-files", "-s", "-z", "--", rel]);
    const entries = listed.out.split("\0").filter(Boolean);
    const entry = entries.length === 1 ? /^(100644|100755) [0-9a-f]+ 0\t/.exec(entries[0]!) : null;
    if (!listed.ok || !entry) throw new IdeError("Git does not have this file yet, or it is in a conflict. Stage the whole file instead.");
    const staged = await this.blob(at, `:${rel}`);
    if (!staged) throw new IdeError("Could not read what is staged for this file.");
    let before: string;
    try {
      before = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(staged);
    } catch {
      throw new IdeError("This file is not UTF-8 text. Stage the whole file instead.");
    }
    // The page works with plain line ends; the staged file keeps the ones (and the mark at its start) it had.
    let text = body.text.replace(/\r\n?/g, "\n");
    if (before.includes("\r\n")) text = text.replace(/\n/g, "\r\n");
    if (before.startsWith("\uFEFF") && !text.startsWith("\uFEFF")) text = `\uFEFF${text}`;
    const hashed = await this.git(at, ["hash-object", "-w", "--no-filters", "--stdin"], { input: text });
    const hash = hashed.out.trim();
    if (!hashed.ok || !/^[0-9a-f]{40,64}$/.test(hash)) throw new IdeError(`Could not stage this part: ${hashed.err || "git failed"}`);
    await this.must(at, ["update-index", "--cacheinfo", entry[1]!, hash, rel], "Could not stage this part");
    return this.statusOf(at);
  }

  /**
   * Who last changed each line. With `text` (what the editor holds, unsaved changes and all) the
   * lines are those of the text, and the ones not committed yet say so.
   */
  async blame(body: { path?: unknown; text?: unknown }): Promise<Blame> {
    const { path } = this.open(body.path);
    const at = await this.repo(path);
    const repo = at.top;
    const rel = relative(repo, path).split(sep).join("/");
    const given = typeof body.text === "string" && body.text.length <= MAX_TEXT_BYTES ? body.text : undefined;
    const args = ["--literal-pathspecs", "blame", "--porcelain", ...(given === undefined ? [] : ["--contents", "-"]), "--", rel];
    const ran = await this.git(at, args, { input: given, timeoutMs: 30_000 });
    if (!ran.ok) throw new IdeError(/no such path|fatal: no such ref|does not have any commits/i.test(ran.err) ? "This file has not been committed yet." : `Could not read who changed this file: ${ran.err || "git took too long"}`, 404);
    const blame: Blame = { lines: [], commits: {} };
    let current = "";
    for (const line of ran.out.split("\n")) {
      const head = /^([0-9a-f]{40,64}) \d+ \d+/.exec(line);
      if (head) {
        current = head[1]!;
        blame.commits[current] ??= { author: "", at: 0, summary: "" };
      } else if (line.startsWith("\t")) blame.lines.push(current);
      else if (!current) continue;
      else if (line.startsWith("author ")) blame.commits[current]!.author = line.slice(7);
      else if (line.startsWith("author-time ")) blame.commits[current]!.at = Number(line.slice(12)) * 1000;
      else if (line.startsWith("summary ")) blame.commits[current]!.summary = line.slice(8);
    }
    return blame;
  }

  async stage(body: { root?: unknown; paths?: unknown }): Promise<GitStatus> {
    const at = await this.repo(body.root);
    const repo = at.top;
    await this.must(at, ["--literal-pathspecs", "add", "-A", "--", ...this.inside(repo, body.paths)], "Could not stage");
    return this.statusOf(at);
  }

  async unstage(body: { root?: unknown; paths?: unknown }): Promise<GitStatus> {
    const at = await this.repo(body.root);
    const repo = at.top;
    const paths = this.inside(repo, body.paths);
    // Before the first commit there is no HEAD to restore from; taking the file out of the index is the same thing.
    const hasHead = (await this.git(at, ["rev-parse", "--verify", "-q", "HEAD"])).ok;
    await this.must(at, hasHead ? ["--literal-pathspecs", "restore", "--staged", "--", ...paths] : ["--literal-pathspecs", "rm", "--cached", "-r", "-q", "--", ...paths], "Could not unstage");
    return this.statusOf(at);
  }

  /** Throws away the changes to the named files: tracked files go back to what is staged, untracked ones are deleted. */
  async discard(body: { root?: unknown; paths?: unknown }): Promise<GitStatus> {
    const at = await this.repo(body.root);
    const repo = at.top;
    const paths = this.inside(repo, body.paths);
    const before = await this.statusOf(at);
    const untracked = new Set(before.files.filter((file) => file.index === "?").map((file) => file.path));
    const tracked = paths.filter((path) => !untracked.has(path));
    if (tracked.length) await this.must(at, ["--literal-pathspecs", "restore", "--worktree", "--", ...tracked], "Could not discard the changes");
    for (const path of paths) if (untracked.has(path)) rmSync(join(repo, path), { force: true, recursive: true });
    return this.statusOf(at);
  }

  /** Commits what is staged; with `all`, every change to a tracked file and every new file first. The repository's own hooks run. */
  async commit(body: { root?: unknown; message?: unknown; all?: unknown; amend?: unknown }): Promise<GitStatus & { committed: string }> {
    const at = await this.repo(body.root);
    const message = typeof body.message === "string" ? body.message.trim() : "";
    if (!message && body.amend !== true) throw new IdeError("Write a commit message.");
    // "All" is every change in the open folder, not in the whole repository: when the folder is a
    // part of a larger repository, what lies outside it is not the person's to commit from here.
    // The folder is named literally; a save's temporary file left by a daemon that stopped mid-save is left out.
    if (body.all === true) await this.must(at, ["add", "-A", "--", `:(literal)${relative(at.top, at.root).split(sep).join("/") || "."}`, SAVE_TEMP_PATHSPEC], "Could not stage");
    const args = ["commit", ...(body.amend === true ? ["--amend"] : []), ...(message ? ["-F", "-"] : ["--no-edit"])];
    const ran = await this.git(at, args, { input: message ? `${message}\n` : undefined, timeoutMs: this.timeouts.hooks });
    if (ran.timedOut) throw new IdeError(`The commit took longer than ${spoken(this.timeouts.hooks)} and was stopped. A hook of the repository's may be waiting; nothing was committed.${lockAdvice(ran)}`, 504);
    if (!ran.ok) throw new IdeError(`The commit was not made: ${ran.err || ran.out.trim()}${lockAdvice(ran)}`);
    const head = (await this.git(at, ["rev-parse", "--short", "HEAD"])).out.trim();
    return { ...(await this.statusOf(at)), committed: head };
  }

  /**
   * What a commit made now would hold, for an agent to write its message from: what is staged,
   * or, when nothing is, every change and every new file (what the panel's "Commit all" takes).
   * `given` must be one of the open folders. Only that folder is read, also when its repository
   * is larger than it, as with every other route that hands out what files hold.
   */
  async pending(given: unknown): Promise<PendingChange & { root: string }> {
    const root = this.workspace.root(given);
    await this.repo(root);
    // Git runs in the open folder itself here, not at the top of its repository.
    const here: Place = { root, top: root };
    const plain = ["--no-ext-diff", "--no-textconv", "--no-color"];
    const staged = (await this.git(here, ["diff", "--cached", "--name-only", "-z", "--", "."])).out.split("\0").some(Boolean);
    // Before the first commit there is no HEAD to compare with; what is staged is then compared with nothing, by git itself.
    const hasHead = (await this.git(here, ["rev-parse", "--verify", "-q", "HEAD"])).ok;
    const against = staged ? ["--cached"] : hasHead ? ["HEAD"] : [];
    const read = await this.git(here, ["diff", ...plain, ...against, "--", "."], { timeoutMs: 30_000 });
    if (!read.ok) throw new IdeError(`Could not read the changes: ${read.err || "git took too long"}`);
    let whole = read.out;
    const summary = (await this.git(here, ["diff", ...plain, "--stat=120", ...against, "--", "."], { timeoutMs: 30_000 })).out.trimEnd().slice(0, 6000);
    const fresh: string[] = [];
    if (!staged) {
      const listed = await this.git(here, ["ls-files", "--others", "--exclude-standard", "-z", "--", "."]);
      fresh.push(...listed.out.split("\0").filter(Boolean).slice(0, 200));
      // Git has no earlier version of a new file to compare with, so its text is given as it is,
      // while there is room. Each is read as any file of the folder is: a link that leads out of it is not followed.
      for (const name of fresh) {
        if (whole.length >= MAX_DIFF) break;
        try {
          const { path } = this.workspace.resolve(join(root, name));
          if (!statSync(path).isFile() || statSync(path).size > 64_000) continue;
          const text = readFileSync(path, "utf8");
          if (text.includes("\0")) continue;
          whole += `${whole && !whole.endsWith("\n") ? "\n" : ""}New file: ${name}\n${text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n").map((line) => `+${line}`).join("\n")}\n`;
        } catch {
          // gone since it was listed, or not to be read: its name is still in the list
        }
      }
    }
    const diff = whole.length > MAX_DIFF ? whole.slice(0, whole.lastIndexOf("\n", MAX_DIFF) + 1 || MAX_DIFF) : whole;
    const log = await this.git(here, ["log", "-n10", "--format=%s"]);
    const subjects = log.ok ? log.out.split("\n").map((line) => line.trim().slice(0, 200)).filter(Boolean) : [];
    return { root, staged, summary, diff, diffLength: whole.length, fresh, subjects };
  }

  async branches(root: unknown): Promise<{ current: string; branches: { name: string; current: boolean; upstream?: string; at: number }[] }> {
    const at = await this.repo(root);
    const out = await this.must(at, ["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)%00%(HEAD)%00%(upstream:short)%00%(committerdate:unix)", "refs/heads"], "Could not list the branches");
    const branches = out.split("\n").filter(Boolean).map((line) => {
      const [name, head, upstream, at] = line.split("\0");
      return { name: name!, current: head === "*", ...(upstream ? { upstream } : {}), at: Number(at) * 1000 };
    });
    return { current: branches.find((branch) => branch.current)?.name ?? "", branches };
  }

  /** Moves to another branch, or makes one (`create`) from where HEAD is. */
  async switchTo(body: { root?: unknown; branch?: unknown; create?: unknown }): Promise<GitStatus> {
    const at = await this.repo(body.root);
    const name = typeof body.branch === "string" ? body.branch.trim() : "";
    // The name is checked by git itself before it is used as one, so it cannot be read as an option or a path.
    if (!name || name.startsWith("-") || !(await this.git(at, ["check-ref-format", "--branch", name])).ok) throw new IdeError("That is not a branch name git accepts.");
    await this.must(at, body.create === true ? ["switch", "-c", name] : ["switch", name], body.create === true ? "Could not make the branch" : "Could not switch", this.timeouts.hooks);
    return this.statusOf(at);
  }

  /** fetch, pull (fast-forward only) or push, with what git said. Nothing is asked for: without saved credentials it fails and says so. */
  async sync(body: { root?: unknown; action?: unknown }): Promise<GitStatus & { output: string }> {
    const at = await this.repo(body.root);
    const args = body.action === "fetch" ? ["fetch", "--prune"] : body.action === "pull" ? ["pull", "--ff-only"] : body.action === "push" ? ["push"] : undefined;
    if (!args) throw new IdeError("Unknown action.");
    // A server that does not answer, or a sign-in that waits for a prompt nobody sees, would
    // otherwise hold the panel busy for good. Prompts are off already (GitRunner); this ends the rest.
    const timeoutMs = this.timeouts.network;
    let ran = await this.git(at, args, { timeoutMs });
    // A new branch has nowhere to push to yet; the usual answer is to push it to origin under its own name.
    if (!ran.ok && !ran.timedOut && body.action === "push" && /no upstream branch/.test(ran.err)) ran = await this.git(at, ["push", "--set-upstream", "origin", "HEAD"], { timeoutMs });
    if (ran.timedOut) throw new IdeError(`${capital(String(body.action))} took longer than ${spoken(timeoutMs)} and was stopped. Check the network and that git can sign in to the server, then try again.${lockAdvice(ran)}`, 504);
    if (!ran.ok) throw new IdeError(`${String(body.action)} failed: ${ran.err || ran.out.trim()}`);
    return { ...(await this.statusOf(at)), output: (ran.err || ran.out).trim().slice(0, 4000) };
  }

  async log(root: unknown, limit = 50): Promise<{ hash: string; author: string; at: number; subject: string }[]> {
    const at = await this.repo(root);
    const ran = await this.git(at, ["log", `-n${Math.min(Math.max(Math.floor(limit), 1), 500)}`, "--format=%H%x00%an%x00%at%x00%s"]);
    if (!ran.ok) return []; // a repository without commits
    return ran.out.split("\n").filter(Boolean).map((line) => {
      const [hash, author, at, subject] = line.split("\0");
      return { hash: hash!, author: author ?? "", at: Number(at) * 1000, subject: subject ?? "" };
    });
  }

  // ---- the past: a file's commits, a commit's files, a file at a commit ----

  /** The repository a path is in, for a path whose folder may be gone by now (a file as it was before its folder was deleted). */
  private async repoAbove(root: string, path: string): Promise<Place> {
    let folder = existsSync(path) && statSync(path).isDirectory() ? path : dirname(path);
    while (!existsSync(folder) && dirname(folder) !== folder) folder = dirname(folder);
    const top = await this.runner.run(root, folder, ["rev-parse", "--show-toplevel"]);
    if (!top.ok) throw new IdeError("This folder is not in a git repository.", 404);
    return { root, top: canonical(top.out.trim()) };
  }

  /** A checked path as git names it inside `repo`. */
  private relIn(repo: string, path: string): string {
    const rel = relative(repo, path).split(sep).join("/");
    if (!within(repo, path) || !rel || rel.startsWith("../")) throw new IdeError("That is not a file of this repository.");
    return rel;
  }

  /** The full hash of the commit the page named. The name is held to the letters of a hash, so git reads it as nothing else. */
  private async commitOf(at: Place, given: unknown): Promise<string> {
    if (typeof given !== "string" || !REV.test(given)) throw new IdeError("That is not a commit.");
    const ran = await this.git(at, ["rev-parse", "--verify", "--quiet", `${given}^{commit}`]);
    const hash = ran.out.trim();
    if (!ran.ok || !HASH.test(hash)) throw new IdeError("That commit is not in this repository.", 404);
    return hash;
  }

  /**
   * The commits that touched a file, newest first, following it through renames. `skip` and
   * `limit` page through them; each commit says where the file was then, so that version can be asked for.
   */
  async fileLog(body: { path?: unknown; skip?: unknown; limit?: unknown }): Promise<FileHistory> {
    const { root, path } = this.open(body.path);
    if (existsSync(path) && statSync(path).isDirectory()) throw new IdeError("That is a folder.");
    const at = await this.repoAbove(root, path);
    const repo = at.top;
    const rel = this.relIn(repo, path);
    const whole = (value: unknown, least: number, most: number, otherwise: number) => (typeof value === "number" && Number.isFinite(value) ? Math.min(Math.max(Math.floor(value), least), most) : otherwise);
    const limit = whole(body.limit, 1, 200, 50);
    const skip = whole(body.skip, 0, 20_000, 0);
    // One more than asked for, to know whether there are older ones. The commits to pass over are read too and
    // dropped below: git loses a renamed file's trail when it is told to skip them itself. Each commit starts with
    // a byte no hash has; the names come apart at NUL bytes, so a name with a space, a quote or a line break in it
    // is still one name.
    const ran = await this.git(at, ["--literal-pathspecs", "log", "--follow", `-n${skip + limit + 1}`, "-z", "--name-status", "--no-ext-diff", "--no-textconv", "--format=%x01%H%x00%P%x00%at%x00%an%x00%s%x00", "--", rel], { timeoutMs: 30_000 });
    if (!ran.ok) {
      // A repository without commits has no history to read, which is not a failure.
      if (/does not have any commits|bad default revision|unknown revision/i.test(ran.err)) return { repo, path: rel, commits: [], more: false };
      throw new IdeError(`Could not read the history of this file: ${ran.err || "git took too long"}`);
    }
    const commits: FileCommit[] = [];
    const parts = ran.out.split("\0");
    // The name the file has in the commit being read: it changes on the way back through a rename.
    let name = rel;
    for (let i = 0; i < parts.length; i++) {
      const start = parts[i]!.replace(/^\n+/, "");
      const hash = start.startsWith("\x01") ? start.slice(1) : "";
      if (!HASH.test(hash) || i + 4 >= parts.length) continue;
      const commit: FileCommit = { hash, parent: parts[i + 1]!.split(" ")[0] || null, at: Number(parts[i + 2]) * 1000, author: parts[i + 3]!, subject: parts[i + 4]!, path: name, status: "" };
      i += 4;
      // What the commit did to the file follows, unless the next commit does (git says nothing for a merge).
      while (i + 1 < parts.length && !parts[i + 1]!.replace(/^\n+/, "")) i++;
      const status = (parts[i + 1] ?? "").replace(/^\n+/, "");
      if (/^[ACDMRT]\d*$/.test(status)) {
        commit.status = status[0]!;
        if ((status[0] === "R" || status[0] === "C") && i + 3 < parts.length) {
          commit.from = parts[i + 2]!;
          commit.path = parts[i + 3]!;
          i += 3;
        } else if (i + 2 < parts.length) {
          commit.path = parts[i + 2]!;
          i += 2;
        }
      }
      name = commit.from ?? commit.path;
      commits.push(commit);
    }
    return { repo, path: rel, commits: commits.slice(skip, skip + limit), more: commits.length > skip + limit };
  }

  /**
   * A file as it was at a commit. The path is where the file was then, which may be a name it no
   * longer has; it is held to the open folders like any other. A file the commit does not have
   * is answered with no text (one side of an added or a deleted file); one that is not text, or
   * is larger than the editor opens, is refused.
   */
  async fileAt(body: { path?: unknown; rev?: unknown }): Promise<FileAtCommit> {
    const { root, path } = this.open(body.path);
    const at = await this.repoAbove(root, path);
    const repo = at.top;
    const rel = this.relIn(repo, path);
    const rev = await this.commitOf(at, body.rev);
    const spec = `${rev}:${rel}`;
    const kind = await this.git(at, ["cat-file", "-t", spec]);
    if (!kind.ok || kind.out.trim() !== "blob") return { repo, path: rel, rev, text: null };
    const size = await this.git(at, ["cat-file", "-s", spec]);
    if (!size.ok || !(Number(size.out.trim()) <= MAX_TEXT_BYTES)) throw new IdeError("This version of the file is too large to show here.", 413);
    const bytes = await this.blob(at, spec);
    if (!bytes) throw new IdeError("Could not read this version of the file.");
    const utf16 = bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe;
    // The same test as for a file on disk (files.ts): a zero byte does not occur in text.
    if (!utf16 && bytes.subarray(0, 8192).includes(0)) throw new IdeError("This version of the file is not text.", 415);
    const bom = utf16 || (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf);
    const raw = utf16 ? new TextDecoder("utf-16le").decode(bytes.subarray(2)) : new TextDecoder("utf-8").decode(bom ? bytes.subarray(3) : bytes);
    return { repo, path: rel, rev, text: raw.replace(/\r\n?/g, "\n") };
  }

  /** What one commit is: who made it, when, its message, and the files it changed against the commit before it. */
  async show(body: { root?: unknown; rev?: unknown }): Promise<CommitDetail> {
    const at = await this.repo(body.root);
    const repo = at.top;
    const hash = await this.commitOf(at, body.rev);
    const head = (await this.must(at, ["show", "--no-patch", "--format=%P%x00%an%x00%at%x00%B", hash], "Could not read the commit")).split("\0");
    const parents = (head[0] ?? "").split(" ").filter((parent) => HASH.test(parent));
    const message = (head.slice(3).join("\0")).trim().slice(0, MAX_MESSAGE_CHARS);
    const detail: CommitDetail = { repo, hash, parent: parents[0] ?? null, parents: parents.length, author: head[1] ?? "", at: Number(head[2]) * 1000, subject: message.split("\n")[0] ?? "", message, files: [], left: 0 };
    // Against the first parent, so a merge shows what it brought in; the first commit against nothing.
    const range = detail.parent ? [detail.parent, hash] : ["--root", "--no-commit-id", hash];
    const diff = (how: string) => this.git(at, ["diff-tree", "-r", "-M", "-z", how, "--no-ext-diff", "--no-textconv", ...range], { timeoutMs: 30_000 });
    const [names, counts] = await Promise.all([diff("--name-status"), diff("--numstat")]);
    if (!names.ok || !counts.ok) throw new IdeError(`Could not read what the commit changed: ${names.err || counts.err || "git took too long"}`);
    const byPath = new Map<string, CommitFile>();
    const listed = names.out.split("\0");
    for (let i = 0; i + 1 < listed.length; i++) {
      const status = listed[i]!;
      if (!/^[ACDMRTUX]\d*$/.test(status)) continue;
      const renamed = (status[0] === "R" || status[0] === "C") && i + 2 < listed.length;
      const file: CommitFile = renamed ? { path: listed[i + 2]!, from: listed[i + 1]!, status: status[0]!, added: null, removed: null } : { path: listed[i + 1]!, status: status[0]!, added: null, removed: null };
      i += renamed ? 2 : 1;
      detail.files.push(file);
      byPath.set(file.path, file);
    }
    // "added <tab> removed <tab> path", or for a renamed file an empty path followed by the old name and the new.
    const counted = counts.out.split("\0");
    for (let i = 0; i < counted.length; i++) {
      const fields = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(counted[i]!);
      if (!fields) continue;
      let path = fields[3]!;
      if (!path && i + 2 < counted.length) { path = counted[i + 2]!; i += 2; }
      const file = byPath.get(path);
      if (file && fields[1] !== "-") { file.added = Number(fields[1]); file.removed = Number(fields[2]); }
    }
    detail.left = Math.max(0, detail.files.length - MAX_COMMIT_FILES);
    detail.files = detail.files.slice(0, MAX_COMMIT_FILES);
    return detail;
  }

  // ---- stashes ----

  private async stashes(at: Place): Promise<Stash[]> {
    const ran = await this.git(at, ["stash", "list", `-n${MAX_STASHES}`, "--format=%H%x00%ct%x00%gs"]);
    if (!ran.ok) return [];
    return ran.out.split("\n").filter(Boolean).map((line, index) => {
      const [hash, at, ...subject] = line.split("\0");
      return { index, hash: hash ?? "", at: Number(at) * 1000, subject: subject.join(" ").slice(0, 300) };
    });
  }

  /**
   * The stashes of a repository: listing them, putting the changes away (`push`, new files
   * included), bringing one back (`apply`, or `pop` which also takes it off the list) and
   * throwing one away (`drop`). A stash is named by its place in the list as a number, which is
   * made into git's own name for it here; with `hash` the daemon first checks that this place
   * still holds the stash the page was looking at, since anything else that stashes moves them all.
   */
  async stash(body: { root?: unknown; action?: unknown; index?: unknown; hash?: unknown; message?: unknown }): Promise<{ stashes: Stash[]; status?: GitStatus; conflicts?: true }> {
    const at = await this.repo(body.root);
    const action = body.action;
    if (action === "list") return { stashes: await this.stashes(at) };
    if (action === "push") {
      const message = typeof body.message === "string" ? body.message.replace(/\s+/g, " ").trim().slice(0, 200) : "";
      if (!(await this.status(body.root)).files.length) throw new IdeError("There is nothing to stash.");
      // The note is one argument joined to its option, so a note that starts with a dash is still a note.
      const ran = await this.git(at, ["stash", "push", "--include-untracked", ...(message ? [`--message=${message}`] : [])]);
      if (!ran.ok) throw new IdeError(`The changes were not stashed: ${ran.err || ran.out.trim() || "git failed"}`);
      return { stashes: await this.stashes(at), status: await this.status(body.root) };
    }
    if (action !== "apply" && action !== "pop" && action !== "drop") throw new IdeError("Unknown action.");
    const index = body.index;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= 100_000) throw new IdeError("That is not a stash.");
    const name = `stash@{${index}}`;
    const there = await this.git(at, ["rev-parse", "--verify", "--quiet", name]);
    if (!there.ok) throw new IdeError("That stash is no longer there.", 404);
    if (body.hash !== undefined && (typeof body.hash !== "string" || !HASH.test(body.hash) || there.out.trim() !== body.hash)) throw new IdeError("The list of stashes has changed. Look at it again.", 409);
    const ran = await this.git(at, ["stash", action, name]);
    // Changes that do not fit on top of what is there now come back as conflicts in the files. That is
    // an answer, not a failure: the files are marked, and git keeps the stash on the list.
    const conflicts = !ran.ok && action !== "drop" && /CONFLICT/.test(`${ran.out}\n${ran.err}`);
    if (!ran.ok && !conflicts) throw new IdeError(`${action === "drop" ? "The stash was not dropped" : "The stash could not be brought back"}: ${(ran.err || ran.out.trim() || "git failed").slice(0, 2000)}`, 409);
    return { stashes: await this.stashes(at), status: await this.status(body.root), ...(conflicts ? { conflicts: true as const } : {}) };
  }
}
