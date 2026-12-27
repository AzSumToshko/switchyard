// The "git" part of the toolbox: git and GitHub as agents use them, in the folder they work in.
// See docs/tools-git.md.
//
// - Looking (status, log, diff, show, branches, blame, and GitHub through gh) is "observe"; reading
//   a GitHub repository other than the project's own is asked about. Looking starts no program the
//   repository's config names: filter drivers are emptied, diff drivers and external diffs are off,
//   core.fsmonitor is off and submodules' insides are not read (run.ts).
// - Changing the repository here (stage, commit, switch, branches, stashes) is "act". Those run the
//   repository's hooks and filters, programs the repository names, so they follow what the user set
//   for the agent's own shell (shellLike): with the shell off, so are they.
// - Reaching out (push, pull, a comment, a pull request) is "outward" and asks the user by default.
import { z } from "zod";
import type { Caller } from "../outputs";
import type { CallFacts, ToolArea, ToolDef } from "../tooldef";
import { gitBranchCreate, gitCommit, gitStage, gitStashPop, gitStashPush, gitSwitch, gitUnstage } from "./change";
import { ghIssueComment, ghIssues, ghPrCreate, ghPrs, ghReleases, ghRepo, ghRuns, prPlan } from "./github";
import { gitBlame, gitBranches, gitDiff, gitLog, gitShow, gitStatus } from "./read";
import { gitPull, gitPush, pushAbout } from "./remote";
import { cutLine, repoOf, slugOf } from "./run";

const folder = z.string().optional().describe("The repository's folder, in your project (default the folder you work in).");
const repo = z.string().optional().describe('"owner/name" on GitHub (default the repository of the folder\'s remote).');
const maxChars = z.number().int().optional().describe("Budget for the answer in characters (default 12000, at most 60000).");
const paths = z.array(z.string()).optional().describe("Files or folders, relative to the folder.");

/** A line for the user's question: what an outward call will do, worked out before they are asked. */
const about = (work: (caller: Caller, args: any) => Promise<string>) => async (_box: unknown, caller: Caller, args: Record<string, unknown>) => {
  try {
    return { about: cutLine(await work(caller, args), 300) };
  } catch {
    return undefined;
  }
};

/**
 * The GitHub repository of the project a caller works on: its root folder's remote (not a folder
 * the call names, where an agent could have made a repository of its own with any address), read
 * once per caller and root and kept, so a remote changed later does not change what counts as own.
 */
const owned = new Map<string, Promise<string | undefined>>();
function ownRepo(caller: Caller): Promise<string | undefined> {
  const root = caller.roots[0] ?? caller.cwd;
  if (!root) return Promise.resolve(undefined);
  const key = `${caller.key}\0${root}`;
  let found = owned.get(key);
  if (!found) {
    found = repoOf({ ...caller, cwd: root }, undefined, caller.signal).then((repo) => slugOf(repo)).catch(() => undefined);
    if (owned.size >= 500) owned.delete(owned.keys().next().value!);
    owned.set(key, found);
  }
  return found;
}

/**
 * Reading a repository on GitHub other than this project's own: gh reaches whatever the user's
 * account can see (private repositories of their work, of other organisations), so that is asked
 * about, as reaching out is. The project's own repository (its root's GitHub remote) is read without asking.
 */
const otherRepo = async (_box: unknown, caller: Caller, args: Record<string, unknown>): Promise<CallFacts | undefined> => {
  const given = args.repo !== undefined && args.repo !== null && args.repo !== "";
  // Without repo, the one the named folder's remote points to is read: that folder may be another repository.
  const named = given ? cutLine(String(args.repo), 100) : await repoOf(caller, typeof args.folder === "string" ? args.folder : undefined, caller.signal).then((repo) => slugOf(repo)).catch(() => undefined);
  if (!named) return undefined;
  const own = await ownRepo(caller);
  if (own && own.toLowerCase() === named.toLowerCase()) return undefined;
  return { asks: true, about: `It reads ${named} on GitHub with the user's own sign-in, which is not this project's repository${own ? ` (${own})` : ""}.` };
};

