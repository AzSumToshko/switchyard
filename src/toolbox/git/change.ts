// The git tools that change the repository on this computer: staging, committing, switching and
// making branches, setting work aside. None of them reaches the network.
//
// - A commit never takes in what looks like a secret: files named like .env or a key, or added lines
//   that reportkit's patterns would hide, binary and UTF-16 files included (scan.ts). It refuses with
//   the file names and line numbers, never the text, and looks again at the commit the hooks leave.
// - Switching never carries uncommitted changes along without saying so, and refuses when they would
//   land on another commit.
// - A stash is always pushed with a message of its own and found again by it: the stash list is shared
//   by every worktree of the repository and by every agent working in them, so a bare stash or pop
//   could take somebody else's.
import { randomBytes } from "node:crypto";
import { FLOW } from "../../gitops";
import { redact } from "../../reportkit";
import { slug, ToolError, type Caller, type ToolResult } from "../outputs";
import { answer, currentBranch, cutLine, git, gitFailure, gitMust, pathsOf, REPO_DATA, repoOf, revArg, secretLookingFile, trackedChanges, untrackedCount, validBranch } from "./run";
import { scanCommits, scanStaged, textHolds, unreadableList, whereFound } from "./scan";

const listed = (names: string[], max = 10) => `${names.slice(0, max).join(", ")}${names.length > max ? ` and ${names.length - max} more` : ""}`;

/** Names staged in the index, NUL-separated output read. `added` leaves out what is staged for deletion. */
async function stagedNames(cwd: string, added = false): Promise<string[]> {
  const out = await gitMust(cwd, ["diff", "--cached", "--name-only", "-z", "--no-relative", "--no-renames", ...(added ? ["--diff-filter=d"] : [])], "Git could not read what is staged", { reading: true });
  return out.split("\0").filter(Boolean);
}

async function hasHead(cwd: string): Promise<boolean> {
  return (await git(cwd, ["rev-parse", "--verify", "-q", "HEAD"], { reading: true, timeoutMs: 10_000 })).ok;
}

// ---------------- staging ----------------

export async function gitStage(caller: Caller, args: { folder?: string; paths?: string[]; all?: boolean }): Promise<ToolResult> {
  const repo = await repoOf(caller, args.folder, caller.signal);
  const paths = pathsOf(caller, repo, args.paths);
  if (!paths.length && !args.all) throw new ToolError("Give paths, or all: true to stage every change in the repository.");
  const ran = await git(repo.cwd, args.all && !paths.length ? ["add", "--all"] : ["--literal-pathspecs", "add", "--", ...paths], { timeoutMs: 120_000, signal: caller.signal });
  if (!ran.ok) throw gitFailure(ran, "Git could not stage that");
  const staged = await stagedNames(repo.cwd);
  const secret = (await stagedNames(repo.cwd, true)).filter(secretLookingFile);
  return {
    text: answer([
      staged.length ? `Staged now (${staged.length}): ${listed(staged, 30)}.` : "Nothing is staged (there was nothing to add).",
      ...(secret.length ? [`Careful: ${listed(secret)} look${secret.length === 1 ? "s" : ""} like a file of secrets; git_commit will refuse it. git_unstage takes it out again, and .gitignore keeps it out.`] : []),
    ].join("\n"), 20_000, REPO_DATA),
  };
}

export async function gitUnstage(caller: Caller, args: { folder?: string; paths?: string[]; all?: boolean }): Promise<ToolResult> {
  const repo = await repoOf(caller, args.folder, caller.signal);
  const paths = pathsOf(caller, repo, args.paths);
  if (!paths.length && !args.all) throw new ToolError("Give paths, or all: true to unstage everything.");
  // Only the index changes: the files in the folder stay as they are.
  const argv = (await hasHead(repo.cwd))
    ? ["--literal-pathspecs", "reset", "-q", "--", ...(paths.length ? paths : [repo.root])]
    : ["--literal-pathspecs", "rm", "--cached", "-r", "-q", "--ignore-unmatch", "--", ...(paths.length ? paths : [repo.root])];
  const ran = await git(repo.cwd, argv, { timeoutMs: 120_000, signal: caller.signal });
  if (!ran.ok) throw gitFailure(ran, "Git could not unstage that");
  const staged = await stagedNames(repo.cwd);
  return { text: answer(`Unstaged; the files themselves are unchanged. ${staged.length ? `Still staged (${staged.length}): ${listed(staged, 30)}.` : "Nothing is staged now."}`, 20_000, REPO_DATA) };
}

