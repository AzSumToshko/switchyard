// Git for the editor's own panel: what changed, staging (whole files, or one changed part of a
// file), committing, branches, who last changed each line, and the text a file had at the last
// commit (for the marks beside changed lines and the side-by-side view).
//
// Every command is an argument list with "--" before paths, never a shell line. The daemon turns
// off core.fsmonitor for every git it starts (src/daemon.ts), so a repository cannot name a
// program for these commands to run.
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { canonical } from "../gitops";
import { MAX_DIFF, type PendingChange } from "./commitmessage";
import { MAX_TEXT_BYTES } from "./files";
import { IdeError, within, type Workspace } from "./workspace";

export interface GitFile {
  /** Path inside the repository, with "/" between folders. */
  path: string;
  /** The staged side: "M" modified, "A" added, "D" deleted, "R" renamed, "." unchanged, "?" untracked, "U" conflicted. */
  index: string;
  /** The same for the working files. */
  worktree: string;
  /** Where a renamed file came from. */
  from?: string;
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

/** Who last changed the lines of a file. */
export interface Blame {
  /** For each line of the text, the commit it comes from; forty zeros for a line that is not committed yet. */
  lines: string[];
  commits: Record<string, { author: string; at: number; summary: string }>;
}

interface Ran { ok: boolean; out: string; err: string }

async function git(cwd: string, args: string[], options: { env?: Record<string, string>; input?: string; timeoutMs?: number } = {}): Promise<Ran> {
  try {
    const child = Bun.spawn(["git", "-C", cwd, ...args], {
      timeout: options.timeoutMs,
      stdout: "pipe", stderr: "pipe", stdin: options.input === undefined ? "ignore" : "pipe", windowsHide: true,
      // Never a prompt in a window nobody sees: a command that needs a password fails and says so.
      // Nor a write nobody asked for: reading the status may not refresh the index file, which the watcher would
      // report as a change in git and the interface would answer by reading the status again.
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_OPTIONAL_LOCKS: "0", ...options.env },
    });
    if (options.input !== undefined && child.stdin) {
      child.stdin.write(options.input);
      await child.stdin.end();
    }
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { ok: code === 0, out, err: err.trim() };
  } catch (err) {
    return { ok: false, out: "", err: (err as Error).message };
  }
}

