// The git tools that only look: status, log, diff, show, branches, blame. Each answers in short
// lines, cut to a budget, with secrets hidden and the repository's text labelled as data.
import { join, relative } from "node:path";
import { ToolError, type Caller, type ToolResult } from "../outputs";
import { answer, charsOf, clean, currentBranch, cutLine, git, gitFailure, gitMust, pathsOf, REPO_DATA, repoOf, revArg, secretLookingFile, type Repo } from "./run";
import { existsSync } from "../../files";

const clampInt = (value: unknown, fallback: number, min: number, max: number) => {
  const number = Math.floor(Number(value));
  return Math.min(Math.max(Number.isFinite(number) && value !== undefined && value !== null ? number : fallback, min), max);
};

// ---------------- status ----------------

export interface StatusEntry { x: string; y: string; path: string; from?: string; conflict?: boolean; untracked?: boolean }
export interface Status { head?: string; oid?: string; upstream?: string; ahead?: number; behind?: number; entries: StatusEntry[] }

/** git status --porcelain=v2 --branch -z, read. */
export function parseStatus(out: string): Status {
  const status: Status = { entries: [] };
  const parts = out.split("\0");
  for (let at = 0; at < parts.length; at++) {
    const line = parts[at]!;
    if (!line) continue;
    if (line.startsWith("# ")) {
      const [key, ...rest] = line.slice(2).split(" ");
      const value = rest.join(" ");
      if (key === "branch.head") status.head = value;
      else if (key === "branch.oid") status.oid = value;
      else if (key === "branch.upstream") status.upstream = value;
      else if (key === "branch.ab") {
        const match = /^\+(\d+) -(\d+)$/.exec(value);
        if (match) { status.ahead = Number(match[1]); status.behind = Number(match[2]); }
      }
      continue;
    }
    const fields = line.split(" ");
    if (line.startsWith("1 ")) status.entries.push({ x: fields[1]![0]!, y: fields[1]![1]!, path: fields.slice(8).join(" ") });
    else if (line.startsWith("2 ")) status.entries.push({ x: fields[1]![0]!, y: fields[1]![1]!, path: fields.slice(9).join(" "), from: parts[++at] });
    else if (line.startsWith("u ")) status.entries.push({ x: fields[1]![0]!, y: fields[1]![1]!, path: fields.slice(10).join(" "), conflict: true });
    else if (line.startsWith("? ")) status.entries.push({ x: "?", y: "?", path: line.slice(2), untracked: true });
  }
  return status;
}

async function gitDirPath(repo: Repo): Promise<string | undefined> {
  const ran = await git(repo.cwd, ["rev-parse", "--absolute-git-dir"], { reading: true, timeoutMs: 10_000 });
  return ran.ok ? ran.out.trim() : undefined;
}

/** What is under way in the repository: a merge, a rebase, a cherry-pick. */
function underWay(gitDir: string | undefined): string | undefined {
  if (!gitDir) return undefined;
  const has = (name: string) => existsSync(join(gitDir, name));
  if (has("rebase-merge") || has("rebase-apply")) return "a rebase (finish it or abort it in a terminal)";
  if (has("MERGE_HEAD")) return "a merge (resolve the conflicts, stage the files, then commit)";
  if (has("CHERRY_PICK_HEAD")) return "a cherry-pick";
  if (has("REVERT_HEAD")) return "a revert";
  if (has("BISECT_LOG")) return "a bisect";
  return undefined;
}

const KIND: Record<string, string> = { M: "modified", T: "type changed", A: "added", D: "deleted", R: "renamed", C: "copied", U: "conflict" };

