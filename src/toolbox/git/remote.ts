// Pushing and pulling: the two git tools that reach another computer. Both ask the user by default
// (risk "outward").
//
// A push sends the current branch to its upstream and nothing else:
// - never with force, and never tags unless they are named;
// - never makes a main or master on a remote that works with dev/uat/prod-style branches and has none;
// - on GitHub it reads the rules that apply to the branch first (gh api .../rules/branches/<name>)
//   and refuses, saying which rule, what GitHub would refuse anyway, and a push straight onto a branch
//   that takes changes through pull requests even when this account could bypass that: an agent
//   opens a pull request instead;
// - the destination is where git really pushes (pushurl, insteadOf, an ssh alias resolved), and when
//   that cannot be confirmed as github.com, or GitHub's rules cannot be read, a push onto main or
//   master, a dev/uat/prod-style branch or the remote's default branch is refused; other branches
//   go and the answer says the rules were not read.
// - the commits it sends are looked through for secrets first, as a commit is (scan.ts).
// A pull only fast-forwards: when both sides moved on, merging or rebasing is the user's decision.
import { SHARED_BRANCH } from "../../gitops";
import { ToolError, type Caller, type ToolResult } from "../outputs";
import { judged, type CallFacts, type PushBind } from "../tooldef";
import { branchNames, flowWithoutMain, MAIN_NAMES } from "./change";
import { answer, clean, currentBranch, cutLine, gh, git, gitFailure, gitMust, pushDestination, pushUrls, REPO_DATA, repoOf, upstreamOf, type Repo } from "./run";
import { scanOutgoing, tagMessageHits, unreadableList, whereFound } from "./scan";

const listed = (names: string[]) => names.join(", ");

// ---------------- GitHub's rules for a branch ----------------

/** Rules that mean changes reach the branch through a pull request (or checks that only a pull request runs). */
const REVIEW_RULES = new Set(["pull_request", "required_status_checks", "merge_queue", "required_deployments"]);
const RULE_WORDS: Record<string, string> = {
  pull_request: "a pull request with approval", required_status_checks: "passing status checks", merge_queue: "the merge queue", required_deployments: "a deployment first",
  creation: "who may create it", update: "who may update it", deletion: "who may delete it", non_fast_forward: "no force pushes", required_signatures: "signed commits",
  required_linear_history: "a linear history", commit_message_pattern: "a commit message pattern", commit_author_email_pattern: "an author email pattern", committer_email_pattern: "a committer email pattern",
  branch_name_pattern: "a branch name pattern", file_path_restriction: "files that may not be changed", max_file_size: "a largest file size", file_extension_restriction: "file types that may not be added", max_file_path_length: "a longest path",
};

export interface RulesVerdict {
  /** Set when the push is refused: what will be refused and why, in plain words. */
  refuse?: string;
  notes: string[];
  /** The rules could not be read at all. */
  unread?: boolean;
}

interface RuleRow { type: string; ruleset_id?: number; ruleset_source?: string }

/**
 * What GitHub's rulesets and branch protection say about pushing to `branch` of `slug`, read with
 * the gh that is signed in here. When they cannot be read the push is not refused for that: the
 * remote still enforces its rules, and the answer says they were not read.
 */
