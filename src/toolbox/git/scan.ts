// Looking through what a commit or a push would send for what looks like a secret: the lines a
// change adds, as text, and the files git counts as binary, which a patch shows only as "Binary
// files differ". A file in UTF-16 (PowerShell and Visual Studio write such files) is read as the
// text it is, whatever git makes of it; any other binary file is looked through byte by byte. One
// whose name says it holds secrets (a key store, a certificate, a password database) is refused,
// since nothing can say what it holds; any other that is not a picture, a sound, a film or a font is
// named, so the answer says it was not read as text. A file kept by Git LFS is committed as a small
// pointer, so the file it points to is read from the repository's LFS store instead, by the same
// rules, and refused when it is not there.
//
// A merge is read as git's combined diff (--cc): what it holds that none of its parents has. Its
// parents are either sent with it, and read one by one, or already on the remote. Commit messages
// are read too.
import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { git, gitFailure, pushUrls } from "./run";
import { type BlobChange, cannotRead, lfsPointer, MEDIA, type Scan, type SecretHit, type Unreadable } from "./judge";
import { blobsLookedThrough, commitPatchHits, patchHits, textHolds, textsHold } from "./offthread";
import { secretLookingFile } from "./secretnames";

export { holdsSecret, lfsPointer, lineLeaks, literalSecret, placeholderValue, secretsInPatch, settingsFile, utf16Text } from "./judge";
export type { BlobChange, FileKind, Scan, SecretHit, Unreadable } from "./judge";
export { textHolds } from "./offthread";

/** Every blob named, read at once with git cat-file --batch: their bytes by object id. */
async function readBlobs(cwd: string, ids: string[], maxBytes: number, signal?: AbortSignal): Promise<Map<string, Uint8Array> | undefined> {
  const wanted = [...new Set(ids)];
  const blobs = new Map<string, Uint8Array>();
  if (!wanted.length) return blobs;
  const ran = await git(cwd, ["cat-file", "--batch"], { reading: true, input: `${wanted.join("\n")}\n`, maxBytes, bytes: true, signal });
  if (!ran.ok) throw gitFailure(ran, "Git could not read the files to look through");
  if (ran.cut) return undefined;
  const raw = ran.raw ?? new Uint8Array();
  let at = 0;
  while (at < raw.length) {
    const end = raw.indexOf(0x0a, at);
    if (end < 0) break;
    const [id, kind, size] = new TextDecoder().decode(raw.subarray(at, end)).split(" ");
    if (kind === "missing" || size === undefined) { at = end + 1; continue; }
    const length = Number(size);
    blobs.set(id!, raw.subarray(end + 1, end + 1 + length));
    at = end + 1 + length + 1;
  }
  return blobs;
}

// ---------------- Git LFS ----------------

/** The most of one LFS file that is read; a larger one is refused unless it is media. */
const MAX_LFS_BYTES = 64_000_000;

/** Where this repository keeps its LFS files: lfs.storage, or lfs under the shared git folder. */
async function lfsStore(cwd: string, signal?: AbortSignal): Promise<string | undefined> {
  const common = await git(cwd, ["rev-parse", "--git-common-dir"], { reading: true, timeoutMs: 10_000, signal });
  if (!common.ok) return undefined;
  const gitDir = resolve(cwd, common.out.trim());
  const set = await git(cwd, ["config", "--get", "lfs.storage"], { reading: true, timeoutMs: 10_000, signal });
  return set.ok && set.out.trim() ? resolve(gitDir, set.out.trim()) : join(gitDir, "lfs");
}

/** The bytes of an LFS file from the store, or why they cannot be had. */
function lfsObject(store: string | undefined, oid: string): Uint8Array | "missing" | "large" {
  if (!store) return "missing";
  const path = join(store, "objects", oid.slice(0, 2), oid.slice(2, 4), oid);
  const size = statSync(path, { throwIfNoEntry: false });
  if (!size?.isFile()) return "missing";
  if (size.size > MAX_LFS_BYTES) return "large";
  try {
    return new Uint8Array(readFileSync(path));
  } catch {
    return "missing";
  }
}

