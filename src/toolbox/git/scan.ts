// Looking through what a commit or a push would send for what looks like a secret: the lines a
// change adds, as text, and the files git counts as binary, which a patch shows only as "Binary
// files differ". A file in UTF-16 (PowerShell and Visual Studio write such files) is read as the
// text it is, whatever git makes of it; any other binary file is looked through byte by byte, and
// one that is not a picture, a sound, a film or a font is refused, since nothing can say what it
// holds. A file kept by Git LFS is committed as a small pointer, so the file it points to is read
// from the repository's LFS store instead, by the same rules, and refused when it is not there.
//
// A merge is read as git's combined diff (--cc): what it holds that none of its parents has. Its
// parents are either sent with it, and read one by one, or already on the remote. Commit messages
// are read too.
import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { redact } from "../../reportkit";
import { git, gitFailure, pushUrls } from "./run";

export interface SecretHit { file: string; lines: number[]; commit?: string; /** Found in the commit's (or tag's) message, not in a file. */ message?: boolean }
export interface Unreadable { file: string; commit?: string; /** Kept by Git LFS, and its file is not on this computer. */ missing?: boolean }
export interface Scan { hits: SecretHit[]; unreadable: Unreadable[]; tooLarge?: boolean }

/**
 * The files and line numbers of a patch (git diff -U0) whose added lines hold something that looks
 * like a secret: what redact() would hide. A private key spans lines, so a file whose added text
 * changes shape when redacted is named from its first changed line on.
 *
 * A merge's combined diff (@@@ hunks, one mark per parent before each line) is read too: a line the
 * merge has that is new against a parent counts as added.
 */
export function secretsInPatch(patch: string): SecretHit[] {
  const hits: SecretHit[] = [];
  const files = new Map<string, { lines: number[]; text: string[] }>();
  let file: string | undefined;
  // Between a "diff" line and the first hunk: the file's header, where "+++ b/name" names it. A
  // line of the file that happens to begin with "+++ " is not taken for a header.
  let header = false;
  let parents = 1;
  let next = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff ")) { header = true; file = undefined; continue; }
    const hunk = /^(@{2,}) (?:-\d+(?:,\d+)? )+\+(\d+)(?:,\d+)? @{2,}/.exec(line);
    if (hunk && (header || file)) { header = false; parents = hunk[1]!.length - 1; next = Number(hunk[2]); continue; }
    if (header) {
      if (line.startsWith("+++ ")) {
        const name = line.slice(4).replace(/^"(.*)"$/, "$1");
        file = name === "/dev/null" ? undefined : name.replace(/^b\//, "");
        if (file && !files.has(file)) files.set(file, { lines: [], text: [] });
      }
      continue;
    }
    if (!file) continue;
    const marks = line.slice(0, parents);
    // A line the result no longer has (removed against some parent), or git's "\ No newline".
    if (marks.length < parents || marks.includes("-") || marks.includes("\\")) continue;
    if (marks.includes("+")) {
      const entry = files.get(file)!;
      entry.lines.push(next);
      entry.text.push(line.slice(parents).replace(/\r$/, ""));
    }
    next++;
  }
  for (const [name, entry] of files) {
    if (!entry.text.length) continue;
    const found = secretLines(entry.text, entry.lines);
    if (found.length) hits.push({ file: name, lines: found });
  }
  return hits;
}

/** Of some lines (numbered by `numbers`), those holding what redact() would hide. */
function secretLines(text: string[], numbers: number[]): number[] {
  const whole = text.join("\n");
  // redact() reads a few MB at most: a longer text is taken in parts, each line in one of them.
  if (whole.length > 1_000_000) {
    const found: number[] = [];
    for (let at = 0; at < text.length; at += 2000) found.push(...secretLines(text.slice(at, at + 2000), numbers.slice(at, at + 2000)));
    return found;
  }
  const hidden = redact(whole);
  if (hidden === whole) return [];
  const after = hidden.split("\n");
  if (after.length === text.length) return text.flatMap((line, at) => (after[at] !== line ? [numbers[at]!] : []));
  const first = text.findIndex((line, at) => after[at] !== line);
  return [numbers[Math.max(first, 0)]!];
}

/** Pictures, sounds, films and fonts: binary files whose kind says they hold no settings. */
const MEDIA = /\.(?:png|jpe?g|gif|webp|bmp|ico|cur|tiff?|avif|heic|heif|psd|xcf|mp3|wav|ogg|oga|flac|m4a|aac|opus|mid|midi|mp4|m4v|mov|avi|mkv|webm|wmv|woff2?|ttf|otf|eot)$/i;