// ---------------- committing ----------------

export { secretsInPatch, type SecretHit } from "./scan";

export async function gitCommit(caller: Caller, args: { folder?: string; message: string }): Promise<ToolResult> {
  const repo = await repoOf(caller, args.folder, caller.signal);
  const message = String(args.message ?? "").replace(/\r\n/g, "\n").trim();
  if (!message) throw new ToolError("Give a message: a commit without one is refused.");
  if (message.length > 20_000) throw new ToolError("The message is longer than 20000 characters.");
  if (await textHolds(message, "", caller.signal)) throw new ToolError("The commit message looks like it holds a secret (a token, a key or a password). Nothing was committed; write it without that.");
  const staged = await stagedNames(repo.root);
  if (!staged.length) throw new ToolError("Nothing is staged, so there is nothing to commit. git_stage adds files first; git_status shows what changed.");
  const named = (await stagedNames(repo.root, true)).filter(secretLookingFile);
  if (named.length) {
    throw new ToolError(`Refused: ${listed(named)} look${named.length === 1 ? "s" : ""} like ${named.length === 1 ? "a file" : "files"} of secrets (.env, a key or certificate, credentials). Nothing was committed. Take ${named.length === 1 ? "it" : "them"} out with git_unstage and keep ${named.length === 1 ? "it" : "them"} out with .gitignore; a template without values can be named .env.example.`);
  }
  const scan = await scanStaged(repo.root, caller.signal);
  if (scan.tooLarge) throw new ToolError("Refused: the staged change is larger than 16 MB, too large to look through for secrets. Commit it in smaller parts.");
  if (scan.hits.length) {
    throw new ToolError(`Refused: what is staged looks like it holds a secret (a token, a key or a password) in ${whereFound(scan)}. Nothing was committed. Keep the value out of the repository (an environment variable, or Switchyard's secret store), stage the files again, and commit.`);
  }
  if (scan.unreadable.length) throw new ToolError(`Refused: what is staged holds files that cannot be looked through for secrets: ${unreadableList(scan)}. Nothing was committed. Leave ${scan.unreadable.length === 1 ? "it" : "them"} out (git_unstage), or ask the user to commit ${scan.unreadable.length === 1 ? "it" : "them"}.`);
  // The repository's hooks run, as they would for the user; the message travels on standard input.
  const ran = await git(repo.cwd, ["commit", "-q", "--cleanup=strip", "-F", "-"], { input: `${message}\n`, timeoutMs: 300_000, signal: caller.signal });
  if (!ran.ok) throw gitFailure(ran, "The commit failed");
  // A hook may have staged more on the way (a formatter, a generated file): the commit made is looked through as well.
  // A look that could not finish counts as one that found something: the commit is taken back.
  let unfinished: string | undefined;
  const afterHooks = await scanCommits(repo.root, ["-1", "HEAD"], caller.signal).catch((error: unknown) => {
    unfinished = String((error as Error)?.message ?? error);
    return { hits: [], unreadable: [], tooLarge: false, commits: 1 };
  });
  if (unfinished || afterHooks.hits.length || afterHooks.unreadable.length || afterHooks.tooLarge) {
    const root = !(await git(repo.cwd, ["rev-parse", "--verify", "-q", "HEAD~1"], { reading: true, timeoutMs: 10_000 })).ok;
    const undone = await git(repo.cwd, root ? ["update-ref", "-d", "HEAD"] : ["reset", "-q", "--soft", "HEAD~1"], { timeoutMs: 60_000 });
    const what = unfinished ? `could not be looked through for secrets (${unfinished})` : afterHooks.hits.length ? `looks like it holds a secret in ${whereFound(afterHooks)}` : afterHooks.tooLarge ? "is too large to look through for secrets" : `has files that cannot be looked through for secrets: ${unreadableList(afterHooks)}`;
    throw new ToolError(`Refused: the repository's hooks changed what was committed, and the commit ${what}. ${undone.ok ? "The commit was taken back; its changes are staged, as the hooks left them." : "Taking it back failed: ask the user to look at the last commit before anything is pushed."}`);
  }
  const made = await gitMust(repo.cwd, ["log", "-1", "--format=%h%x1f%s", "--shortstat"], "Git could not read the commit", { reading: true });
  const [first, ...rest] = made.trim().split("\n");
  const [hash, subject] = first!.split("\x1f");
  const branch = await currentBranch(repo.cwd);
  const binaries = scan.binaries?.length ? `\nBinary files, not read as text: ${unreadableList(scan, scan.binaries)}.` : "";
  return { text: answer(`Committed ${hash} on ${branch ?? "a detached HEAD"}: ${cutLine(subject ?? "", 120)}${rest.join(" ").trim() ? ` (${rest.join(" ").trim()})` : ""}.${binaries}`, 4000) };
}