export async function githubRules(cwd: string, slug: string, branch: string, signal?: AbortSignal): Promise<RulesVerdict> {
  const notes: string[] = [];
  const api = async (path: string) => {
    const ran = await gh(cwd, ["api", path], { signal, timeoutMs: 20_000 });
    if (ran.ok) {
      try { return { ok: true as const, data: JSON.parse(ran.out || "null") }; } catch { return { ok: false as const, missing: false, said: "not JSON" }; }
    }
    return { ok: false as const, missing: /HTTP 404|Not Found/i.test(ran.err), said: cutLine(ran.err || `code ${ran.code}`, 160) };
  };
  const name = encodeURIComponent(branch);
  let rules: RuleRow[];
  try {
    const got = await api(`repos/${slug}/rules/branches/${name}`);
    if (!got.ok) return { unread: true, notes: [`GitHub's rules for ${branch} could not be read (${got.said}); GitHub still applies them when the push arrives.`] };
    rules = Array.isArray(got.data) ? got.data : [];
  } catch (err) {
    // gh is not installed: nothing can be read, and git's own answer will say what GitHub refused.
    return { unread: true, notes: [`GitHub's rules were not read: ${(err as Error).message}`] };
  }
  const there = await api(`repos/${slug}/branches/${name}`);
  // Whether the branch exists, and is protected, could not be read: neither can what its protection asks.
  if (!there.ok && !there.missing) return { unread: true, notes: [`Whether ${branch} is a protected branch on GitHub could not be read (${there.said}).`] };
  const exists = there.ok;
  const sets = new Map<number, { name: string; bypass: string }>();
  for (const id of [...new Set(rules.map((rule) => rule.ruleset_id).filter((id): id is number => Number.isInteger(id)))].slice(0, 12)) {
    const got = await api(`repos/${slug}/rulesets/${id}`);
    sets.set(id, got.ok ? { name: String(got.data?.name ?? `ruleset ${id}`), bypass: String(got.data?.current_user_can_bypass ?? "never") } : { name: `ruleset ${id}`, bypass: "unknown" });
  }
  const setOf = (rule: RuleRow) => sets.get(rule.ruleset_id ?? -1) ?? { name: rule.ruleset_source ? `a ruleset of ${rule.ruleset_source}` : "a ruleset", bypass: "unknown" };
  const review = rules.filter((rule) => REVIEW_RULES.has(rule.type));
  if (review.length) {
    const set = setOf(review[0]!);
    const what = [...new Set(review.map((rule) => RULE_WORDS[rule.type] ?? rule.type))].join(" and ");
    return {
      refuse: `Refused: ${branch} on GitHub (${slug}) takes changes through pull requests: the ruleset "${set.name}" asks for ${what}. Agents do not push straight onto it${set.bypass === "always" ? ", even though this account could bypass the rule" : ", and GitHub would refuse it too"}. Push a branch of your own (git_branch_create, then git_push { set_upstream: true }) and open a pull request into ${branch} with gh_pr_create.`,
      notes,
    };
  }
  const gate = rules.find((rule) => (rule.type === "creation" && exists === false) || (rule.type === "update" && exists !== false));
  if (gate) {
    const set = setOf(gate);
    const verb = gate.type === "creation" ? "create" : "update";
    if (set.bypass !== "always") return { refuse: `Refused: GitHub would refuse this push. The ruleset "${set.name}" on ${slug} lets only some people ${verb} ${branch}, and this account ${set.bypass === "unknown" ? "may not be one of them (it could not be read whether it may bypass the rule)" : "cannot bypass it"}. Ask the user to push it, or push to a branch you may ${verb}.`, notes };
    notes.push(`The ruleset "${set.name}" lets only some people ${verb} ${branch}; this account may bypass it.`);
  }
  const others = [...new Set(rules.filter((rule) => !REVIEW_RULES.has(rule.type) && !["creation", "update", "deletion", "non_fast_forward"].includes(rule.type)).map((rule) => RULE_WORDS[rule.type] ?? rule.type))];
  if (others.length) notes.push(`GitHub also checks ${others.join(", ")} for ${branch}.`);
  // Branch protection of the older kind, on a branch that exists. GitHub answers 404 for the
  // protection of a branch this account may not administer: a protected branch whose protection
  // cannot be read may well take changes through pull requests, so it is treated as one that does.
  if (there.ok && there.data?.protected) {
    const protection = await api(`repos/${slug}/branches/${name}/protection`);
    const data = protection.ok && protection.data && typeof protection.data === "object" ? protection.data : undefined;
    if (!data) {
      return { refuse: `Refused: ${branch} on GitHub (${slug}) is a protected branch, and what its protection asks could not be read (${protection.ok ? "an answer that was not a protection" : protection.said}). Agents do not push straight onto it. Push a branch of your own (git_branch_create, then git_push { set_upstream: true }) and open a pull request into ${branch} with gh_pr_create, or ask the user to push it.`, notes };
    }
    const asks = [data.required_pull_request_reviews ? "reviewed pull requests" : "", data.required_status_checks ? "passing status checks" : ""].filter(Boolean);
    if (asks.length) {
      return { refuse: `Refused: ${branch} on GitHub (${slug}) is protected and takes changes through ${asks.join(" and ")}. Push a branch of your own and open a pull request into ${branch} with gh_pr_create.`, notes };
    }
    if (data.restrictions) notes.push(`${branch} is protected: only some people may push to it.`);
  }
  return { notes };
}

// ---------------- push ----------------

