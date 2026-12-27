// Looking through what a commit or a push would send for what looks like a secret: the lines a
// change adds, as text, and the files git counts as binary, which a patch shows only as "Binary
// files differ". A file in UTF-16 (PowerShell and Visual Studio write such files) is read as the
// text it is; any other binary file is looked through byte by byte, and one that is not a picture,
// a sound, a film or a font is refused, since nothing can say what it holds.
import { redact } from "../../reportkit";
import { git, gitFailure } from "./run";

export interface SecretHit { file: string; lines: number[]; commit?: string }
export interface Unreadable { file: string; commit?: string }
export interface Scan { hits: SecretHit[]; unreadable: Unreadable[]; tooLarge?: boolean }

/**
 * The files and line numbers of a patch (git diff -U0) whose added lines hold something that looks
 * like a secret: what redact() would hide. A private key spans lines, so a file whose added text
 * changes shape when redacted is named from its first changed line on.
 */
export function secretsInPatch(patch: string): SecretHit[] {
  const hits: SecretHit[] = [];
  const files = new Map<string, { lines: number[]; text: string[] }>();
  let file: string | undefined;
  let next = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+++ ")) {
      const name = line.slice(4).replace(/^"(.*)"$/, "$1");
      file = name === "/dev/null" ? undefined : name.replace(/^b\//, "");
      if (file && !files.has(file)) files.set(file, { lines: [], text: [] });
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) { next = Number(hunk[1]); continue; }
    if (!file || line.startsWith("--- ") || line.startsWith("diff --git ")) continue;
    if (line.startsWith("+")) {
      const entry = files.get(file)!;
      entry.lines.push(next++);
      entry.text.push(line.slice(1).replace(/\r$/, ""));
    }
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

/** The text of a file in UTF-16: one with a byte-order mark, or mostly ASCII with a NUL in every other byte. Otherwise undefined. */
export function utf16Text(bytes: Uint8Array): string | undefined {
  const le = (data: Uint8Array) => new TextDecoder("utf-16le").decode(data);
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return le(bytes.subarray(2));
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return le(swap(bytes.subarray(2)));
  const length = Math.min(bytes.length, 8192) & ~1;
  if (length < 4) return undefined;
  let even = 0;
  let odd = 0;
  for (let at = 0; at < length; at += 2) {
    if (bytes[at] === 0) even++;
    if (bytes[at + 1] === 0) odd++;
  }
  const pairs = length / 2;
  if (odd > pairs * 0.6 && even < pairs * 0.05) return le(bytes);
  if (even > pairs * 0.6 && odd < pairs * 0.05) return le(swap(bytes));
  return undefined;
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

export interface BlobChange { file: string; before?: string; after: string; commit?: string }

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

/**
 * The files of some changes that git counts as binary, looked through: UTF-16 text by the lines it
 * adds, anything else by its bytes, and named as unreadable when it is not a known kind of media.
 */
export async function scanBinary(cwd: string, changes: BlobChange[], signal?: AbortSignal): Promise<Scan> {
  const scan: Scan = { hits: [], unreadable: [] };
  const blobs = await readBlobs(cwd, changes.flatMap((change) => [change.after, ...(change.before ? [change.before] : [])]), 64_000_000, signal);
  if (!blobs) return { ...scan, tooLarge: true };
  for (const change of changes) {
    const after = blobs.get(change.after);
    if (!after || !binary(after)) continue;
    const text = utf16Text(after);
    if (text !== undefined) {
      const before = change.before ? blobs.get(change.before) : undefined;
      // The lines the change adds: those the file had before are counted off, one for one.
      const had = new Map<string, number>();
      for (const line of before ? lines(utf16Text(before) ?? new TextDecoder("latin1").decode(before)) : []) had.set(line, (had.get(line) ?? 0) + 1);
      const added: string[] = [];
      const numbers: number[] = [];
      lines(text).forEach((line, at) => {
        const left = had.get(line) ?? 0;
        if (left > 0) had.set(line, left - 1);
        else { added.push(line); numbers.push(at + 1); }
      });
      const found = added.length ? secretLines(added, numbers) : [];
      if (found.length) scan.hits.push({ file: change.file, lines: found, commit: change.commit });
      continue;
    }
    if (bytesHoldSecret(after)) scan.hits.push({ file: change.file, lines: [], commit: change.commit });
    else if (!MEDIA.test(change.file)) scan.unreadable.push({ file: change.file, commit: change.commit });
  }
  return scan;
}

const ZERO = /^0+$/;

/** git's --raw -z lines read: the blob a change leaves (and the one before it) for each file that is a plain file or a link. */
export function rawChanges(tokens: string[], commit?: string): BlobChange[] {
  const changes: BlobChange[] = [];
  for (let at = 0; at < tokens.length; at++) {
    const meta = tokens[at]!.replace(/^\n/, "");
    if (!meta.startsWith(":")) continue;
    const [, , before, after] = meta.slice(1).split(" ");
    const file = tokens[++at] ?? "";
    const mode = meta.slice(1).split(" ")[1] ?? "";
    // A submodule's entry is a commit of another repository, not a file here.
    if (!after || ZERO.test(after) || mode.startsWith("160")) continue;
    changes.push({ file, after, before: before && !ZERO.test(before) ? before : undefined, commit });
  }
  return changes;
}

const MAX_PATCH = 16_000_000;

/** What is staged, looked through: the added lines of the patch (binary ones as text too), and every binary file. */
export async function scanStaged(cwd: string, signal?: AbortSignal): Promise<Scan> {
  const patch = await git(cwd, ["diff", "--cached", "--text", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=0", "--diff-filter=d", "--no-renames"], { reading: true, maxBytes: MAX_PATCH, signal });
  if (!patch.ok) throw gitFailure(patch, "Git could not read what is staged");
  if (patch.cut) return { hits: [], unreadable: [], tooLarge: true };
  const raw = await git(cwd, ["diff", "--cached", "--raw", "-z", "--no-abbrev", "--diff-filter=d", "--no-renames"], { reading: true, maxBytes: 4_000_000, signal });
  if (!raw.ok) throw gitFailure(raw, "Git could not read what is staged");
  const binaries = await scanBinary(cwd, rawChanges(raw.out.split("\0")), signal);
  return merge(secretsInPatch(patch.out), binaries);
}

/**
 * The commits a push would send, looked through one by one: those reachable from `tips` that are
 * on none of `remote`'s branches as last fetched. A merge's own patch is not read; the commits it
 * brings are, each on its own.
 */
export function scanOutgoing(cwd: string, remote: string, tips: string[], signal?: AbortSignal): Promise<Scan & { commits: number }> {
  return scanCommits(cwd, [...tips, "--not", `--remotes=${remote}`], signal);
}

/** The commits of a range (as git log takes it), looked through one by one. */
export async function scanCommits(cwd: string, range: string[], signal?: AbortSignal): Promise<Scan & { commits: number }> {
  const counted = await git(cwd, ["rev-list", "--count", "--no-merges", ...range], { reading: true, timeoutMs: 30_000, signal });
  if (!counted.ok) throw gitFailure(counted, "Git could not tell which commits the push sends");
  const commits = Number(counted.out.trim()) || 0;
  if (!commits) return { hits: [], unreadable: [], commits };
  const patch = await git(cwd, ["log", "-p", "--text", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=0", "--diff-filter=d", "--no-renames", "--no-merges", "--format=%x01%H", ...range], { reading: true, maxBytes: MAX_PATCH, signal });
  if (!patch.ok) throw gitFailure(patch, "Git could not read the commits the push sends");
  if (patch.cut) return { hits: [], unreadable: [], tooLarge: true, commits };
  const hits: SecretHit[] = [];
  for (const record of patch.out.split("\x01").filter(Boolean)) {
    const commit = record.slice(0, 40);
    for (const hit of secretsInPatch(record.slice(40))) hits.push({ ...hit, commit });
  }
  const raw = await git(cwd, ["log", "--raw", "-z", "--no-abbrev", "--diff-filter=d", "--no-renames", "--no-merges", "--format=%x01%H", ...range], { reading: true, maxBytes: 8_000_000, signal });
  if (!raw.ok) throw gitFailure(raw, "Git could not read the commits the push sends");
  const changes = raw.out.split("\x01").filter(Boolean).flatMap((record) => {
    const tokens = record.split("\0");
    return rawChanges(tokens.slice(1), tokens[0]!.trim());
  });
  return { ...merge(hits, await scanBinary(cwd, changes, signal)), commits };
}

/** The files of a scan in a sentence: each with its lines (and commit), at most ten. */
export function whereFound(scan: Scan): string {
  const one = (hit: SecretHit) => `${hit.file}${hit.lines.length ? ` (line ${hit.lines.slice(0, 5).join(", ")}${hit.lines.length > 5 ? ", …" : ""})` : " (a binary file)"}${hit.commit ? ` in ${hit.commit.slice(0, 8)}` : ""}`;
  return `${scan.hits.slice(0, 10).map(one).join("; ")}${scan.hits.length > 10 ? ` and ${scan.hits.length - 10} more` : ""}`;
}

export function unreadableList(scan: Scan): string {
  const one = (item: Unreadable) => `${item.file}${item.commit ? ` in ${item.commit.slice(0, 8)}` : ""}`;
  return `${scan.unreadable.slice(0, 10).map(one).join(", ")}${scan.unreadable.length > 10 ? ` and ${scan.unreadable.length - 10} more` : ""}`;
}

function merge(hits: SecretHit[], binaries: Scan): Scan {
  const seen = new Set(hits.map((hit) => `${hit.commit ?? ""}\0${hit.file}`));
  return { hits: [...hits, ...binaries.hits.filter((hit) => !seen.has(`${hit.commit ?? ""}\0${hit.file}`))], unreadable: binaries.unreadable, tooLarge: binaries.tooLarge };
}