// ---------------- switching and branches ----------------

/** Shared branch names a repository working with dev, uat and prod (or develop, staging, production) has: one list with the phone's commits (src/gitops.ts). */
export { FLOW };
export const MAIN_NAMES = new Set(["main", "master"]);

/** The names of the branches a repository has here and on its remotes (as last fetched), without the remote's name. */
export async function branchNames(cwd: string): Promise<{ local: Set<string>; remote: Map<string, Set<string>> }> {
  const out = (await git(cwd, ["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes"], { reading: true, timeoutMs: 15_000 })).out;
  const local = new Set<string>();
  const remote = new Map<string, Set<string>>();
  for (const ref of out.split("\n").map((line) => line.trim()).filter(Boolean)) {
    if (ref.startsWith("refs/heads/")) local.add(ref.slice(11));
    else {
      const [name, ...rest] = ref.slice(13).split("/");
      if (!rest.length || rest.join("/") === "HEAD") continue;
      if (!remote.has(name!)) remote.set(name!, new Set());
      remote.get(name!)!.add(rest.join("/"));
    }
  }
  return { local, remote };
}

/** Whether a repository works with dev/uat/prod-style shared branches and has no branch of this main name anywhere. */
export function flowWithoutMain(name: string, names: { local: Set<string>; remote: Map<string, Set<string>> }): string[] | undefined {
  if (!MAIN_NAMES.has(name)) return undefined;
  const all = [...names.local, ...[...names.remote.values()].flatMap((set) => [...set])];
  if (all.includes(name)) return undefined;
  const flow = [...new Set(all.filter((one) => FLOW.test(one)))];
  return flow.length ? flow : undefined;
}

async function carried(cwd: string): Promise<{ tracked: string[]; untracked: number }> {
  return { tracked: await trackedChanges(cwd), untracked: await untrackedCount(cwd) };
}

const dirtyRefusal = (tracked: string[], where: string) =>
  new ToolError(`Refused: ${tracked.length} file${tracked.length === 1 ? " has" : "s have"} uncommitted changes (${listed(tracked)}), which would be carried to ${where} or get in the way. Commit them (git_commit) or set them aside (git_stash_push) first.`);