// ---------------- looking through files ----------------

/**
 * The files of some changes that a patch cannot show as text, looked through: those git counts as
 * binary, those in UTF-16 (whatever git makes of them), and those kept by Git LFS, read from the
 * LFS store. A binary file that is not a known kind of media is named as unreadable, and so is an
 * LFS file that is not on this computer.
 */
export async function scanBinary(cwd: string, changes: BlobChange[], signal?: AbortSignal): Promise<Scan> {
  const scan: Scan = { hits: [], unreadable: [] };
  const blobs = await readBlobs(cwd, changes.flatMap((change) => [change.after, ...change.before]), 64_000_000, signal);
  if (!blobs) return { ...scan, tooLarge: true };
  let store: string | undefined | null = null;
  // The files to read, read together in the scan's worker once their bytes are all here.
  const items: { change: BlobChange; after: Uint8Array; befores: Uint8Array[]; patched: boolean }[] = [];
  for (const change of changes) {
    const after = blobs.get(change.after);
    if (!after) continue;
    const befores = change.before.map((id) => blobs.get(id)).filter((one): one is Uint8Array => Boolean(one));
    const oid = lfsPointer(after);
    if (oid) {
      if (store === null) store = await lfsStore(cwd, signal);
      const object = lfsObject(store, oid);
      if (typeof object === "string") {
        // One whose file is not here is refused: the pointer alone was written, not by git lfs.
        if (object === "missing") { if (!MEDIA.test(change.file)) scan.unreadable.push({ file: change.file, commit: change.commit, missing: true }); }
        else if (!MEDIA.test(change.file) || secretLookingFile(change.file)) cannotRead(scan, { file: change.file, commit: change.commit });
        continue;
      }
      // What it was before, when that was an LFS file here too.
      const had = befores.flatMap((before) => {
        const was = lfsPointer(before);
        const got = was ? lfsObject(store ?? undefined, was) : before;
        return typeof got === "string" ? [] : [got];
      });
      items.push({ change, after: object, befores: had, patched: false });
      continue;
    }
    items.push({ change, after, befores, patched: true });
  }
  const read = await blobsLookedThrough(items, signal);
  scan.hits.push(...read.hits);
  scan.unreadable.push(...read.unreadable);
  if (read.binaries?.length) (scan.binaries ??= []).push(...read.binaries);
  return scan;
}

const ZERO = /^0+$/;

/**
 * git's --raw -z lines read: the blob a change leaves (and the ones before it) for each file that is
 * a plain file or a link. A merge's combined lines (::, one colon per parent) name a mode and a blob
 * for each parent and then the merge's own.
 */
export function rawChanges(tokens: string[], commit?: string): BlobChange[] {
  const changes: BlobChange[] = [];
  for (let at = 0; at < tokens.length; at++) {
    const meta = tokens[at]!.replace(/^\n/, "");
    const colons = /^:+/.exec(meta)?.[0].length ?? 0;
    if (!colons) continue;
    const fields = meta.slice(colons).split(" ");
    const mode = fields[colons] ?? "";
    const blobs = fields.slice(colons + 1, colons * 2 + 2);
    const after = blobs[colons];
    const file = tokens[++at] ?? "";
    // A submodule's entry is a commit of another repository, not a file here.
    if (!after || ZERO.test(after) || mode.startsWith("160")) continue;
    changes.push({ file, after, before: blobs.slice(0, colons).filter((id) => id && !ZERO.test(id)), commit });
  }
  return changes;
}

const MAX_PATCH = 16_000_000;

/**
 * Where a scan runs: the top of the working tree, so no setting that reads paths from the folder git
 * runs in can leave out what lies outside it. A repository without a working tree is read where it is.
 */