export function branchLine(status: Pick<Status, "head" | "oid" | "upstream" | "ahead" | "behind">): string {
  if (!status.head || status.head === "(detached)") return `HEAD is detached at ${status.oid?.slice(0, 8) ?? "?"} (no branch).`;
  if (status.oid === "(initial)") return `On ${status.head}, which has no commits yet.`;
  if (!status.upstream) return `On ${status.head}, with no upstream (git_push { set_upstream: true } gives it one).`;
  const ahead = status.ahead ?? 0;
  const behind = status.behind ?? 0;
  const where = ahead || behind ? `${ahead} ahead, ${behind} behind` : "up to date";
  return `On ${status.head}, tracking ${status.upstream}: ${where} (as of the last fetch).`;
}

export async function gitStatus(caller: Caller, args: { folder?: string; limit?: number }): Promise<ToolResult> {
  const repo = await repoOf(caller, args.folder, caller.signal);
  const ran = await git(repo.cwd, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal", "--ignore-submodules=dirty"], { reading: true, signal: caller.signal });
  if (!ran.ok) throw gitFailure(ran, "Git could not read the status");
  const status = parseStatus(ran.out);
  const limit = clampInt(args.limit, 100, 1, 1000);
  const staged = status.entries.filter((entry) => !entry.untracked && !entry.conflict && entry.x !== ".");
  const unstaged = status.entries.filter((entry) => !entry.untracked && !entry.conflict && entry.y !== ".");
  const conflicts = status.entries.filter((entry) => entry.conflict);
  const untracked = status.entries.filter((entry) => entry.untracked);
  const name = (entry: StatusEntry) => (entry.from ? `${entry.from} -> ${entry.path}` : entry.path);
  const section = (title: string, rows: StatusEntry[], mark: (entry: StatusEntry) => string) => (rows.length ? [`${title} (${rows.length}):`, ...rows.slice(0, limit).map((entry) => `  ${mark(entry)}${name(entry)}${secretLookingFile(entry.path) ? "  (looks like a file of secrets)" : ""}`), ...(rows.length > limit ? [`  … and ${rows.length - limit} more`] : [])] : []);
  const stashes = await git(repo.cwd, ["rev-list", "--walk-reflogs", "--count", "refs/stash"], { reading: true, timeoutMs: 10_000 });
  const stashCount = stashes.ok ? Number(stashes.out.trim()) || 0 : 0;
  const busy = underWay(await gitDirPath(repo));
  const lines = [
    branchLine(status),
    ...(repo.cwd !== repo.root ? [`Repository: ${repo.root}`] : []),
    ...(busy ? [`Under way: ${busy}.`] : []),
    ...section("Conflicts", conflicts, () => ""),
    ...section("Staged", staged, (entry) => `${(KIND[entry.x] ?? entry.x).padEnd(9)} `),
    ...section("Not staged", unstaged, (entry) => `${(KIND[entry.y] ?? entry.y).padEnd(9)} `),
    ...section("Untracked", untracked, () => ""),
    ...(status.entries.length ? [] : ["Nothing to commit: the working tree is clean."]),
    ...(stashCount ? [`Stashes: ${stashCount}.`] : []),
  ];
  return { text: answer(lines.join("\n"), MAX_STATUS_CHARS, status.entries.length ? REPO_DATA : undefined) };
}
const MAX_STATUS_CHARS = 30_000;

// ---------------- log ----------------

export interface LogArgs { folder?: string; range?: string; path?: string | string[]; author?: string; since?: string; grep?: string; all?: boolean; limit?: number; stats?: boolean; max_chars?: number }

export async function gitLog(caller: Caller, args: LogArgs): Promise<ToolResult> {
  const repo = await repoOf(caller, args.folder, caller.signal);
  const limit = clampInt(args.limit, 20, 1, 500);
  const range = revArg(args.range, "range");
  const paths = pathsOf(caller, repo, args.path);
  const text = (value: unknown, what: string) => {
    if (value === undefined || value === null || value === "") return undefined;
    const one = String(value);
    if (one.length > 200 || /[\0\r\n]/.test(one)) throw new ToolError(`${what} is one short line.`);
    return one;
  };
  const author = text(args.author, "author");
  const since = text(args.since, "since");
  const grep = text(args.grep, "grep");
  const argv = [
    "--literal-pathspecs", "log", "--no-color", "--no-ext-diff", "--no-textconv", `--max-count=${limit + 1}`, "--date=short", "--format=%x1e%h%x1f%ad%x1f%an%x1f%D%x1f%s",
    ...(args.stats ? ["--shortstat"] : []), ...(author ? [`--author=${author}`] : []), ...(since ? [`--since=${since}`] : []), ...(grep ? [`--grep=${grep}`, "-i"] : []),
    ...(args.all ? ["--all"] : []), "--end-of-options", ...(range ? [range] : []), "--", ...paths,
  ];
  const ran = await git(repo.cwd, argv, { reading: true, maxBytes: 2_000_000, signal: caller.signal });
  if (!ran.ok) {
    if (/does not have any commits yet/i.test(ran.err)) return { text: "This branch has no commits yet." };
    throw gitFailure(ran, "Git could not read the history");
  }
  const records = ran.out.split("\x1e").map((record) => record.trim()).filter(Boolean);
  const more = records.length > limit;
  const lines = records.slice(0, limit).map((record) => {
    const [first, ...rest] = record.split("\n");
    const [hash, date, who, refs, subject] = first!.split("\x1f");
    const stat = rest.join(" ").trim();
    const files = /(\d+) files? changed/.exec(stat)?.[1];
    const plus = /(\d+) insertions?/.exec(stat)?.[1];
    const minus = /(\d+) deletions?/.exec(stat)?.[1];
    return `${hash} ${date} ${cutLine(who ?? "", 24)}: ${cutLine(subject ?? "", 140)}${refs ? `  (${cutLine(refs, 80)})` : ""}${args.stats && files ? `  [${files} files +${plus ?? 0} -${minus ?? 0}]` : ""}`;
  });
  if (!lines.length) return { text: "No commits match." };
  return { text: answer([...lines, ...(more ? [`… there are more; raise limit (now ${limit}) or narrow it down.`] : [])].join("\n"), charsOf(args.max_chars), REPO_DATA) };
}

// ---------------- diff ----------------

export interface FileStat { path: string; from?: string; added: number | null; deleted: number | null }

/** git diff --numstat -z, read: a rename is three fields, the counts and then its two names. */
export function parseNumstat(out: string): FileStat[] {
  const parts = out.split("\0");
  const rows: FileStat[] = [];
  for (let at = 0; at < parts.length; at++) {
    const part = parts[at]!;
    if (!part.trim()) continue;
    const [added, deleted, path] = part.split("\t");
    const count = (value: string | undefined) => (value === "-" || value === undefined ? null : Number(value));
    if (path === "" || path === undefined) {
      const from = parts[++at] ?? "";
      const to = parts[++at] ?? "";
      rows.push({ path: to, from, added: count(added), deleted: count(deleted) });
    } else rows.push({ path, added: count(added), deleted: count(deleted) });
  }
  return rows;
}

/** A patch split into the pieces for each file, each starting with its "diff --git" line. */
export function splitPatch(patch: string): string[] {
  const pieces: string[] = [];
  let start = -1;
  const re = /^diff --git /gm;
  for (let match = re.exec(patch); match; match = re.exec(patch)) {
    if (start >= 0) pieces.push(patch.slice(start, match.index));
    start = match.index;
  }
  if (start >= 0) pieces.push(patch.slice(start));
  return pieces;
}

const statText = (row: FileStat) => (row.added === null ? "binary" : `+${row.added} -${row.deleted}`);

export interface DiffArgs { folder?: string; staged?: boolean; from?: string; to?: string; path?: string | string[]; stat_only?: boolean; offset?: number; context?: number; max_chars?: number }

export async function gitDiff(caller: Caller, args: DiffArgs): Promise<ToolResult> {
  const repo = await repoOf(caller, args.folder, caller.signal);
  const from = revArg(args.from, "from");
  const to = revArg(args.to, "to");
  if (to && !from) throw new ToolError("to needs from: the diff is from one to the other.");
  if (args.staged && to) throw new ToolError("staged compares the index with one commit (from); leave to out.");
  const paths = pathsOf(caller, repo, args.path);
  const context = clampInt(args.context, 3, 0, 30);
  const base = ["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--find-renames", "--ignore-submodules=dirty", ...(args.staged ? ["--cached"] : [])];
  const refs = ["--end-of-options", ...(from ? [from] : []), ...(to ? [to] : [])];
  const what = to ? `${from}..${to}` : from ? `${from} to ${args.staged ? "the staged files" : "the working tree"}` : args.staged ? "staged" : "not staged";
  const stats = await git(repo.cwd, [...base, "--numstat", "-z", ...refs, "--", ...paths], { reading: true, maxBytes: 4_000_000, signal: caller.signal });
  if (!stats.ok) throw gitFailure(stats, "Git could not compare");
  const rows = parseNumstat(stats.out);
  if (!rows.length) return { text: `No changes (${what}).${!args.staged && !from ? " git_status lists untracked files, which a diff leaves out; staged changes are in git_diff { staged: true }." : ""}` };
  const added = rows.reduce((sum, row) => sum + (row.added ?? 0), 0);
  const deleted = rows.reduce((sum, row) => sum + (row.deleted ?? 0), 0);
  const head = `${rows.length} file${rows.length === 1 ? "" : "s"} changed, +${added} -${deleted} (${what}):`;
  const list = rows.slice(0, 300).map((row, at) => `  ${String(at).padStart(3)}  ${statText(row).padEnd(12)} ${row.from ? `${row.from} -> ` : ""}${row.path}`);
  if (rows.length > 300) list.push(`  … and ${rows.length - 300} more; narrow it down with path.`);
  const budget = charsOf(args.max_chars);
  if (args.stat_only) return { text: answer([head, ...list].join("\n"), budget, REPO_DATA) };
  const offset = clampInt(args.offset, 0, 0, Math.max(rows.length - 1, 0));
  const page = rows.slice(offset, offset + 60);
  const names = page.flatMap((row) => (row.from ? [row.from, row.path] : [row.path])).map((name) => join(repo.root, name));
  const ran = await git(repo.cwd, [...base, `--unified=${context}`, ...refs, "--", ...names], { reading: true, maxBytes: Math.min(budget * 4 + 200_000, 8_000_000), signal: caller.signal });
  if (!ran.ok) throw gitFailure(ran, "Git could not compare");
  const pieces = splitPatch(ran.out);
  const shown: string[] = [];
  let used = 0;
  let taken = 0;
  for (const [at, piece] of pieces.entries()) {
    const row = page[at];
    const name = row?.path ?? /^diff --git a\/.* b\/(.*)$/m.exec(piece)?.[1] ?? "";
    const text = secretLookingFile(name) ? `diff --git a/${name} b/${name}\n(${name} looks like a file of secrets: its changes are not shown.)\n` : piece;
    if (used + text.length > budget && taken > 0) break;
    shown.push(text);
    used += text.length;
    taken++;
    if (used >= budget) break;
  }
  const next = offset + taken;
  const tail = next < rows.length ? `\nShown files ${offset} to ${next - 1} of ${rows.length}. The next page: git_diff with offset: ${next}.` : "";
  const top = offset === 0 ? [head, ...list.slice(0, 60), ...(list.length > 60 ? [`  … the list goes on; stat_only: true shows all of it.`] : []), ""] : [`${head.replace(/:$/, "")}, from file ${offset}:`];
  return { text: answer([...top, shown.join("")].join("\n"), budget + 4000) + tail + `\n${REPO_DATA}` };
}

// ---------------- show ----------------

export async function gitShow(caller: Caller, args: { folder?: string; rev?: string; patch?: boolean; max_chars?: number }): Promise<ToolResult> {
  const repo = await repoOf(caller, args.folder, caller.signal);
  const rev = revArg(args.rev, "rev") ?? "HEAD";
  const budget = charsOf(args.max_chars);
  const meta = await git(repo.cwd, ["show", "--no-patch", "--no-color", "--date=iso-local", "--format=%H%n%an%n%ad%n%cn%n%P%n%D%n%B", "--end-of-options", rev], { reading: true, maxBytes: 400_000, signal: caller.signal });
  if (!meta.ok) throw gitFailure(meta, `Git could not find ${rev}`);
  const [hash, author, date, committer, parents, refs, ...body] = meta.out.split("\n");
  const files = await git(repo.cwd, ["show", "--no-color", "--no-ext-diff", "--no-textconv", "--format=", "--name-status", "--find-renames", "--diff-merges=first-parent", "--end-of-options", rev], { reading: true, maxBytes: 2_000_000, signal: caller.signal });
  const changed = files.ok ? files.out.split("\n").filter(Boolean).map((line) => { const [status, ...names] = line.split("\t"); return `  ${(KIND[status?.[0] ?? ""] ?? status ?? "").padEnd(9)} ${names.join(" -> ")}`; }) : [];
  const parentList = (parents ?? "").split(" ").filter(Boolean);
  const lines = [
    `commit ${hash}${refs ? `  (${refs})` : ""}`,
    `author ${author}, ${date}${committer && committer !== author ? `; committed by ${committer}` : ""}`,
    ...(parentList.length > 1 ? [`a merge of ${parentList.map((one) => one.slice(0, 8)).join(" and ")}; files are compared with the first`] : []),
    "",
    body.join("\n").trim().split("\n").map((line) => `    ${line}`).join("\n"),
    "",
    `${changed.length} file${changed.length === 1 ? "" : "s"} changed:`,
    ...changed.slice(0, 200), ...(changed.length > 200 ? [`  … and ${changed.length - 200} more`] : []),
  ];
  if (args.patch) {
    const patch = await git(repo.cwd, ["show", "--no-color", "--no-ext-diff", "--no-textconv", "--format=", "--patch", "--find-renames", "--diff-merges=first-parent", "--end-of-options", rev], { reading: true, maxBytes: Math.min(budget * 4 + 200_000, 8_000_000), signal: caller.signal });
    if (patch.ok) {
      const pieces = splitPatch(patch.out).map((piece) => {
        const name = /^diff --git a\/.* b\/(.*)$/m.exec(piece)?.[1] ?? "";
        return secretLookingFile(name) ? `diff --git a/${name} b/${name}\n(${name} looks like a file of secrets: its changes are not shown.)\n` : piece;
      });
      lines.push("", pieces.join(""));
    }
  }
  return { text: answer(lines.join("\n"), budget, REPO_DATA) };
}

// ---------------- branches ----------------

export async function gitBranches(caller: Caller, args: { folder?: string; remote?: boolean; limit?: number; name?: string }): Promise<ToolResult> {
  const repo = await repoOf(caller, args.folder, caller.signal);
  const limit = clampInt(args.limit, 50, 1, 500);
  const refs = args.remote === false ? ["refs/heads"] : ["refs/heads", "refs/remotes"];
  const out = await gitMust(repo.cwd, ["for-each-ref", "--sort=-committerdate", "--format=%(HEAD)%1f%(refname)%1f%(upstream:short)%1f%(upstream:track,nobracket)%1f%(objectname:short)%1f%(committerdate:short)%1f%(contents:subject)", ...refs], "Git could not list the branches", { reading: true, signal: caller.signal });
  const rows = out.split("\n").filter(Boolean).map((line) => {
    const [head, ref, upstream, track, hash, date, subject] = line.split("\x1f");
    return { current: head === "*", ref: ref!, upstream, track, hash, date, subject };
  }).filter((row) => !/^refs\/remotes\/[^/]+\/HEAD$/.test(row.ref) && (!args.name || row.ref.toLowerCase().includes(String(args.name).toLowerCase())));
  const local = rows.filter((row) => row.ref.startsWith("refs/heads/"));
  const remote = rows.filter((row) => row.ref.startsWith("refs/remotes/"));
  const line = (row: (typeof rows)[number], name: string) => `${row.current ? "*" : " "} ${name}${row.upstream ? `  -> ${row.upstream}${row.track ? ` [${row.track}]` : ""}` : ""}  ${row.hash} ${row.date} ${cutLine(row.subject ?? "", 90)}`;
  const lines = [
    `Local (${local.length}):`, ...local.slice(0, limit).map((row) => line(row, row.ref.slice(11))), ...(local.length > limit ? [`  … and ${local.length - limit} more`] : []),
    ...(args.remote === false ? [] : [`Remote (${remote.length}, as of the last fetch):`, ...remote.slice(0, limit).map((row) => line(row, row.ref.slice(13))), ...(remote.length > limit ? [`  … and ${remote.length - limit} more`] : [])]),
  ];
  if (!rows.length) return { text: (await currentBranch(repo.cwd)) ? "No branches match." : "This repository has no branches yet (no commits)." };
  return { text: answer(lines.join("\n"), 30_000, REPO_DATA) };
}

// ---------------- blame ----------------

export async function gitBlame(caller: Caller, args: { folder?: string; file: string; start?: number; end?: number; rev?: string }): Promise<ToolResult> {
  const repo = await repoOf(caller, args.folder, caller.signal);
  const [file] = pathsOf(caller, repo, args.file);
  if (!file) throw new ToolError("Give file.");
  const start = clampInt(args.start, 1, 1, 10_000_000);
  const end = clampInt(args.end, start + 39, start, start + 399);
  const rev = revArg(args.rev, "rev");
  // blame reads a revision before "--" by itself; --end-of-options would make it take the file for one.
  const ran = await git(repo.cwd, ["blame", "--porcelain", "--no-textconv", "-L", `${start},${end}`, ...(rev ? [rev] : []), "--", file], { reading: true, maxBytes: 2_000_000, signal: caller.signal });
  if (!ran.ok) throw gitFailure(ran, `Git could not blame ${relative(repo.root, file)}`);
  const commits = new Map<string, { author?: string; time?: number; summary?: string }>();
  const lines: string[] = [];
  let current: { hash: string; line: number } | undefined;
  for (const raw of ran.out.split("\n")) {
    const header = /^([0-9a-f]{40}) \d+ (\d+)(?: \d+)?$/.exec(raw);
    if (header) { current = { hash: header[1]!, line: Number(header[2]) }; if (!commits.has(current.hash)) commits.set(current.hash, {}); continue; }
    if (!current) continue;
    const info = commits.get(current.hash)!;
    if (raw.startsWith("author ")) info.author = raw.slice(7);
    else if (raw.startsWith("author-time ")) info.time = Number(raw.slice(12)) * 1000;
    else if (raw.startsWith("summary ")) info.summary = raw.slice(8);
    else if (raw.startsWith("\t")) {
      const uncommitted = /^0+$/.test(current.hash);
      const date = info.time ? new Date(info.time).toISOString().slice(0, 10) : "";
      lines.push(`${String(current.line).padStart(5)}  ${uncommitted ? "(not committed)    " : `${current.hash.slice(0, 8)} ${date}`}  ${cutLine(uncommitted ? "" : info.author ?? "", 16).padEnd(16)} | ${clean(raw.slice(1))}`);
    }
  }
  const name = relative(repo.root, file).replace(/\\/g, "/");
  if (secretLookingFile(name)) return { text: `${name} looks like a file of secrets: its lines are not shown.` };
  const summaries = [...commits.entries()].filter(([hash]) => !/^0+$/.test(hash)).slice(0, 20).map(([hash, info]) => `  ${hash.slice(0, 8)} ${cutLine(info.summary ?? "", 100)}`);
  return { text: answer([`${name}, lines ${start} to ${end}${rev ? ` as of ${rev}` : ""}:`, ...lines, "", "Commits:", ...summaries].join("\n"), 40_000, REPO_DATA) };
}