/** main or master, a shared branch (dev/uat/prod-style, trunk, release/*, stable), or the remote's default branch (its HEAD as last fetched). */
async function guardedBranch(cwd: string, remote: string, target: string): Promise<boolean> {
  if (MAIN_NAMES.has(target) || SHARED_BRANCH.test(target)) return true;
  const head = await git(cwd, ["symbolic-ref", "-q", `refs/remotes/${remote}/HEAD`], { reading: true, timeoutMs: 10_000 });
  return head.ok && head.out.trim() === `refs/remotes/${remote}/${target}`;
}

export interface PushPlan { branch: string; remote: string; target: string; setUpstream: boolean; tags: string[] }

/** What a push would do, read from the repository's settings alone (no network): for the user's question too. */
export async function pushPlan(repo: Repo, args: { remote?: string; set_upstream?: boolean; tags?: string[] }): Promise<PushPlan> {
  const branch = await currentBranch(repo.cwd);
  if (!branch) throw new ToolError("HEAD is detached: there is no branch to push. git_branch_create makes one here.");
  const remotes = (await git(repo.cwd, ["remote"], { reading: true, timeoutMs: 10_000 })).out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const upstream = await upstreamOf(repo.cwd, branch);
  const tags = (Array.isArray(args.tags) ? args.tags : args.tags ? [args.tags] : []).map((tag) => String(tag).trim()).filter(Boolean);
  if (upstream) {
    if (args.remote && args.remote !== upstream.remote) throw new ToolError(`${branch} tracks ${upstream.remote}/${upstream.branch}; it is pushed there. Pushing it elsewhere is for the user to do.`);
    return { branch, remote: upstream.remote, target: upstream.branch, setUpstream: false, tags };
  }
  const remote = args.remote ? String(args.remote) : remotes.includes("origin") ? "origin" : remotes.length === 1 ? remotes[0]! : "";
  if (!remotes.length) throw new ToolError("This repository has no remote to push to.");
  if (!remote || !remotes.includes(remote)) throw new ToolError(`Name the remote: this repository has ${listed(remotes)}.`);
  if (!args.set_upstream) throw new ToolError(`${branch} has no upstream yet. git_push { set_upstream: true } pushes it to ${remote}/${branch} and makes that its upstream.`);
  return { branch, remote, target: branch, setUpstream: true, tags };
}

const planText = (plan: PushPlan) => `Push ${plan.branch} to ${plan.remote}/${plan.target}${plan.setUpstream ? " (a new upstream)" : ""}${plan.tags.length ? `, with the tags ${listed(plan.tags)}` : ""}.`;

export async function pushAbout(repo: Repo, args: { remote?: string; set_upstream?: boolean; tags?: string[] }): Promise<string> {
  const plan = await pushPlan(repo, args);
  const ahead = await git(repo.cwd, ["rev-list", "--count", `refs/remotes/${plan.remote}/${plan.target}..HEAD`], { reading: true, timeoutMs: 10_000 });
  return `${planText(plan)}${ahead.ok ? ` ${ahead.out.trim()} commit(s) the remote did not have at the last fetch.` : ""}`;
}

/**
 * Where a push goes and what it sends, read once: the branch and its target, the addresses git
 * pushes the remote to, the commit the branch is at and each tag's object.
 */
async function pushedObjects(repo: Repo, plan: PushPlan, signal?: AbortSignal): Promise<PushBind> {
  const read = async (ref: string) => (await gitMust(repo.cwd, ["rev-parse", "--verify", "-q", "--end-of-options", ref], `Git could not read ${ref}`, { reading: true })).trim();
  const head = await read(`refs/heads/${plan.branch}`);
  const tags: Record<string, string> = {};
  for (const tag of plan.tags) tags[tag] = await read(`refs/tags/${tag}`);
  const urls = await pushUrls(repo.cwd, plan.remote, signal);
  return { branch: plan.branch, remote: plan.remote, target: plan.target, urls, head, tags };
}

/** A push's addresses as the user is shown them: a password or token in one is hidden. */
const urlsText = (urls: string[]) => (urls.length ? urls.map((url) => cutLine(clean(url), 120)).join(", ") : "an address git could not read");

/**
 * What the user is asked about a push: where it goes (the remote's addresses included), and the
 * commit and tags it sends, so an answer is for those and the push goes exactly there with exactly
 * them. A push with tags is asked about each time: a tag is a release, and no answer for more than
 * one push covers one.
 */