async function topOf(cwd: string, signal?: AbortSignal): Promise<string> {
  const ran = await git(cwd, ["rev-parse", "--show-toplevel"], { reading: true, timeoutMs: 15_000, signal });
  return ran.ok && ran.out.trim() ? resolve(ran.out.trim()) : cwd;
}

/**
 * What is staged, looked through: the added lines of the patch (binary ones as text too), and every
 * binary, UTF-16 and LFS file. `index` reads an index file of its own instead of the repository's.
 */
export async function scanStaged(cwd: string, signal?: AbortSignal, index?: string): Promise<Scan> {
  cwd = await topOf(cwd, signal);
  const patch = await git(cwd, ["diff", "--cached", "--text", "--no-ext-diff", "--no-textconv", "--no-color", "--no-relative", "--unified=0", "--diff-filter=d", "--no-renames"], { reading: true, maxBytes: MAX_PATCH, signal, index });
  if (!patch.ok) throw gitFailure(patch, "Git could not read what is staged");
  if (patch.cut) return { hits: [], unreadable: [], tooLarge: true };
  const raw = await git(cwd, ["diff", "--cached", "--raw", "-z", "--no-abbrev", "--no-relative", "--diff-filter=d", "--no-renames"], { reading: true, maxBytes: 4_000_000, signal, index });
  if (!raw.ok) throw gitFailure(raw, "Git could not read what is staged");
  const binaries = await scanBinary(cwd, rawChanges(raw.out.split("\0")), signal);
  return merge(await patchHits(patch.out, signal), binaries);
}

/** What the remote really has: the commits its branches and tags point to, asked of the remote itself. */
export async function remoteHas(cwd: string, remote: string, signal?: AbortSignal): Promise<{ ids: string[]; unknown?: number } | { failed: string }> {
  const ran = await git(cwd, ["ls-remote", "--", remote], { reading: true, timeoutMs: 45_000, maxBytes: 16_000_000, signal });
  if (!ran.ok || ran.cut) return { failed: ran.cut ? "it has too many branches to list" : (ran.err.split(/\r?\n/).filter((line) => line.trim()).at(-1) ?? `git ended with code ${ran.code}`).slice(0, 200) };
  const listed = [...new Set(ran.out.split("\n").map((line) => line.split("\t")[0]!.trim()).filter((id) => /^[0-9a-f]{40,64}$/.test(id)))];
  if (!listed.length) return { ids: [] };
  // Only what is here can mark commits as sent: an id this repository does not have is left out.
  const known = await git(cwd, ["cat-file", "--batch-check"], { reading: true, input: `${listed.join("\n")}\n`, maxBytes: 16_000_000, signal });
  if (!known.ok) return { failed: "git could not compare what the remote has with what is here" };
  const ids = known.out.split("\n").map((line) => line.split(" ")).filter((parts) => parts.length >= 3 && parts[1] !== "missing").map((parts) => parts[0]!);
  return { ids, unknown: listed.length - ids.length };
}

/**
 * What was last fetched from a remote: the commits its remote-tracking branches point to here. Only
 * a stand-in, used when the remote itself cannot say what it has: anything running here can set them.
 */
async function lastFetched(cwd: string, remote: string, signal?: AbortSignal): Promise<string[]> {
  if (!/^[\w.-]+$/.test(remote)) return [];
  const ran = await git(cwd, ["for-each-ref", "--format=%(objectname)", "--", `refs/remotes/${remote}/`], { reading: true, timeoutMs: 15_000, maxBytes: 16_000_000, signal });
  return ran.ok ? [...new Set(ran.out.split("\n").map((line) => line.trim()).filter((id) => /^[0-9a-f]{40,64}$/.test(id)))] : [];
}

/**
 * The commits a push would send, looked through one by one: those reachable from `tips` that a
 * destination does not have yet, as the destination itself says now (git ls-remote). A remote may
 * push to several addresses; each is asked, and a commit is left out only when every one of them
 * has it already. The remote-tracking branches here are not trusted for that: they are only what was
 * last fetched, and anything running here can set them. They stand in only where an address cannot
 * be asked, or names commits this repository does not have, so that not every commit the tips reach
 * is read (`unasked` says why).
 */