export async function gitSwitch(caller: Caller, args: { folder?: string; branch: string }): Promise<ToolResult> {
  const repo = await repoOf(caller, args.folder, caller.signal);
  const branch = String(args.branch ?? "").trim();
  if (!(await validBranch(repo.cwd, branch))) throw new ToolError(`"${cutLine(branch, 60)}" is not a branch name.`);
  const now = await currentBranch(repo.cwd);
  if (now === branch) return { text: `Already on ${branch}.` };
  const { tracked, untracked } = await carried(repo.cwd);
  if (tracked.length) throw dirtyRefusal(tracked, branch);
  // A branch that exists only on the remote is made here to track it, as git switch does by itself.
  const ran = await git(repo.cwd, ["switch", "--", branch], { timeoutMs: 120_000, signal: caller.signal });
  if (!ran.ok) throw gitFailure(ran, `Git could not switch to ${branch}`);
  const head = await gitMust(repo.cwd, ["log", "-1", "--format=%h %s"], "Git could not read the commit", { reading: true });
  return { text: answer(`Switched to ${branch}, at ${cutLine(head, 120)}.${/set up to track/i.test(ran.out + ran.err) ? ` It was made here from the remote's ${branch} and tracks it.` : ""}${untracked ? ` ${untracked} untracked file${untracked === 1 ? " stays" : "s stay"} in the folder as before.` : ""}`, 4000, REPO_DATA) };
}

export async function gitBranchCreate(caller: Caller, args: { folder?: string; name: string; from?: string; switch?: boolean }): Promise<ToolResult> {
  const repo = await repoOf(caller, args.folder, caller.signal);
  const name = String(args.name ?? "").trim();
  if (!(await validBranch(repo.cwd, name))) throw new ToolError(`"${cutLine(name, 60)}" is not a branch name git allows.`);
  const names = await branchNames(repo.cwd);
  if (names.local.has(name)) throw new ToolError(`A branch called ${name} exists already; git_switch goes to it.`);
  const flow = flowWithoutMain(name, names);
  if (flow) throw new ToolError(`Refused: this repository works with ${flow.join(", ")} and has no ${name}; a branch called ${name} is not made. Name the branch after the work instead.`);
  const from = revArg(args.from, "from");
  if (from && (await fromStash(repo.cwd, from))) {
    throw new ToolError(`Refused: ${cutLine(from, 60)} is set-aside work (a stash), not a commit of a branch; a branch is not made from it. git_stash_pop brings the changes back, so they can be looked at and committed.`);
  }
  const go = args.switch !== false;
  if (go) {
    const { tracked } = await carried(repo.cwd);
    // From where HEAD is, the changes come along unchanged, which is usually the point; from elsewhere they would land on other files.
    if (tracked.length && from) {
      const there = await git(repo.cwd, ["rev-parse", "--verify", "-q", "--end-of-options", `${from}^{commit}`], { reading: true });
      const here = await git(repo.cwd, ["rev-parse", "--verify", "-q", "HEAD"], { reading: true });
      if (!there.ok || there.out.trim() !== here.out.trim()) throw dirtyRefusal(tracked, `a branch starting at ${from}`);
    }
  }
  const made = await git(repo.cwd, ["branch", "--no-track", "--", name, ...(from ? [from] : [])], { timeoutMs: 30_000, signal: caller.signal });
  if (!made.ok) throw gitFailure(made, `Git could not make ${name}`);
  if (!go) return { text: `Made the branch ${name}${from ? ` at ${from}` : " where HEAD is"}; you are still on ${(await currentBranch(repo.cwd)) ?? "a detached HEAD"}.` };
  const { tracked } = await carried(repo.cwd);
  const ran = await git(repo.cwd, ["switch", "--", name], { timeoutMs: 120_000, signal: caller.signal });
  if (!ran.ok) throw gitFailure(ran, `Made ${name}, but git could not switch to it`);
  return { text: `Made ${name}${from ? ` at ${from}` : ""} and switched to it.${tracked.length ? ` Your uncommitted changes (${tracked.length} file${tracked.length === 1 ? "" : "s"}) came along unchanged; nothing was lost.` : ""} git_push { set_upstream: true } publishes it.` };
}

/**
 * Whether a revision is a stash or one of the commits a stash keeps (what was staged, the untracked
 * files). A stash is not a commit of any branch and was never looked through for secrets: what is
 * set aside is whatever the folder held. Named as such (stash@{n}, refs/stash) or by its hash.
 */
async function fromStash(cwd: string, from: string): Promise<boolean> {
  if (/^(?:refs\/)?stash(?:@\{|$|[~^:])/i.test(from)) return true;
  const resolved = await git(cwd, ["rev-parse", "--verify", "-q", "--end-of-options", `${from}^{commit}`], { reading: true, timeoutMs: 10_000 });
  if (!resolved.ok) return false;
  const id = resolved.out.trim();
  // Every stash there is (the reflog of refs/stash), with the commits each one keeps as its other parents.
  const listed = await git(cwd, ["log", "-g", "--format=%H %P", "refs/stash"], { reading: true, timeoutMs: 15_000, maxBytes: 4_000_000 });
  if (!listed.ok) return false;
  return listed.out.split("\n").some((line) => {
    const [stash, , ...kept] = line.trim().split(" ");
    return stash === id || kept.includes(id);
  });
}

// ---------------- setting work aside ----------------

interface StashEntry { hash: string; ref: string; subject: string }

async function stashes(cwd: string): Promise<StashEntry[]> {
  const ran = await git(cwd, ["stash", "list", "--format=%H%x1f%gd%x1f%gs"], { reading: true, timeoutMs: 15_000 });
  if (!ran.ok) return [];
  return ran.out.split("\n").filter(Boolean).map((line) => { const [hash, ref, subject] = line.split("\x1f"); return { hash: hash!, ref: ref!, subject: subject ?? "" }; });
}

export async function gitStashPush(caller: Caller, args: { folder?: string; note?: string; include_untracked?: boolean; paths?: string[] }): Promise<ToolResult> {
  const repo = await repoOf(caller, args.folder, caller.signal);
  const paths = pathsOf(caller, repo, args.paths);
  // git stash leaves untracked files in place under --literal-pathspecs, so paths are taken as they are, and none may be a pattern.
  if (paths.some((path) => /[*?[]/.test(path))) throw new ToolError("Give paths without * ? or [: they are taken as written.");
  // A message nobody else will have: who set it aside, when, and a random part.
  const tag = `switchyard-${slug(caller.label || caller.key, 24)}-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const note = args.note ? ` ${cutLine(redact(String(args.note)), 120)}` : "";
  const before = new Set((await stashes(repo.cwd)).map((entry) => entry.hash));
  const ran = await git(repo.cwd, ["stash", "push", "-m", `${tag}${note}`, ...(args.include_untracked === false ? [] : ["--include-untracked"]), ...(paths.length ? ["--", ...paths] : [])], { timeoutMs: 120_000, signal: caller.signal });
  if (!ran.ok) throw gitFailure(ran, "Git could not set the changes aside");
  const made = (await stashes(repo.cwd)).find((entry) => !before.has(entry.hash) && entry.subject.includes(tag));
  if (!made) return { text: "There was nothing to set aside: no local changes." };
  return { text: `Set aside as ${made.hash.slice(0, 10)} with the message "${tag}${note}". The working tree is clean of ${paths.length ? "those paths" : "them"} now. git_stash_pop { id: "${tag}" } brings them back.` };
}

export async function gitStashPop(caller: Caller, args: { folder?: string; id?: string; index?: boolean }): Promise<ToolResult> {
  const repo = await repoOf(caller, args.folder, caller.signal);
  const all = await stashes(repo.cwd);
  const id = String(args.id ?? "").trim();
  if (!id) {
    if (!all.length) return { text: "There are no stashes." };
    return { text: answer(`Name the one to bring back with id: its message tag or its hash. A bare pop is never done: the list is shared with every worktree and agent.\n${all.slice(0, 30).map((entry) => `  ${entry.hash.slice(0, 10)}  ${cutLine(entry.subject, 120)}`).join("\n")}`, 8000, REPO_DATA), isError: true };
  }
  const matches = all.filter((entry) => (/^[0-9a-f]{7,40}$/i.test(id) && entry.hash.startsWith(id.toLowerCase())) || entry.subject.split(/\s+/).includes(id) || entry.subject.endsWith(`: ${id}`));
  if (!matches.length) throw new ToolError(`No stash has the id ${cutLine(id, 80)}. git_stash_pop without id lists them.`);
  if (matches.length > 1) throw new ToolError(`${matches.length} stashes match ${cutLine(id, 80)}; give the hash of one.`);
  const entry = matches[0]!;
  // Applied by its hash, never by its place in the list: another worktree may push or drop meanwhile.
  const ran = await git(repo.cwd, ["stash", "apply", ...(args.index ? ["--index"] : []), entry.hash], { timeoutMs: 120_000, signal: caller.signal });
  if (!ran.ok) throw gitFailure(ran, `Git could not bring back ${entry.hash.slice(0, 10)} cleanly; it is kept in the stash list. Resolve what git_status shows, or set your changes aside first`);
  // Dropped by its place as it is now, found again by its hash just before.
  const now = (await stashes(repo.cwd)).find((one) => one.hash === entry.hash);
  if (now) {
    const dropped = await git(repo.cwd, ["stash", "drop", "-q", now.ref], { timeoutMs: 30_000 });
    if (!dropped.ok) return { text: `Brought back ${entry.hash.slice(0, 10)}, but it could not be dropped from the stash list: ${redact(dropped.err)}` };
  }
  return { text: `Brought back ${entry.hash.slice(0, 10)} ("${cutLine(entry.subject, 100)}") and removed it from the stash list.` };
}
