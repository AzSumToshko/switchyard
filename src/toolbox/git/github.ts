// GitHub through the gh command already signed in on this computer. Reading is "observe"; the two
// writes (a comment, a pull request) are "outward" and ask the user by default.
//
// gh is started with an argument list and a time limit. Its token is never read, printed or passed:
// gh finds it itself. Whatever GitHub answers is written by whoever could write there, so every answer
// says it is data, and what goes out is refused when it looks like it holds a secret.
import { redact } from "../../reportkit";
import { ToolError, type Caller, type ToolResult } from "../outputs";
import { judged, type CallFacts, type Scope } from "../tooldef";
import { answer, charsOf, clean, currentBranch, cutLine, gh, ghFailure, ghJson, git, GITHUB_DATA, repoOf, slugOf, upstreamOf, type Repo } from "./run";

const clampInt = (value: unknown, fallback: number, min: number, max: number) => {
  const number = Math.floor(Number(value));
  return Math.min(Math.max(Number.isFinite(number) && value !== undefined && value !== null ? number : fallback, min), max);
};
const day = (at: unknown) => (typeof at === "string" ? at.slice(0, 10) : "");
const who = (author: any) => cutLine(String(author?.login ?? author?.name ?? "?"), 30);
const numberOf = (value: unknown, what: string): string => {
  const text = String(value ?? "").trim().replace(/^#/, "");
  if (!/^\d{1,10}$/.test(text)) throw new ToolError(`${what} is a number.`);
  return text;
};
const oneLine = (value: unknown, what: string): string | undefined => {
  if (value === undefined || value === null || value === "") return undefined;
  const text = String(value);
  if (text.length > 200 || /[\0\r\n]/.test(text)) throw new ToolError(`${what} is one short line.`);
  return text;
};
/** Body text from GitHub, redacted and cut, indented under its heading. */
const bodyText = (text: unknown, max: number) => {
  const value = clean(String(text ?? "").replace(/\r\n/g, "\n").trim());
  if (!value) return "    (empty)";
  return (value.length > max ? `${value.slice(0, max)}\n… (${value.length - max} more characters)` : value).split("\n").map((line) => `    ${line}`).join("\n");
};

async function target(caller: Caller, args: { folder?: string; repo?: string }): Promise<{ repo: Repo; slug: string }> {
  const repo = await repoOf(caller, args.folder, caller.signal).catch((err) => {
    // A repository named outright does not need a folder of it here.
    if (args.repo) return { cwd: caller.cwd ?? caller.roots[0] ?? process.cwd(), root: "" };
    throw err;
  });
  return { repo, slug: await slugOf(repo, args.repo) };
}

// ---------------- the repository ----------------

export async function ghRepo(caller: Caller, args: { folder?: string; repo?: string }): Promise<ToolResult> {
  const { repo, slug } = await target(caller, args);
  const info = await ghJson(repo.cwd, ["api", `repos/${slug}`], `GitHub could not show ${slug}`, caller.signal);
  const api = async (path: string) => {
    const ran = await gh(repo.cwd, ["api", path], { signal: caller.signal, timeoutMs: 20_000 });
    if (ran.ok) { try { return { ok: true as const, data: JSON.parse(ran.out || "null") }; } catch { return { ok: false as const, status: "?", said: "not JSON" }; } }
    return { ok: false as const, status: /HTTP (\d+)/.exec(ran.err)?.[1] ?? "?", said: cutLine(redact(ran.err), 120) };
  };
  const lines: string[] = [
    `${info.full_name}: ${info.visibility ?? (info.private ? "private" : "public")}${info.archived ? ", archived" : ""}${info.fork ? `, a fork of ${info.parent?.full_name ?? "another repository"}` : ""}. Default branch: ${info.default_branch}.`,
    ...(info.description ? [`About: ${cutLine(clean(info.description), 200)}`] : []),
    `Your access: ${info.permissions ? Object.entries(info.permissions).filter(([, on]) => on).map(([name]) => name).join(", ") || "read" : "unknown"}. Open issues and pull requests: ${info.open_issues_count ?? "?"}. Last push: ${day(info.pushed_at)}.`,
    `Merging: ${["merge commits", "squash", "rebase"].filter((_, at) => [info.allow_merge_commit, info.allow_squash_merge, info.allow_rebase_merge][at]).join(", ") || "unknown"}${info.delete_branch_on_merge ? "; branches are deleted after merging" : ""}${info.allow_auto_merge ? "; auto-merge allowed" : ""}.`,
  ];
  // Rulesets: what each one covers and asks.
  const sets = await api(`repos/${slug}/rulesets`);
  if (!sets.ok) lines.push(`Rulesets: could not be read (${sets.said}).`);
  else if (!Array.isArray(sets.data) || !sets.data.length) lines.push("Rulesets: none.");
  else {
    lines.push(`Rulesets (${sets.data.length}):`);
    for (const row of sets.data.slice(0, 12)) {
      const detail = await api(`repos/${slug}/rulesets/${Number(row.id)}`);
      const set = detail.ok ? detail.data : row;
      const include = (set.conditions?.ref_name?.include ?? []).map((ref: string) => ref.replace(/^refs\/(?:heads|tags)\//, "")).join(", ");
      const exclude = (set.conditions?.ref_name?.exclude ?? []).map((ref: string) => ref.replace(/^refs\/(?:heads|tags)\//, "")).join(", ");
      const rules = (set.rules ?? []).map((rule: any) => (rule.type === "pull_request" && rule.parameters ? `pull_request (${rule.parameters.required_approving_review_count ?? 0} approval${rule.parameters.required_approving_review_count === 1 ? "" : "s"}${rule.parameters.require_code_owner_review ? ", code owners" : ""})` : rule.type === "required_status_checks" ? `status checks (${(rule.parameters?.required_status_checks ?? []).map((check: any) => check.context).join(", ")})` : rule.type));
      lines.push(`  "${cutLine(clean(set.name), 80)}" (${set.enforcement}, ${set.target ?? "branch"}${include ? ` ${include}` : ""}${exclude ? `, except ${exclude}` : ""}): ${rules.join(", ") || "no rules read"}${set.current_user_can_bypass ? `; you may bypass: ${set.current_user_can_bypass}` : ""}.`);
    }
  }
  const protectedBranches = await api(`repos/${slug}/branches?protected=true&per_page=50`);
  if (protectedBranches.ok && Array.isArray(protectedBranches.data)) lines.push(`Protected branches (branch protection or rules): ${protectedBranches.data.map((row: any) => row.name).join(", ") || "none"}.`);
  // Security settings, as far as this account may read them.
  const security = info.security_and_analysis;
  const status = (value: any) => value?.status ?? "unknown";
  const parts: string[] = [];
  if (security) {
    parts.push(`secret scanning ${status(security.secret_scanning)}`, `push protection ${status(security.secret_scanning_push_protection)}`, `Dependabot security updates ${status(security.dependabot_security_updates)}`);
    if (security.advanced_security) parts.push(`Advanced Security ${status(security.advanced_security)}`);
  } else parts.push("secret scanning and Dependabot: not readable with this account");
  const alerts = await api(`repos/${slug}/vulnerability-alerts`);
  parts.push(`Dependabot alerts ${alerts.ok ? "enabled" : alerts.status === "404" ? "disabled" : "unknown"}`);
  const reporting = await api(`repos/${slug}/private-vulnerability-reporting`);
  parts.push(`private vulnerability reporting ${reporting.ok ? (reporting.data?.enabled ? "enabled" : "disabled") : "unknown"}`);
  lines.push(`Security: ${parts.join(", ")}.`);
  return { text: answer(lines.join("\n"), 20_000, GITHUB_DATA) };
}

// ---------------- workflow runs ----------------

/** The lines of gh run view --log-failed, by job and step, with timestamps and colours taken out; the last `keep` of each job. */
export function failedLogLines(log: string, keep: number): string[] {
  const jobs = new Map<string, string[]>();
  for (const raw of log.split(/\r?\n/)) {
    const [job, step, ...rest] = raw.split("\t");
    if (!rest.length) continue;
    const text = rest.join("\t").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/^﻿?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, "").trimEnd();
    if (!text.trim()) continue;
    const key = `${job} / ${step}`;
    if (!jobs.has(key)) jobs.set(key, []);
    jobs.get(key)!.push(text);
  }
  const out: string[] = [];
  for (const [key, lines] of jobs) {
    out.push(`--- ${key}${lines.length > keep ? ` (last ${keep} of ${lines.length} lines)` : ""}`);
    out.push(...lines.slice(-keep).map((line) => `  ${cutLine(clean(line), 400)}`));
  }
  return out;
}

export async function ghRuns(caller: Caller, args: { folder?: string; repo?: string; run?: string | number; branch?: string; workflow?: string; status?: string; limit?: number; failed_lines?: number; max_chars?: number }): Promise<ToolResult> {
  const { repo, slug } = await target(caller, args);
  const budget = charsOf(args.max_chars);
  if (args.run !== undefined && args.run !== "") {
    const id = numberOf(args.run, "run");
    const run = await ghJson(repo.cwd, ["run", "view", "-R", slug, "--json", "databaseId,displayTitle,workflowName,headBranch,headSha,event,status,conclusion,createdAt,updatedAt,url,jobs", "--", id], `GitHub could not show run ${id}`, caller.signal);
    const lines = [
      `Run ${run.databaseId}: ${cutLine(clean(run.workflowName), 60)}, "${cutLine(clean(run.displayTitle), 100)}" on ${run.headBranch} (${String(run.headSha ?? "").slice(0, 8)}), ${run.event}. ${run.status}${run.conclusion ? `, ${run.conclusion}` : ""}. Started ${String(run.createdAt ?? "").replace("T", " ").slice(0, 16)}.`,
      run.url,
      "Jobs:",
    ];
    for (const job of run.jobs ?? []) {
      lines.push(`  ${cutLine(clean(job.name), 80)}: ${job.conclusion || job.status}`);
      const bad = (job.steps ?? []).filter((step: any) => step.conclusion && !["success", "skipped"].includes(step.conclusion));
      for (const step of bad.slice(0, 10)) lines.push(`    step ${step.number} "${cutLine(clean(step.name), 80)}": ${step.conclusion}`);
    }
    if (run.conclusion && !["success", "skipped", "neutral"].includes(run.conclusion)) {
      const log = await gh(repo.cwd, ["run", "view", "-R", slug, "--log-failed", "--", id], { signal: caller.signal, timeoutMs: 90_000, maxBytes: 8_000_000 });
      if (log.ok) lines.push("Failed steps' log:", ...failedLogLines(log.out, clampInt(args.failed_lines, 60, 1, 400)));
      else lines.push(`Its failed log could not be read: ${cutLine(redact(log.err), 200)}`);
    }
    return { text: answer(lines.join("\n"), budget, GITHUB_DATA) };
  }
  const branch = oneLine(args.branch, "branch");
  const workflow = oneLine(args.workflow, "workflow");
  const status = oneLine(args.status, "status");
  const limit = clampInt(args.limit, 15, 1, 100);
  const runs = await ghJson<any[]>(repo.cwd, ["run", "list", "-R", slug, "-L", String(limit), "--json", "databaseId,displayTitle,workflowName,headBranch,event,status,conclusion,createdAt", ...(branch ? [`--branch=${branch}`] : []), ...(workflow ? [`--workflow=${workflow}`] : []), ...(status ? [`--status=${status}`] : [])], `GitHub could not list the runs of ${slug}`, caller.signal);
  if (!runs?.length) return { text: `No workflow runs match in ${slug}.` };
  const lines = runs.map((run) => `${run.databaseId}  ${String(run.conclusion || run.status).padEnd(11)} ${String(run.createdAt ?? "").replace("T", " ").slice(0, 16)}  ${cutLine(clean(run.workflowName), 30)} on ${run.headBranch} (${run.event}): ${cutLine(clean(run.displayTitle), 80)}`);
  return { text: answer([`Recent runs in ${slug} (gh_runs { run: <id> } shows one, with its failed log):`, ...lines].join("\n"), budget, GITHUB_DATA) };
}

// ---------------- releases ----------------

export async function ghReleases(caller: Caller, args: { folder?: string; repo?: string; action?: "list" | "view"; tag?: string; limit?: number; max_chars?: number }): Promise<ToolResult> {
  const { repo, slug } = await target(caller, args);
  const budget = charsOf(args.max_chars);
  if (args.action === "view" || args.tag) {
    const tag = oneLine(args.tag, "tag");
    const release = await ghJson(repo.cwd, ["release", "view", "-R", slug, "--json", "tagName,name,body,isDraft,isPrerelease,publishedAt,createdAt,url,targetCommitish,author,assets", ...(tag ? ["--", tag] : [])], `GitHub could not show ${tag ? `the release ${tag}` : "the latest release"}`, caller.signal);
    const assets = (release.assets ?? []) as any[];
    const lines = [
      `${release.tagName}: ${cutLine(clean(release.name || release.tagName), 120)}${release.isDraft ? " (draft)" : ""}${release.isPrerelease ? " (pre-release)" : ""}, published ${day(release.publishedAt) || "not yet"} by ${who(release.author)}, from ${release.targetCommitish}.`,
      release.url,
      `Assets (${assets.length}):`,
      ...assets.slice(0, 60).map((asset) => `  ${cutLine(clean(asset.name), 80)}  ${Math.round((asset.size ?? 0) / 1024)} KB  ${asset.downloadCount ?? 0} downloads`),
      "Notes:",
      bodyText(release.body, 6000),
    ];
    return { text: answer(lines.join("\n"), budget, GITHUB_DATA) };
  }
  const limit = clampInt(args.limit, 15, 1, 100);
  const rows = await ghJson<any[]>(repo.cwd, ["release", "list", "-R", slug, "-L", String(limit), "--json", "tagName,name,isDraft,isPrerelease,isLatest,publishedAt"], `GitHub could not list the releases of ${slug}`, caller.signal);
  if (!rows?.length) return { text: `${slug} has no releases.` };
  return { text: answer([`Releases of ${slug}:`, ...rows.map((row) => `  ${row.tagName}  ${day(row.publishedAt) || "unpublished"}  ${cutLine(clean(row.name), 80)}${row.isLatest ? "  (latest)" : ""}${row.isDraft ? "  (draft)" : ""}${row.isPrerelease ? "  (pre-release)" : ""}`)].join("\n"), budget, GITHUB_DATA) };
}

// ---------------- issues and pull requests ----------------

interface ListArgs { folder?: string; repo?: string; action?: "list" | "view"; number?: string | number; state?: string; search?: string; label?: string; limit?: number; comments?: number; max_chars?: number }

function commentLines(comments: any[], keep: number): string[] {
  if (!comments?.length) return [];
  const shown = comments.slice(-keep);
  return [`Comments (${comments.length}${comments.length > keep ? `, the last ${keep}` : ""}):`, ...shown.flatMap((comment) => [`  ${who(comment.author)}, ${day(comment.createdAt)}:`, bodyText(comment.body, 2000)])];
}

export async function ghIssues(caller: Caller, args: ListArgs): Promise<ToolResult> {
  const { repo, slug } = await target(caller, args);
  const budget = charsOf(args.max_chars);
  if (args.action === "view" || (args.number !== undefined && args.number !== "")) {
    const number = numberOf(args.number, "number");
    const issue = await ghJson(repo.cwd, ["issue", "view", "-R", slug, "--json", "number,title,state,author,body,labels,assignees,comments,url,createdAt", "--", number], `GitHub could not show issue ${number}`, caller.signal);
    return {
      text: answer([
        `#${issue.number} ${cutLine(clean(issue.title), 160)} (${issue.state}), opened ${day(issue.createdAt)} by ${who(issue.author)}.`,
        issue.url,
        ...((issue.labels ?? []).length ? [`Labels: ${issue.labels.map((label: any) => label.name).join(", ")}`] : []),
        ...((issue.assignees ?? []).length ? [`Assigned: ${issue.assignees.map(who).join(", ")}`] : []),
        "Body:", bodyText(issue.body, 8000),
        ...commentLines(issue.comments, clampInt(args.comments, 10, 0, 100)),
      ].join("\n"), budget, GITHUB_DATA),
    };
  }
  const state = args.state && ["open", "closed", "all"].includes(args.state) ? args.state : "open";
  const search = oneLine(args.search, "search");
  const label = oneLine(args.label, "label");
  const limit = clampInt(args.limit, 20, 1, 100);
  const rows = await ghJson<any[]>(repo.cwd, ["issue", "list", "-R", slug, "-L", String(limit), `--state=${state}`, "--json", "number,title,state,author,labels,updatedAt", ...(search ? [`--search=${search}`] : []), ...(label ? [`--label=${label}`] : [])], `GitHub could not list the issues of ${slug}`, caller.signal);
  if (!rows?.length) return { text: `No ${state === "all" ? "" : `${state} `}issues match in ${slug}.` };
  return { text: answer([`Issues of ${slug} (${state}):`, ...rows.map((row) => `  #${row.number}  ${day(row.updatedAt)}  ${cutLine(clean(row.title), 110)}  by ${who(row.author)}${row.labels?.length ? `  [${row.labels.map((one: any) => one.name).join(", ")}]` : ""}${state === "all" ? `  (${row.state})` : ""}`)].join("\n"), budget, GITHUB_DATA) };
}

export async function ghPrs(caller: Caller, args: ListArgs): Promise<ToolResult> {
  const { repo, slug } = await target(caller, args);
  const budget = charsOf(args.max_chars);
  if (args.action === "view" || (args.number !== undefined && args.number !== "")) {
    const number = numberOf(args.number, "number");
    const pr = await ghJson(repo.cwd, ["pr", "view", "-R", slug, "--json", "number,title,state,author,body,headRefName,baseRefName,isDraft,mergeable,reviewDecision,statusCheckRollup,files,comments,url,additions,deletions,createdAt", "--", number], `GitHub could not show pull request ${number}`, caller.signal);
    const checks = (pr.statusCheckRollup ?? []) as any[];
    const files = (pr.files ?? []) as any[];
    return {
      text: answer([
        `#${pr.number} ${cutLine(clean(pr.title), 160)} (${pr.state}${pr.isDraft ? ", draft" : ""}), ${pr.headRefName} into ${pr.baseRefName}, opened ${day(pr.createdAt)} by ${who(pr.author)}.`,
        pr.url,
        `Review: ${pr.reviewDecision || "none yet"}. Mergeable: ${pr.mergeable ?? "unknown"}. +${pr.additions ?? 0} -${pr.deletions ?? 0} in ${files.length} files.`,
        ...(checks.length ? [`Checks: ${checks.slice(0, 20).map((check) => `${cutLine(clean(check.name ?? check.context ?? "?"), 40)} ${check.conclusion || check.state || check.status}`).join("; ")}`] : []),
        "Files:", ...files.slice(0, 60).map((file) => `  +${file.additions} -${file.deletions}  ${file.path}`), ...(files.length > 60 ? [`  … and ${files.length - 60} more`] : []),
        "Body:", bodyText(pr.body, 8000),
        ...commentLines(pr.comments, clampInt(args.comments, 10, 0, 100)),
      ].join("\n"), budget, GITHUB_DATA),
    };
  }
  const state = args.state && ["open", "closed", "merged", "all"].includes(args.state) ? args.state : "open";
  const search = oneLine(args.search, "search");
  const label = oneLine(args.label, "label");
  const limit = clampInt(args.limit, 20, 1, 100);
  const rows = await ghJson<any[]>(repo.cwd, ["pr", "list", "-R", slug, "-L", String(limit), `--state=${state}`, "--json", "number,title,state,author,headRefName,baseRefName,isDraft,updatedAt,reviewDecision", ...(search ? [`--search=${search}`] : []), ...(label ? [`--label=${label}`] : [])], `GitHub could not list the pull requests of ${slug}`, caller.signal);
  if (!rows?.length) return { text: `No ${state === "all" ? "" : `${state} `}pull requests match in ${slug}.` };
  return { text: answer([`Pull requests of ${slug} (${state}):`, ...rows.map((row) => `  #${row.number}  ${day(row.updatedAt)}  ${row.headRefName} -> ${row.baseRefName}  ${cutLine(clean(row.title), 100)}  by ${who(row.author)}${row.isDraft ? "  (draft)" : ""}${row.reviewDecision ? `  [${row.reviewDecision}]` : ""}${state === "all" ? `  (${row.state})` : ""}`)].join("\n"), budget, GITHUB_DATA) };
}

// ---------------- writing ----------------

/** Text going out to GitHub: refused when it looks like it holds a secret, since others will read it. */
function outgoing(text: unknown, what: string, max: number): string {
  const value = String(text ?? "").replace(/\r\n/g, "\n").trim();
  if (value.length > max) throw new ToolError(`The ${what} is longer than ${max} characters.`);
  if (redact(value) !== value) throw new ToolError(`The ${what} looks like it holds a secret (a token, a key or a password). Nothing was sent; write it without that.`);
  return value;
}

/**
 * Where a standing answer about posting on GitHub holds: one repository. gh posts as the user, so an
 * answer for every repository would let an agent steered by what it read post anywhere in their name.
 */
const repoScope = (slug: string): Scope => ({ kind: "repo", value: slug.toLowerCase(), label: `in ${slug}` });

/** What the user is asked about a comment: the repository, bound so the comment goes exactly there. */
export async function commentFacts(caller: Caller, args: { folder?: string; repo?: string; number?: unknown; body?: unknown; pr?: boolean }): Promise<CallFacts> {
  try {
    const { slug } = await target(caller, args);
    const about = `Comment on ${args.pr ? "pull request" : "issue"} #${cutLine(String(args.number ?? ""), 20)} in ${slug}: "${cutLine(String(args.body ?? ""), 160)}"`;
    return { about: cutLine(about, 300), scope: repoScope(slug), placeOnly: true, target: slug.toLowerCase(), bind: { repo: slug } };
  } catch (err) {
    return { always: true, target: "unknown", about: `A comment whose repository could not be read (${cutLine(clean((err as Error).message), 200)}).`, bind: { repo: "unknown" } };
  }
}

export async function ghIssueComment(caller: Caller, args: { folder?: string; repo?: string; number: string | number; body: string; pr?: boolean }): Promise<ToolResult> {
  const { repo, slug } = await target(caller, args);
  const asked = judged(args)?.repo;
  if (asked === "unknown") throw new ToolError("Refused: the repository of this comment could not be read when the user was asked. Nothing was sent; try again.");
  if (asked && asked.toLowerCase() !== slug.toLowerCase()) throw new ToolError(`Refused: the comment now goes to ${slug}, not to ${asked}, which the user was asked about. Nothing was sent; try again to be asked about it as it is now.`);
  const number = numberOf(args.number, "number");
  const body = outgoing(args.body, "comment", 60_000);
  if (!body) throw new ToolError("Give the comment's body.");
  // The body goes on standard input, never as an argument.
  const ran = await gh(repo.cwd, [args.pr ? "pr" : "issue", "comment", "-R", slug, "--body-file", "-", "--", number], { input: body, signal: caller.signal, timeoutMs: 60_000 });
  if (!ran.ok) throw ghFailure(ran, `The comment on #${number} was not posted`);
  return { text: `Commented on ${args.pr ? "pull request" : "issue"} #${number} in ${slug}: ${cutLine(ran.out.trim(), 200)}` };
}

export interface PrPlan { slug: string; head: string; base: string; title: string }

/** The pull request gh_pr_create would open: from the current branch, once it is pushed, into dev (or the repository's default branch). */
export async function prPlan(caller: Caller, args: { folder?: string; repo?: string; base?: string; title?: string }): Promise<PrPlan & { repo: Repo }> {
  const { repo, slug } = await target(caller, args);
  const branch = await currentBranch(repo.cwd);
  if (!branch) throw new ToolError("HEAD is detached: switch to the branch the pull request is from.");
  const upstream = await upstreamOf(repo.cwd, branch);
  if (!upstream) throw new ToolError(`${branch} is not on GitHub yet: git_push { set_upstream: true } pushes it first.`);
  const ahead = await git(repo.cwd, ["rev-list", "--count", `refs/remotes/${upstream.remote}/${upstream.branch}..HEAD`], { reading: true, timeoutMs: 10_000 });
  if (ahead.ok && Number(ahead.out.trim()) > 0) throw new ToolError(`${branch} has ${ahead.out.trim()} commit(s) that are not pushed yet: git_push first, so the pull request has them.`);
  let base = oneLine(args.base, "base");
  if (!base) {
    const known = await git(repo.cwd, ["rev-parse", "--verify", "-q", `refs/remotes/${upstream.remote}/dev`], { reading: true, timeoutMs: 10_000 });
    if (known.ok) base = "dev";
    else base = String((await ghJson(repo.cwd, ["repo", "view", slug, "--json", "defaultBranchRef"], `GitHub could not show ${slug}`, caller.signal))?.defaultBranchRef?.name ?? "");
  }
  if (!base || base.startsWith("-")) throw new ToolError("Name the branch to merge into with base.");
  if (base === upstream.branch) throw new ToolError(`${branch} is pushed to ${base} itself; a pull request needs a branch of its own.`);
  return { repo, slug, head: upstream.branch, base, title: String(args.title ?? "") };
}

/**
 * What the user is asked about a pull request: the repository and the branches, bound so the call
 * opens it exactly there. When they cannot be read, it is asked about on its own and refused.
 */
export async function prFacts(caller: Caller, args: { folder?: string; repo?: string; base?: string; title?: string }): Promise<CallFacts> {
  try {
    const plan = await prPlan(caller, args);
    const pr = { slug: plan.slug, head: plan.head, base: plan.base };
    return { about: cutLine(`Open a pull request in ${plan.slug} from ${plan.head} into ${plan.base}: "${cutLine(String(args.title ?? ""), 120)}"`, 300), scope: repoScope(plan.slug), placeOnly: true, target: JSON.stringify(pr), bind: { pr } };
  } catch (err) {
    return { always: true, target: "unknown", about: `A pull request whose repository or branches could not be read (${cutLine(clean((err as Error).message), 200)}).`, bind: { pr: "unknown" } };
  }
}

export async function ghPrCreate(caller: Caller, args: { folder?: string; repo?: string; title: string; body?: string; base?: string; draft?: boolean }): Promise<ToolResult> {
  const title = outgoing(args.title, "title", 250);
  if (!title || /[\r\n]/.test(title)) throw new ToolError("Give a title: one line.");
  const body = outgoing(args.body ?? "", "body", 60_000);
  const plan = await prPlan(caller, args);
  const asked = judged(args)?.pr;
  if (asked === "unknown") throw new ToolError("Refused: the repository and branches of this pull request could not be read when the user was asked. Nothing was opened; try again.");
  if (asked && (asked.slug !== plan.slug || asked.head !== plan.head || asked.base !== plan.base)) throw new ToolError(`Refused: the pull request now goes to ${plan.slug}, from ${plan.head} into ${plan.base}, not where the user was asked about. Nothing was opened; try again to be asked about it as it is now.`);
  const ran = await gh(plan.repo.cwd, ["pr", "create", "-R", plan.slug, `--base=${plan.base}`, `--head=${plan.head}`, `--title=${title}`, "--body-file", "-", ...(args.draft ? ["--draft"] : [])], { input: body, signal: caller.signal, timeoutMs: 90_000 });
  if (!ran.ok) {
    if (/already exists/i.test(ran.err)) throw new ToolError(`A pull request from ${plan.head} into ${plan.base} is open already: ${cutLine(redact(ran.err), 300)}`);
    throw ghFailure(ran, "The pull request was not opened");
  }
  const url = /https:\/\/\S+\/pull\/\d+/.exec(ran.out)?.[0] ?? cutLine(ran.out.trim(), 200);
  return { text: `Opened a ${args.draft ? "draft " : ""}pull request from ${plan.head} into ${plan.base} in ${plan.slug}: ${url}` };
}