export async function scanOutgoing(cwd: string, remote: string, tips: string[], signal?: AbortSignal): Promise<Scan & { commits: number; unasked?: string }> {
  cwd = await topOf(cwd, signal);
  const urls = await pushUrls(cwd, remote, signal);
  const asked = await Promise.all((urls.length ? urls : [remote]).map((url) => remoteHas(cwd, url, signal)));
  const failed = asked.find((has): has is { failed: string } => "failed" in has);
  const partial = asked.some((has) => "ids" in has && (has.unknown ?? 0) > 0);
  const fetched = failed || partial ? await lastFetched(cwd, remote, signal) : [];
  const has = (one: (typeof asked)[number]) => ("failed" in one ? fetched : (one.unknown ?? 0) > 0 ? [...one.ids, ...fetched] : one.ids);
  const range = (not: string[]) => `${[...tips, ...(not.length ? ["--not", ...not] : [])].join("\n")}\n`;
  const unasked = failed ? failed.failed : partial ? "it has commits this repository does not have yet" : undefined;
  if (failed || asked.length === 1) {
    const scan = await scanCommits(cwd, [], signal, range(failed ? fetched : has(asked[0]!)));
    return unasked ? { ...scan, unasked } : scan;
  }
  // Several destinations: what any one of them lacks goes there, so it is looked through.
  const sent = new Set<string>();
  for (const one of asked) {
    const ran = await git(cwd, ["rev-list", "--stdin"], { reading: true, input: range(has(one)), maxBytes: 16_000_000, signal });
    if (!ran.ok) throw gitFailure(ran, "Git could not tell which commits the push sends");
    for (const id of ran.out.split("\n").map((line) => line.trim()).filter(Boolean)) sent.add(id);
  }
  if (!sent.size) return { hits: [], unreadable: [], commits: 0, ...(unasked ? { unasked } : {}) };
  const scan = await scanCommits(cwd, ["--no-walk=unsorted"], signal, `${[...sent].join("\n")}\n`);
  return unasked ? { ...scan, unasked } : scan;
}

/**
 * The commits of a range (as git log takes it, or one revision a line on standard input with
 * `input`), looked through one by one: what each adds, a merge's combined diff, and each message.
 */