const swap = (bytes: Uint8Array) => {
  const out = new Uint8Array(bytes.length & ~1);
  for (let at = 0; at + 1 < bytes.length; at += 2) { out[at] = bytes[at + 1]!; out[at + 1] = bytes[at]!; }
  return out;
};

/**
 * The text of a file in UTF-16: one with a byte-order mark, or one whose NUL bytes all fall on the
 * high byte of a character and that reads as text that way. The whole file is counted, not its
 * beginning: a file may begin with pages of text in another script, where no byte is NUL.
 * Otherwise undefined.
 */
export function utf16Text(bytes: Uint8Array): string | undefined {
  const le = (data: Uint8Array) => new TextDecoder("utf-16le").decode(data);
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return le(bytes.subarray(2));
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return le(swap(bytes.subarray(2)));
  const length = bytes.length & ~1;
  if (length < 4) return undefined;
  let even = 0;
  let odd = 0;
  for (let at = 0; at < length; at += 2) {
    if (bytes[at] === 0) even++;
    if (bytes[at + 1] === 0) odd++;
  }
  if (even + odd === 0) return undefined;
  // Little-endian ASCII has its NULs on odd bytes; big-endian on even ones. Both at once is not text.
  const data = odd > 0 && even <= odd * 0.02 ? bytes.subarray(0, length) : even > 0 && odd <= even * 0.02 ? swap(bytes.subarray(0, length)) : undefined;
  if (!data) return undefined;
  let text: string;
  try {
    text = new TextDecoder("utf-16le", { fatal: true }).decode(data);
  } catch {
    return undefined;
  }
  // Text has next to no control characters; numbers that happen to be small do.
  let control = 0;
  for (let at = 0; at < text.length; at++) {
    const code = text.charCodeAt(at);
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d && code !== 0x0c) || code === 0xfffe || code === 0xffff) control++;
  }
  return control <= text.length * 0.01 ? text : undefined;
}

/** Whether git takes a file for binary: a NUL among its first 8000 bytes. */
const binary = (bytes: Uint8Array) => bytes.subarray(0, 8000).includes(0);

const lines = (text: string) => text.replace(/\r\n/g, "\n").split("\n");

/** Whether bytes that are not text hold something that looks like a secret, read a part at a time as single bytes. */
function bytesHoldSecret(bytes: Uint8Array): boolean {
  const text = new TextDecoder("latin1").decode(bytes);
  for (let at = 0; at < text.length; at += 60_000) {
    const part = text.slice(Math.max(at - 4000, 0), at + 60_000);
    if (redact(part) !== part) return true;
  }
  return false;
}

/** A file's blob after a change, and the blobs it was compared with: one before, or each parent's for a merge. */
export interface BlobChange { file: string; before: string[]; after: string; commit?: string }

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

/** The object a Git LFS pointer names (its sha256), when a blob is one. */
export function lfsPointer(bytes: Uint8Array): string | undefined {
  if (bytes.length > 1024) return undefined;
  const text = new TextDecoder().decode(bytes);
  if (!/^version https:\/\/(?:git-lfs\.github\.com|hawser\.github\.com)\/spec\/v1\r?\n/.test(text)) return undefined;
  return /^oid sha256:([0-9a-f]{64})\r?$/m.exec(text)?.[1];
}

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
 * One file as a change leaves it, looked through: UTF-16 text by the lines it adds, other binary
 * bytes as they are, and text (from an LFS file) by the lines it adds. Plain text is read in the
 * patch instead, so it is left alone here (`patched`).
 */