/** A file as git stores it, byte for byte; null when git has none under that name. */
async function blob(cwd: string, spec: string): Promise<Uint8Array | null> {
  try {
    const child = Bun.spawn(["git", "-C", cwd, "cat-file", "blob", spec], { stdout: "pipe", stderr: "ignore", stdin: "ignore", windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
    const [bytes, code] = await Promise.all([new Response(child.stdout).arrayBuffer(), child.exited]);
    return code === 0 ? new Uint8Array(bytes) : null;
  } catch {
    return null;
  }
}

async function must(cwd: string, args: string[], what: string): Promise<string> {
  const ran = await git(cwd, args);
  if (!ran.ok) throw new IdeError(`${what}: ${ran.err || ran.out.trim() || "git failed"}`);
  return ran.out;
}

export class Git {
  constructor(private readonly workspace: Workspace) {}

  /** The repository a folder of the workspace is in. */
  private async repo(given: unknown): Promise<string> {
    const { path } = this.workspace.resolve(given);
    const folder = existsSync(path) && statSync(path).isDirectory() ? path : join(path, "..");
    const top = await git(folder, ["rev-parse", "--show-toplevel"]);
    if (!top.ok) throw new IdeError("This folder is not in a git repository.", 404);
    return canonical(top.out.trim());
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

  async status(root: unknown): Promise<GitStatus> {
    const repo = await this.repo(root);
    const out = await must(repo, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"], "Could not read the changes");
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
        status.files.push({ path: line.split(" ").slice(10).join(" "), index: "U", worktree: "U" });
      } else if (line.startsWith("? ")) status.files.push({ path: line.slice(2), index: "?", worktree: "?" });
    }
    return status;
  }

  /**
   * The text of a file at the last commit and as staged, for comparing with what is in the
   * editor. A side that does not exist (a new file, a deleted one) is null.
   */
  async versions(given: unknown): Promise<{ repo: string; path: string; head: string | null; index: string | null }> {
    const { path } = this.workspace.resolve(given);
    const repo = await this.repo(path);
    const rel = relative(repo, path).split(sep).join("/");
    const show = async (spec: string): Promise<string | null> => {
      const size = await git(repo, ["cat-file", "-s", spec]);
      if (!size.ok || Number(size.out.trim()) > MAX_TEXT_BYTES) return null;
      const ran = await git(repo, ["show", "--no-textconv", spec]);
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
    const { path } = this.workspace.resolve(body.path);
    if (typeof body.text !== "string" || body.text.length > MAX_TEXT_BYTES) throw new IdeError("The text to stage is missing or too large.");
    const repo = await this.repo(path);
    const rel = relative(repo, path).split(sep).join("/");
    // The file must be in the index already, as one plain file: its entry is replaced, never invented.
    const listed = await git(repo, ["--literal-pathspecs", "ls-files", "-s", "-z", "--", rel]);
    const entries = listed.out.split("\0").filter(Boolean);
    const entry = entries.length === 1 ? /^(100644|100755) [0-9a-f]+ 0\t/.exec(entries[0]!) : null;
    if (!listed.ok || !entry) throw new IdeError("Git does not have this file yet, or it is in a conflict. Stage the whole file instead.");
    const staged = await blob(repo, `:${rel}`);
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
    const hashed = await git(repo, ["hash-object", "-w", "--no-filters", "--stdin"], { input: text });
    const hash = hashed.out.trim();
    if (!hashed.ok || !/^[0-9a-f]{40,64}$/.test(hash)) throw new IdeError(`Could not stage this part: ${hashed.err || "git failed"}`);
    await must(repo, ["update-index", "--cacheinfo", entry[1]!, hash, rel], "Could not stage this part");
    return this.status(repo);
  }

  /**
   * Who last changed each line. With `text` (what the editor holds, unsaved changes and all) the
   * lines are those of the text, and the ones not committed yet say so.
   */
  async blame(body: { path?: unknown; text?: unknown }): Promise<Blame> {
    const { path } = this.workspace.resolve(body.path);
    const repo = await this.repo(path);
    const rel = relative(repo, path).split(sep).join("/");
    const given = typeof body.text === "string" && body.text.length <= MAX_TEXT_BYTES ? body.text : undefined;
    const args = ["--literal-pathspecs", "blame", "--porcelain", ...(given === undefined ? [] : ["--contents", "-"]), "--", rel];
    const ran = await git(repo, args, { input: given, timeoutMs: 30_000 });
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
    const repo = await this.repo(body.root);
    await must(repo, ["--literal-pathspecs", "add", "-A", "--", ...this.inside(repo, body.paths)], "Could not stage");
    return this.status(repo);
  }

  async unstage(body: { root?: unknown; paths?: unknown }): Promise<GitStatus> {
    const repo = await this.repo(body.root);
    const paths = this.inside(repo, body.paths);
    // Before the first commit there is no HEAD to restore from; taking the file out of the index is the same thing.
    const hasHead = (await git(repo, ["rev-parse", "--verify", "-q", "HEAD"])).ok;
    await must(repo, hasHead ? ["--literal-pathspecs", "restore", "--staged", "--", ...paths] : ["--literal-pathspecs", "rm", "--cached", "-r", "-q", "--", ...paths], "Could not unstage");
    return this.status(repo);
  }

  /** Throws away the changes to the named files: tracked files go back to what is staged, untracked ones are deleted. */
  async discard(body: { root?: unknown; paths?: unknown }): Promise<GitStatus> {
    const repo = await this.repo(body.root);
    const paths = this.inside(repo, body.paths);
    const before = await this.status(repo);
    const untracked = new Set(before.files.filter((file) => file.index === "?").map((file) => file.path));
    const tracked = paths.filter((path) => !untracked.has(path));
    if (tracked.length) await must(repo, ["--literal-pathspecs", "restore", "--worktree", "--", ...tracked], "Could not discard the changes");
    for (const path of paths) if (untracked.has(path)) rmSync(join(repo, path), { force: true, recursive: true });
    return this.status(repo);
  }

  /** Commits what is staged; with `all`, every change to a tracked file and every new file first. The repository's own hooks run. */
  async commit(body: { root?: unknown; message?: unknown; all?: unknown; amend?: unknown }): Promise<GitStatus & { committed: string }> {
    const repo = await this.repo(body.root);
    const message = typeof body.message === "string" ? body.message.trim() : "";
    if (!message && body.amend !== true) throw new IdeError("Write a commit message.");
    if (body.all === true) await must(repo, ["add", "-A"], "Could not stage");
    const args = ["commit", ...(body.amend === true ? ["--amend"] : []), ...(message ? ["-F", "-"] : ["--no-edit"])];
    const ran = await git(repo, args, { input: message ? `${message}\n` : undefined });
    if (!ran.ok) throw new IdeError(`The commit was not made: ${ran.err || ran.out.trim()}`);
    const head = (await git(repo, ["rev-parse", "--short", "HEAD"])).out.trim();
    return { ...(await this.status(repo)), committed: head };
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
    const plain = ["--no-ext-diff", "--no-textconv", "--no-color"];
    const staged = (await git(root, ["diff", "--cached", "--name-only", "-z", "--", "."])).out.split("\0").some(Boolean);
    // Before the first commit there is no HEAD to compare with; what is staged is then compared with nothing, by git itself.
    const hasHead = (await git(root, ["rev-parse", "--verify", "-q", "HEAD"])).ok;
    const against = staged ? ["--cached"] : hasHead ? ["HEAD"] : [];
    const read = await git(root, ["diff", ...plain, ...against, "--", "."], { timeoutMs: 30_000 });
    if (!read.ok) throw new IdeError(`Could not read the changes: ${read.err || "git took too long"}`);
    let whole = read.out;
    const summary = (await git(root, ["diff", ...plain, "--stat=120", ...against, "--", "."], { timeoutMs: 30_000 })).out.trimEnd().slice(0, 6000);
    const fresh: string[] = [];
    if (!staged) {
      const listed = await git(root, ["ls-files", "--others", "--exclude-standard", "-z", "--", "."]);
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
    const log = await git(root, ["log", "-n10", "--format=%s"]);
    const subjects = log.ok ? log.out.split("\n").map((line) => line.trim().slice(0, 200)).filter(Boolean) : [];
    return { root, staged, summary, diff, diffLength: whole.length, fresh, subjects };
  }

  async branches(root: unknown): Promise<{ current: string; branches: { name: string; current: boolean; upstream?: string; at: number }[] }> {
    const repo = await this.repo(root);
    const out = await must(repo, ["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)%00%(HEAD)%00%(upstream:short)%00%(committerdate:unix)", "refs/heads"], "Could not list the branches");
    const branches = out.split("\n").filter(Boolean).map((line) => {
      const [name, head, upstream, at] = line.split("\0");
      return { name: name!, current: head === "*", ...(upstream ? { upstream } : {}), at: Number(at) * 1000 };
    });
    return { current: branches.find((branch) => branch.current)?.name ?? "", branches };
  }

  /** Moves to another branch, or makes one (`create`) from where HEAD is. */
  async switchTo(body: { root?: unknown; branch?: unknown; create?: unknown }): Promise<GitStatus> {
    const repo = await this.repo(body.root);
    const name = typeof body.branch === "string" ? body.branch.trim() : "";
    // The name is checked by git itself before it is used as one, so it cannot be read as an option or a path.
    if (!name || name.startsWith("-") || !(await git(repo, ["check-ref-format", "--branch", name])).ok) throw new IdeError("That is not a branch name git accepts.");
    await must(repo, body.create === true ? ["switch", "-c", name] : ["switch", name], body.create === true ? "Could not make the branch" : "Could not switch");
    return this.status(repo);
  }

  /** fetch, pull (fast-forward only) or push, with what git said. Nothing is asked for: without saved credentials it fails and says so. */
  async sync(body: { root?: unknown; action?: unknown }): Promise<GitStatus & { output: string }> {
    const repo = await this.repo(body.root);
    const args = body.action === "fetch" ? ["fetch", "--prune"] : body.action === "pull" ? ["pull", "--ff-only"] : body.action === "push" ? ["push"] : undefined;
    if (!args) throw new IdeError("Unknown action.");
    let ran = await git(repo, args);
    // A new branch has nowhere to push to yet; the usual answer is to push it to origin under its own name.
    if (!ran.ok && body.action === "push" && /no upstream branch/.test(ran.err)) ran = await git(repo, ["push", "--set-upstream", "origin", "HEAD"]);
    if (!ran.ok) throw new IdeError(`${String(body.action)} failed: ${ran.err || ran.out.trim()}`);
    return { ...(await this.status(repo)), output: (ran.err || ran.out).trim().slice(0, 4000) };
  }

  async log(root: unknown, limit = 50): Promise<{ hash: string; author: string; at: number; subject: string }[]> {
    const repo = await this.repo(root);
    const ran = await git(repo, ["log", `-n${Math.min(Math.max(Math.floor(limit), 1), 500)}`, "--format=%H%x00%an%x00%at%x00%s"]);
    if (!ran.ok) return []; // a repository without commits
    return ran.out.split("\n").filter(Boolean).map((line) => {
      const [hash, author, at, subject] = line.split("\0");
      return { hash: hash!, author: author ?? "", at: Number(at) * 1000, subject: subject ?? "" };
    });
  }
}