export async function scanCommits(cwd: string, range: string[], signal?: AbortSignal, input?: string): Promise<Scan & { commits: number }> {
  cwd = await topOf(cwd, signal);
  const revs = [...(input === undefined ? [] : ["--stdin"]), ...range];
  const counted = await git(cwd, ["rev-list", "--count", ...revs], { reading: true, input, timeoutMs: 30_000, signal });
  if (!counted.ok) throw gitFailure(counted, "Git could not tell which commits the push sends");
  const commits = Number(counted.out.trim()) || 0;
  if (!commits) return { hits: [], unreadable: [], commits };
  const hits: SecretHit[] = [];
  // The messages: a token pasted into one goes out with the commit as surely as one in a file.
  const said = await git(cwd, ["log", "--format=%x01%H%n%B", ...revs], { reading: true, input, maxBytes: MAX_PATCH, signal });
  if (!said.ok) throw gitFailure(said, "Git could not read the commits the push sends");
  if (said.cut) return { hits: [], unreadable: [], tooLarge: true, commits };
  const records = said.out.split("\x01").filter(Boolean);
  const held = await textsHold(records.map((record) => ({ text: record.slice(41) })), signal);
  records.forEach((record, at) => { if (held[at]) hits.push({ file: "", lines: [], commit: record.slice(0, 40), message: true }); });
  const patch = await git(cwd, ["log", "-p", "--cc", "--root", "--no-relative", "--text", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=0", "--diff-filter=d", "--no-renames", "--format=%x01%H", ...revs], { reading: true, input, maxBytes: MAX_PATCH, signal });
  if (!patch.ok) throw gitFailure(patch, "Git could not read the commits the push sends");
  if (patch.cut) return { hits: [], unreadable: [], tooLarge: true, commits };
  hits.push(...(await commitPatchHits(patch.out, signal)));
  const raw = await git(cwd, ["log", "--raw", "-c", "-z", "--root", "--no-relative", "--no-abbrev", "--diff-filter=d", "--no-renames", "--format=%x01%H", ...revs], { reading: true, input, maxBytes: 8_000_000, signal });
  if (!raw.ok) throw gitFailure(raw, "Git could not read the commits the push sends");
  if (raw.cut) return { hits: [], unreadable: [], tooLarge: true, commits };
  const changes = raw.out.split("\x01").filter(Boolean).flatMap((record) => {
    const tokens = record.split("\0");
    return rawChanges(tokens.slice(1), tokens[0]!.trim());
  });
  return { ...merge(hits, await scanBinary(cwd, changes, signal)), commits };
}

/** The tags among `tags` whose own message (an annotated tag's) looks like it holds a secret. */
export async function tagMessageHits(cwd: string, tags: string[], signal?: AbortSignal, objects?: Record<string, string>): Promise<SecretHit[]> {
  const hits: SecretHit[] = [];
  for (const tag of tags) {
    // The object read once for the push, when it is given: the tag may be moved meanwhile.
    const ref = objects?.[tag] ?? `refs/tags/${tag}`;
    const kind = await git(cwd, ["cat-file", "-t", ref], { reading: true, timeoutMs: 10_000, signal });
    if (!kind.ok || kind.out.trim() !== "tag") continue;
    const body = await git(cwd, ["cat-file", "tag", ref], { reading: true, timeoutMs: 10_000, maxBytes: 4_000_000, signal });
    if (!body.ok) continue;
    // The header (object, type, tag, tagger) ends at the first empty line; the message follows.
    const message = body.out.slice(body.out.indexOf("\n\n") + 2);
    if (await textHolds(message, "", signal)) hits.push({ file: `the tag ${tag}`, lines: [], message: true });
  }
  return hits;
}

/** The files of a scan in a sentence: each with its lines (and commit), at most ten. */
export function whereFound(scan: Scan): string {
  const one = (hit: SecretHit) => `${hit.message ? (hit.file ? `the message of ${hit.file}` : "the commit message") : `${hit.file}${hit.lines.length ? ` (line ${hit.lines.slice(0, 5).join(", ")}${hit.lines.length > 5 ? ", …" : ""})` : " (a binary file)"}`}${hit.commit ? ` in ${hit.commit.slice(0, 8)}` : ""}`;
  return `${scan.hits.slice(0, 10).map(one).join("; ")}${scan.hits.length > 10 ? ` and ${scan.hits.length - 10} more` : ""}`;
}

/** The files of a scan that were refused, each with why (`items` names others, plainly). */
export function unreadableList(scan: Scan, items: Unreadable[] = scan.unreadable): string {
  const refused = items === scan.unreadable;
  const one = (item: Unreadable) => `${item.file}${item.missing ? " (kept by Git LFS, and its file is not on this computer)" : refused ? " (a binary file whose name says it holds secrets)" : ""}${item.commit ? ` in ${item.commit.slice(0, 8)}` : ""}`;
  return `${items.slice(0, 10).map(one).join(", ")}${items.length > 10 ? ` and ${items.length - 10} more` : ""}`;
}

function merge(hits: SecretHit[], binaries: Scan): Scan {
  const seen = new Set(hits.map((hit) => `${hit.commit ?? ""}\0${hit.file}`));
  return { hits: [...hits, ...binaries.hits.filter((hit) => !seen.has(`${hit.commit ?? ""}\0${hit.file}`))], unreadable: binaries.unreadable, ...(binaries.binaries?.length ? { binaries: binaries.binaries } : {}), tooLarge: binaries.tooLarge };
}