function lookThrough(scan: Scan, change: BlobChange, after: Uint8Array, befores: Uint8Array[], patched: boolean): void {
  const text = utf16Text(after);
  const isBinary = binary(after);
  const added = (now: string, decode: (bytes: Uint8Array) => string) => {
    // The lines the change adds: those the file had before are counted off, one for one (for a
    // merge, as many as the parent with the most of that line had).
    const had = new Map<string, number>();
    for (const before of befores) {
      const counts = new Map<string, number>();
      for (const line of lines(decode(before))) counts.set(line, (counts.get(line) ?? 0) + 1);
      for (const [line, count] of counts) had.set(line, Math.max(had.get(line) ?? 0, count));
    }
    const kept: string[] = [];
    const numbers: number[] = [];
    lines(now).forEach((line, at) => {
      const left = had.get(line) ?? 0;
      if (left > 0) had.set(line, left - 1);
      else { kept.push(line); numbers.push(at + 1); }
    });
    return kept.length ? secretLines(kept, numbers) : [];
  };
  if (text !== undefined) {
    const found = added(text, (bytes) => utf16Text(bytes) ?? new TextDecoder("latin1").decode(bytes));
    if (found.length) scan.hits.push({ file: change.file, lines: found, commit: change.commit });
    // Bytes taken for UTF-16 may still hold plain text elsewhere.
    else if (isBinary && bytesHoldSecret(after)) scan.hits.push({ file: change.file, lines: [], commit: change.commit });
    return;
  }
  if (!isBinary) {
    if (patched) return;
    const found = added(new TextDecoder().decode(after), (bytes) => new TextDecoder().decode(bytes));
    if (found.length) scan.hits.push({ file: change.file, lines: found, commit: change.commit });
    return;
  }
  if (bytesHoldSecret(after)) scan.hits.push({ file: change.file, lines: [], commit: change.commit });
  else if (!MEDIA.test(change.file)) scan.unreadable.push({ file: change.file, commit: change.commit });
}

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
  for (const change of changes) {
    const after = blobs.get(change.after);
    if (!after) continue;
    const befores = change.before.map((id) => blobs.get(id)).filter((one): one is Uint8Array => Boolean(one));
    const oid = lfsPointer(after);
    if (oid) {
      if (store === null) store = await lfsStore(cwd, signal);
      const object = lfsObject(store, oid);
      if (typeof object === "string") {
        if (!MEDIA.test(change.file)) scan.unreadable.push({ file: change.file, commit: change.commit, ...(object === "missing" ? { missing: true } : {}) });
        continue;
      }
      // What it was before, when that was an LFS file here too.
      const had = befores.flatMap((before) => {
        const was = lfsPointer(before);
        const got = was ? lfsObject(store ?? undefined, was) : before;
        return typeof got === "string" ? [] : [got];
      });
      lookThrough(scan, change, object, had, false);
      continue;
    }
    lookThrough(scan, change, after, befores, true);
  }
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

/** What is staged, looked through: the added lines of the patch (binary ones as text too), and every binary, UTF-16 and LFS file. */
export async function scanStaged(cwd: string, signal?: AbortSignal): Promise<Scan> {
  cwd = await topOf(cwd, signal);
  const patch = await git(cwd, ["diff", "--cached", "--text", "--no-ext-diff", "--no-textconv", "--no-color", "--no-relative", "--unified=0", "--diff-filter=d", "--no-renames"], { reading: true, maxBytes: MAX_PATCH, signal });
  if (!patch.ok) throw gitFailure(patch, "Git could not read what is staged");
  if (patch.cut) return { hits: [], unreadable: [], tooLarge: true };
  const raw = await git(cwd, ["diff", "--cached", "--raw", "-z", "--no-abbrev", "--no-relative", "--diff-filter=d", "--no-renames"], { reading: true, maxBytes: 4_000_000, signal });
  if (!raw.ok) throw gitFailure(raw, "Git could not read what is staged");
  const binaries = await scanBinary(cwd, rawChanges(raw.out.split("\0")), signal);
  return merge(secretsInPatch(patch.out), binaries);
}

/** What the remote really has: the commits its branches and tags point to, asked of the remote itself. */
export async function remoteHas(cwd: string, remote: string, signal?: AbortSignal): Promise<{ ids: string[] } | { failed: string }> {
  const ran = await git(cwd, ["ls-remote", "--", remote], { reading: true, timeoutMs: 45_000, maxBytes: 16_000_000, signal });
  if (!ran.ok || ran.cut) return { failed: ran.cut ? "it has too many branches to list" : (ran.err.split(/\r?\n/).filter((line) => line.trim()).at(-1) ?? `git ended with code ${ran.code}`).slice(0, 200) };
  const listed = [...new Set(ran.out.split("\n").map((line) => line.split("\t")[0]!.trim()).filter((id) => /^[0-9a-f]{40,64}$/.test(id)))];
  if (!listed.length) return { ids: [] };
  // Only what is here can mark commits as sent: an id this repository does not have is left out.
  const known = await git(cwd, ["cat-file", "--batch-check"], { reading: true, input: `${listed.join("\n")}\n`, maxBytes: 16_000_000, signal });
  if (!known.ok) return { failed: "git could not compare what the remote has with what is here" };
  return { ids: known.out.split("\n").map((line) => line.split(" ")).filter((parts) => parts.length >= 3 && parts[1] !== "missing").map((parts) => parts[0]!) };
}