export async function pushFacts(caller: Caller, args: { folder?: string; remote?: string; set_upstream?: boolean; tags?: string[] }): Promise<CallFacts | undefined> {
  try {
    const repo = await repoOf(caller, args.folder, caller.signal);
    const plan = await pushPlan(repo, args);
    const sent = await pushedObjects(repo, plan, caller.signal);
    const about = `${await pushAbout(repo, args)} ${plan.remote} is ${urlsText(sent.urls)}. The branch is at ${sent.head.slice(0, 12)}${plan.tags.length ? `; tags: ${plan.tags.map((tag) => `${tag} (${sent.tags[tag]!.slice(0, 12)})`).join(", ")}` : ""}.`;
    return {
      about: cutLine(about, 500),
      target: JSON.stringify({ ...sent, urls: sent.urls.map(clean) }),
      bind: { push: sent },
      ...(plan.tags.length ? { always: true } : {}),
    };
  } catch (err) {
    // What the push would do could not be read: it is asked about on its own, and refused when it
    // runs unless it can say why first.
    return { always: true, target: "unknown", about: `A push whose destination could not be read (${cutLine(clean((err as Error).message), 200)}).`, bind: { push: "unknown" } };
  }
}

/** Whether two reads of a push name the same place and the same objects. */
const samePush = (one: PushBind, other: PushBind) =>
  one.branch === other.branch && one.remote === other.remote && one.target === other.target && one.head === other.head
  && JSON.stringify(one.urls) === JSON.stringify(other.urls) && JSON.stringify(one.tags) === JSON.stringify(other.tags);