const TOOLS: ToolDef[] = [
  // ---------------- looking ----------------
  {
    name: "git_status", risk: "observe", group: "git", title: "Git status",
    description: "The branch, how far it is ahead of or behind its upstream (as of the last fetch), what is under way (a merge, a rebase), and the changed files: staged, not staged, conflicts and untracked. Files that look like they hold secrets are marked.",
    schema: { folder, limit: z.number().int().optional().describe("Files shown per section (default 100).") },
    run: (_box, caller, args) => gitStatus(caller, args),
  },
  {
    name: "git_log", risk: "observe", group: "git", title: "Git history",
    description: "Commits, one line each (short hash, date, author, subject, branches and tags), newest first. Narrow it with a range (\"origin/dev..HEAD\"), a path, an author, since or words in the message; stats adds files and lines changed.",
    schema: {
      folder, range: z.string().optional().describe('A revision or range: "HEAD~10..HEAD", "origin/dev..", "v1.2.0".'),
      path: z.union([z.string(), z.array(z.string())]).optional().describe("Only commits that touch this."),
      author: z.string().optional(), since: z.string().optional().describe('"2 weeks ago", "2026-12-01".'), grep: z.string().optional().describe("Words in the message."),
      all: z.boolean().optional().describe("Every branch, not only the current one."), limit: z.number().int().optional().describe("Default 20, at most 500."),
      stats: z.boolean().optional(), max_chars: maxChars,
    },
    run: (_box, caller, args) => gitLog(caller, args),
  },
  {
    name: "git_diff", risk: "observe", group: "git", title: "Git diff",
    description: "What changed: by default what is not staged; staged: true for what is; from (and to) to compare with a commit or between two. The answer lists the files with lines added and removed, then their patches, a page at a time (offset goes on). Files that look like they hold secrets are named, never shown.",
    schema: {
      folder, staged: z.boolean().optional(), from: z.string().optional().describe("A commit or branch to compare from."), to: z.string().optional().describe("And to (default the working tree, or the index with staged)."),
      path: z.union([z.string(), z.array(z.string())]).optional(), stat_only: z.boolean().optional().describe("Only the list of files."),
      offset: z.number().int().optional().describe("The file to begin the patches at, as numbered in the list."), context: z.number().int().optional().describe("Lines around each change (default 3)."), max_chars: maxChars,
    },
    run: (_box, caller, args) => gitDiff(caller, args),
  },
  {
    name: "git_show", risk: "observe", group: "git", title: "Show a commit",
    description: "One commit: its author, date, whole message and changed files; patch: true adds the changes themselves, within the budget.",
    schema: { folder, rev: z.string().optional().describe('Default "HEAD".'), patch: z.boolean().optional(), max_chars: maxChars },
    run: (_box, caller, args) => gitShow(caller, args),
  },
  {
    name: "git_branches", risk: "observe", group: "git", title: "Git branches",
    description: "Local and remote branches, most recent first, each with its upstream, how far ahead or behind it is, and its last commit.",
    schema: { folder, remote: z.boolean().optional().describe("false: local branches only."), name: z.string().optional().describe("Only branches with this in the name."), limit: z.number().int().optional() },
    run: (_box, caller, args) => gitBranches(caller, args),
  },
  {
    name: "git_blame", risk: "observe", group: "git", title: "Git blame",
    description: "Who last changed each line of a range of a file, when, and in which commit (at most 400 lines at a time).",
    schema: { folder, file: z.string(), start: z.number().int().optional().describe("The first line (default 1)."), end: z.number().int().optional().describe("The last line (default start + 39)."), rev: z.string().optional().describe("As of this commit.") },
    run: (_box, caller, args) => gitBlame(caller, args),
  },
  // ---------------- changing the repository here ----------------
  {
    name: "git_stage", risk: "act", shellLike: true, group: "git", title: "Stage files",
    description: "Stage files for the next commit (git add), or every change with all: true. Says what is staged now, and warns about files that look like they hold secrets.",
    schema: { folder, paths, all: z.boolean().optional() },
    run: (_box, caller, args) => gitStage(caller, args),
  },
  {
    name: "git_unstage", risk: "act", shellLike: true, group: "git", title: "Unstage files",
    description: "Take files out of the next commit; the files themselves keep their changes.",
    schema: { folder, paths, all: z.boolean().optional() },
    run: (_box, caller, args) => gitUnstage(caller, args),
  },
  {
    name: "git_commit", risk: "act", shellLike: true, group: "git", title: "Commit",
    description: "Commit what is staged, with your message (the repository's hooks run). Refused when nothing is staged, when a staged file looks like it holds secrets (.env, *.pem, *.key, credentials…), or when an added line looks like a token, key or password: the answer names the files and lines, and nothing is committed.",
    schema: { folder, message: z.string().describe("The whole message: a subject line, then a blank line and more if needed.") },
    maxSeconds: 320, run: (_box, caller, args) => gitCommit(caller, args),
  },
  {
    name: "git_switch", risk: "act", shellLike: true, group: "git", title: "Switch branch",
    description: "Switch to another branch (one that exists only on the remote is made here to track it). Refused while tracked files have uncommitted changes: commit or git_stash_push them first.",
    schema: { folder, branch: z.string() },
    maxSeconds: 130, run: (_box, caller, args) => gitSwitch(caller, args),
  },
  {
    name: "git_branch_create", risk: "act", shellLike: true, group: "git", title: "Make a branch",
    description: "Make a branch where HEAD is (or at from) and switch to it, unless switch: false. Uncommitted changes come along only from where HEAD is, and the answer says so; from elsewhere it is refused. A main or master is not made in a repository that works with dev/uat/prod-style branches.",
    schema: { folder, name: z.string(), from: z.string().optional().describe("Start here instead of HEAD."), switch: z.boolean().optional().describe("Default true.") },
    maxSeconds: 130, run: (_box, caller, args) => gitBranchCreate(caller, args),
  },
  {
    name: "git_stash_push", risk: "act", shellLike: true, group: "git", title: "Set changes aside",
    description: "Set uncommitted changes aside (untracked files too, unless include_untracked: false) under a message of their own, and answer with the id that brings them back with git_stash_pop. Never a bare stash.",
    schema: { folder, note: z.string().optional().describe("A few words about what it is."), include_untracked: z.boolean().optional(), paths },
    maxSeconds: 130, run: (_box, caller, args) => gitStashPush(caller, args),
  },
  {
    name: "git_stash_pop", risk: "act", shellLike: true, group: "git", title: "Bring changes back",
    description: "Bring back changes set aside with git_stash_push, by the id it gave (or a stash's hash), and drop them from the list once they applied cleanly. Without id it lists the stashes. Never a bare pop: the list is shared by every worktree and agent.",
    schema: { folder, id: z.string().optional(), index: z.boolean().optional().describe("Restore what was staged as staged.") },
    maxSeconds: 130, run: (_box, caller, args) => gitStashPop(caller, args),
  },
  // ---------------- reaching out ----------------
  {
    name: "git_push", risk: "outward", reachesOut: true, shellLike: true, group: "git", title: "Push",
    description: "Push the current branch to its upstream (set_upstream: true for a new branch). Never with force and never tags unless named in tags. Refused, with the reason, when the push would make a main or master on a remote that works with dev/uat/prod, or when GitHub's rules say the branch takes changes through pull requests (open one with gh_pr_create) or would refuse it.",
    schema: { folder, set_upstream: z.boolean().optional(), remote: z.string().optional().describe("For a new upstream (default origin)."), tags: z.array(z.string()).optional().describe("Tags to push with it, by name."), timeout_seconds: z.number().optional().describe("Default 120, at most 600.") },
    facts: about(async (caller, args) => pushAbout(await repoOf(caller, args.folder), args)),
    maxSeconds: 640, run: (_box, caller, args) => gitPush(caller, args),
  },
  {
    name: "git_pull", risk: "outward", reachesOut: true, shellLike: true, group: "git", title: "Pull (fast-forward only)",
    description: "Bring the current branch up to its upstream, only when that is a fast-forward. When both sides moved on, nothing changes and the answer says how to see both.",
    schema: { folder, timeout_seconds: z.number().optional() },
    maxSeconds: 640, run: (_box, caller, args) => gitPull(caller, args),
  },
  // ---------------- GitHub ----------------
  {
    name: "gh_repo", risk: "observe", reachesOut: true, facts: otherRepo, group: "git", title: "GitHub repository",
    description: "A GitHub repository as the signed-in gh sees it: visibility, default branch, your access, merge settings, its rulesets (what each covers and asks, whether you may bypass), protected branches and security settings.",
    schema: { folder, repo },
    run: (_box, caller, args) => ghRepo(caller, args),
  },
  {
    name: "gh_runs", risk: "observe", reachesOut: true, facts: otherRepo, group: "git", title: "GitHub workflow runs",
    description: "Recent workflow runs (filter by branch, workflow, status); with run, one run's jobs, the steps that failed and the last lines of their logs.",
    schema: { folder, repo, run: z.union([z.string(), z.number()]).optional(), branch: z.string().optional(), workflow: z.string().optional(), status: z.string().optional().describe('"failure", "in_progress", "success"…'), limit: z.number().int().optional(), failed_lines: z.number().int().optional().describe("Log lines per failed job (default 60)."), max_chars: maxChars },
    maxSeconds: 120, run: (_box, caller, args) => ghRuns(caller, args),
  },
  {
    name: "gh_releases", risk: "observe", reachesOut: true, facts: otherRepo, group: "git", title: "GitHub releases",
    description: "The releases of a repository, or one release (by tag, default the latest) with its notes and assets.",
    schema: { folder, repo, action: z.enum(["list", "view"]).optional(), tag: z.string().optional(), limit: z.number().int().optional(), max_chars: maxChars },
    run: (_box, caller, args) => ghReleases(caller, args),
  },
  {
    name: "gh_issues", risk: "observe", reachesOut: true, facts: otherRepo, group: "git", title: "GitHub issues",
    description: "Issues of a repository (state, search, label), or one issue with its body and latest comments.",
    schema: { folder, repo, action: z.enum(["list", "view"]).optional(), number: z.union([z.string(), z.number()]).optional(), state: z.enum(["open", "closed", "all"]).optional(), search: z.string().optional(), label: z.string().optional(), limit: z.number().int().optional(), comments: z.number().int().optional().describe("How many of the latest comments (default 10)."), max_chars: maxChars },
    run: (_box, caller, args) => ghIssues(caller, args),
  },
  {
    name: "gh_prs", risk: "observe", reachesOut: true, facts: otherRepo, group: "git", title: "GitHub pull requests",
    description: "Pull requests of a repository, or one with its branches, review state, checks, files, body and latest comments.",
    schema: { folder, repo, action: z.enum(["list", "view"]).optional(), number: z.union([z.string(), z.number()]).optional(), state: z.enum(["open", "closed", "merged", "all"]).optional(), search: z.string().optional(), label: z.string().optional(), limit: z.number().int().optional(), comments: z.number().int().optional(), max_chars: maxChars },
    run: (_box, caller, args) => ghPrs(caller, args),
  },
  {
    name: "gh_issue_comment", risk: "outward", reachesOut: true, group: "git", title: "Comment on GitHub",
    description: "Post a comment on an issue (or a pull request, with pr: true) as the signed-in user. Refused when the text looks like it holds a secret.",
    schema: { folder, repo, number: z.union([z.string(), z.number()]), body: z.string(), pr: z.boolean().optional() },
    facts: about(async (_caller, args) => `Comment on ${args.pr ? "pull request" : "issue"} #${args.number}${args.repo ? ` in ${args.repo}` : ""}: "${cutLine(String(args.body ?? ""), 160)}"`),
    run: (_box, caller, args) => ghIssueComment(caller, args),
  },
  {
    name: "gh_pr_create", risk: "outward", reachesOut: true, group: "git", title: "Open a pull request",
    description: "Open a pull request from the current branch, once it is pushed, into dev by default (or the repository's default branch when it has no dev), as the signed-in user. Refused when the title or body looks like it holds a secret.",
    schema: { folder, repo, title: z.string(), body: z.string().optional(), base: z.string().optional().describe('The branch to merge into (default "dev").'), draft: z.boolean().optional() },
    facts: about(async (caller, args) => { const plan = await prPlan(caller, args); return `Open a pull request in ${plan.slug} from ${plan.head} into ${plan.base}: "${cutLine(String(args.title ?? ""), 120)}"`; }),
    maxSeconds: 120, run: (_box, caller, args) => ghPrCreate(caller, args),
  },
];

export const area: ToolArea = { name: "git", tools: TOOLS };