/**
 * The commits a push would send, looked through one by one: those reachable from `tips` that a
 * destination does not have yet, as the destination itself says now (git ls-remote). A remote may
 * push to several addresses; each is asked, and a commit is left out only when every one of them
 * has it already. The remote-tracking branches here are not asked: they are only what was last
 * fetched, and anything running here can set them. When an address cannot be asked, every commit the
 * tips reach is looked through (`unasked` says why).
 */
export async function scanOutgoing(cwd: string, remote: string, tips: string[], signal?: AbortSignal): Promise<Scan & { commits: number; unasked?: string }> {
  cwd = await topOf(cwd, signal);
  const urls = await pushUrls(cwd, remote, signal);
  const asked = await Promise.all((urls.length ? urls : [remote]).map((url) => remoteHas(cwd, url, signal)));
  const failed = asked.find((has): has is { failed: string } => "failed" in has);
  const range = (not: string[]) => `${[...tips, ...(not.length ? ["--not", ...not] : [])].join("\n")}\n`;
  if (failed || asked.length === 1) {
    const scan = await scanCommits(cwd, [], signal, range(failed ? [] : (asked[0] as { ids: string[] }).ids));
    return failed ? { ...scan, unasked: failed.failed } : scan;
  }
  // Several destinations: what any one of them lacks goes there, so it is looked through.
  const sent = new Set<string>();
  for (const has of asked as { ids: string[] }[]) {
    const ran = await git(cwd, ["rev-list", "--stdin"], { reading: true, input: range(has.ids), maxBytes: 16_000_000, signal });
    if (!ran.ok) throw gitFailure(ran, "Git could not tell which commits the push sends");
    for (const id of ran.out.split("\n").map((line) => line.trim()).filter(Boolean)) sent.add(id);
  }
  if (!sent.size) return { hits: [], unreadable: [], commits: 0 };
  return scanCommits(cwd, ["--no-walk=unsorted"], signal, `${[...sent].join("\n")}\n`);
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
  for (const record of said.out.split("\x01").filter(Boolean)) {
    const message = record.slice(41);
    if (redact(message) !== message) hits.push({ file: "", lines: [], commit: record.slice(0, 40), message: true });
  }
  const patch = await git(cwd, ["log", "-p", "--cc", "--root", "--no-relative", "--text", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=0", "--diff-filter=d", "--no-renames", "--format=%x01%H", ...revs], { reading: true, input, maxBytes: MAX_PATCH, signal });
  if (!patch.ok) throw gitFailure(patch, "Git could not read the commits the push sends");
  if (patch.cut) return { hits: [], unreadable: [], tooLarge: true, commits };
  for (const record of patch.out.split("\x01").filter(Boolean)) {
    const commit = record.slice(0, 40);
    for (const hit of secretsInPatch(record.slice(40))) hits.push({ ...hit, commit });
  }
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
    if (redact(message) !== message) hits.push({ file: `the tag ${tag}`, lines: [], message: true });
  }
  return hits;
}

/** The files of a scan in a sentence: each with its lines (and commit), at most ten. */
export function whereFound(scan: Scan): string {
  const one = (hit: SecretHit) => `${hit.message ? (hit.file ? `the message of ${hit.file}` : "the commit message") : `${hit.file}${hit.lines.length ? ` (line ${hit.lines.slice(0, 5).join(", ")}${hit.lines.length > 5 ? ", …" : ""})` : " (a binary file)"}`}${hit.commit ? ` in ${hit.commit.slice(0, 8)}` : ""}`;
  return `${scan.hits.slice(0, 10).map(one).join("; ")}${scan.hits.length > 10 ? ` and ${scan.hits.length - 10} more` : ""}`;
}

export function unreadableList(scan: Scan): string {
  const one = (item: Unreadable) => `${item.file}${item.missing ? " (kept by Git LFS, and its file is not on this computer)" : ""}${item.commit ? ` in ${item.commit.slice(0, 8)}` : ""}`;
  return `${scan.unreadable.slice(0, 10).map(one).join(", ")}${scan.unreadable.length > 10 ? ` and ${scan.unreadable.length - 10} more` : ""}`;
}

function merge(hits: SecretHit[], binaries: Scan): Scan {
  const seen = new Set(hits.map((hit) => `${hit.commit ?? ""}\0${hit.file}`));
  return { hits: [...hits, ...binaries.hits.filter((hit) => !seen.has(`${hit.commit ?? ""}\0${hit.file}`))], unreadable: binaries.unreadable, tooLarge: binaries.tooLarge };
}