/** The lines of git push --porcelain, in words. */
export function pushLines(out: string): string[] {
  const said: string[] = [];
  for (const line of out.split("\n")) {
    const match = /^([ +\-*!=])\t([^\t]+)\t(.*)$/.exec(line);
    if (!match) continue;
    const [, flag, refs, summary] = match;
    const to = refs!.split(":")[1]?.replace(/^refs\/(?:heads|tags)\//, "") ?? refs;
    said.push(flag === "=" ? `${to}: already up to date.` : flag === "*" ? `${to}: new on the remote.` : flag === "!" ? `${to}: refused (${summary}).` : `${to}: ${(summary ?? "").replace(/\.\./, " to ")}.`);
  }
  return said;
}

export async function gitPush(caller: Caller, args: { folder?: string; remote?: string; set_upstream?: boolean; tags?: string[]; timeout_seconds?: number }): Promise<ToolResult> {
  const repo = await repoOf(caller, args.folder, caller.signal);
  const plan = await pushPlan(repo, args);
  for (const tag of plan.tags) {
    const known = tag.startsWith("-") ? false : (await git(repo.cwd, ["rev-parse", "--verify", "-q", `refs/tags/${tag}`], { reading: true, timeoutMs: 10_000 })).ok;
    if (!known || !(await git(repo.cwd, ["check-ref-format", `refs/tags/${tag}`], { reading: true })).ok) throw new ToolError(`There is no tag called ${cutLine(tag, 60)} here.`);
  }
  // Never makes a main or master on a remote that works with other shared branches and has none.
  const names = await branchNames(repo.cwd);
  const flow = flowWithoutMain(plan.target, { local: new Set(), remote: new Map([[plan.remote, names.remote.get(plan.remote) ?? new Set()]]) });
  if (flow) {
    const base = flow.find((one) => /^dev/i.test(one)) ?? flow[0];
    throw new ToolError(`Refused: ${plan.remote} works with ${listed(flow)} and has no ${plan.target}; this push would make a ${plan.target} branch there. Push a branch named after the work (git_branch_create) and open a pull request into ${base} with gh_pr_create.`);
  }
  // What is pushed is read once, and is what the user was asked about: a branch or a tag that moved
  // since is not what they allowed.
  const sent = await pushedObjects(repo, plan, caller.signal);
  const asked = judged(args)?.push;
  if (asked === "unknown") throw new ToolError("Refused: what this push would send, and where, could not be read when the user was asked. Nothing was pushed; push again.");
  if (asked && !samePush(asked, sent)) {
    const moved = asked.head !== sent.head || JSON.stringify(asked.tags) !== JSON.stringify(sent.tags);
    throw new ToolError(`Refused: ${moved ? `${plan.branch}${plan.tags.length ? " or its tags" : ""} changed` : `where the push goes changed (now ${plan.remote}/${plan.target} at ${urlsText(sent.urls)})`} after the user was asked about the push. Nothing was pushed; push again to be asked about it as it is now.`);
  }
  // What the push sends is looked through as a commit is: the commits the remote does not have yet,
  // as the remote says, and the messages of the tags named.
  const scan = await scanOutgoing(repo.root, plan.remote, [sent.head, ...plan.tags.map((tag) => sent.tags[tag]!)], caller.signal);
  scan.hits.push(...(await tagMessageHits(repo.root, plan.tags, caller.signal, sent.tags)));
  if (scan.tooLarge) throw new ToolError(`Refused: the ${scan.commits} commits this push sends are too large to look through for secrets${scan.unasked ? ` (${plan.remote} could not say which commits it has already: ${scan.unasked}, so those since what was last fetched from it were counted)` : ""}. Ask the user to push them.`);
  if (scan.hits.length) throw new ToolError(`Refused: the commits this push sends look like they hold a secret (a token, a key or a password) in ${whereFound(scan)}. Nothing was pushed. The secret is in the history now: take it out of those commits (ask the user, who may rewrite them) and replace the value wherever it is used.`);
  if (scan.unreadable.length) throw new ToolError(`Refused: the commits this push sends hold files that cannot be looked through for secrets: ${unreadableList(scan)}. Nothing was pushed. Ask the user to push them.`);
  const notes: string[] = scan.unasked ? [`${plan.remote} could not say which commits it has already (${scan.unasked}), so the ${scan.commits} commits since what was last fetched from it were looked through for secrets.`] : [];
  if (scan.binaries?.length) notes.push(`Binary files, not read as text: ${unreadableList(scan, scan.binaries)}.`);
  const where = await pushDestination(repo.cwd, plan.remote, caller.signal);
  const guarded = await guardedBranch(repo.cwd, plan.remote, plan.target);
  const unreadRefusal = (why: string) => `Refused: ${why}, so the rules for ${plan.target} were not read. Agents push straight onto ${plan.target} (main, a dev/uat/prod-style branch or the remote's default branch) only where GitHub's rules have been read. Push a branch named after the work (git_branch_create, then git_push { set_upstream: true }) and open a pull request, or ask the user to push it.`;
  if (where.unconfirmed.length) {
    const said = where.unconfirmed.map((url) => cutLine(url, 120)).join(", ");
    if (guarded) throw new ToolError(unreadRefusal(`${plan.remote} pushes to ${said}, which could not be confirmed as github.com`));
    notes.push(`${plan.remote} pushes to ${said}, which could not be confirmed as github.com, so no rules were read; the remote applies its own.`);
  }
  for (const slug of where.slugs) {
    const verdict = await githubRules(repo.cwd, slug, plan.target, caller.signal);
    if (verdict.refuse) throw new ToolError(verdict.refuse);
    if (verdict.unread && guarded) throw new ToolError(unreadRefusal(`GitHub's rules for ${plan.target} on ${slug} could not be read (${verdict.notes.join(" ")})`));
    notes.push(...verdict.notes);
  }
  const seconds = Math.min(Math.max(Number(args.timeout_seconds) || 120, 10), 600);
  // An explicit refspec without "+": a push that is not a fast-forward is refused by git itself. What
  // goes is the commit and the tag objects that were looked through, by their ids, not whatever the
  // names point to by now; tags only by name, and no submodule is pushed along.
  const argv = ["push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no", "--", plan.remote, `${sent.head}:refs/heads/${plan.target}`, ...plan.tags.map((tag) => `${sent.tags[tag]}:refs/tags/${tag}`)];
  const ran = await git(repo.cwd, argv, { timeoutMs: seconds * 1000, signal: caller.signal });
  const remoteSaid = ran.err.split(/\r?\n/).filter((line) => /^remote:/.test(line) && line.replace(/^remote:\s*/, "").trim()).slice(0, 15).map((line) => line.replace(/^remote:\s*/, "  "));
  if (!ran.ok) {
    const all = `${ran.out}\n${ran.err}`;
    if (ran.timedOut) throw new ToolError(`The push did not finish in ${seconds}s and was stopped. ${plan.remote} may be slow or waiting for a sign-in; try again with timeout_seconds, or ask the user.`);
    if (/non-fast-forward|fetch first|\[rejected\]|updates were rejected/i.test(all)) throw new ToolError(`Refused by ${plan.remote}: it has commits that ${plan.branch} does not. git_pull brings them in first; a force push is never made.`);
    if (/GH013|protected branch|rule violations|push declined/i.test(all)) throw new ToolError(answer(`GitHub refused the push:\n${remoteSaid.join("\n") || cutLine(ran.err, 600)}`, 4000));
    if (/Authentication failed|could not read Username|Permission denied|403/i.test(all)) throw new ToolError(`${plan.remote} did not accept this computer's sign-in for the push. The user signs in (gh auth login, or their git credential helper); agents never handle passwords or tokens.`);
    throw gitFailure(ran, "The push failed");
  }
  // Pushed by its id, the branch gets its upstream here (git sets one only for a branch pushed by name).
  if (plan.setUpstream) {
    const set = (await git(repo.cwd, ["config", `branch.${plan.branch}.remote`, plan.remote], { timeoutMs: 10_000 })).ok && (await git(repo.cwd, ["config", `branch.${plan.branch}.merge`, `refs/heads/${plan.target}`], { timeoutMs: 10_000 })).ok;
    if (!set) notes.push(`The push went through, but ${plan.remote}/${plan.target} could not be made the upstream of ${plan.branch}.`);
  }
  const lines = pushLines(ran.out);
  return { text: answer([`Pushed ${plan.branch} to ${plan.remote}/${plan.target}${plan.setUpstream ? `, now its upstream` : ""}.`, ...lines.map((line) => `  ${line}`), ...(remoteSaid.length ? ["The remote said:", ...remoteSaid] : []), ...notes].join("\n"), 6000, remoteSaid.length ? REPO_DATA : undefined) };
}

// ---------------- pull ----------------

export async function gitPull(caller: Caller, args: { folder?: string; timeout_seconds?: number }): Promise<ToolResult> {
  const repo = await repoOf(caller, args.folder, caller.signal);
  const branch = await currentBranch(repo.cwd);
  if (!branch) throw new ToolError("HEAD is detached: there is no branch to pull into.");
  const upstream = await upstreamOf(repo.cwd, branch);
  if (!upstream) throw new ToolError(`${branch} has no upstream to pull from.`);
  const before = (await gitMust(repo.cwd, ["rev-parse", "HEAD"], "Git could not read HEAD", { reading: true })).trim();
  const seconds = Math.min(Math.max(Number(args.timeout_seconds) || 120, 10), 600);
  const ran = await git(repo.cwd, ["pull", "--ff-only", "--no-rebase", "--no-edit", "--no-stat"], { timeoutMs: seconds * 1000, signal: caller.signal });
  if (!ran.ok) {
    if (ran.timedOut) throw new ToolError(`The pull did not finish in ${seconds}s and was stopped.`);
    if (/not possible to fast-forward|diverg|fatal: Not possible/i.test(`${ran.out}\n${ran.err}`)) throw new ToolError(`${branch} and ${upstream.remote}/${upstream.branch} have both moved on, so a fast-forward is not possible. Nothing was changed. Merging or rebasing is for the user to decide; git_log { range: "HEAD...${upstream.remote}/${upstream.branch}" } shows both sides.`);
    if (/would be overwritten/i.test(ran.err)) throw new ToolError(answer(`Nothing was changed: the pull would overwrite uncommitted changes. Commit them (git_commit) or set them aside (git_stash_push) first.\n${cutLine(ran.err, 800)}`, 2000));
    throw gitFailure(ran, "The pull failed");
  }
  const after = (await gitMust(repo.cwd, ["rev-parse", "HEAD"], "Git could not read HEAD", { reading: true })).trim();
  if (after === before) return { text: `${branch} is already up to date with ${upstream.remote}/${upstream.branch}.` };
  const count = (await gitMust(repo.cwd, ["rev-list", "--count", `${before}..${after}`], "Git could not count the commits", { reading: true })).trim();
  const log = await gitMust(repo.cwd, ["log", "--format=%h %s", "-n", "15", `${before}..${after}`], "Git could not read the commits", { reading: true });
  return { text: answer([`Fast-forwarded ${branch} by ${count} commit${count === "1" ? "" : "s"} from ${upstream.remote}/${upstream.branch} (${before.slice(0, 8)} to ${after.slice(0, 8)}):`, ...log.split("\n").filter(Boolean).map((line) => `  ${cutLine(line, 140)}`), ...(Number(count) > 15 ? ["  …"] : [])].join("\n"), 6000, REPO_DATA) };
}
